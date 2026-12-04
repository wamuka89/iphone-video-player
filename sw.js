const scope = self.registration.scope;
const cachePrefix = `ivp:${scope}:`;
const cacheName = `${cachePrefix}v11`;
const indexUrl = new URL('./index.html', scope).href;
const mediaTypes = new Map([
  [new URL('./silent.mp3', scope).href, 'audio/mpeg'],
  [new URL('./wake-lock.mp4', scope).href, 'video/mp4'],
]);
const assets = new Set([
  './index.html', './style.css', './app.js', './app-update.js', './storage.js', './transfer.js', './player.js',
  './dialog.js', './library.js', './wake-lock.js',
  './cuts.js', './cut-editor.js', './wire.js', './station-client.js', './station-ui.js', './folder-station.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png',
  './vendor/peerjs.min.js', './vendor/peerjs.LICENSE',
].map((path) => new URL(path, scope).href).concat([...mediaTypes.keys()]));

async function mediaRange(response, range, contentType) {
  // Safari はメディアの読み込みを bytes=0-1 の部分取得から始めることがある。
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || (!match[1] && !match[2])) return response;
  const [, first, last] = match;
  const data = await response.blob();
  const start = first ? Number(first) : Math.max(0, data.size - Number(last));
  const end = first && last ? Math.min(Number(last), data.size - 1) : data.size - 1;
  if (start > end || (!first && Number(last) === 0)) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${data.size}` } });
  }
  return new Response(data.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${data.size}`,
      'Content-Length': String(end - start + 1),
    },
  });
}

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
    const cached = await cache.match(assetUrl);
    if (!cached) return fetch(event.request);
    const range = event.request.headers.get('Range');
    const contentType = mediaTypes.get(assetUrl);
    return contentType && range ? mediaRange(cached, range, contentType) : cached;
  })());
});
