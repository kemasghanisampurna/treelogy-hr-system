/* Treelogy Workspace — Service Worker (Astro + Rust)

   Web push (as the Next.js app's public/sw.js) plus one offline fallback: a
   page navigation waits for the network at most NAV_TIMEOUT_MS, then shows
   /offline.html instead of a blank screen or a browser error. Pages and data
   themselves are never cached, so nothing of one user is ever shown to the
   next person on a shared device; hashed assets are cached by the browser's
   own HTTP cache (nginx: immutable). */

const VERSION = "treelogy-workspace-rs-v2";
const SHELL = `${VERSION}-shell`;
const OFFLINE = "/offline.html";
// Public, static, user-independent only.
const PRECACHE = [OFFLINE, "/logo-treelogy.png", "/icons/icon-192.png"];

/**
 * How long a navigation waits for the network before giving up (as Next: a
 * hanging fetch never rejects, so without a limit the app spins forever on a
 * flaky mobile connection).
 */
const NAV_TIMEOUT_MS = 8000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // One by one: a single failure must not leave the app without a worker.
      await Promise.all(
        PRECACHE.map(async (u) => {
          try {
            const res = await fetch(new Request(u, { cache: "reload" }));
            if (res.ok && !res.redirected) await cache.put(u, res);
          } catch {
            /* keep the rest */
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Drop caches of any other version.
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

/** Rejects after `ms`, so a hanging network still ends somewhere. */
function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // The offline page's own files: from the cache when the network is gone.
  if (PRECACHE.includes(url.pathname)) {
    event.respondWith(
      fetch(request).catch(async () => (await caches.match(url.pathname)) || Response.error()),
    );
    return;
  }

  // Page navigations (not /api/: file links opened from a sheet are navigations too).
  if (request.mode === "navigate" && !url.pathname.startsWith("/api/")) {
    event.respondWith(
      (async () => {
        try {
          return await Promise.race([fetch(request), timeout(NAV_TIMEOUT_MS)]);
        } catch {
          return (await caches.match(OFFLINE)) || Response.error();
        }
      })(),
    );
  }
  // Everything else: untouched, straight to the network.
});

// Let the page trigger an immediate update.
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

/* ---------------- Web Push ---------------- */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Treelogy HR", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Treelogy HR";
  const options = {
    body: data.body || "",
    icon: data.icon || "/icons/icon-192.png",
    badge: data.badge || "/icons/favicon-48.png",
    tag: data.tag || "treelogy-hr",
    renotify: true,
    vibrate: [80, 40, 80],
    data: { url: data.url || "/dashboard" },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "/dashboard";
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of all) {
        const url = new URL(client.url);
        if (url.origin === self.location.origin) {
          await client.focus();
          if ("navigate" in client) await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
