"use strict";

/* App-shell cache for offline use. API responses are not cached here;
 * the page keeps the last fetched data in localStorage instead.
 * Google Fonts (Roboto / Noto Sans JP / Material Symbols) are cached at
 * runtime so icons and type survive offline after the first load.
 * All paths are relative so the app works under a subpath
 * (e.g. https://reindex-ot.github.io/free-games/).
 */

const CACHE_NAME = "free-games-shell-v4";
const FONT_CACHE_NAME = "free-games-fonts-v1";
const SHELL_FILES = [
  ".",
  "index.html",
  "styles.css",
  "app.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-maskable.svg",
];
// PNG icons are cached best-effort: a missing one must not fail SW install
// (the SVG icons above already satisfy installability on their own).
const OPTIONAL_FILES = [
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_FILES)
        .then(() => Promise.allSettled(OPTIONAL_FILES.map((f) => cache.add(f)))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key !== FONT_CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  // Fonts: cache-first (the CSS is versioned by Google, files are immutable).
  if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (response.ok || response.type === "opaque") {
            const copy = response.clone();
            caches.open(FONT_CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        });
      })
    );
    return;
  }

  // Only handle same-origin GET requests (the app shell) beyond fonts.
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached);
      // Stale-while-revalidate for the shell; navigation falls back to cache offline.
      return cached || network;
    })
  );
});
