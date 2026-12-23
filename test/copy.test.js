import { test } from "node:test";
import assert from "node:assert/strict";
import { d1Sqlite } from "./d1-sqlite.js";
import { plain, toSql, COUNTS_SQL } from "../scripts/firestore-to-d1.js";
import { createD1Store } from "../worker/store-d1.js";
import { teacherAuth } from "../worker/teacher-auth.js";
import { createMyApps } from "../worker/my-apps.js";

// Looks like a Firestore Timestamp.
const ts = ms => ({ toMillis: () => ms });
const MON = Date.UTC(2026, 9, 4, 22, 0);

const dump = () => ({
  teachers: [{
    id: "fbUid123", data: plain({ name: "Rob", email: "Rob@Example.com", settings: { size: 5 }, createdAt: ts(MON - 1e9), lastSeenAt: ts(MON) }),
    classes: [{
      id: "classAAA", data: plain({ name: "3/4B", code: "TIGER", students: [{ id: "s1", name: "Ava", pin: [1, 2, 3] }, { id: "s2", name: "Ben", pin: [4, 5, 6] }],
        coopBest: { "4-3": { words: 20, points: 30, at: MON } }, homePlay: true, homeTask: { id: "task1", settings: { size: 4 }, tiles: ["A"], setAt: MON }, activeAt: MON }),
      students: [
        { id: "s1", data: plain({ name: "Ava", rounds: 3, words: 40, stars: 55, spent: 10, owned: { fox: MON }, awards: [{ id: "a1", label: "Kind" }], bank: { cat: MON }, bankBuilt: true, pinShown: true, updatedAt: ts(MON) }) },
        { id: "s2", data: plain({ name: "Ben", rounds: 1, words: 5, stars: 8 }) },
      ],
      games: [{ id: "g1", data: plain({ players: { s1: { words: ["cat"], score: 1 } }, endedAt: ts(MON), settings: { phSound: null } }) }],
      homeGames: [{ id: "h1", data: plain({ players: { s1: { words: ["at"], score: 1 } }, endedAt: ts(MON + 1), task: "task1" }) }],
      homeTask: plain({ id: "task1", setAt: ts(MON), settings: { size: 4 }, game: JSON.stringify({ tiles: ["A"], solution: { list: [] } }) }),
    }],
  }],
  passes: [{ id: "a".repeat(64), data: { teacherId: "fbUid123", classId: "classAAA", studentId: "s1", device: "iPad", createdAt: MON, lastUsedAt: MON } }],
});

test("Timestamps become milliseconds, all the way down", () => {
  assert.deepEqual(plain({ a: ts(5), b: [{ c: ts(6) }], d: "x", e: null }), { a: 5, b: [{ c: 6 }], d: "x", e: null });
});

test("a Firestore copy lands in D1 whole, and reads back as the same classes, students and rounds", async () => {
  const db = d1Sqlite();
  const { sql, counts, tooBig } = toSql(dump());
  assert.deepEqual(tooBig, []);
  db.raw.exec(sql);
  db.raw.exec(sql);   // re-running it is a fresh copy, not a doubled one
  const back = db.raw.prepare(COUNTS_SQL).get();
  assert.deepEqual({ ...back }, counts);
  assert.deepEqual(counts, { teachers: 1, classes: 1, students: 2, games: 1, homeGames: 1, homeTasks: 1, passes: 1, stars: 63, words: 45 });

  const store = createD1Store(db);
  const [cls] = await store.listClasses("fbUid123");
  assert.equal(cls.code, "TIGER");
  assert.equal(cls.students.length, 2);
  assert.deepEqual(cls.coopBest["4-3"].words, 20);
  assert.deepEqual(await store.classByCode("TIGER"), { teacherId: "fbUid123", classId: "classAAA" });
  const ava = await store.getStudent("fbUid123", "classAAA", "s1");
  assert.equal(ava.stars, 55);
  assert.equal(ava.spent, 10);
  assert.deepEqual(ava.awards, [{ id: "a1", label: "Kind" }]);
  assert.deepEqual(await store.getWords("fbUid123", "classAAA", "s1"), { cat: MON });
  const games = await store.listGames("fbUid123", "classAAA");
  assert.deepEqual(games.map(g => [g.id, g.endedAt, !!g.home]), [["h1", MON + 1, true], ["g1", MON, false]]);
  assert.deepEqual((await store.homeTaskFor("fbUid123", "classAAA", "s1")).game, { tiles: ["A"], solution: { list: [] } });
  assert.equal((await store.getSignin("fbUid123", "classAAA", "s1")).pinShown, true);
  const devices = await store.listDevices("fbUid123", "classAAA");
  assert.equal(devices.length, 1);
});

test("a teacher's first My apps sign-in with the same email takes over their Firebase-era classes", async () => {
  const db = d1Sqlite();
  db.raw.exec(toSql(dump()).sql);
  const auth = teacherAuth({ DB: db, SESSION_SECRET: "test-secret", ACCOUNTS_SECRET: "x" });
  await auth.startSession({ id: "acct-t-9", name: "Rob K", email: "rob@example.com" });
  const store = createD1Store(db);
  assert.deepEqual(await store.listClasses("fbUid123"), []);
  const [cls] = await store.listClasses("acct-t-9");
  assert.equal(cls.name, "3/4B");
  assert.equal((await store.getStudent("acct-t-9", cls.id, "s1")).stars, 55);
  assert.equal((await store.listGames("acct-t-9", cls.id)).length, 2);
  assert.deepEqual(await store.classByCode("TIGER"), { teacherId: "acct-t-9", classId: "classAAA" });
  const t = db.raw.prepare("SELECT * FROM teachers").all();
  assert.equal(t.length, 1);
  assert.equal(t[0].id, "acct-t-9");
  assert.equal(t[0].firebase_uid, "fbUid123");
  assert.equal(JSON.parse(t[0].settings).size, 5, "settings came across");
  // Signing in again changes nothing.
  await auth.startSession({ id: "acct-t-9", name: "Rob K", email: "rob@example.com" });
  assert.equal((await store.listClasses("acct-t-9")).length, 1);
  // Someone else with a different email doesn't get them.
  await auth.startSession({ id: "acct-t-2", name: "Other", email: "other@example.com" });
  assert.deepEqual(await store.listClasses("acct-t-2"), []);
});

test("a My apps token works until the session ends", async () => {
  const db = d1Sqlite();
  let t = 1_000_000_000_000;
  const auth = teacherAuth({ DB: db, SESSION_SECRET: "s3cret", ACCOUNTS_SECRET: "x" }, { now: () => t });
  const tok = await auth.startSession({ id: "acct-1", name: "A", email: "a@x" });
  // What /api/auth/token hands the page, made the same way.
  const app = { routes: [], get(p, h) { this.routes.push(["GET", p, h]); }, post(p, h) { this.routes.push(["POST", p, h]); } };
  auth.routes(app);
  const tokenRoute = app.routes.find(r => r[1] === "/api/auth/token")[2];
  let out;
  const res = { set() { return res; }, status(c) { res.code = c; return res; }, json(b) { out = b; return res; } };
  await tokenRoute({ get: () => `ws_t=${tok}` }, res);
  assert.equal((await auth.verifyTeacher(out.token)).id, "acct-1");
  await assert.rejects(auth.verifyTeacher(out.token.slice(0, -2) + "xx"), { code: "token-invalid" });
  t += 3601 * 1000;
  await assert.rejects(auth.verifyTeacher(out.token), { code: "token-expired" });
});

test("a teacher deleted in My apps has their WordShake data deleted at the next sign-in", async () => {
  const db = d1Sqlite();
  db.raw.exec(toSql(dump()).sql);
  let t = 1_000_000_000_000;
  const feed = [{ deleted: [], next: 3, more: false }, { deleted: [{ kind: "student", id: "x" }, { kind: "teacher", id: "acct-1" }], next: 7, more: false }];
  const asked = [];
  const store = createD1Store(db);
  const auth = teacherAuth({ DB: db, SESSION_SECRET: "s", ACCOUNTS_SECRET: "x" }, {
    now: () => t,
    accountsClient: { merged: async after => ({ merged: [], classes: [], next: after, more: false }), deleted: async after => { asked.push(after); return feed.shift() || { deleted: [], next: after, more: false }; } },
    onTeacherDeleted: id => store.deleteTeacher(id),
    onSignIn: () => my.feeds(),
  });
  const my = createMyApps({ db, store, auth, rooms: () => ({ classBusy: async () => false, signedOut() {} }), now: () => t });
  await auth.startSession({ id: "acct-1", name: "Rob", email: "rob@example.com" });
  assert.equal((await store.listClasses("acct-1")).length, 1, "took over the Firebase-era class");
  await auth.startSession({ id: "acct-2", name: "Other", email: "other@example.com" });
  assert.equal((await store.listClasses("acct-1")).length, 1, "the list is read at most once a minute");
  t += 61e3;
  await auth.startSession({ id: "acct-2", name: "Other", email: "other@example.com" });
  assert.equal((await store.listClasses("acct-1")).length, 0, "acct-1 deleted their My apps account: their classes went");
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM students").get().n, 0);
  assert.deepEqual(asked, [0, 3], "the cursor is kept");
});
