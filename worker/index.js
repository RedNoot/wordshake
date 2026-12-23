import { DurableObject } from "cloudflare:workers";
import { buildServer } from "../server/core.js";
import { miniExpress, textBody } from "./mini-express.js";
import { SocketServer } from "./socket-server.js";
import { createD1Store } from "./store-d1.js";
import { teacherAuth } from "./teacher-auth.js";
import { reporting } from "./app-reporter-worker.js";
import checkPage from "./check.html";

/*
 * WordShake on Cloudflare.
 *   Worker:  the built app (dist/) as static files; /api, /auth, /socket and /check go to the server below.
 *   Server:  ONE Durable Object ("main") runs what the Node server did on Render: server/core.js's routes on a small
 *            Express-like router, and the live rooms (server/lib/rooms.js) over WebSockets. One object means one
 *            place holds every open room, as one Node process did, so the room code didn't have to change.
 *            Its data is in D1 (worker/store-d1.js). It stays in memory while a device is connected; after a
 *            restart (a deploy, or idle) open rooms come back from D1, as they did from Firestore.
 *   Daily:   the object's alarm deletes classes nobody has used for 360 days (no cron trigger needed).
 */
const r = reporting({
  app: "wordshake", version: env => env.APP_VERSION,
  scrubPaths: [[/\/api\/classes\/[^/]+/, "/api/classes/:id"], [/\/students\/[^/]+/, "/students/:sid"], [/\/(games|awards|devices)\/[^/]+/, "/$1/:id"]],
});

const DAY_MS = 24 * 60 * 60 * 1000;
const TO_SERVER = /^\/(api|auth|socket|check)(\/|$)/;

class Server extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.app = miniExpress();
    this.io = new SocketServer({ onError: (err, event) => { console.error(err); r.capture(err, env, { context: { event } }); } });
    this.auth = teacherAuth(env);
    this.store = createD1Store(env.DB, { deleteSignIn: this.auth.deleteSignIn });
    this.auth.routes(this.app);
    this.io.on("connection", socket => {
      socket.on("check:ping", (sentAt, ack) => { if (typeof ack === "function") ack(sentAt); });
    });
    const { roomsApi, tidyClasses } = buildServer({
      app: this.app, io: this.io, store: this.store,
      verifyTeacher: token => this.auth.verifyTeacher(token),
      authConfigured: this.auth.configured(),
      mw: { text: textBody },
      // AppReporter's relay is another Worker on this account: reach it through its service binding.
      relayFetch: (url, init) => (env.REPORTER ? env.REPORTER.fetch(url, init) : fetch(url, init)),
      secureCookies: env.SECURE_COOKIES !== "off",
      version: env.APP_VERSION || "0-dev",
      reportServerError: (err, extra = {}) => r.capture(err, env, extra),
    });
    this.roomsApi = roomsApi;
    this.tidyClasses = tidyClasses;
    // The daily tidy: first run a minute after the object starts, as the Node server did.
    ctx.blockConcurrencyWhile(async () => {
      if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + 60 * 1000);
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/socket") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      const headers = Object.fromEntries(request.headers);
      const socket = this.io.attach(server, { headers, address: request.headers.get("cf-connecting-ip") || "" });
      server.addEventListener("message", ev => socket.received(typeof ev.data === "string" ? ev.data : ""));
      server.addEventListener("close", () => socket.closed());
      server.addEventListener("error", () => socket.closed());
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/check") {
      return new Response(checkPage, { headers: { "Content-Type": "text/html; charset=utf-8", "X-WordShake": "1", "Cache-Control": "no-store" } });
    }
    const res = await this.app.handle(request, { ip: request.headers.get("cf-connecting-ip") || "" });
    const out = new Response(res.body, res);
    out.headers.set("X-WordShake", "1");
    return out;
  }

  async alarm() {
    try { await this.tidyClasses(); }
    finally { await this.ctx.storage.setAlarm(Date.now() + DAY_MS); }
  }
}

export const WordShakeServer = r.durableObject(Server, ["fetch", "alarm"]);

export default r.worker({
  async fetch(request, env) {
    const url = new URL(request.url);
    if (TO_SERVER.test(url.pathname)) return env.SERVER.get(env.SERVER.idFromName("main")).fetch(request);
    return env.ASSETS.fetch(request);
  },
});
