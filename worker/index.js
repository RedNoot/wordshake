import { DurableObject } from "cloudflare:workers";
import { buildServer } from "../server/core.js";
import { miniExpress, textBody } from "./mini-express.js";
import { SocketServer } from "./socket-server.js";
import { createD1Store } from "./store-d1.js";
import { teacherAuth } from "./teacher-auth.js";
import { createMyApps } from "./my-apps.js";
import { reporting } from "./app-reporter-worker.js";
import checkPage from "./check.html";
import { doSql, migrate } from "./do-sql.js";
import { COUNTS_SQL } from "../scripts/firestore-to-d1.js";
import m0001 from "../migrations/0001_init.sql";
import m0002 from "../migrations/0002_my_apps_classes.sql";

const MIGRATIONS = [["0001_init.sql", m0001], ["0002_my_apps_classes.sql", m0002]];

/*
 * WordShake on Cloudflare.
 *   Worker:  the built app (dist/) as static files; /api, /auth, /socket and /check go to the server below.
 *   Server:  ONE Durable Object ("main") runs what the Node server did on Render: server/core.js's routes on a small
 *            Express-like router, and the live rooms (server/lib/rooms.js) over WebSockets. One object means one
 *            place holds every open room, as one Node process did, so the room code didn't have to change.
 *            Its data is in the object's own SQLite storage (worker/do-sql.js; the free plan's 10 D1 databases
 *            were all taken), through the same code a D1 database would use (worker/store-d1.js). It's placed in
 *            Oceania. It stays in memory while a device is connected; after a restart (a deploy, or idle) open
 *            rooms come back from storage, as they did from Firestore.
 *   Daily:   the object's alarm deletes classes nobody has used for 360 days (no cron trigger needed).
 */
const r = reporting({
  app: "wordshake", version: env => env.APP_VERSION,
  scrubPaths: [[/\/classes\/[^/]+/, "/classes/:id"], [/\/students\/[^/]+/, "/students/:sid"], [/\/(games|awards|devices)\/[^/]+/, "/$1/:id"]],
});

const DAY_MS = 24 * 60 * 60 * 1000;
const TO_SERVER = /^\/(api|auth|socket|check|admin|play)(\/|$)/;

class Server extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.app = miniExpress();
    ctx.blockConcurrencyWhile(async () => { migrate(ctx.storage, MIGRATIONS); });
    this.db = doSql(ctx.storage);
    env = Object.assign(Object.create(env), { DB: this.db });   // the bindings, with DB = this object's storage
    this.io = new SocketServer({ onError: (err, event) => { console.error(err); r.capture(err, env, { context: { event } }); } });
    // A teacher who deleted their My apps account: their rooms close and everything of theirs goes.
    this.auth = teacherAuth(env, {
      onSignIn: () => this.myApps.feeds(),
      onTeacherDeleted: async teacherId => {
        const classes = await this.store.listClasses(teacherId);
        await this.roomsApi.teacherDeleted(teacherId, classes.map(c => c.id));
        await this.store.deleteTeacher(teacherId);
      },
    });
    this.store = createD1Store(env.DB, { deleteSignIn: this.auth.deleteSignIn });
    this.auth.routes(this.app);
    this.myApps = createMyApps({ db: env.DB, store: this.store, auth: this.auth, rooms: () => this.roomsApi });
    this.myApps.routes(this.app, { onError: (err, extra) => { console.error(err); r.capture(err, env, extra); } });
    this.importRoute(env);
    this.io.on("connection", socket => {
      socket.on("check:ping", (sentAt, ack) => { if (typeof ack === "function") ack(sentAt); });
    });
    const { roomsApi, tidyClasses } = buildServer({
      app: this.app, io: this.io, store: this.store,
      verifyTeacher: token => this.auth.verifyTeacher(token),
      authConfigured: this.auth.configured(),
      hostClass: this.myApps.hostClass, shared: this.myApps.shared,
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

  /*
   * The copy from Firestore (scripts/load-copy.mjs): replaces everything with the SQL it sends, in one go.
   * Only with IMPORT_SECRET (a Worker secret set for the move, deleted afterwards). Answers the counts to check.
   */
  importRoute(env) {
    this.app.post("/admin/import", async (req, res) => {
      const want = env.IMPORT_SECRET;
      const got = (req.get("authorization") || "").replace(/^Bearer /, "");
      if (!want || want.length < 24 || got !== want) return res.status(404).json({ error: "not-found" });
      if (typeof req.body !== "string" || !req.body.startsWith("DELETE FROM")) return res.status(400).json({ error: "not-a-copy" });
      const statements = this.db.runScript(req.body);
      const counts = await this.db.prepare(COUNTS_SQL).first();
      res.json({ ok: true, statements, counts });
    });
  }

  async alarm() {
    try {
      await this.tidyClasses();
      if (this.auth.configured()) await this.myApps.tidy().catch(err => console.error("The My apps tidy failed:", err && err.message));
    }
    finally { await this.ctx.storage.setAlarm(Date.now() + DAY_MS); }
  }
}

export const WordShakeServer = r.durableObject(Server, ["fetch", "alarm"]);

export default r.worker({
  async fetch(request, env) {
    const url = new URL(request.url);
    // locationHint: the object (and its data) is created in Oceania, near the schools.
    if (TO_SERVER.test(url.pathname)) return env.SERVER.get(env.SERVER.idFromName("main"), { locationHint: "oc" }).fetch(request);
    return env.ASSETS.fetch(request);
  },
});
