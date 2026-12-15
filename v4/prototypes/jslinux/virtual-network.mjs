import { createBrowserFilesStorage, listenFilesApi, startListener } from './files-api.mjs';
import { listenNinePFiles } from './ninep-filesystem.mjs';
import { openTailscaleTcpStream } from './wisp-tcp.mjs';
import { installTapWebSocket, JSLINUX_NET_URL } from './tap-websocket.mjs';

export const NETWORK = Object.freeze({
  gateway: '10.24.0.1',
  subnet: '10.24.0.0/24',
  leaseStart: '10.24.0.20',
  leaseEnd: '10.24.0.80',
  proxyPort: 3128,
  filesPort: 8081,
  filesystemPort: 564,
  jslinuxNetUrl: JSLINUX_NET_URL
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(value);
}

function join(parts, length) {
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}

function findHeaderEnd(value) {
  for (let i = 0; i + 3 < value.length; i++) {
    if (value[i] === 13 && value[i + 1] === 10 && value[i + 2] === 13 && value[i + 3] === 10) return i;
  }
  return -1;
}

async function readProxyHeader(iterator, limit = 32 * 1024) {
  const chunks = [];
  let size = 0;
  let combined = new Uint8Array(0);
  let end = -1;
  while (end < 0) {
    const next = await iterator.next();
    if (next.done) throw new Error('guest closed before sending an HTTP proxy request');
    const chunk = bytes(next.value).slice();
    chunks.push(chunk);
    size += chunk.length;
    if (size > limit) throw new Error('proxy request headers exceed 32 KiB');
    combined = join(chunks, size);
    end = findHeaderEnd(combined);
  }
  return { text: decoder.decode(combined.subarray(0, end)), remainder: combined.slice(end + 4) };
}

function parseAuthority(authority, defaultPort) {
  let host = '';
  let port = defaultPort;
  const value = String(authority || '').trim();
  if (!value || /[\s\r\n/@\\]/.test(value)) throw new Error('invalid proxy target');
  if (value.startsWith('[')) {
    const closing = value.indexOf(']');
    if (closing < 0) throw new Error('invalid IPv6 proxy target');
    host = value.slice(1, closing);
    const suffix = value.slice(closing + 1);
    if (suffix) {
      if (!suffix.startsWith(':')) throw new Error('invalid proxy target');
      port = Number(suffix.slice(1));
    }
  } else {
    const colon = value.lastIndexOf(':');
    if (colon > 0 && value.indexOf(':') === colon) {
      host = value.slice(0, colon);
      port = Number(value.slice(colon + 1));
    } else host = value;
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid proxy host or port');
  return { host, port };
}

export function parseProxyRequest(headerText) {
  const lines = headerText.split('\r\n');
  const [method, target, version] = (lines.shift() || '').split(' ');
  if (!method || !target || !version?.startsWith('HTTP/1.')) throw new Error('malformed HTTP proxy request');
  if (method.toUpperCase() === 'CONNECT') {
    const { host, port } = parseAuthority(target, 443);
    return { type: 'connect', host, port };
  }
  let url;
  try { url = new URL(target); } catch (_) { throw new Error('only absolute HTTP URLs and CONNECT are supported'); }
  if (url.protocol !== 'http:') throw new Error('only HTTP and HTTPS (CONNECT) proxy requests are supported');
  const { host, port } = parseAuthority(url.host, 80);
  const path = (url.pathname || '/') + url.search;
  const forwarded = [`${method} ${path} ${version}`];
  let hasHost = false;
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const name = line.slice(0, colon).trim();
    if (/^(proxy-connection|proxy-authorization|connection)$/i.test(name)) continue;
    if (name.toLowerCase() === 'host') hasHost = true;
    forwarded.push(line);
  }
  if (!hasHost) forwarded.push(`Host: ${url.host}`);
  forwarded.push('Connection: close', '', '');
  return { type: 'http', host, port, forwardedHeader: encoder.encode(forwarded.join('\r\n')) };
}

async function writeBytes(writer, value) {
  if (value?.length) await writer.write(value);
}

async function startHttpProxy(stack, controller) {
  const activeTunnels = new Set();
  const listener = await startListener(stack, NETWORK.proxyPort, async (connection) => {
    let tunnel;
    let clientWriter;
    let remoteWriter;
    let phase = 'request';
    const iterator = connection[Symbol.asyncIterator]();
    try {
      const { text, remainder } = await readProxyHeader(iterator);
      const request = parseProxyRequest(text);
      phase = 'dial';
      tunnel = openTailscaleTcpStream(controller, request.host, request.port);
      activeTunnels.add(tunnel);
      await tunnel.ready;
      const readySocket = tunnel;
      clientWriter = connection.writable.getWriter();
      remoteWriter = readySocket.writable.getWriter();
      if (request.type === 'connect') {
        await writeBytes(clientWriter, encoder.encode('HTTP/1.1 200 Connection Established\r\nProxy-Agent: WebDesk-JSLinux-Prototype\r\n\r\n'));
      } else {
        await writeBytes(remoteWriter, request.forwardedHeader);
      }
      await writeBytes(remoteWriter, remainder);

      let stopping = false;
      const guestToRemote = (async () => {
        while (!stopping) {
          const next = await iterator.next();
          if (next.done) break;
          await writeBytes(remoteWriter, bytes(next.value));
        }
        try { await remoteWriter.close(); } catch (_) {}
      })();
      const remoteToGuest = (async () => {
        for await (const chunk of readySocket.readable) await writeBytes(clientWriter, bytes(chunk));
        try { await clientWriter.close(); } catch (_) {}
      })();
      await Promise.race([guestToRemote, remoteToGuest]);
      stopping = true;
      readySocket.close();
      try { connection.close?.(); } catch (_) {}
      await Promise.allSettled([guestToRemote, remoteToGuest]);
    } catch (error) {
      let status = '400 Bad Request';
      if (phase === 'dial') status = /Tailscale|exit node|route|selected/i.test(error?.message || '') ? '503 Service Unavailable' : '502 Bad Gateway';
      if (!clientWriter) {
        try { clientWriter = connection.writable.getWriter(); } catch (_) {}
      }
      if (clientWriter) {
        try {
          const body = encoder.encode(String(error?.message || error));
          await clientWriter.write(encoder.encode(`HTTP/1.1 ${status}\r\nContent-Type: text/plain;charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`));
          await clientWriter.write(body);
          await clientWriter.close();
        } catch (_) {}
      }
      try { tunnel?.close?.(); } catch (_) {}
      try { connection.close?.(); } catch (_) {}
    } finally {
      if (tunnel) activeTunnels.delete(tunnel);
      try { tunnel?.close?.(); } catch (_) {}
      try { remoteWriter?.releaseLock(); } catch (_) {}
      try { clientWriter?.releaseLock(); } catch (_) {}
    }
  });
  return {
    port: NETWORK.proxyPort,
    task: listener.task,
    async close() {
      for (const tunnel of Array.from(activeTunnels)) { try { tunnel.close?.(); } catch (_) {} }
      activeTunnels.clear();
      await listener.close();
    }
  };
}

async function loadCreateStack(options) {
  if (options.createStack) return options.createStack;
  const module = await import('https://esm.sh/tcpip@0.4.1?bundle');
  if (typeof module.createStack !== 'function') throw new Error('tcpip.js bundle did not export createStack');
  return module.createStack;
}

async function loadCreateDhcp(options) {
  if (options.createDhcp) return options.createDhcp;
  const module = await import('https://esm.sh/@tcpip/dhcp@0.3.0?bundle');
  if (typeof module.createDhcp !== 'function') throw new Error('@tcpip/dhcp bundle did not export createDhcp');
  return module.createDhcp;
}

export async function startVirtualNetwork(vmWindow, controller, options = {}) {
  if (!vmWindow || typeof vmWindow.installWebDeskTap !== 'function' || typeof vmWindow.loadJslinuxRuntime !== 'function') {
    throw new Error('JSLinux frame bridge is not ready');
  }
  if (typeof controller?.status !== 'function' || typeof controller?.installWisp !== 'function') {
    throw new Error('WebDesk Tailscale controller is unavailable');
  }

  let stack;
  let tap;
  let dhcp;
  let leaseServer;
  let stopTapBridge;
  let filesApi;
  let ninepFiles;
  let proxy;
  let closed = false;
  let vmStarted = false;

  const closeResources = async () => {
    if (closed) return;
    closed = true;
    try { await proxy?.close(); } catch (_) {}
    try { await ninepFiles?.close(); } catch (_) {}
    try { await filesApi?.close(); } catch (_) {}
    try { await leaseServer?.close?.(); } catch (_) {}
    try { stopTapBridge?.(); } catch (_) {}
    try { await stack?.close?.(); } catch (_) {}
    try { controller.releaseWisp?.(globalThis); } catch (_) {}
  };

  try {
    const createStack = await loadCreateStack(options);
    const createDhcp = await loadCreateDhcp(options);
    stack = await createStack();
    tap = await stack.interfaces.createTap({
      mac: '02:00:00:24:00:01',
      ip: `${NETWORK.gateway}/24`
    });
    dhcp = await createDhcp(stack.udp);
    leaseServer = await dhcp.serve({
      leaseRange: { start: NETWORK.leaseStart, end: NETWORK.leaseEnd },
      serverIdentifier: NETWORK.gateway,
      netmask: '255.255.255.0',
      router: NETWORK.gateway
    });
    stopTapBridge = vmWindow.installWebDeskTap(tap, NETWORK.jslinuxNetUrl);
    const storage = options.storage || createBrowserFilesStorage();
    filesApi = await listenFilesApi(stack, storage);
    ninepFiles = await listenNinePFiles(stack, storage, 'indexeddb', NETWORK.filesystemPort);
    proxy = await startHttpProxy(stack, controller);

    return {
      gateway: NETWORK.gateway,
      subnet: NETWORK.subnet,
      proxyPort: NETWORK.proxyPort,
      filesPort: NETWORK.filesPort,
      filesystemPort: NETWORK.filesystemPort,
      tap,
      stack,
      async startVm() {
        if (closed) throw new Error('virtual network is closed');
        if (vmStarted) return false;
        try {
          await vmWindow.loadJslinuxRuntime();
          vmStarted = true;
          return true;
        } catch (error) {
          vmStarted = false;
          throw error;
        }
      },
      async close() { await closeResources(); }
    };
  } catch (error) {
    await closeResources();
    throw error;
  }
}
