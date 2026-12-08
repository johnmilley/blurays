// App-shell cache so the search page opens (and answers "do I have this?")
// with no signal in the store aisle. The collection itself (movies.json,
// published by the desktop app) is network-first below, since the whole
// point is showing what's actually on the shelf right now — the cached
// copy is only a fallback for when you're offline.

const CACHE = "shelf-v17";
// The search page only — app.html and its scripts are the desktop app and
// never run in a browser.
const SHELL = [
  "./",
  "./index.html",
  "./css/base.css",
  "./css/search.css",
  "./manifest.webmanifest",
  "./js/theme.js",
  "./js/store.js",
  "./js/match.js",
  "./js/suggest.js",
  "./js/links.js",
  "./js/search.js",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))),
    ),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;

  if (url.pathname.endsWith("/movies.json")) {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        })
        .catch(() => caches.match(e.request)),
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then(
      (hit) =>
        hit ||
        fetch(e.request).then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        }),
    ),
  );
});
