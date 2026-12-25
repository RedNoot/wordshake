import http from "http";
import { Server } from "socket.io";
import { io as connect } from "socket.io-client";
import { d1Sqlite } from "./d1-sqlite.js";
import { createD1Store } from "../worker/store-d1.js";
import { teacherAuth } from "../worker/teacher-auth.js";
import { createMyApps } from "../worker/my-apps.js";
import { miniExpress } from "../worker/mini-express.js";
import { buildServer } from "../server/core.js";

// WordShake's Cloudflare server in Node, with everything real except My apps: `my.client` stands in for it (or is the real kit).
export const MON = Date.UTC(2026, 9, 4, 22, 0);
export const P1 = [1, 2, 3], P2 = [3, 4, 5];

export async function world(t, my) {
  const db = d1Sqlite(), app = miniExpress(), clock = { t: Date.now() };
  const now = () => clock.t;
  const web = http.createServer(), io = new Server(web);
  await new Promise(r => web.listen(0, r));
  let roomsApi, myApps, store;
  const auth = teacherAuth({ DB: db, SESSION_SECRET: "s", ACCOUNTS_SECRET: "x", SECURE_COOKIES: "off" }, { now, accountsClient: my.client, onSignIn: () => myApps.feeds(), onTeacherDeleted: id => store.deleteTeacher(id) });
  store = createD1Store(db, { deleteSignIn: auth.deleteSignIn, now });
  auth.routes(app);
  myApps = createMyApps({ db, store, auth, rooms: () => roomsApi, now });
  myApps.routes(app, { onError: e => { throw e; } });
  ({ roomsApi } = buildServer({ app, io, store, verifyTeacher: auth.verifyTeacher, authConfigured: true, hostClass: myApps.hostClass, shared: myApps.shared }));
  const sockets = [];
  t.after(async () => { for (const s of sockets) s.close(); await roomsApi.shutdown?.(); io.close(); web.close(); });
  const w = {
    db, my, store, auth, myApps, clock, roomsApi: () => roomsApi,
    async signIn(id, { token = true, acct = `my-${id}-${Math.random()}` } = {}) {
      my.codes?.set(acct, id);
      const cookie = await auth.startSession({ id, name: id, email: `${id}@example.com` }, token ? acct : null);
      const res = await app.handle(new Request("http://localhost/api/auth/token", { headers: { cookie: `ws_t=${cookie}` } }));
      const bearer = (await res.json()).token;
      const call = async (method, path, body) => {
        const r = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${bearer}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }));
        const text = await r.text();
        return { status: r.status, ...(text ? { body: JSON.parse(text) } : {}) };
      };
      return { id, bearer, call, acct };
    },
    http: (method, path) => app.handle(new Request(`http://localhost${path}`, { method })),
    device() {
      const s = connect(`http://localhost:${web.address().port}`, { transports: ["websocket"], forceNew: true });
      sockets.push(s);
      return { s, call: (ev, data) => new Promise(r => s.emit(ev, ...(data === undefined ? [{}] : [data]), r)), next: ev => new Promise(r => s.once(ev, r)) };
    },
  };
  return w;
}
export const oldClass = async (w, T, name = "4B", code = "TIGER") => {
  const c = await w.store.createClass(T, { name, code, students: [{ id: "a-1", name: "Ava", pin: P1 }, { id: "b_2", name: "Ben", pin: P2 }], homePlay: true });
  await w.store.saveRound(T, c.id, "g1", record({ "a-1": 30, "b_2": 10 }), MON);
  return c;
};
export const record = players => ({ settings: { phSound: null }, available: {}, players: Object.fromEntries(Object.entries(players).map(([id, score]) => [id, { name: "x", score, words: ["cat", "at"], bySpelling: {}, spotted: {} }])) });
