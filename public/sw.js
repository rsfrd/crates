// Opens the app from files saved on the device, which also keeps it working with a weak signal in a store.
// Data comes from Supabase (cached by the app itself). Change CACHE whenever anything in public/ changes:
// that is what makes devices fetch the new version (the AWS deploy also adds the commit to it).
const CACHE = "crate-shell-v53";
const SHELL = ["/", "/index.html", "/css/app.css", "/js/app.js", "/js/store.js", "/js/search.js", "/js/importer.js", "/js/exporter.js", "/icon.svg", "/manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const own = url.origin === location.origin && !url.pathname.startsWith("/api/");
  const outside = url.hostname === "cdn.jsdelivr.net" || url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";
  if (!own && !outside) return;
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    // The app's own files come from this version's saved set, so it opens without waiting on the network
    // and its files always match each other. A new version (a new CACHE name) brings a fresh set.
    if (own) {
      const key = e.request.mode === "navigate" ? "/index.html" : e.request;
      const saved = await cache.match(key, { ignoreSearch: true });
      if (saved) return saved;
      try {
        const res = await fetch(e.request);
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      } catch {
        return (e.request.mode === "navigate" && (await cache.match("/index.html"))) || Response.error();
      }
    }
    // Supabase's library and the fonts: the saved copy at once, refreshed alongside for next time.
    const saved = await cache.match(e.request);
    const fresh = fetch(e.request).then((res) => { if (res.ok && res.type !== "opaque") cache.put(e.request, res.clone()); return res; });
    e.waitUntil(fresh.catch(() => {}));
    return saved || fresh;
  }));
});
