const scope = self.registration.scope;
const shellCache = 'isaac-offline-shell-v1:' + scope;
const dataCache = 'isaac-offline-data:' + scope;
const shell = ['./', './offline.js', './drive-sync.js', './manifest.webmanifest', './app-icon.svg', './apple-touch-icon.png', './favicon.ico']
  .map(path => new URL(path, scope).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(shellCache);
    await cache.addAll(shell.map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function gameFile(request, key) {
  const cache = await caches.open(dataCache);
  const stored = await cache.match(key);
  if (!stored) return fetch(request);
  const range = request.headers.get('Range');
  if (!range) return stored;
  const blob = await stored.blob();
  const match = /^bytes=(\d+)-(\d*)$/.exec(range);
  const start = match ? Number(match[1]) : NaN;
  const end = match?.[2] ? Math.min(Number(match[2]), blob.size - 1) : blob.size - 1;
  if (!Number.isSafeInteger(start) || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + blob.size } });
  }
  return new Response(blob.slice(start, end + 1), { status: 206, headers: {
    'Content-Type': 'application/octet-stream', 'Content-Length': String(end - start + 1),
    'Content-Range': 'bytes ' + start + '-' + end + '/' + blob.size, 'Accept-Ranges': 'bytes',
  } });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.hostname === 'cdn.jsdelivr.net' && /\/[ab]\d+\.bin$/.test(url.pathname)) {
    url.searchParams.delete('w');
    event.respondWith(gameFile(request, url.href));
    return;
  }
  if (url.origin !== self.location.origin) return;
  url.search = '';
  const home = request.mode === 'navigate' && (url.href === scope || url.href === new URL('index.html', scope).href);
  if (!home && !shell.includes(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(shellCache);
    try {
      const live = await fetch(request);
      if (live.ok) {
        await cache.put(home ? scope : url.href, live.clone());
        return live;
      }
      return await cache.match(home ? scope : url.href) || live;
    } catch (error) {
      const stored = await cache.match(home ? scope : url.href);
      if (stored) return stored;
      throw error;
    }
  })());
});
