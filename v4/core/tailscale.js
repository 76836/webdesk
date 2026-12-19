/* Browser-only Tailscale controller and Wisp adapter for Firefox WASM.
   Remembered identity is opt-in and stored by the worker in OPFS. */
(function () {
  'use strict';
  if (window.WebDeskTailscale) return;
  const workerURL = new URL('tailscale-worker.js?v=2', document.currentScript.src);
  const WISP_URL = 'wss://webdesk-tailscale.invalid/';
  const listeners = new Set();
  const pending = new Map();
  const streams = new Map();
  const wispBridgeStates = new WeakMap();
  let worker = null;
  let nextRequest = 1;
  let state = { state: 'idle', loginUrl: null, ip: null, exits: [], selectedExit: '', selectedExitOnline: false, remembered: false, error: null };
  function status() { return { ...state, exits: state.exits.map((e) => ({ ...e })) }; }
  function emit() { for (const fn of listeners) { try { fn(status()); } catch (error) { console.error('[WebDesk Tailscale] listener failed', error); } } }
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  function ensureWorker() {
    if (worker) return worker;
    const currentWorker = new Worker(workerURL);
    worker = currentWorker;
    currentWorker.onmessage = ({ data }) => {
      if (worker !== currentWorker) return;
      if (data.type === 'status') { state = { ...state, ...data.status }; emit(); return; }
      if (data.type === 'failure') { state = { ...state, error: data.message }; emit(); return; }
      if (data.type === 'result') {
        const request = pending.get(data.id);
        if (!request) return;
        pending.delete(data.id);
        data.error ? request.reject(new Error(data.error)) : request.resolve(data.result);
        return;
      }
      const stream = streams.get(data.connection);
      if (!stream) return;
      if (data.type === 'data') stream.onData(data.data);
      if (data.type === 'closed') { streams.delete(data.connection); stream.onClose(); }
    };
    currentWorker.onerror = (event) => {
      if (worker !== currentWorker) return;
      const message = 'Tailscale worker failed: ' + (event.message || 'unknown error');
      currentWorker.terminate();
      worker = null;
      for (const p of pending.values()) p.reject(new Error(message));
      pending.clear();
      for (const stream of streams.values()) stream.onClose();
      streams.clear();
      state = { ...state, state: 'error', loginUrl: null, selectedExit: '', selectedExitOnline: false, error: message }; emit();
    };
    return currentWorker;
  }
  function call(op, args = {}) {
    const target = ensureWorker();
    const id = nextRequest++;
    return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); target.postMessage({ id, op, ...args }); });
  }
  function closeWorker(reason = 'Tailscale stopped') {
    if (!worker) return;
    const stoppedWorker = worker;
    stoppedWorker.terminate();
    if (worker === stoppedWorker) worker = null;
    for (const request of pending.values()) request.reject(new Error(reason));
    pending.clear();
    for (const stream of streams.values()) stream.onClose();
    streams.clear();
  }
  async function requestPersistentStorage() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        return await navigator.storage.persist();
      }
    } catch (_) {}
    return false;
  }
  async function connect(options = {}) {
    const remember = options === true || options?.remember === true;
    const persistenceRequest = remember ? requestPersistentStorage() : Promise.resolve(false);
    state = { ...state, state: 'loading', error: null }; emit();
    try {
      const storageProtected = await persistenceRequest;
      const result = await call('connect', { remember });
      state = { ...state, remembered: remember || state.remembered, storageProtected };
      emit();
      return result;
    }
    catch (error) { state = { ...state, state: 'error', error: error.message }; emit(); throw error; }
  }
  async function restore() {
    state = { ...state, state: 'loading', error: null }; emit();
    try {
      const result = await call('restore');
      if (!result) {
        closeWorker('No saved Tailscale login');
        state = { state: 'idle', loginUrl: null, ip: null, exits: [], selectedExit: '', selectedExitOnline: false, remembered: false, error: null };
        emit();
        return false;
      }
      state = { ...state, ...result, remembered: true, error: null };
      emit();
      return true;
    } catch (error) {
      state = { ...state, state: 'error', remembered: true, error: error.message };
      emit();
      throw error;
    }
  }
  async function setExitNode(address) {
    try { const result = await call('exit', { address }); state = { ...state, ...result, error: null }; emit(); return status(); }
    catch (error) { state = { ...state, error: error.message }; emit(); throw error; }
  }
  async function pause() {
    let pauseError = null;
    if (worker) {
      try { await call('pause'); } catch (error) { pauseError = error; }
      finally { closeWorker('Tailscale paused'); }
    }
    state = { state: 'paused', loginUrl: null, ip: null, exits: [], selectedExit: '', selectedExitOnline: false, remembered: true, error: pauseError?.message || null };
    emit();
    if (pauseError) throw pauseError;
  }
  async function forgetLogin() {
    let forgetError = null;
    if (worker || state.remembered) {
      try { await call('forget'); } catch (error) { forgetError = error; }
      finally { closeWorker('Tailscale login forgotten'); }
    }
    state = { state: 'idle', loginUrl: null, ip: null, exits: [], selectedExit: '', selectedExitOnline: false, remembered: Boolean(forgetError), error: forgetError?.message || null };
    emit();
    if (forgetError) throw forgetError;
  }
  function packet(type, id, payload) {
    const out = new Uint8Array(5 + (payload?.length || 0));
    const view = new DataView(out.buffer); view.setUint8(0, type); view.setUint32(1, id, true);
    if (payload) out.set(payload, 5);
    return out.buffer;
  }
  function isLoopback(host) {
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase().replace(/\.$/, ''));
  }
  class TailscaleWispSocket extends EventTarget {
    constructor(url) {
      super(); this.url = String(url); this.readyState = 0; this.binaryType = 'arraybuffer';
      this.bufferedAmount = 0; this.protocol = ''; this.extensions = ''; this._streams = new Map();
      queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event('open')); } });
    }
    _message(type, id, payload) {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: packet(type, id, payload) }));
    }
    _closeStream(id, notify = true, expected = null) {
      const stream = this._streams.get(id);
      if (!stream || (expected && stream !== expected)) return;
      this._streams.delete(id); stream.closed = true;
      if (stream.connection) { streams.delete(stream.connection); call('close', { connection: stream.connection }).catch(() => {}); }
      if (notify) this._message(4, id, new Uint8Array([2]));
    }
    send(data) {
      if (this.readyState !== 1) throw new DOMException('WebSocket is not open', 'InvalidStateError');
      if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) throw new TypeError('Wisp requires binary frames');
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (bytes.length < 5) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const type = view.getUint8(0), id = view.getUint32(1, true), payload = bytes.slice(5);
      if (type === 1) {
        if (this._streams.has(id)) this._closeStream(id, false);
        if (payload.length < 4 || payload[0] !== 1) { this._message(4, id, new Uint8Array([0x41])); return; }
        const port = payload[1] | (payload[2] << 8), host = new TextDecoder().decode(payload.subarray(3));
        if (isLoopback(host)) {
          // Localhost on the exit node is not this device; fail closed instead.
          this._message(4, id, new Uint8Array([2])); return;
        }
        const stream = { closed: false, connection: null, chain: Promise.resolve(), queued: 0 };
        this._streams.set(id, stream);
        stream.chain = call('dial', { host, port }).then((connection) => {
          if (stream.closed || this.readyState !== 1) { call('close', { connection }).catch(() => {}); return; }
          stream.connection = connection;
          streams.set(connection, {
            onData: (chunk) => this._message(2, id, chunk),
            onClose: () => { if (this._streams.get(id) === stream) { this._streams.delete(id); stream.closed = true; this._message(4, id, new Uint8Array([2])); } }
          });
        }).catch(() => this._closeStream(id, true, stream));
      } else if (type === 2) {
        const stream = this._streams.get(id);
        if (!stream || stream.closed) return;
        stream.queued += payload.length;
        if (stream.queued > 8 * 1024 * 1024) { this._closeStream(id); return; }
        stream.chain = stream.chain.then(async () => {
          if (!stream.closed && stream.connection) await call('write', { connection: stream.connection, data: payload });
          stream.queued -= payload.length;
        }).catch(() => this._closeStream(id, true, stream));
      } else if (type === 4) this._closeStream(id, false);
    }
    close() {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      for (const id of this._streams.keys()) this._closeStream(id, false);
      this.readyState = 3; this.dispatchEvent(new CloseEvent('close', { code: 1000, wasClean: true }));
    }
  }
  // The Firefox engine uses addEventListener, but implement property handlers too.
  for (const type of ['open', 'message', 'close', 'error']) {
    Object.defineProperty(TailscaleWispSocket.prototype, 'on' + type, {
      get() { return this['_on' + type] || null; },
      set(handler) { const old = this['_on' + type]; if (old) this.removeEventListener(type, old); this['_on' + type] = typeof handler === 'function' ? handler : null; if (this['_on' + type]) this.addEventListener(type, this['_on' + type]); }
    });
  }
  function installWisp(targetWindow = window) {
    if (!targetWindow || typeof targetWindow.WebSocket !== 'function') {
      throw new Error('A WebSocket-enabled app window is required to install Tailscale Wisp.');
    }
    const existing = wispBridgeStates.get(targetWindow);
    if (existing) return existing.bridge;
    if (targetWindow.WebSocket.__webdeskTailscaleBridge) return targetWindow.WebSocket;
    const nativeWebSocket = targetWindow.WebSocket;
    const bridgeState = { nativeWebSocket, bridge: null, sockets: new Set() };
    function WebSocketBridge(url, protocols) {
      if (String(url) === WISP_URL) {
        const socket = new TailscaleWispSocket(url);
        bridgeState.sockets.add(socket);
        socket.addEventListener('close', () => bridgeState.sockets.delete(socket), { once: true });
        return socket;
      }
      return protocols === undefined ? new nativeWebSocket(url) : new nativeWebSocket(url, protocols);
    }
    WebSocketBridge.prototype = nativeWebSocket.prototype;
    for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) WebSocketBridge[key] = nativeWebSocket[key];
    Object.defineProperty(WebSocketBridge, '__webdeskTailscaleBridge', { value: true });
    bridgeState.bridge = WebSocketBridge;
    wispBridgeStates.set(targetWindow, bridgeState);
    targetWindow.WebSocket = WebSocketBridge;
    return WebSocketBridge;
  }
  function releaseWisp(targetWindow = window) {
    const bridgeState = targetWindow && wispBridgeStates.get(targetWindow);
    if (!bridgeState) return false;
    for (const socket of Array.from(bridgeState.sockets)) {
      try { socket.close(); } catch (_) {}
    }
    bridgeState.sockets.clear();
    if (targetWindow.WebSocket === bridgeState.bridge) targetWindow.WebSocket = bridgeState.nativeWebSocket;
    wispBridgeStates.delete(targetWindow);
    return true;
  }
  window.WebDeskTailscale = { status, onChange, connect, restore, setExitNode, pause, forgetLogin, disconnect: forgetLogin, installWisp, releaseWisp, wispUrl: WISP_URL };
  // The only route to saved credentials is the user's earlier “Link & remember” choice.
  queueMicrotask(() => restore().catch(() => {}));
})();
