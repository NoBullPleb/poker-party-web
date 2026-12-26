// Hired Hands Service Worker: caches game bundles and art/music assets so the
// installed Home Screen app launches quickly and plays offline, while keeping
// HTML network-first so new deployments land immediately.
// Change the name when a picture is repainted under its old file name: a new name starts with an empty cache, so every
// picture comes from the network again. What the version before stored is then only used when the network fails.
const CACHE = 'hired-hands-v22';
const OUR_CACHES = /^(hired-hands|poker-party)-/;
const PAGE = self.registration.scope;
const HASHED_ASSET = /\/assets\/.*-[0-9a-zA-Z_-]{7,}\.(js|css|woff2?|png|webp|svg)$/i;
const STATIC_MEDIA = /\/rp\/.*\.(webp|mp3|json)$/i;

self.addEventListener('install', () => {
  self.skipWaiting();
});

// The caches of earlier versions stay for now (see storePage)
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

/** What this version stored under an address, or else what the version before left there */
async function findStored(req) {
  const cache = await caches.open(CACHE);
  return (await cache.match(req)) || caches.match(req);
}

/**
 * Stores the page the game starts from, once the scripts and styles it names are stored too: without them it could not
 * start offline, so until then the page before stays. Only then do the caches of earlier versions go. This worker often
 * takes over just when the game is closed, and the next start may be offline. The last of them is kept for the
 * pictures and songs that have not come by since.
 */
async function storePage(res) {
  if (res.status !== 200) return;
  const html = await res.clone().text();
  const bundles = [...html.matchAll(/"([^"]*\/assets\/[^"]+\.(?:js|css))"/g)].map(([, path]) => new URL(path, PAGE).href);
  const cache = await caches.open(CACHE);
  const stored = await Promise.all(bundles.map((url) => cache.match(url)));
  if (!bundles.length || !stored.every(Boolean)) return;
  await cache.put(PAGE, res);
  const earlier = (await caches.keys()).filter((key) => OUR_CACHES.test(key) && key !== CACHE);
  await Promise.all(earlier.slice(0, -1).map((key) => caches.delete(key)));
}

/** Tries again to store the page that is open. The browser has just loaded it, so this costs no download. */
function storeOpenPage() {
  return fetch(PAGE)
    .then(storePage)
    .catch(() => {});
}

/** Content-hashed Vite bundles never change, so what any version stored is as good as a download */
async function getBundle(event) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(event.request);
  if (hit) return hit;
  const res = (await caches.match(event.request)) || (await fetch(event.request));
  if (res.status === 200) {
    event.waitUntil(cache.put(event.request, res.clone()).then(storeOpenPage));
  }
  return res;
}

// What a page got before this worker took over is not in the cache, so the page sends the addresses (see mobileShell.ts).
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'store') return;
  const urls = event.data.urls.filter((url) => new URL(url).origin === self.location.origin);
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      await Promise.allSettled(
        urls.map(async (url) => {
          if (await cache.match(url)) return;
          const res = await fetch(url, { cache: 'no-cache' });
          if (res.status === 200) await cache.put(url, res);
        })
      );
      if (!(await cache.match(PAGE))) await storeOpenPage();
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (HASHED_ASSET.test(url.pathname)) {
    event.respondWith(getBundle(event));
    return;
  }

  // Unhashed pixel-art and audio assets (/rp/**): stale-while-revalidate with conditional
  // network revalidation so offline launches stay instant and repainted art self-heals.
  if (STATIC_MEDIA.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          const network = fetch(req, { cache: 'no-cache' })
            .then((res) => {
              if (res.status === 200) {
                return cache.put(req, res.clone()).then(() => res);
              }
              return res;
            })
            .catch(async () => hit || (await caches.match(req)) || Response.error());
          if (hit) {
            event.waitUntil(network);
            return hit;
          }
          return network;
        })
      )
    );
    return;
  }

  // The game is a single page, whatever address opens it
  const isPage = req.mode === 'navigate';

  // HTML, manifest, and icons: network-first with offline cache fallback
  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        const copy = res.clone();
        if (isPage) {
          event.waitUntil(storePage(copy));
        } else if (res.status === 200) {
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(req, copy)));
        }
        return res;
      })
      .catch(async () => (await findStored(isPage ? PAGE : req)) || Response.error())
  );
});
