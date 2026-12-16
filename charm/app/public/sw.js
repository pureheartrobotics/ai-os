// Minimal network-first pass-through Service Worker for PWA installability.
// Never caches /v1/* API responses or auth tokens so multi-tenant sessions stay fresh.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/v1/")) return;
  event.respondWith(fetch(event.request));
});
