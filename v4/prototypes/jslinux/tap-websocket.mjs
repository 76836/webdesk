export const JSLINUX_NET_URL = 'ws://webdesk-jslinux.invalid/';

const STATES = Object.freeze({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });

function toBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('JSLinux Ethernet packets must be ArrayBuffers or views');
}

function makeEvent(type, target, fields = {}) {
  return { type, target, ...fields };
}

/**
 * Install a WebSocket-compatible adapter on the isolated JSLinux frame.
 * JSLinux uses its WebSocket only as a raw Ethernet transport; this adapter
 * connects those frames to a tcpip.js TAP instead of opening a network socket.
 */
export function installTapWebSocket(targetWindow, tap, expectedUrl = JSLINUX_NET_URL) {
  if (!targetWindow || typeof targetWindow.WebSocket !== 'function') {
    throw new TypeError('A WebSocket-enabled JSLinux frame is required');
  }
  if (!tap?.readable?.getReader || !tap?.writable?.getWriter) {
    throw new TypeError('A readable and writable TAP interface is required');
  }
  if (targetWindow.__webdeskJslinuxTapBridge) {
    throw new Error('A JSLinux TAP bridge is already installed in this frame');
  }

  const originalWebSocket = targetWindow.WebSocket;
  const sockets = new Set();

  class TapWebSocket {
    static CONNECTING = STATES.CONNECTING;
    static OPEN = STATES.OPEN;
    static CLOSING = STATES.CLOSING;
    static CLOSED = STATES.CLOSED;

    constructor(url) {
      this.url = String(url);
      if (this.url !== expectedUrl) {
        throw new Error('Only the JSLinux virtual Ethernet endpoint is available in this frame');
      }
      this.readyState = STATES.CONNECTING;
      this.binaryType = 'arraybuffer';
      this.bufferedAmount = 0;
      this.protocol = '';
      this.extensions = '';
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.listeners = new Map();
      this.closed = false;
      this.reader = tap.readable.getReader();
      this.writer = tap.writable.getWriter();
      sockets.add(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = STATES.OPEN;
        this.dispatch('open');
        void this.pumpIncoming();
      });
    }

    addEventListener(type, listener) {
      if (typeof listener !== 'function') return;
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener);
    }

    dispatch(type, fields = {}) {
      const event = makeEvent(type, this, fields);
      const propertyHandler = this['on' + type];
      if (typeof propertyHandler === 'function') {
        try { propertyHandler.call(this, event); } catch (error) { console.error('[JSLinux TAP bridge] event handler failed', error); }
      }
      for (const listener of Array.from(this.listeners.get(type) || [])) {
        try { listener.call(this, event); } catch (error) { console.error('[JSLinux TAP bridge] event listener failed', error); }
      }
    }

    send(value) {
      if (this.readyState !== STATES.OPEN) throw new Error('JSLinux TAP WebSocket is not open');
      const packet = toBytes(value).slice();
      this.bufferedAmount += packet.byteLength;
      void this.writer.write(packet).catch((error) => this.fail(error)).finally(() => {
        this.bufferedAmount = Math.max(0, this.bufferedAmount - packet.byteLength);
      });
    }

    async pumpIncoming() {
      try {
        while (!this.closed) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          const data = new targetWindow.Uint8Array(value).buffer;
          this.dispatch('message', { data });
        }
        if (!this.closed) this.finishClose(1000, 'TAP closed');
      } catch (error) {
        if (!this.closed) this.fail(error);
      }
    }

    fail(error) {
      if (this.closed) return;
      this.dispatch('error', { error, message: error?.message || String(error) });
      this.finishClose(1011, 'TAP bridge error');
    }

    finishClose(code, reason) {
      if (this.closed) return;
      this.closed = true;
      this.readyState = STATES.CLOSED;
      sockets.delete(this);
      try { this.reader.cancel(); } catch (_) {}
      try { this.writer.close(); } catch (_) {}
      this.dispatch('close', { code, reason, wasClean: code === 1000 });
    }

    close(code = 1000, reason = '') {
      if (this.readyState >= STATES.CLOSING) return;
      this.readyState = STATES.CLOSING;
      this.closed = true;
      sockets.delete(this);
      try { this.reader.cancel(); } catch (_) {}
      try { this.writer.close(); } catch (_) {}
      this.readyState = STATES.CLOSED;
      this.dispatch('close', { code, reason, wasClean: code === 1000 });
    }
  }

  targetWindow.WebSocket = TapWebSocket;
  const marker = { adapter: TapWebSocket, originalWebSocket };
  targetWindow.__webdeskJslinuxTapBridge = marker;

  return function removeTapWebSocket() {
    for (const socket of Array.from(sockets)) socket.close(1000, 'JSLinux frame stopped');
    if (targetWindow.WebSocket === TapWebSocket) targetWindow.WebSocket = originalWebSocket;
    if (targetWindow.__webdeskJslinuxTapBridge === marker) delete targetWindow.__webdeskJslinuxTapBridge;
  };
}
