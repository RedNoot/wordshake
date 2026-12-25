/*
 * WordShake against a real local My apps (Accounts), with made-up classes. Nothing live is touched.
 *     node scripts/my-apps-check.mjs <path to the accounts repo>
 * It starts My apps itself (wrangler dev on port 8896) and runs the move, shared classes, students, the locker, and the
 * deletion check every app must pass (kit/deletion-check.mjs).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { accounts } from "../worker/accounts/server.js";
import { MY_APPS } from "../worker/store-d1.js";
import { world, oldClass, record, MON, P1, P2 } from "../test/my-apps-world.js";

const repo = process.argv[2] || process.env.ACCOUNTS_REPO;
if (!repo) { console.error("Usage: node scripts/my-apps-check.mjs <path to the accounts repo>"); process.exit(1); }
const from = f => import(pathToFileURL(path.join(repo, f)).href);
const { startDevServer, client } = await from("test/devserver.mjs");
const { deletionCheck } = await from("kit/deletion-check.mjs");

const RET = "http://localhost:5199/auth";
let srv, my;
before(async () => {
  srv = await startDevServer(8896);
  my = { client: accounts({ app: "wordshake", secret: "check-secret", base: srv.base }) };
  const r = await client(srv.base).post("/api/dev/apps", { id: "wordshake", name: "WordShake", return_urls: [RET], play_urls: ["http://localhost:5199/play"], uses_pictures: true, secret: "check-secret" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
}, { timeout: 90000 });
after(() => srv?.stop());

async function teacher(w, name) {
  const c = client(srv.base);
  await c.signIn(`${name}@example.com`);
  const token = async () => {
    const h = await c.post("/api/handoff", { app: "wordshake", return: RET });
    assert.equal(h.status, 200, JSON.stringify(h.data));
    return my.client.swapCode(new URL(h.data.redirect).searchParams.get("code"));
  };
  const s = await token();
  return { c, id: s.teacher.id, signIn: () => w.signIn(s.teacher.id, { acct: s.token }) };
}
const rows = (w, sql, ...a) => w.db.raw.prepare(sql).all(...a);
const summary = async (w, cls, id) => await w.store.getStudent(MY_APPS, cls, id) || {};

test("the move, then a lesson: the same code, pictures and stars", async t => {
  const w = await world(t, my), T = await teacher(w, "move"), old = await oldClass(w, T.id, "4B", "MOVE4B");
  const had = (await w.store.getStudent(T.id, old.id, "a-1")).stars, a = await T.signIn();
  const m = await a.call("POST", "/api/my-apps/move");
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.deepEqual([m.body.left, m.body.moved.code, m.body.moved.oldCode, m.body.moved.clashes], [0, "MOVE4B", null, []]);
  await a.call("GET", "/api/my-apps");
  const [c] = (await a.call("GET", "/api/classes")).body, ava = c.students.find(s => s.name === "Ava"), ben = c.students.find(s => s.name === "Ben");
  assert.equal((await summary(w, c.id, ava.id)).stars, had);
  assert.deepEqual((await T.c.get(`/api/classes/${c.id}`)).data.students.map(s => s.name).sort(), ["Ava", "Ben"], "in My apps");

  const kid = w.device();
  assert.equal((await kid.call("student:class", { code: "move4b" })).roster.length, 2);
  const need = await kid.call("student:signin", { code: "MOVE4B", studentId: ava.id });
  assert.deepEqual([need.error, need.pictures], ["need-pin", P1], "still learning, so the pictures are there to copy");
  assert.equal((await kid.call("student:signin", { code: "MOVE4B", studentId: ava.id, pin: P2 })).error, "wrong-pin");
  const inn = await kid.call("student:signin", { code: "MOVE4B", studentId: ava.id, pin: P1 });
  assert.ok(inn.ok && inn.balance === had, JSON.stringify(inn));
  assert.equal((await w.device().call("student:class", { code: "NOSUCH" })).error, "no-class");

  const list = (await a.call("GET", `/api/classes/${c.id}/signin`)).body;
  assert.deepEqual([list.students.length, list.students.find(s => s.id === ben.id).pin], [2, P2]);
  const fresh = (await a.call("POST", `/api/classes/${c.id}/students/${ben.id}/pictures`)).body;
  assert.ok(fresh.ok && String(fresh.pin) !== String(P2));
  const host = w.device();
  assert.ok((await host.call("host:open", { idToken: a.bearer, classId: c.id })).ok);
  await host.call("host:close");
});

test("editing from WordShake shows in My apps, and the other way", async t => {
  const w = await world(t, my), T = await teacher(w, "edit"), a = await T.signIn();
  await a.call("GET", "/api/my-apps");
  const made = await a.call("POST", "/api/my-apps/classes", { name: "3A", code: "EDIT3A", add: ["Mia Kent", "Leo Hall"] });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.class.id, [x, y] = made.body.class.students;
  await T.c.post(`/api/classes/${id}/students`, { names: ["Zoe Lane"] });
  const put = await a.call("PUT", `/api/my-apps/classes/${id}`, { name: "3A Reds", add: ["Noa Moss"], rename: { [x.id]: "Mia Kerr" }, remove: [y.id] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const there = (await T.c.get(`/api/classes/${id}`)).data;
  assert.deepEqual([there.class.name, there.students.map(s => s.name).sort()], ["3A Reds", put.body.class.students.map(s => s.name).sort()]);
  assert.equal(put.body.class.students.length, 3);
  const gone = await a.call("DELETE", `/api/my-apps/classes/${id}`);
  assert.deepEqual(gone.body, { ok: true, binned: true });
  assert.equal((await a.call("GET", "/api/classes")).body.length, 0);
});

test("the deletion check, joined classes first", async t => {
  const w = await world(t, my), T = await teacher(w, "gone"), a = await T.signIn();
  await a.call("GET", "/api/my-apps");
  const make = async (name, code, add) => (await a.call("POST", "/api/my-apps/classes", { name, code, add })).body.class;
  const old = await oldClass(w, T.id, "4C", "GONE4C");
  assert.equal((await a.call("POST", "/api/my-apps/move")).body.left, 0);
  await a.call("GET", "/api/my-apps");
  const c = (await a.call("GET", "/api/classes")).body.find(x => x.name === "4C");
  const one = await make("Rose", "ROSE1", ["Kit Marsh"]), two = await make("Rose copy", "ROSE2", ["Kit Marsh"]);
  let n = 0;
  for (const k of [c, one, two]) for (const s of k.students) await w.store.saveRound(MY_APPS, k.id, `r${++n}`, record({ [s.id]: 20 }), MON);
  const both = (await summary(w, one.id, one.students[0].id)).stars + (await summary(w, two.id, two.students[0].id)).stars;
  await w.store.createPass({ teacherId: MY_APPS, classId: c.id, studentId: c.students[0].id }, "iPad", Date.now());
  const TABLES = ["students", "games", "classes", "student_passes", "id_map", "class_access", "teachers", "sessions", "meta"];
  await deletionCheck({
    accountsBase: srv.base, teacher: T.c,
    ids: {
      teacher: T.id, student: c.students[0].id, cls: c.id,
      merge: { from: two.id, into: one.id, gone: one.students[0].id, kept: two.students[0].id,   // My apps keeps the id from the class that's joined in
        moved: async () => (await summary(w, one.id, two.students[0].id)).stars === both },
    },
    holds: async (kind, id) => TABLES.some(tb => rows(w, `SELECT * FROM ${tb}`).some(r => JSON.stringify(r).includes(id))),
    poke: async () => { await w.myApps.feeds({ force: true }); },
  });
  assert.equal(rows(w, "SELECT * FROM classes WHERE teacher_id = ?", T.id).length, 0, "nothing left of the class from before the move");
  assert.ok(old.id);
});
