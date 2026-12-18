const DB = 'local-site-host', STORE = 'files';
const BASE = new URL(self.registration.scope).pathname;
const BASE_SLASH = BASE.endsWith('/') ? BASE : BASE + '/';
const RUN_PREFIX = BASE_SLASH + 'run';
const RUN_DIR = RUN_PREFIX + '/';

const MIME = {
  html:'text/html;charset=utf-8',htm:'text/html;charset=utf-8',css:'text/css;charset=utf-8',
  js:'text/javascript;charset=utf-8',mjs:'text/javascript;charset=utf-8',cjs:'text/javascript;charset=utf-8',
  json:'application/json;charset=utf-8',webmanifest:'application/manifest+json;charset=utf-8',
  svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',
  webp:'image/webp',avif:'image/avif',ico:'image/x-icon',woff:'font/woff',woff2:'font/woff2',
  ttf:'font/ttf',otf:'font/otf',wasm:'application/wasm',txt:'text/plain;charset=utf-8',
  xml:'application/xml;charset=utf-8',csv:'text/csv;charset=utf-8',pdf:'application/pdf',
  mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',mp4:'video/mp4',webm:'video/webm',map:'application/json'
};
const mimeOf = p => MIME[(p.split(/[?#]/)[0].split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
const norm = p => p.replace(/\\/g, '/').replace(/^(\/|\.\/*)+/, '').replace(/\/{2,}/g, '/');

const openDB = () => new Promise((res, rej) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'path' }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const txReq = (db, fn) => new Promise((res, rej) => {
  const r = fn(db.transaction(STORE, 'readonly').objectStore(STORE));
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

async function findFile(db, raw) {
  const p = norm(raw);
  if (!p || p.endsWith('/')) {
    if (p) {
      const hit = (await txReq(db, s => s.get(p + 'index.html'))) || (await txReq(db, s => s.get(p + 'index.htm')));
      if (hit) return hit;
    }
    const keys = (await txReq(db, s => s.getAllKeys())).map(String);
    const entry =
      keys.find(k => k.toLowerCase() === 'index.html') ||
      keys.find(k => k.toLowerCase() === 'index.htm') ||
      keys.filter(k => /\.html?$/i.test(k)).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0] ||
      keys[0];
    return entry ? txReq(db, s => s.get(entry)) : null;
  }
  return (
    (await txReq(db, s => s.get(p))) ||
    (await txReq(db, s => s.get(p + '/index.html'))) ||
    (await txReq(db, s => s.get(p + '.html'))) ||
    null
  );
}

const respond = rec => new Response(rec.buffer || rec.blob || '', {
  status: 200,
  headers: { 'Content-Type': rec.type || mimeOf(rec.path), 'Cache-Control': 'no-store' }
});

const notFound = p => new Response(
  `<!doctype html><meta charset=utf-8><title>404</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#fff;font-family:system-ui,sans-serif"><div style="text-align:center"><h1 style="margin:0 0 8px">404</h1><p style="color:#94a3b8;margin:0 0 16px">${p.replace(/</g,'&lt;')}</p><a href="${BASE_SLASH}" style="color:#a855f7">Back</a></div>`,
  { status: 404, headers: { 'Content-Type': 'text/html;charset=utf-8' } }
);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('message', e => { if (e.data === 'claim') e.waitUntil(self.clients.claim()); });

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' && req.method !== 'HEAD') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname === RUN_PREFIX) {
    e.respondWith(Promise.resolve(Response.redirect(url.origin + RUN_DIR + url.search + url.hash, 302)));
    return;
  }

  if (url.pathname.startsWith(RUN_DIR)) {
    const raw = decodeURIComponent(url.pathname.slice(RUN_DIR.length));
    e.respondWith((async () => {
      try {
        const rec = await findFile(await openDB(), raw);
        return rec ? respond(rec) : notFound(raw || 'index.html');
      } catch (err) {
        return new Response(String(err), { status: 500 });
      }
    })());
    return;
  }

  // Fallback for relative-to-base or root-relative assets requested from inside /run/
  if (
    req.referrer &&
    req.referrer.startsWith(url.origin + RUN_DIR) &&
    url.pathname !== BASE_SLASH &&
    url.pathname !== BASE_SLASH + 'index.html' &&
    url.pathname !== BASE_SLASH + 'sw.js'
  ) {
    const rel = url.pathname.startsWith(BASE_SLASH)
      ? url.pathname.slice(BASE_SLASH.length)
      : url.pathname.slice(1);
    e.respondWith((async () => {
      try {
        const rec = await findFile(await openDB(), decodeURIComponent(rel));
        if (rec) return respond(rec);
      } catch (_) {}
      return fetch(req);
    })());
  }
});
