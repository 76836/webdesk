/* Tailscale's WebAssembly client runs in its own realm. Its state is deliberately
   memory-only: a linked session ends when WebDesk is reloaded or closed.
   Browser client: https://github.com/ai-ecoverse/wasm-tailscale (BSD-3-Clause). */
'use strict';
const PACKAGE = 'https://cdn.jsdelivr.net/npm/@ai-ecoverse/wasm-tailscale@1.104.1-13/dist/';
const store = new Map();
const connections = new Map();
let ipn = null;
let initPromise = null;
let nextConnection = 1;
let lastState = 'idle';
let loginUrl = null;
let routeVersion = 0;
let changingExit = false;

function snapshot() {
  let value = {};
  try {
    const raw = ipn?.status();
    if (typeof raw === 'string') value = JSON.parse(raw);
  } catch (_) {}
  const peers = Array.isArray(value.peers) ? value.peers : [];
  const selected = value.exitNode || null;
  return {
    state: value.state || lastState,
    loginUrl: lastState === 'Running' ? null : loginUrl,
    ip: value.self?.addresses?.[0] || null,
    exits: peers.filter((p) => p.exitNodeOption).map((p) => ({
      name: p.name || p.dnsName || p.id,
      address: p.addresses?.[0] || p.id,
      online: !!p.online
    })),
    selectedExit: selected?.addresses?.[0] || selected?.id || '',
    selectedExitName: selected?.name || '',
    selectedExitOnline: !!selected?.online,
    error: null
  };
}
function emit() { postMessage({ type: 'status', status: snapshot() }); }
function fail(message) { postMessage({ type: 'failure', message: String(message) }); }
function check(result) { if (result instanceof Error) throw result; return result; }
async function initialize() {
  if (ipn) return ipn;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    lastState = 'loading'; emit();
    importScripts(PACKAGE + 'wasm_exec.js');
    const response = await fetch(PACKAGE + 'main.wasm', { mode: 'cors', credentials: 'omit' });
    if (!response.ok) throw new Error('Tailscale engine download failed (HTTP ' + response.status + ')');
    const go = new Go();
    const bytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
    go.run(instance).catch((error) => fail('Tailscale engine stopped: ' + error.message));
    for (let i = 0; typeof self.newIPN !== 'function' && i < 1000; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (typeof self.newIPN !== 'function') throw new Error('Tailscale engine did not initialize');
    ipn = check(self.newIPN({
      hostname: 'webdesk-firefox', ephemeral: true, logUpload: false,
      stateStorage: { getState: (key) => store.get(key) || '', setState: (key, value) => store.set(key, value) }
    }));
    ipn.run({
      notifyState(state) { lastState = state; if (state === 'Running') loginUrl = null; emit(); },
      notifyNetMap() { emit(); },
      notifyBrowseToURL(url) {
        try { const u = new URL(url); if (u.protocol !== 'https:' || u.hostname !== 'login.tailscale.com') throw new Error('Unexpected login URL'); loginUrl = u.href; emit(); }
        catch (error) { fail(error.message); }
      },
      notifyPanicRecover(error) { fail('Tailscale: ' + error); }
    });
    emit();
    return ipn;
  })();
  try { return await initPromise; }
  catch (error) { initPromise = null; throw error; }
}
function finishConnection(id) {
  const connection = connections.get(id);
  if (!connection) return;
  connections.delete(id);
  try { connection.close(); } catch (_) {}
}
async function readConnection(id, connection) {
  try {
    while (connections.get(id) === connection) {
      const data = await connection.read();
      if (!data || !data.length) break;
      const copy = data.slice();
      postMessage({ type: 'data', connection: id, data: copy }, [copy.buffer]);
    }
  } catch (_) {
    // A closed connection is signalled to Firefox below.
  } finally {
    if (connections.get(id) === connection) {
      finishConnection(id);
      postMessage({ type: 'closed', connection: id });
    }
  }
}
async function operation(message) {
  switch (message.op) {
    case 'connect': {
      const node = await initialize();
      if (snapshot().state !== 'Running') check(node.login());
      return true;
    }
    case 'exit': {
      if (!ipn || snapshot().state !== 'Running') throw new Error('Link Tailscale first');
      if (changingExit) throw new Error('An exit-node change is already in progress');
      const address = String(message.address || '');
      if (address && !snapshot().exits.some((exit) => exit.address === address && exit.online)) {
        throw new Error('Choose an available online exit node');
      }
      changingExit = true;
      try {
        check(await ipn.setExitNode(address));
        routeVersion++;
        for (const id of connections.keys()) {
          finishConnection(id);
          postMessage({ type: 'closed', connection: id });
        }
      } finally {
        changingExit = false;
      }
      emit();
      return snapshot();
    }
    case 'dial': {
      const status = snapshot();
      if (!ipn || status.state !== 'Running' || !status.selectedExit || !status.selectedExitOnline || changingExit) {
        throw new Error('Select an online Tailscale exit node first');
      }
      const host = String(message.host || '');
      const port = Number(message.port);
      if (!host || host.length > 255 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid destination');
      const addr = (host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host) + ':' + port;
      const dialRouteVersion = routeVersion;
      const connection = check(await ipn.dial('tcp', addr));
      const afterDial = snapshot();
      if (changingExit || routeVersion !== dialRouteVersion || afterDial.state !== 'Running' ||
          !afterDial.selectedExit || !afterDial.selectedExitOnline) {
        try { connection.close(); } catch (_) {}
        throw new Error('Tailscale route changed while connecting');
      }
      const id = nextConnection++;
      connections.set(id, connection);
      // Give the main thread time to register the stream before delivering data.
      setTimeout(() => readConnection(id, connection), 0);
      return id;
    }
    case 'write': {
      const connection = connections.get(message.connection);
      if (!connection) throw new Error('Connection closed');
      const data = new Uint8Array(message.data);
      let offset = 0;
      while (offset < data.length) {
        const count = check(await connection.write(data.subarray(offset)));
        if (!Number.isInteger(count) || count <= 0 || count > data.length - offset) throw new Error('TCP write failed');
        offset += count;
      }
      return true;
    }
    case 'close': finishConnection(message.connection); return true;
    case 'disconnect':
      routeVersion++;
      for (const id of connections.keys()) finishConnection(id);
      if (ipn) check(ipn.logout());
      store.clear(); loginUrl = null; lastState = 'idle';
      emit(); return true;
    default: throw new Error('Unknown Tailscale operation');
  }
}
self.onmessage = async ({ data }) => {
  try { const result = await operation(data); postMessage({ type: 'result', id: data.id, result }); }
  catch (error) { postMessage({ type: 'result', id: data.id, error: String(error?.message || error) }); }
};
