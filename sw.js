const scope = self.registration.scope;
const cachePrefix = `ivp:${scope}:`;
const cacheName = `${cachePrefix}v4`;
const indexUrl = new URL('./index.html', scope).href;
const assets = new Set([
  './index.html', './style.css', './app.js', './storage.js', './transfer.js', './player.js',
  './dialog.js', './library.js', './wake-lock.js', './wake-lock.mp4',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png',
  './vendor/peerjs.min.js', './vendor/peerjs.LICENSE',
].map((path) => new URL(path, scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([...assets].map((url) => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(cachePrefix) && name !== cacheName)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  url.search = '';
  url.hash = '';
  const isAppNavigation = event.request.mode === 'navigate' && (url.href === scope || url.href === indexUrl);
  const assetUrl = isAppNavigation ? indexUrl : url.href;
  if (!assets.has(assetUrl)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return (await cache.match(assetUrl)) ?? fetch(event.request);
  })());
});
