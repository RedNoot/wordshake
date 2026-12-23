import { test } from "node:test";
import assert from "node:assert/strict";
import { d1Sqlite } from "./d1-sqlite.js";
import { createD1Store, mergeDeep, INACTIVE_MS } from "../worker/store-d1.js";
import { ITEM_BY_ID, starsForRound } from "../shared/shop.js";

const T = "teacherA", MON = Date.UTC(2026, 9, 4, 22, 0);
const fresh = (opts) => { const db = d1Sqlite(); return { db, store: createD1Store(db, opts) }; };
const students = [{ id: "s1", name: "Ava" }, { id: "s2", name: "Ben" }];
const record = (players, extra = {}) => ({ settings: { phSound: null }, available: {}, players, ...extra });
const played = (score, words) => ({ name: "x", score, words, bySpelling: {}, spotted: {} });
Object.assign(ITEM_BY_ID, { "test-fox": { id: "test-fox", slot: "avatar", name: "Fox", emoji: "🦊", price: 10 } });

test("merging works like Firestore's set with merge: maps by key, the rest replaced", () => {
  assert.deepEqual(mergeDeep({ a: { x: 1, y: 2 }, list: [1, 2], n: 1 }, { a: { y: 3 }, list: [9], m: 2 }), { a: { x: 1, y: 3 }, list: [9], n: 1, m: 2 });
});

test("teachers are added on first sign-in and keep their settings, without the old theme", async () => {
  const { store } = fresh();
  assert.deepEqual(await store.loadTeacher({ id: T, name: "Rob", email: "r@x" }), { name: "Rob", isNew: true, settings: null });
  await store.saveSettings(T, { size: 5, theme: "old" });
  await store.saveSettings(T, { minLen: 4 });
  assert.deepEqual(await store.loadTeacher({ id: T, name: "Rob K", email: "r@x" }), { name: "Rob K", isNew: false, settings: { size: 5, minLen: 4 } });
});

test("classes: made with a code, found by code, codes can't be shared, sorted by name", async () => {
  const { store } = fresh();
  const a = await store.createClass(T, { name: "4B", code: "TIGER", students, homePlay: true });
  assert.match(a.id, /^[A-Za-z0-9]{20}$/);
  const b = await store.createClass(T, { name: "3A", code: null, students: [], homePlay: false });
  assert.ok(b.code, "a code is made up when there's none");
  assert.deepEqual(await store.createClass("teacherB", { name: "X", code: "TIGER", students: [], homePlay: true }), { error: "code-taken" });
  assert.deepEqual(await store.classByCode("TIGER"), { teacherId: T, classId: a.id });
  assert.deepEqual((await store.listClasses(T)).map(c => c.name), ["3A", "4B"]);
  assert.equal(await store.countClasses(T), 2);
  const upd = await store.updateClass(T, a.id, { name: "4B", code: "LION", students, homePlay: true });
  assert.equal(upd.code, "LION");
  assert.equal(await store.classByCode("TIGER"), null, "the old code is free again");
  assert.deepEqual(await store.updateClass(T, "nope", { name: "Y", code: "ZEBRA", students: [], homePlay: true }), { error: "class-not-found" });
  const got = await store.getClass(T, b.id);
  assert.equal(got.homePlay, false);
});

test("a round is saved once and folded into every player's summary", async () => {
  const { store } = fresh();
  const cls = await store.createClass(T, { name: "4B", code: "TIGER", students, homePlay: true });
  const rec = record({ s1: played(12, ["cat", "cats"]), s2: played(3, ["at"]) });
  const out = await store.saveRound(T, cls.id, "g1", rec, MON);
  assert.equal(out.status, "saved");
  assert.equal(out.summaries.s1.rounds, 1);
  assert.equal(out.earned.s1.stars, starsForRound(12));
  assert.deepEqual(await store.saveRound(T, cls.id, "g1", rec, MON), { status: "already-saved" });
  assert.deepEqual(await store.saveRound(T, "gone", "g2", rec, MON), { status: "no-class" });
  const s1 = await store.getStudent(T, cls.id, "s1");
  assert.equal(s1.rounds, 1);
  assert.equal(s1.words, 2);
  const games = await store.listGames(T, cls.id);
  assert.equal(games.length, 1);
  assert.equal(games[0].id, "g1");
  assert.equal(games[0].endedAt, MON);
  // The word jar has the round's words.
  assert.deepEqual(Object.keys(await store.getWords(T, cls.id, "s1")).sort(), ["cat", "cats"]);
});

test("rounds saved at the same moment both count (no lost update)", async () => {
  const { store } = fresh();
  const cls = await store.createClass(T, { name: "4B", code: "TIGER", students, homePlay: true });
  await Promise.all([1, 2, 3, 4].map(n => store.saveRound(T, cls.id, `g${n}`, record({ s1: played(5, [`w${n}`]) }), MON + n)));
  assert.equal((await store.getStudent(T, cls.id, "s1")).rounds, 4);
});

test("the shop can't spend the same stars twice", async () => {
  const { store } = fresh();
  const cls = await store.createClass(T, { name: "4B", code: "TIGER", students, homePlay: true });
  await store.saveRound(T, cls.id, "g1", record({ s1: played(30, ["cat"]) }), MON);
  const stars = (await store.getStudent(T, cls.id, "s1")).stars;
  ITEM_BY_ID["test-fox"].price = Math.floor(stars / 2) + 1;   // enough stars for one fox, not two
  const res = await Promise.all([store.buyItem(T, cls.id, "s1", "test-fox", MON), store.buyItem(T, cls.id, "s1", "test-fox", MON)]);
  assert.equal(res.filter(r => r.ok).length, 1, JSON.stringify(res));
  assert.equal((await store.getStudent(T, cls.id, "s1")).spent, ITEM_BY_ID["test-fox"].price);
  assert.equal((await store.equipItem(T, cls.id, "s1", "avatar", "test-fox")).ok, true);
});

test("awards, home game and secret pictures", async () => {
  const { store } = fresh();
  const cls = await store.createClass(T, { name: "4B", code: "TIGER", students: students.map(s => ({ ...s, pin: [1, 2, 3] })), homePlay: true });
  assert.equal((await store.addAward(T, cls.id, "s1", { id: "a1", emoji: "⭐", label: "Kind" }, 1)).ok, true);
  assert.deepEqual(await store.addAward(T, cls.id, "s1", { id: "a2", emoji: "⭐", label: "Kind" }, 1), { error: "too-many-awards" });
  await store.removeAward(T, cls.id, "s1", "a1");
  assert.deepEqual((await store.getStudent(T, cls.id, "s1")).awards, []);

  const { task } = await store.setHomeTask(T, cls.id, { size: 4 }, { tiles: ["A"], solution: { list: [] } }, MON);
  assert.equal((await store.getClass(T, cls.id)).homeTask.id, task.id);
  assert.deepEqual((await store.homeTaskFor(T, cls.id, "s1")).game, { tiles: ["A"], solution: { list: [] } });
  await store.saveRound(T, cls.id, "h1", record({ s1: played(4, ["a"]) }, { task: task.id, boardWords: 9 }), MON, { home: true });
  assert.equal((await store.homeTaskFor(T, cls.id, "s1")).done, true);
  assert.equal((await store.homeTaskResults(T, cls.id, task.id)).s1.score, 4);
  assert.equal((await store.listGames(T, cls.id))[0].home, true);
  await store.clearHomeTask(T, cls.id, MON);
  assert.equal(await store.homeTaskFor(T, cls.id, "s1"), null);

  await store.setSignin(T, cls.id, "s2", { pinFails: 3, pinShown: true, junk: 1 });
  assert.equal((await store.getSignin(T, cls.id, "s2")).pinFails, 3);
  assert.equal((await store.resetPin(T, cls.id, "s2", [4, 5, 6])).ok, true);
  assert.equal((await store.getSignin(T, cls.id, "s2")).pinShown, false);
  assert.deepEqual((await store.getClass(T, cls.id)).students.find(s => s.id === "s2").pin, [4, 5, 6]);
  assert.deepEqual(await store.resetPin(T, cls.id, "nobody", [1, 2, 3]), { error: "student-not-found" });
});

test("signed-in devices: a pass finds its student, 5 devices at most, signing out one or all", async () => {
  const { store } = fresh();
  const owner = { teacherId: T, classId: "c1", studentId: "s1" };
  const passes = [];
  for (let i = 0; i < 6; i++) passes.push(await store.createPass(owner, `iPad ${i}`, MON + i));
  assert.equal(await store.passOwner(passes[0], MON), null, "the device used longest ago made way");
  assert.deepEqual(await store.passOwner(passes[5], MON), owner);
  const devices = await store.listDevices(T, "c1");
  assert.equal(devices.length, 5);
  assert.match(devices[0].id, /^[0-9a-f]{64}$/);
  await store.forgetDevices(T, "c1", "s1", devices[0].id);
  assert.equal((await store.listDevices(T, "c1")).length, 4);
  await store.forgetPass(passes[5]);
  assert.equal(await store.passOwner(passes[5], MON), null);
  await store.forgetDevices(T, "c1");
  assert.equal((await store.listDevices(T, "c1")).length, 0);
});

test("deleting a class, unused classes and a whole teacher take everything with them", async () => {
  let signedOut = null;
  const { store, db } = fresh({ deleteSignIn: async id => { signedOut = id; } });
  const cls = await store.createClass(T, { name: "4B", code: "TIGER", students, homePlay: true });
  await store.saveRound(T, cls.id, "g1", record({ s1: played(4, ["a"]) }), MON);
  await store.createPass({ teacherId: T, classId: cls.id, studentId: "s1" }, "iPad", MON);
  await store.deleteClass(T, cls.id);
  for (const table of ["classes", "students", "games", "student_passes"]) {
    assert.equal(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }

  const old = await store.createClass(T, { name: "Old", code: "OWL", students, homePlay: true });
  db.raw.prepare("UPDATE classes SET active_at = ? WHERE id = ?").run(MON - INACTIVE_MS - 1, old.id);
  assert.deepEqual(await store.removeInactiveClasses(MON), [{ teacherId: T, classId: old.id }]);
  assert.deepEqual(await store.removeInactiveClasses(MON + 1000), [], "at most once a day");

  await store.loadTeacher({ id: T, name: "Rob", email: "r@x" });
  await store.createClass(T, { name: "New", code: "EMU", students, homePlay: true });
  await store.liveRoomStore.save(T, { code: "ABCD", createdAt: MON, data: JSON.stringify({ code: "ABCD" }) });
  await store.deleteTeacher(T);
  assert.equal(await store.countClasses(T), 0);
  assert.equal(await store.liveRoomStore.byTeacher(T), null);
  assert.equal(signedOut, T);
});

test("live rooms: one per teacher, found by teacher or code", async () => {
  const { store } = fresh();
  await store.liveRoomStore.save(T, { code: "ABCD", createdAt: MON, data: JSON.stringify({ code: "ABCD", n: 1 }) });
  await store.liveRoomStore.save(T, { code: "WXYZ", createdAt: MON + 1, data: JSON.stringify({ code: "WXYZ", n: 2 }) });
  assert.equal((await store.liveRoomStore.byTeacher(T)).n, 2);
  assert.equal(await store.liveRoomStore.byCode("ABCD"), null);
  await store.liveRoomStore.remove(T, "ABCD");
  assert.equal((await store.liveRoomStore.byCode("WXYZ")).n, 2, "removing an old code leaves the new room");
  await store.liveRoomStore.removeOlder(MON + 2);
  assert.equal(await store.liveRoomStore.byTeacher(T), null);
});
