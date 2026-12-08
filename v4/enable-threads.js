// COOP/COEP service worker for WebDesk V4 (scope /webdesk/v4/).
// Register: navigator.serviceWorker.register('/webdesk/v4/enable-threads.js', { scope: '/webdesk/v4/' })
// Runtime-only caching: nothing is downloaded until the corresponding resource is used online.

const RUNTIME_CACHE = 'webdesk-v4-runtime-v1';
const WEB_DESK_ROOT = '/webdesk/v4/';
const FIREFOX_ORIGIN = 'https://76836.github.io';
const FIREFOX_ROOT = '/firefox-wasm/';
const CACHEABLE_EXTENSIONS = /\.(?:html|css|js|mjs|json|wasm|zst|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i;
const CACHEABLE_SHELL_FILES = new Set([
  'index.html',
  'style.css',
  'coi-bootstrap.js',
  'enable-threads.js',
  'coi-sw.js',
]);
// Keep versioned URLs in sync with v4/index.html and its startup imports.
// This is only the desktop + native Firefox shell, not every WebDesk app.
const OFFLINE_STARTUP_PATHS = [
  '',
  'index.html',
  'style.css',
  'coi-bootstrap.js?v=nav-find-1',
  'enable-threads.js',
  'core/tailscale.js?v=1',
  'core/tailscale-worker.js?v=1',
  'core/init.js?v=games-ctrl-1',
  'core/selfDestruct.js?v=2',
  'core/controllerSupport.js?v=1',
  'core/windowManager.js',
  'core/windowResizeManager.js',
  'core/appManager.js',
  'core/uiManager.js',
  'apps/firefox.html',
];

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING' || event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data?.type === 'PRIME_OFFLINE_SHELL') {
    const port = event.ports?.[0];
    const task = primeOfflineShell().then(
      (result) => port?.postMessage({ type: 'PRIME_OFFLINE_SHELL_RESULT', ...result }),
      (error) => port?.postMessage({ type: 'PRIME_OFFLINE_SHELL_RESULT', error: String(error) }),
    );
    event.waitUntil(task);
  }
});

function isShellNavigation(request, url) {
  return request.mode === 'navigate' && url.origin === self.location.origin &&
    (url.pathname === WEB_DESK_ROOT || url.pathname === WEB_DESK_ROOT + 'index.html');
}

function cacheKey(request) {
  const url = new URL(request.url);
  if (url.origin === self.location.origin &&
      (url.pathname === WEB_DESK_ROOT || url.pathname === WEB_DESK_ROOT + 'index.html')) {
    url.searchParams.delete('_coi');
    return url.href;
  }
  return request;
}

function isCacheableRequest(request) {
  if (!request || request.method !== 'GET') return false;
  if (request.headers?.has('authorization')) return false;

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return false;
  }
  if (request.credentials === 'include' && !isShellNavigation(request, url)) return false;

  // Only public static files in the V4 shell, apps, or core directories.
  if (url.origin === self.location.origin && url.pathname.startsWith(WEB_DESK_ROOT)) {
    const relativePath = url.pathname.slice(WEB_DESK_ROOT.length);
    if (!relativePath) return true; // The actual /webdesk/v4/ navigation is not index.html.
    if (relativePath.split('/').some((part) => !part || part === '.' || part === '..')) return false;
    const parts = relativePath.split('/');
    if (parts.length === 1) return CACHEABLE_SHELL_FILES.has(parts[0]);
    if (parts[0] !== 'apps' && parts[0] !== 'core') return false;
    return CACHEABLE_EXTENSIONS.test(parts[parts.length - 1]);
  }

  // Firefox-WASM is a public static package; explicit credentials are rejected above.
  // Restrict by exact origin, package path, GET method, and static asset extension.
  return url.origin === FIREFOX_ORIGIN &&
    url.pathname.startsWith(FIREFOX_ROOT) &&
    url.pathname.slice(FIREFOX_ROOT.length).split('/').every((part) => part && part !== '.' && part !== '..') &&
    CACHEABLE_EXTENSIONS.test(url.pathname);
}

function canStoreResponse(request, response) {
  if (!response || !response.ok || response.status === 0 || response.type === 'opaque') return false;
  const cacheControl = response.headers.get('Cache-Control') || '';
  if (/(?:^|,)\s*(?:private|no-store)\b/i.test(cacheControl)) return false;
  if ((response.headers.get('Vary') || '').trim() === '*') return false;
  // Authorization-bearing requests are excluded before fetch; also reject explicit auth headers here.
  return !request.headers?.has('authorization');
}

function withIsolationHeaders(response) {
  if (!response || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function getCachedResponse(request) {
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    return await cache.match(cacheKey(request));
  } catch (error) {
    console.warn('[webdesk-enable-threads] cache read unavailable', error);
    return undefined;
  }
}

function storeResponse(request, response, writes) {
  if (!canStoreResponse(request, response)) return;
  try {
    // Clone before returning the network response, which the browser may consume immediately.
    const copy = response.clone();
    const write = caches.open(RUNTIME_CACHE).then((cache) => cache.put(cacheKey(request), copy));
    // Cache/quota failures must not affect the actual network response.
    writes.push(write.catch((error) => {
      console.warn('[webdesk-enable-threads] cache write unavailable', error);
    }));
  } catch (error) {
    console.warn('[webdesk-enable-threads] cache write unavailable', error);
  }
}

function storePublicShell(request, writes) {
  // Navigations include cookies by default. Cache a separate credential-free
  // public shell response instead of persisting a potentially personalized page.
  const url = cacheKey(request);
  const write = fetch(url, { credentials: 'omit', cache: 'no-cache' }).then(async (response) => {
    if (!canStoreResponse(request, response)) return;
    const cache = await caches.open(RUNTIME_CACHE);
    await cache.put(url, withIsolationHeaders(response));
  }).catch((error) => console.warn('[webdesk-enable-threads] shell cache unavailable', error));
  writes.push(write);
}

async function primeOfflineShell() {
  const cache = await caches.open(RUNTIME_CACHE);
  const base = new URL(WEB_DESK_ROOT, self.location.origin);
  const results = await Promise.all(OFFLINE_STARTUP_PATHS.map(async (path) => {
    const request = new Request(new URL(path || './', base), {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-cache',
    });
    if (!isCacheableRequest(request)) return { url: request.url, status: 'excluded' };
    try {
      const response = await fetch(request);
      if (!canStoreResponse(request, response)) {
        return { url: request.url, status: 'not-cacheable' };
      }
      await cache.put(cacheKey(request), withIsolationHeaders(response));
      return { url: request.url, status: 'cached' };
    } catch (error) {
      return { url: request.url, status: 'failed', error: String(error) };
    }
  }));
  return {
    cached: results.filter((item) => item.status === 'cached').map((item) => item.url),
    skipped: results.filter((item) => item.status !== 'cached'),
  };
}

async function handleFetch(request, writes) {
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
    return;
  }

  const cacheable = isCacheableRequest(request);
  if (request.mode === 'no-cors') {
    request = new Request(request.url, {
      cache: request.cache,
      credentials: 'omit',
      headers: request.headers,
      integrity: request.integrity,
      destination: request.destination,
      keepalive: request.keepalive,
      method: request.method,
      mode: request.mode,
      redirect: request.redirect,
      referrer: request.referrer,
      referrerPolicy: request.referrerPolicy,
      signal: request.signal,
    });
  }

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    console.error('[webdesk-enable-threads] fetch', error);
    if (cacheable) {
      const cached = await getCachedResponse(request);
      if (cached) return withIsolationHeaders(cached);
    }
    throw error;
  }

  // Preserve the worker's prior behavior for opaque/status-0 responses.
  if (response.status === 0) return response;

  const isolatedResponse = withIsolationHeaders(response);
  if (cacheable && canStoreResponse(request, response)) {
    if (isShellNavigation(request, new URL(request.url))) storePublicShell(request, writes);
    else storeResponse(request, isolatedResponse, writes);
  }
  return isolatedResponse;
}

self.addEventListener('fetch', function (event) {
  const writes = [];
  const result = handleFetch(event.request, writes);
  event.respondWith(result);
  // Extend the event synchronously; later asynchronous cache writes then finish
  // even if the page closes before they complete.
  event.waitUntil(result.then(() => Promise.all(writes)).catch(() => {}));
});
