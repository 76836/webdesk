const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const HEADER_BYTES = 5;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;

function isArrayBuffer(value) {
  // A controller in WebDesk's parent window creates foreign-realm buffers,
  // which fail `instanceof ArrayBuffer` inside the terminal iframe.
  try { arrayBufferByteLength.call(value); return true; }
  catch (_) { return false; }
}

function asBytes(value) {
  if (isArrayBuffer(value)) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('Wisp TCP data must be an ArrayBuffer or an ArrayBuffer view');
}

function packet(type, streamId, payload = new Uint8Array(0)) {
  const bytes = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, type);
  view.setUint32(1, streamId, true);
  bytes.set(payload, HEADER_BYTES);
  return bytes;
}

function validateHostPort(host, port) {
  if (typeof host !== 'string' || host.length === 0 || host.trim() !== host) {
    throw new TypeError('host must be a non-empty string without surrounding whitespace');
  }
  if (/\s|[\u0000-\u001f\u007f]/u.test(host)) {
    throw new TypeError('host must not contain whitespace or control characters');
  }
  const encodedHost = new TextEncoder().encode(host);
  if (encodedHost.byteLength > 65532) throw new RangeError('host is too long for a Wisp OPEN frame');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('port must be an integer from 1 through 65535');
  }
  return encodedHost;
}

function addSocketListener(socket, type, listener) {
  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener(type, listener);
  } else {
    const key = `on${type}`;
    const previous = socket[key];
    socket[key] = (event) => {
      if (typeof previous === 'function') previous.call(socket, event);
      listener.call(socket, event);
    };
  }
}

/**
 * Open one TCP stream through the WebDesk Tailscale Wisp bridge.
 * This is a TCP-stream adapter only; it does not provide guest Ethernet,
 * routing, or NAT.
 */
export function openTailscaleTcpStream(controller, host, port, WebSocketCtor = globalThis.WebSocket) {
  if (!controller || typeof controller.status !== 'function') {
    throw new TypeError('A Tailscale controller with status() is required');
  }
  const status = controller.status();
  if (status?.state !== 'Running' || !status.selectedExit || status.selectedExitOnline !== true) {
    throw new Error('Tailscale must be Running with an online exit node selected');
  }
  const encodedHost = validateHostPort(host, port);

  // If omitted, use the constructor installed by installWisp, not the native
  // constructor captured by the default parameter before installation.
  const constructorWasProvided = arguments.length >= 4 && WebSocketCtor !== undefined;
  if (globalThis.WebSocket?.__webdeskTailscaleBridge !== true) {
    if (typeof controller.installWisp !== 'function') {
      throw new Error('The Tailscale Wisp bridge is not installed');
    }
    controller.installWisp(globalThis);
  }
  const Socket = constructorWasProvided ? WebSocketCtor : globalThis.WebSocket;
  if (typeof Socket !== 'function') throw new Error('A WebSocket constructor is unavailable');
  if (typeof controller.wispUrl !== 'string' || !controller.wispUrl) {
    throw new Error('The Tailscale controller has no Wisp URL');
  }

  const socket = new Socket(controller.wispUrl);
  try { socket.binaryType = 'arraybuffer'; } catch (_) { /* Some compatible sockets expose a read-only binaryType. */ }

  // Wisp stream IDs are scoped to a WebSocket. A fixed nonzero ID is enough
  // because this adapter deliberately creates one socket for each TCP stream.
  const streamId = 1;
  let readableController;
  let terminal = false;
  let localClose = false;
  let readyResolve;
  let readyReject;
  let readySettled = false;
  let queuedWriteBytes = 0;
  let capacityWaiters = [];

  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A stream may be closed before it is ever written to; suppress an otherwise
  // unobserved rejection while preserving rejection for future awaiters.
  ready.catch(() => {});

  function settleReady(error) {
    if (readySettled) return;
    readySettled = true;
    if (error) readyReject(error);
    else readyResolve();
  }

  function wakeWaiters() {
    const pending = capacityWaiters;
    capacityWaiters = [];
    for (const resolve of pending) resolve();
  }

  function closeSocket() {
    try {
      if (socket.readyState === 0 || socket.readyState === 1) socket.close();
    } catch (_) { /* Socket closure is best effort after the stream is terminal. */ }
  }

  function stop(error = null, sendClose = false) {
    if (terminal) return;
    terminal = true;
    wakeWaiters();
    if (sendClose && socket.readyState === 1) {
      try { socket.send(packet(4, streamId, new Uint8Array([2]))); } catch (_) { /* Continue closing. */ }
    }
    if (error) {
      settleReady(error);
      try { readableController?.error(error); } catch (_) { /* Already closed/cancelled. */ }
    } else {
      settleReady(new Error('TCP stream closed before the Wisp socket opened'));
      try { readableController?.close(); } catch (_) { /* Already closed/cancelled. */ }
    }
    closeSocket();
  }

  async function waitForCapacity(frameLength) {
    if (frameLength > MAX_BUFFERED_BYTES) throw new RangeError('Wisp frame exceeds the 8 MiB stream limit');
    for (;;) {
      if (terminal || socket.readyState !== 1) throw new Error('Wisp TCP socket is not open');
      const buffered = Number.isFinite(socket.bufferedAmount) ? socket.bufferedAmount : 0;
      if (buffered + frameLength <= MAX_BUFFERED_BYTES) return;
      await new Promise((resolve) => {
        let settled = false;
        let timer;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const index = capacityWaiters.indexOf(finish);
          if (index !== -1) capacityWaiters.splice(index, 1);
          resolve();
        };
        capacityWaiters.push(finish);
        timer = setTimeout(finish, 10);
      });
    }
  }

  function handleMessage(event) {
    if (terminal) return;
    let bytes;
    try {
      try { bytes = asBytes(event?.data); }
      catch (_) { throw new TypeError('Wisp bridge delivered a non-binary frame'); }
      if (bytes.byteLength < HEADER_BYTES) throw new Error('Malformed Wisp frame: header is incomplete');
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const type = view.getUint8(0);
      const id = view.getUint32(1, true);
      if (id !== streamId) throw new Error('Malformed Wisp frame: unexpected stream ID');
      const payload = bytes.subarray(HEADER_BYTES);

      if (type === 2) {
        if (payload.byteLength === 0) return;
        const pendingReadableBytes = MAX_BUFFERED_BYTES - (readableController?.desiredSize ?? MAX_BUFFERED_BYTES);
        if (pendingReadableBytes + payload.byteLength > MAX_BUFFERED_BYTES) {
          throw new RangeError('Incoming Wisp data exceeded the 8 MiB stream limit');
        }
        // Copy so the consumer owns a stable chunk independent of the socket event buffer.
        readableController.enqueue(payload.slice());
        return;
      }
      if (type === 4) {
        if (payload.byteLength !== 1) throw new Error('Malformed Wisp CLOSE frame');
        if (payload[0] === 2) stop(null, false);
        else stop(new Error(`Wisp TCP stream closed with code ${payload[0]}`), false);
        return;
      }
      throw new Error(`Malformed Wisp frame: unexpected packet type ${type}`);
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)), false);
    }
  }

  addSocketListener(socket, 'open', () => {
    if (terminal) return;
    try {
      const payload = new Uint8Array(3 + encodedHost.byteLength);
      payload[0] = 1;
      payload[1] = port & 0xff;
      payload[2] = (port >>> 8) & 0xff;
      payload.set(encodedHost, 3);
      socket.send(packet(1, streamId, payload));
      settleReady();
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)), false);
    }
  });
  addSocketListener(socket, 'message', handleMessage);
  addSocketListener(socket, 'error', (event) => {
    const message = event?.message || 'Wisp WebSocket error';
    stop(new Error(message), false);
  });
  addSocketListener(socket, 'close', () => {
    if (!terminal) stop(null, false);
  });

  const readable = new ReadableStream({
    start(controller) { readableController = controller; },
    cancel() { stop(null, true); }
  }, {
    highWaterMark: MAX_BUFFERED_BYTES,
    size(chunk) { return chunk.byteLength; }
  });

  const writable = new WritableStream({
    async write(value) {
      const input = asBytes(value);
      const frame = packet(2, streamId, input);
      try {
        await ready;
        await waitForCapacity(frame.byteLength);
        socket.send(frame);
      } finally {
        queuedWriteBytes -= frame.byteLength;
        wakeWaiters();
      }
    },
    close() { stop(null, true); },
    abort() { stop(null, true); }
  }, {
    highWaterMark: MAX_BUFFERED_BYTES,
    size(value) {
      const length = asBytes(value).byteLength + HEADER_BYTES;
      const buffered = Number.isFinite(socket.bufferedAmount) ? socket.bufferedAmount : 0;
      if (length > MAX_BUFFERED_BYTES || queuedWriteBytes + buffered + length > MAX_BUFFERED_BYTES) {
        throw new RangeError('Queued Wisp data exceeded the 8 MiB stream limit');
      }
      queuedWriteBytes += length;
      return length;
    }
  });

  function close() {
    if (terminal) return;
    stop(null, true);
  }

  return { readable, writable, close, ready };
}
