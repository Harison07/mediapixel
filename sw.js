/* Service worker — Media Pixel : l'application s'ouvre sans Internet.
 * IMPORTANT : à chaque mise en ligne d'une nouvelle version des fichiers, changez VERSION ci-dessous.
 * Les appareils détectent alors la mise à jour et proposent de recharger. */
const VERSION = 'v1';
const SHELL_CACHE = 'mp-shell-' + VERSION;
const CDN_CACHE = 'mp-cdn-v1';

const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'offline-store.js', 'pwa.js',
  'config.js', 'logo.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png'
];

// Bibliothèques externes utilisées par l'application (copiées sur l'appareil à l'installation)
const CDN = [
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/fonts/bootstrap-icons.woff2',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js',
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap'
];

const CDN_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    // 'reload' : on prend la version du serveur, pas celle du cache HTTP du navigateur
    await shell.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })));

    // Les bibliothèques externes sont facultatives à l'installation : un échec n'empêche pas l'installation
    const cdn = await caches.open(CDN_CACHE);
    await Promise.all(CDN.map(async url => {
      try {
        if (await cdn.match(url)) return;
        const res = await fetch(url, { mode: 'cors' });
        if (res.ok) await cdn.put(url, res);
      } catch (e) { /* repris plus tard à la première utilisation */ }
    }));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(n => n.startsWith('mp-shell-') && n !== SHELL_CACHE)
      .map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Fichiers de l'application : toujours depuis la version installée (cohérence entre index, app.js, styles…)
  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;

      if (req.mode === 'navigate') {
        const page = await cache.match('index.html');
        if (page) return page;
      }

      try { return await fetch(req); } catch (e) { return Response.error(); }
    })());
    return;
  }

  // Bibliothèques et polices externes : copie locale, complétée à la volée
  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;

      try {
        const res = await fetch(req);
        if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
        return res;
      } catch (e) {
        return Response.error();
      }
    })());
  }

  // Tout le reste (dont l'API Apps Script) passe directement par le réseau
});
