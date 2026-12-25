/*
 * WordShake moved to Cloudflare on 2026-12-23. Every page opened on the old address goes to the same page on the new one.
 * It's a small page (200, marked X-WordShake by index.js), not a 302: devices that used WordShake before have its old
 * service worker, which would treat a redirect as "the server is asleep" and show the waking page over and over.
 * /sw.js becomes the kill switch, so that service worker goes too. /api and /socket.io still answer, for pages left open.
 * The way back: set STAY_ON_RENDER=1 on Render, or revert this commit.
 */
export const MOVED_TO = "https://wordshake.robmakes.app";

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>WordShake has moved</title><script>location.replace("${MOVED_TO}" + location.pathname + location.search + location.hash)</script>
<noscript><meta http-equiv="refresh" content="0;url=${MOVED_TO}/"></noscript>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;padding:24px;background:#0E1A2B;color:#EFF4F9;font:20px/1.5 system-ui,sans-serif}a{color:#FFB020}</style></head>
<body><h1>WordShake has moved</h1><p>Its new address is <a href="${MOVED_TO}/">wordshake.robmakes.app</a></p></body></html>`;

const KILL_SW = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k)))).then(() => self.registration.unregister())));
`;

export function moved(req, res, next) {
  if (req.method !== "GET") return next();
  if (req.path === "/sw.js") return res.set("Cache-Control", "no-store").type("application/javascript").send(KILL_SW);
  if (/^\/(api|socket\.io|__)(\/|$)/.test(req.path) || !/text\/html/.test(req.get("accept") || "")) return next();
  res.set("Cache-Control", "no-store").type("html").send(PAGE);
}
