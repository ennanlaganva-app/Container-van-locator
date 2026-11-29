const CACHE_NAME = 'container-van-locator-shell-__BUILD_ID__';
const SHELL_FILES = ['./', './index.html', './firebase-sync.js?v=__BUILD_ID__', './manifest.webmanifest', './icon.svg?v=2', './icon-192.png?v=2', './icon-512.png?v=2', './icon-maskable-512.png?v=2'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL_FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('container-van-locator-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)))));
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const appBase = new URL('./', self.location.href).pathname;
  if (url.pathname.startsWith(`${appBase}quick-move/`)) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(response => {
      if (response.ok) caches.open(CACHE_NAME).then(cache => cache.put('./index.html', response.clone()));
      return response;
    }).catch(() => caches.match('./index.html')));
    return;
  }
  event.respondWith(caches.match(request).then(cached => cached || fetch(request)));
});
