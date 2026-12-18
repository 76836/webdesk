const DB = 'local-site-host', DB_VER = 2, STORE = 'files', META = 'meta';
const SHELL_CACHE = 'webdeskos-shell-v1';
const BASE = new URL(self.registration.scope).pathname;
const BASE_SLASH = BASE.endsWith('/') ? BASE : BASE + '/';
const RUN_PREFIX = BASE_SLASH + 'run';
const RUN_DIR = RUN_PREFIX + '/';
const SHELL_FILES = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const SHELL_PATHS = new Set([BASE_SLASH, BASE_SLASH + 'index.html', BASE_SLASH + 'manifest.webmanifest', BASE_SLASH + 'icon-192.png', BASE_SLASH + 'icon-512.png']);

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
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*'
};

const mimeOf = p => MIME[(p.split(/[?#]/)[0].split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
const norm = p => p.replace(/\\/g, '/').replace(/^(\/|\.\/*)+/, '').replace(/\/{2,}/g, '/');

const openDB = () => new Promise((res, rej) => {
  const r = indexedDB.open(DB, DB_VER);
  r.onupgradeneeded = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'path' });
    if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const txReq = (db, store, fn) => new Promise((res, rej) => {
  const r = fn(db.transaction(store, 'readonly').objectStore(store));
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

async function getCorsEnabled(db) {
  try {
    if (!db.objectStoreNames.contains(META)) return true;
    const rec = await txReq(db, META, s => s.get('corsHeaders'));
    return rec ? rec.value !== false : true;
  } catch (_) { return true; }
}

async function findFile(db, raw) {
  const p = norm(raw);
  if (!p || p.endsWith('/')) {
    if (p) {
      const hit = (await txReq(db, STORE, s => s.get(p + 'index.html'))) || (await txReq(db, STORE, s => s.get(p + 'index.htm')));
      if (hit) return hit;
    }
    const keys = (await txReq(db, STORE, s => s.getAllKeys())).map(String);
    const entry =
      keys.find(k => k.toLowerCase() === 'index.html') ||
      keys.find(k => k.toLowerCase() === 'index.htm') ||
      keys.filter(k => /\.html?$/i.test(k)).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0] ||
      keys[0];
    return entry ? txReq(db, STORE, s => s.get(entry)) : null;
  }
  return (
    (await txReq(db, STORE, s => s.get(p))) ||
    (await txReq(db, STORE, s => s.get(p + '/index.html'))) ||
    (await txReq(db, STORE, s => s.get(p + '.html'))) ||
    null
  );
}

const makeHeaders = (base, cors) => cors ? { ...base, ...CORS_HEADERS } : base;

const respond = (rec, cors) => new Response(rec.buffer || rec.blob || '', {
  status: 200,
  headers: makeHeaders({ 'Content-Type': rec.type || mimeOf(rec.path), 'Cache-Control': 'no-store' }, cors)
});

const notFound = (p, cors) => new Response(
  `<!doctype html><meta charset=utf-8><title>404</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#fff;font-family:system-ui,sans-serif"><div style="text-align:center"><h1 style="margin:0 0 8px">404</h1><p style="color:#94a3b8;margin:0 0 16px">${p.replace(/</g,'&lt;')}</p><a href="${BASE_SLASH}" style="color:#a855f7">Back</a></div>`,
  { status: 404, headers: makeHeaders({ 'Content-Type': 'text/html;charset=utf-8' }, cors) }
);

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(SHELL_CACHE).then(c => c.addAll(SHELL_FILES)).catch(() => {}).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== SHELL_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', e => {
  if (e.data === 'claim') e.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Handle CORS preflight inside <BASE>run/*
  if (req.method === 'OPTIONS' && (url.pathname === RUN_PREFIX || url.pathname.startsWith(RUN_DIR))) {
    e.respondWith((async () => {
      const cors = await getCorsEnabled(await openDB());
      return cors ? new Response(null, { status: 204, headers: CORS_HEADERS }) : new Response(null, { status: 204 });
    })());
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return;

  if (url.pathname === RUN_PREFIX) {
    e.respondWith(Promise.resolve(Response.redirect(url.origin + RUN_DIR + url.search + url.hash, 302)));
    return;
  }

  if (url.pathname.startsWith(RUN_DIR)) {
    const raw = decodeURIComponent(url.pathname.slice(RUN_DIR.length));
    e.respondWith((async () => {
      try {
        const db = await openDB();
        const cors = await getCorsEnabled(db);
        const rec = await findFile(db, raw);
        return rec ? respond(rec, cors) : notFound(raw || 'index.html', cors);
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
    !SHELL_PATHS.has(url.pathname) &&
    url.pathname !== BASE_SLASH + 'sw.js'
  ) {
    const rel = url.pathname.startsWith(BASE_SLASH)
      ? url.pathname.slice(BASE_SLASH.length)
      : url.pathname.slice(1);
    e.respondWith((async () => {
      try {
        const db = await openDB();
        const rec = await findFile(db, decodeURIComponent(rel));
        if (rec) return respond(rec, await getCorsEnabled(db));
      } catch (_) {}
      return fetch(req);
    })());
    return;
  }

  // Shell cache (network-first with offline cache fallback for PWA installability)
  if (SHELL_PATHS.has(url.pathname)) {
    e.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then(c => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});
