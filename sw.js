/* MyLittlePenguin — Service Worker
 * Objectif : démarrage hors-ligne + app plus robuste (et plus de page blanche
 * quand le réseau est capricieux, typiquement en raccourci écran d'accueil iOS).
 *
 * Stratégies :
 *  - Navigation (HTML)            : réseau d'abord, cache en secours (évite
 *                                   une PWA coincée sur une vieille version).
 *  - Assets statiques même origine: stale-while-revalidate.
 *  - CDN (jsDelivr, Google Fonts) : stale-while-revalidate.
 *  - Supabase (API/Storage)       : réseau uniquement (jamais en cache).
 *  - Tuiles de carte (OSM/MapTiler): réseau uniquement (évite un cache énorme).
 *
 * NOTE : la valeur de CACHE_VERSION est réécrite automatiquement à chaque
 * déploiement par le workflow .github/workflows/deploy.yml (empreinte du commit),
 * ce qui force le rafraîchissement du cache sur iOS/Android sans intervention.
 * La valeur ci-dessous ne sert que de repli en dev / déploiement manuel.
 */
const CACHE_VERSION = 'mlp-v17';
const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './icons/app-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(PRECACHE).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event && event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isMapTile(url) {
  return /tile\.openstreetmap\.org/.test(url) || /api\.maptiler\.com/.test(url);
}
function isSupabase(url) {
  return /supabase\.co/.test(url);
}
function isCDN(url) {
  return /cdn\.jsdelivr\.net/.test(url) || /fonts\.googleapis\.com/.test(url) || /fonts\.gstatic\.com/.test(url) || /unpkg\.com/.test(url);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = req.url;

  // Jamais en cache : API/Storage Supabase, tuiles de carte, géocodage.
  if (isSupabase(url) || isMapTile(url) || /photon\.komoot\.io/.test(url)) {
    return; // laisse le navigateur faire (réseau direct)
  }

  // Navigation : réseau d'abord (PWA à jour), cache seulement si offline.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const box = await caches.open(CACHE_VERSION);
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          const copy = res.clone();
          box.put('./index.html', copy.clone()).catch(() => {});
          box.put(req, copy).catch(() => {});
        }
        return res;
      } catch (_) {
        return (await box.match(req)) || (await box.match('./index.html')) || Response.error();
      }
    })());
    return;
  }

  // CDN + assets statiques même origine : stale-while-revalidate.
  const sameOrigin = url.startsWith(self.location.origin);
  if (sameOrigin || isCDN(url)) {
    event.respondWith(
      caches.open(CACHE_VERSION).then((box) => box.match(req)).then((cached) => {
        const network = fetch(req)
          .then((res) => {
            if (res && (res.status === 200 || res.type === 'opaque')) {
              const copy = res.clone();
              caches.open(CACHE_VERSION).then((c) => c.put(req, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || network;
      })
    );
  }
});

/* ══════════════════════════════════════════════════════════
 * WEB PUSH — notifications même quand l'app est fermée.
 * Le serveur (Edge Function Supabase) envoie un push signé (VAPID) ;
 * le service worker se réveille ici et affiche la notification.
 * ══════════════════════════════════════════════════════════ */
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    try { data = { body: event.data ? event.data.text() : '' }; } catch (_) { data = {}; }
  }
  const title = data.title || 'My Little Penguin 🐧';
  const options = {
    body: data.body || '',
    icon: data.icon || './icons/app-icon.png',
    badge: data.badge || './icons/app-icon.png',
    tag: data.tag || 'mlp',
    renotify: !!data.tag,
    data: { url: data.url || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      try {
        if ('focus' in c) await c.focus();
        c.postMessage({ type: 'mlp-open', url: target });
        return;
      } catch (_) {}
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
