import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { Server } from "socket.io";
import { AUTH, verifyTeacher } from "./lib/auth.js";
import * as store from "./lib/store.js";
import { VERSION, reportServerError } from "./lib/reporting.js";
import { buildServer } from "./core.js";
import { moved } from "./lib/moved.js";

/*
 * WordShake on Node (Render): Express for the API, Socket.IO for the live rooms, Firestore for the data.
 * The routes and the rooms themselves are in core.js, shared with the Cloudflare version (worker/).
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
// Every reply says it's from WordShake, so the service worker (public/sw.js) can tell the real site from the host's
// page while the server is still starting.
app.use((req, res, next) => { res.set("X-WordShake", "1"); next(); });
if (process.env.NODE_ENV === "production" && !process.env.STAY_ON_RENDER) app.use(moved);   // the move to Cloudflare

const server = http.createServer(app);
const io = new Server(server);
io.on("connection", socket => {
  socket.on("check:ping", (sentAt, ack) => { if (typeof ack === "function") ack(sentAt); });
});

const { roomsApi, tidyClasses } = buildServer({
  app, io, store, verifyTeacher,
  authConfigured: !!AUTH.firebase.apiKey,
  mw: { text: express.text({ type: "*/*", limit: "64kb" }), json: express.json() },
  secureCookies: process.env.NODE_ENV === "production",
  version: VERSION, reportServerError,
});

app.get("/check", (req, res) => res.sendFile(path.join(__dirname, "check.html")));

if (process.env.NODE_ENV === "production") {
  const distDir = path.join(__dirname, "..", "dist");
  app.use(express.static(distDir));
  app.get("*", (req, res) => res.sendFile(path.join(distDir, "index.html")));
}

// Classes unused for 360 days are deleted: checked a minute after starting and then daily (the store makes sure it runs at most once a day).
setTimeout(tidyClasses, 60 * 1000).unref();
setInterval(tidyClasses, 24 * 60 * 60 * 1000).unref();

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`WordShake server listening on port ${PORT}`));

// Render stops the server with SIGTERM (a deploy, or the free plan going to sleep) and allows 30 seconds:
// save every finished or in-progress round before going, so a restart can't make a lesson's rounds disappear.
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log(`${sig}: saving open rounds before stopping`);
    const giveUp = setTimeout(() => { console.error("Stopping before every round was saved"); process.exit(1); }, 25000);
    try {
      const left = await roomsApi.shutdown();
      if (left) console.error(`${left} round(s) could not be saved before stopping`);
    } catch (err) { console.error("Saving rounds on shutdown failed:", err); }
    clearTimeout(giveUp);
    process.exit(0);
  });
}
