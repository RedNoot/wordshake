/*
 * WordShake has no service worker any more. The old one showed a "waking up" page while Render's free server started;
 * Cloudflare never sleeps, and that worker broke teacher sign-in here (it took /auth/start's redirect to My apps for a
 * sleeping server). Devices that still have it fetch this file on their next visit: it takes over, clears the old saved
 * page and removes itself. It must never have a fetch handler. Keep this file until at least the end of 2027.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k)))).then(() => self.registration.unregister()));
});
