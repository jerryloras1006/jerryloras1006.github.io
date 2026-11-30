// Service worker: guarda la app en el teléfono para abrirla sin señal.
// Subir CACHE_VERSION cada vez que se publique una versión nueva.
const CACHE_VERSION = 'loras-fuel-v0.3.1';
const SHELL = ['./', './index.html', './app.js', './config.js', './version.json', './manifest.json', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './favicon.png', './apple-touch-icon.png', './logo-header.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Solo archivos propios de la app; las llamadas al backend (otro dominio) nunca se guardan.
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Red primero, saltando la caché HTTP (GitHub Pages manda max-age=600) para recibir actualizaciones;
  // si no hay señal, copia guardada.
  e.respondWith(
    fetch(e.request.url, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || (e.request.mode === 'navigate' ? caches.match('./index.html') : undefined)))
  );
});
