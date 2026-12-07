// Service worker: guarda a app em cache para funcionar sem internet.
// Responde logo com a cópia guardada e, se houver rede, atualiza-a em segundo plano.
// Quando há uma versão nova (este ficheiro muda), instala-a por completo e a app
// mostra o botão "Atualizar". As músicas não passam por aqui: estão no IndexedDB.
//
// AO PUBLICAR UMA VERSÃO NOVA: aumentar o número aqui E em APP_VERSION (app.js).

// LABEL: 1.2.6
const CACHE = 'palco-v83';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './pitch-worklet.js',
  './stretch-worker.js',
  './signalsmith-stretch.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' — ir sempre buscar a versão nova ao servidor, nunca à cache HTTP do browser
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js')) return; // verificação de versão: ir sempre à rede

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req, { cache: 'no-cache' })
      .then((resp) => {
        if (resp && resp.ok) cache.put(req, resp.clone());
        return resp;
      })
      .catch(() => null);

    if (cached) {
      event.waitUntil(network);
      return cached;
    }
    const resp = await network;
    if (resp) return resp;
    if (req.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    return new Response('Sem ligação', { status: 503 });
  })());
});
