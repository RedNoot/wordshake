import { test } from "node:test";
import assert from "node:assert/strict";
import { world as start, oldClass, record, MON, P1, P2 } from "./my-apps-world.js";
import { MY_APPS, INACTIVE_MS } from "../worker/store-d1.js";
import { combine } from "../worker/my-apps.js";
import { AccountsError } from "../worker/accounts/server.js";
import { restoreRoom } from "../server/lib/snapshot.js";

/*
 * Classes shared with My apps, with a pretend My apps (its rules copied small) and everything else real: the store,
 * the routes, the live rooms over a real connection. scripts/my-apps-check.mjs does it against the real one.
 */
const no = (status, err, extra = {}) => { throw new AccountsError(status, { err, ...extra }); };
function pretendMyApps() {
  let n = 0;
  const id = p => `${p}-_${String(++n).padStart(4, "0")}`;   // like the real ones: "-" and "_" too
  const m = { classes: new Map(), imports: new Map(), deletions: [], merges: [], codes: new Map(), held: [], calls: [], down: false, onImport: null, failAfterImport: false };
  const T = token => { if (!m.codes.has(token)) no(401, "teacher-token"); return m.codes.get(token); };
  const here = (token, cid) => { const c = m.classes.get(cid), t = T(token); if (!c || c.binned || !c.teachers.includes(t)) no(404, "no-class"); return c; };
  const byCode = code => [...m.classes.values()].find(c => c.code === code && !c.binned) || no(404, "no-class");
  const client = {
    swapCode: async code => m.play || no(400, "bad"),
    deleted: async (after = 0, limit = 500) => { const rows = m.deletions.slice(after, after + limit); return { deleted: rows, next: after + rows.length, more: m.deletions.length > after + limit }; },
    // Five at a time unless asked for more, like the real one.
    merged: async (after = 0, limit = 5) => { const rows = m.merges.slice(after, after + limit); return { merged: rows.filter(r => !r.class), classes: rows.filter(r => r.class), next: after + rows.length, more: m.merges.length > after + limit }; },
    reserveCodes: async codes => { m.held.push(...codes); return { held: codes.length, taken: [] }; },
    classes: async token => {
      const t = T(token);
      return { classes: [...m.classes.values()].filter(c => !c.binned && c.teachers.includes(t)).map(c => ({ id: c.id, name: c.name, code: c.code, students: c.students.length, mine: c.teachers[0] === t || !c.school, school_id: c.school ? "S" : null, owner: c.teachers[0], owner_id: c.teachers[0], shared: !!c.shared, can_delete: c.teachers[0] === t && !c.shared, plan: c.shared ? "school" : "free", levels: [3] })), school: m.school ? { id: "S", name: "School", role: "teacher", plan: "school" } : null, can_make: !m.school };
    },
    roster: async (token, cid) => ({ students: here(token, cid).students.map(s => ({ id: s.id, name: s.name, pictures: s.pin, learning: s.shown < 3, locked_until: null })) }),
    join: async code => { const c = byCode(code); return { class: { id: c.id, name: c.name }, pictures: true, students: c.students.map(s => ({ id: s.id, name: s.name })) }; },
    pick: async (code, sid, taps) => {
      const s = byCode(code).students.find(x => x.id === sid) || no(404, "no-student");
      if (taps == null) return { need: "pictures", learning: s.shown < 3, pictures: s.shown < 3 ? s.pin : undefined, locked_until: null };
      if (String(taps) !== String(s.pin)) no(401, "wrong", { left: 4 });
      return { token: "t", student: s };
    },
    importClass: async (token, b) => {
      const t = T(token), key = `${t}/${b.old_id}`;
      if (m.onImport) await m.onImport(b);
      if (!m.imports.has(key)) {
        const taken = [...m.classes.values()].some(c => c.code === b.code);
        const c = { id: id("c"), name: b.name, code: taken ? `NEW${++n}X` : b.code, teachers: [t], students: b.students.map(s => ({ id: id("s"), name: s.name, pin: s.pictures, shown: s.shown || 0 })) };
        m.classes.set(c.id, c);
        m.imports.set(key, { class_id: c.id, students: Object.fromEntries(b.students.map((s, i) => [s.old_id, c.students[i].id])), clashes: [] });
      }
      const r = m.imports.get(key), c = m.classes.get(r.class_id);
      if (m.failAfterImport) { m.failAfterImport = false; throw new Error("the line dropped"); }
      return { ...r, code: c ? c.code : null, code_changed: !!c && c.code !== b.code, gone: !c, binned: !!(c && c.binned) };
    },
    makeClass: async (token, b) => { const c = { id: id("c"), name: b.name, code: b.code || `CODE${++n}`, teachers: [T(token)], students: [] }; m.classes.set(c.id, c); return c; },
    renameClass: async (token, cid, name) => { here(token, cid).name = name; },
    newCode: async (token, cid, code) => { if ([...m.classes.values()].some(c => c.code === code)) no(409, "code-taken"); here(token, cid).code = code; return { code }; },
    addStudents: async (token, cid, names, { keep_both = false } = {}) => {
      const c = here(token, cid), skipped = [], added = [];
      for (const name of names) if (!keep_both && c.students.some(s => s.name === name)) skipped.push(name); else { const s = { id: id("s"), name: c.students.some(s => s.name === name) ? `${name} 2` : name, pin: [4, 5, 6], shown: 0 }; c.students.push(s); added.push(s); }
      return { added, skipped, skipped_typed: skipped };
    },
    renameStudent: async (token, cid, sid, name) => { (here(token, cid).students.find(s => s.id === sid) || no(404, "no-student")).name = name; },
    removeStudent: async (token, cid, sid) => { const c = here(token, cid); if (!c.students.some(s => s.id === sid)) no(404, "no-student"); c.students = c.students.filter(s => s.id !== sid); return { binned: true }; },
    setPictures: async (token, cid, sid) => { Object.assign(here(token, cid).students.find(s => s.id === sid), { pin: [7, 8, 9], shown: 0 }); },
    unlock: async () => ({ ok: true }),
    deleteClass: async (token, cid) => { const c = here(token, cid); if (c.shared) no(409, "shared-class"); c.binned = true; },
  };
  m.client = Object.fromEntries(Object.entries(client).map(([k, f]) => [k, async (...a) => { m.calls.push(k); if (m.down) throw new Error("no answer"); return f(...a); }]));
  return m;
}

const world = t => start(t, pretendMyApps());
const stars = async (w, c, id) => (await w.store.getStudent(MY_APPS, c, id) || {}).stars;

test("a class moves whole: codes, pictures, stars, rounds, word jars and signed-in devices", async t => {
  const w = await world(t), old = await oldClass(w, "T1");
  await w.store.saveSettings("T1", { classId: old.id });
  await w.store.setSignin("T1", old.id, "a-1", { pinShown: true, pinPractised: 3 });
  const pass = await w.store.createPass({ teacherId: "T1", classId: old.id, studentId: "a-1" }, "iPad", MON);
  const before = await w.store.getStudent("T1", old.id, "a-1");
  const a = await w.signIn("T1");
  assert.equal((await a.call("GET", "/api/my-apps")).body.toMove, 1);
  const out = (await a.call("POST", "/api/my-apps/move")).body;
  assert.deepEqual([out.left, out.more, out.moved.code, out.moved.oldCode, out.moved.students], [0, false, "TIGER", null, 2]);
  assert.deepEqual(w.my.held, ["TIGER"], "the code was held first");
  const list = (await a.call("GET", "/api/classes")).body;
  assert.equal(list.length, 1);
  const c = list[0], ava = c.students.find(s => s.name === "Ava");
  assert.ok(c.myApps && c.boss && c.code === "TIGER" && !("pin" in ava), "pictures aren't in the list");
  assert.deepEqual({ ...await w.store.getStudent(MY_APPS, c.id, ava.id) }, { ...before });
  assert.deepEqual(Object.keys(await w.store.getWords(MY_APPS, c.id, ava.id)).sort(), ["at", "cat"]);
  const g = (await a.call("GET", `/api/classes/${c.id}/games`)).body;
  assert.ok(g.games[0].players[ava.id] && !g.games[0].players["a-1"] && g.summaries[ava.id].stars === before.stars);
  assert.deepEqual(await w.store.passOwner(pass, MON), { teacherId: MY_APPS, classId: c.id, studentId: ava.id });
  assert.equal((await a.call("GET", "/api/me")).body.settings.classId, c.id);
  assert.equal(w.my.classes.get(c.id).students[0].shown, 3);
  assert.equal(await w.store.classByCode("TIGER"), null, "the code belongs to My apps now");
  assert.equal((await a.call("GET", `/api/classes/${old.id}/games`)).status, 404);
  assert.equal((await a.call("POST", "/api/my-apps/move")).body.left, 0, "nothing left to move");
});

test("a move that breaks between My apps and here is finished by asking again, once only", async t => {
  const w = await world(t);
  await oldClass(w, "T1");
  const a = await w.signIn("T1");
  w.my.failAfterImport = true;
  assert.notEqual((await a.call("POST", "/api/my-apps/move").catch(() => ({ status: 500 }))).status, 200);
  assert.equal((await w.store.listClasses("T1")).length, 1, "the old class still works");
  const m = (await a.call("POST", "/api/my-apps/move")).body.moved;
  assert.equal(w.my.classes.size, 1);
  assert.equal(await stars(w, m.id, Object.values([...w.my.imports.values()][0].students)[0]), (await w.store.getStudent("T1", m.from, "a-1")).stars);
});

test("a round saved while My apps is answering isn't lost, nor one saved after the move under the old ids", async t => {
  const w = await world(t), old = await oldClass(w, "T1"), a = await w.signIn("T1");
  w.my.onImport = async () => { await w.store.saveRound("T1", old.id, "g2", record({ "a-1": 20 }), MON + 1); };
  const m = (await a.call("POST", "/api/my-apps/move")).body.moved, ids = [...w.my.imports.values()][0].students;
  const old2 = (await w.store.getStudent("T1", old.id, "a-1")).stars;
  assert.equal(await stars(w, m.id, ids["a-1"]), old2);
  const late = await w.store.saveRound("T1", old.id, "g3", record({ "a-1": 20 }), MON + 2);
  assert.ok(late.status === "saved" && late.earned["a-1"], "answered with the ids the room knows");
  assert.ok(await stars(w, m.id, ids["a-1"]) > old2);
  assert.equal((await w.store.saveRound("T1", old.id, "g3", record({ "a-1": 20 }), MON + 2)).status, "already-saved");
});

test("a class being played waits, and the others move", async t => {
  const w = await world(t), old = await oldClass(w, "T1");
  await w.store.createClass("T1", { name: "5C", code: "ZEBRA", students: [{ id: "z", name: "Zed", pin: P1 }], homePlay: true });
  const a = await w.signIn("T1"), host = w.device();
  assert.ok((await host.call("host:open", { idToken: a.bearer, classId: old.id })).ok);
  const one = (await a.call("POST", "/api/my-apps/move")).body;
  assert.deepEqual([one.moved && one.moved.name, one.waiting, one.more], ["5C", one.waiting, one.left > one.waiting.length]);
  assert.deepEqual((await a.call("POST", "/api/my-apps/move")).body, { moved: null, left: 1, waiting: ["4B"], stuck: [], more: false });
  await host.call("host:close");
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await a.call("POST", "/api/my-apps/move")).body.moved.name, "4B");
});

test("two teachers of one class share its stars, and can both have a game open", async t => {
  const w = await world(t);
  w.my.classes.set("sh-_1", { id: "sh-_1", name: "3/4 Rose", code: "ROSES", teachers: ["T1", "T2"], shared: true, students: [{ id: "k-_1", name: "Kit", pin: P1, shown: 3 }] });
  const [a, b, x] = [await w.signIn("T1"), await w.signIn("T2"), await w.signIn("T3")];
  for (const p of [a, b, x]) await p.call("GET", "/api/my-apps");
  await w.store.saveRound(MY_APPS, "sh-_1", "r1", record({ "k-_1": 30 }), MON);
  const see = async p => (await p.call("GET", "/api/classes/sh-_1/games")).body.summaries?.["k-_1"].stars;
  assert.ok(await see(a) > 0 && await see(a) === await see(b));
  assert.equal((await x.call("GET", "/api/classes/sh-_1/games")).status, 404, "knowing the id opens nothing");
  assert.equal((await x.call("POST", "/api/classes/sh-_1/students/k-_1/awards", { preset: "kind" })).status, 404);
  assert.equal((await w.device().call("host:open", { idToken: x.bearer, classId: "sh-_1" })).error, "class-not-found");

  const h1 = w.device(), h2 = w.device(), kid = w.device();
  const r1 = await h1.call("host:open", { idToken: a.bearer, classId: "sh-_1" });
  assert.deepEqual((await kid.call("student:class", { code: "roses" })).roster, [{ id: "k-_1", name: "Kit" }]);
  assert.equal((await kid.call("student:signin", { code: "ROSES", studentId: "k-_1" })).error, "need-pin");
  assert.equal((await kid.call("student:signin", { code: "ROSES", studentId: "k-_1", pin: P2 })).left, 4);
  const inn = await kid.call("student:signin", { code: "ROSES", studentId: "k-_1", pin: P1 });
  assert.ok(inn.ok && inn.room && inn.balance > 0);
  const told = kid.next("class:room");
  await new Promise(r => setTimeout(r, 5));
  const r2 = await h2.call("host:open", { idToken: b.bearer, classId: "sh-_1" });
  assert.ok(r1.ok && r2.ok);
  const newest = (await told).code;
  assert.notEqual(newest, inn.room);
  const back = kid.next("class:room");
  await h2.call("host:close");
  assert.equal((await back).code, inn.room, "the other game is still open, so the device is sent there");
  assert.ok((await kid.call("player:join", { code: inn.room, me: true })).ok);
});

test("a teacher edits the list from WordShake, and a stale page can't undo someone else's change", async t => {
  const w = await world(t), a = await w.signIn("T1");
  await a.call("GET", "/api/my-apps");
  const made = (await a.call("POST", "/api/my-apps/classes", { name: "3A", code: "lions5", add: ["Mia", "Mia", "Leo"] })).body;
  assert.deepEqual([made.class.code, made.class.students.length, made.skipped], ["LIONS5", 2, ["Mia"]]);
  const id = made.class.id, [mia, leo] = made.class.students;
  await w.my.client.addStudents(a.acct, id, ["Zoe"]);   // in My apps, meanwhile
  const put = await a.call("PUT", `/api/my-apps/classes/${id}`, { name: "3A Reds", add: ["Noa"], rename: { [mia.id]: "Mia K" }, remove: [leo.id], homePlay: false });
  assert.deepEqual(put.body.class.students.map(s => s.name), ["Mia K", "Zoe", "Noa"]);
  assert.deepEqual([put.body.class.name, put.body.class.homePlay], ["3A Reds", false]);
  // The same name again: left out, until the teacher says it's another child.
  assert.deepEqual((await a.call("PUT", `/api/my-apps/classes/${id}`, { add: ["Zoe"] })).body.skipped, ["Zoe"]);
  const both = (await a.call("PUT", `/api/my-apps/classes/${id}`, { add: ["Zoe"], keepBoth: true })).body;
  assert.deepEqual([both.skipped, both.class.students.map(s => s.name)], [[], ["Mia K", "Zoe", "Noa", "Zoe 2"]]);
  await a.call("PUT", `/api/my-apps/classes/${id}`, { remove: [both.class.students[3].id] });
  await a.call("POST", "/api/my-apps/classes", { name: "Other", code: "TAKEN" });
  const bad = await a.call("PUT", `/api/my-apps/classes/${id}`, { name: "Nope", code: "TAKEN" });
  assert.deepEqual([bad.status, bad.body.error, bad.body.class.name], [409, "code-taken", "3A Reds"]);
  assert.deepEqual((await a.call("POST", `/api/classes/${id}/students/${mia.id}/pictures`)).body.pin, [7, 8, 9]);
  assert.equal((await a.call("GET", `/api/classes/${id}/signin`)).body.students.length, 3);
});

test("without My apps' token, looking works, and edits ask for it", async t => {
  const w = await world(t), a = await w.signIn("T1");
  await a.call("GET", "/api/my-apps");
  const id = (await a.call("POST", "/api/my-apps/classes", { name: "3A", add: ["Mia"] })).body.class.id;
  const later = await w.signIn("T1", { token: false });
  assert.equal((await later.call("GET", "/api/classes")).body.length, 1);
  for (const [m, p] of [["PUT", `/api/my-apps/classes/${id}`], ["POST", "/api/my-apps/classes"], ["POST", "/api/my-apps/move"], ["DELETE", `/api/my-apps/classes/${id}`]]) {
    assert.deepEqual(await later.call(m, p, { name: "x" }), { status: 409, body: { error: "my-apps-sign-in" } }, `${m} ${p}`);
  }
  assert.equal((await later.call("GET", "/api/my-apps")).body.renew, false, "read minutes ago");
  w.clock.t += 13 * 3600e3;
  const tomorrow = await w.signIn("T1", { token: false });
  assert.equal((await tomorrow.call("GET", "/api/my-apps")).body.renew, true);
  w.my.down = true;
  w.clock.t += 120e3;
  assert.equal((await tomorrow.call("GET", "/api/my-apps")).body.renew, false, "never sent to a site that isn't answering");
  assert.ok((await w.device().call("host:open", { idToken: tomorrow.bearer, classId: id })).ok, "a lesson starts without My apps");
  w.clock.t += 7 * 86400e3;
  const week = await w.signIn("T1", { token: false });
  assert.equal((await week.call("GET", "/api/classes")).body.length, 0, "a list nobody has read for a week opens nothing");
});

test("remove: the bin when it's only here, off my own list when other apps use it. Stars are cleared by the owner only", async t => {
  const w = await world(t);
  w.my.classes.set("sh1", { id: "sh1", name: "Rose", code: "ROSES", teachers: ["T1", "T2"], shared: true, students: [{ id: "k1", name: "Kit", pin: P1, shown: 3 }] });
  const a = await w.signIn("T1"), b = await w.signIn("T2");
  for (const p of [a, b]) await p.call("GET", "/api/my-apps");
  await a.call("GET", "/api/my-apps/classes/sh1");
  await w.store.saveRound(MY_APPS, "sh1", "r1", record({ k1: 30 }), MON);
  assert.deepEqual((await b.call("DELETE", "/api/my-apps/classes/sh1")).body, { ok: true, hidden: true });
  assert.equal((await b.call("GET", "/api/classes")).body.length, 0);
  await b.call("GET", "/api/my-apps");
  assert.deepEqual((await b.call("GET", "/api/my-apps")).body.choices.map(c => [c.id, c.on]), [["sh1", false]], "it stays off after the list is read again");
  assert.equal((await a.call("GET", "/api/classes")).body.length, 1);
  await b.call("PUT", "/api/my-apps/chosen", { ids: ["sh1", "not-mine"] });
  assert.equal((await b.call("GET", "/api/classes")).body[0].students.length, 1);
  assert.ok(await stars(w, "sh1", "k1") > 0);
  assert.equal((await b.call("POST", "/api/my-apps/classes/sh1/clear")).status, 403);
  assert.equal((await a.call("POST", "/api/my-apps/classes/sh1/clear")).status, 200);
  assert.equal(await stars(w, "sh1", "k1"), undefined);
  assert.equal((await a.call("GET", "/api/classes")).body[0].students.length, 1, "the class is still there");
  const mine = (await a.call("POST", "/api/my-apps/classes", { name: "Mine" })).body.class.id;
  assert.deepEqual((await a.call("DELETE", `/api/my-apps/classes/${mine}`)).body, { ok: true, binned: true });
  assert.ok(w.my.classes.get(mine).binned);
});

test("a paid school: a teacher's own classes are on their list, and the others wait in the picker", async t => {
  const w = await world(t);
  w.my.school = true;
  for (const [id, own] of [["p1", "T1"], ["p2", "T9"]]) w.my.classes.set(id, { id, name: id, code: `${id}KANGA`.toUpperCase(), teachers: [own, "T1"], school: true, shared: true, students: [{ id: `k${id}`, name: "Kit", pin: P1, shown: 3 }] });
  const a = await w.signIn("T1"), look = (await a.call("GET", "/api/my-apps")).body;
  assert.deepEqual([look.canMake, look.school.paid, look.choices.map(c => [c.id, c.mine, c.on])], [false, true, [["p1", true, true], ["p2", false, false]]]);
  assert.deepEqual((await a.call("GET", "/api/classes")).body.map(c => c.id), ["p1"]);
  assert.equal((await a.call("GET", "/api/classes/p2/games")).status, 404);
  await a.call("PUT", "/api/my-apps/chosen", { ids: ["p2"] });
  await a.call("GET", "/api/my-apps");
  assert.deepEqual((await a.call("GET", "/api/classes")).body.map(c => [c.id, c.students.length]), [["p2", 1]], "their choice stands after the list is read again");
});

test("a child missing from a list keeps their stars, and they follow them to another class", async t => {
  const w = await world(t);
  w.my.classes.set("c1", { id: "c1", name: "A", code: "AAAAA", teachers: ["T1"], students: [{ id: "k1", name: "Kit", pin: P1, shown: 3 }] });
  w.my.classes.set("c2", { id: "c2", name: "B", code: "BBBBB", teachers: ["T1"], students: [] });
  const a = await w.signIn("T1");
  await a.call("GET", "/api/my-apps");
  await a.call("GET", "/api/my-apps/classes/c1");
  await w.store.saveRound(MY_APPS, "c1", "r1", record({ k1: 30 }), MON);
  const pass = await w.store.createPass({ teacherId: MY_APPS, classId: "c1", studentId: "k1" }, "iPad", MON), had = await stars(w, "c1", "k1");
  const words = await w.store.getWords(MY_APPS, "c1", "k1");
  w.my.classes.get("c2").students = w.my.classes.get("c1").students.splice(0);
  for (const c of ["c1", "c2"]) await a.call("GET", `/api/my-apps/classes/${c}`);
  assert.equal(await stars(w, "c2", "k1"), had);
  assert.deepEqual(await w.store.getWords(MY_APPS, "c2", "k1"), words);
  assert.equal((await w.store.passOwner(pass, MON)).classId, "c2", "their iPad is still signed in");
  assert.deepEqual(Object.keys((await a.call("GET", "/api/classes/c1/games")).body.summaries), []);
});

test("deleted in My apps: the student is gone everywhere, their old WordShake rows too", async t => {
  const w = await world(t);
  await oldClass(w, "T1");
  const a = await w.signIn("T1"), m = (await a.call("POST", "/api/my-apps/move")).body.moved, ids = [...w.my.imports.values()][0].students;
  w.my.deletions.push({ kind: "student", id: ids["a-1"] });
  assert.equal((await w.http("POST", "/api/accounts/poke")).status, 200);
  const everything = () => ["students", "games", "classes", "student_passes", "id_map"].flatMap(tb => w.db.raw.prepare(`SELECT * FROM ${tb}`).all()).map(r => JSON.stringify(r)).join("\n");
  for (const gone of [ids["a-1"], "a-1", "Ava"]) assert.ok(!everything().includes(`"${gone}"`) && !everything().includes(`\\"${gone}\\"`), `${gone} is still somewhere`);
  assert.ok(await stars(w, m.id, ids["b_2"]) > 0, "Ben's stars are untouched");
  w.my.deletions.push({ kind: "class", id: m.id }, { kind: "student", id: ids["b_2"] });
  await w.http("POST", "/api/accounts/poke");
  for (const tb of ["students", "games", "classes", "class_access", "id_map"]) assert.equal(w.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n, 0, tb);
});

test("two copies of a class become one: stars add up, and a class being played waits for its turn", async t => {
  const w = await world(t);
  for (const [c, s] of [["c1", "k1"], ["c2", "k2"]]) w.my.classes.set(c, { id: c, name: c, code: `${c}ZZZ`.toUpperCase(), teachers: ["T1"], students: [{ id: s, name: "Kit", pin: P1, shown: 3 }] });
  const a = await w.signIn("T1");
  await a.call("GET", "/api/my-apps");
  for (const c of ["c1", "c2"]) await a.call("GET", `/api/my-apps/classes/${c}`);
  await w.store.saveRound(MY_APPS, "c1", "r1", record({ k1: 30 }), MON);
  await w.store.saveRound(MY_APPS, "c2", "r2", record({ k2: 20 }), MON);
  const total = await stars(w, "c1", "k1") + await stars(w, "c2", "k2");
  w.my.merges.push({ from: "k2", to: "k1" }, { class: true, from: "c2", to: "c1" });
  w.my.deletions.push({ kind: "student", id: "k2" }, { kind: "class", id: "c2" });
  w.my.classes.delete("c2");
  const host = w.device();
  await host.call("host:open", { idToken: a.bearer, classId: "c1" });
  await w.http("POST", "/api/accounts/poke");
  assert.ok(await stars(w, "c2", "k2") > 0, "waiting: nothing joined, and nothing deleted");
  await host.call("host:close");
  await new Promise(r => setTimeout(r, 50));
  for (let i = 0; i < 2; i++) await w.http("POST", "/api/accounts/poke");
  assert.equal(await stars(w, "c1", "k1"), total);
  assert.equal((await w.store.listGames(MY_APPS, "c1")).filter(g => g.players.k1).length, 2);
  assert.equal(await w.store.getClass(MY_APPS, "c2"), null);
});

test("a long queue of joins: nothing is deleted until every one is done, so the old class's games are safe", async t => {
  const w = await world(t);
  const kids = p => Array.from({ length: 28 }, (_, i) => ({ id: `${p}${i}`, name: `Kid ${i}`, pin: P1, shown: 3 }));
  for (const c of ["c1", "c2"]) w.my.classes.set(c, { id: c, name: c, code: `${c}ZZZ`.toUpperCase(), teachers: ["T1"], students: kids(c === "c1" ? "a" : "b") });
  const a = await w.signIn("T1");
  await a.call("GET", "/api/my-apps");
  for (const c of ["c1", "c2"]) await a.call("GET", `/api/my-apps/classes/${c}`);
  const score = p => Object.fromEntries(kids(p).map((k, i) => [k.id, 10 + i]));
  await w.store.saveRound(MY_APPS, "c1", "r1", record(score("a")), MON);
  await w.store.saveRound(MY_APPS, "c2", "r2", record(score("b")), MON);
  const total = await stars(w, "c1", "a5") + await stars(w, "c2", "b5");
  // 400 joins of children WordShake never met, then this class's, then the emptied copy on the deletions list.
  w.my.merges.push(...Array.from({ length: 400 }, (_, i) => ({ from: `x${i}`, to: `y${i}` })), ...kids("b").map((k, i) => ({ from: k.id, to: `a${i}` })), { class: true, from: "c2", to: "c1" });
  w.my.deletions.push({ kind: "class", id: "c2" });
  w.my.classes.delete("c2");
  const poke = async () => (await (await w.http("POST", "/api/accounts/poke")).json()).more;
  assert.equal(await poke(), true);
  assert.equal((await w.store.listGames(MY_APPS, "c2")).length, 1, "still waiting: the old class is untouched");
  let n = 1;
  while (await poke()) assert.ok(++n < 10);
  const games = await w.store.listGames(MY_APPS, "c1");
  assert.equal(games.length, 2);
  for (const g of games) assert.deepEqual(Object.keys(g.players).sort(), kids("a").map(k => k.id).sort());
  assert.equal(await stars(w, "c1", "a5"), total);
  assert.equal(await w.store.getClass(MY_APPS, "c2"), null);
});

test("combining two copies of a child", () => {
  const out = combine({ name: "Kit", stars: 5, spent: 2, bestScore: 9, weeks: ["2026-W41"], trophies: { a: 5 }, bank: { cat: 5 }, stickers: { ai: { ai: 1 } }, awards: [{ id: "1" }], equipped: { avatar: "fox" }, bankBuilt: true },
    { name: "Kit K", stars: 7, bestScore: 4, weeks: ["2026-W41", "2026-W42"], trophies: { a: 3, b: 9 }, bank: { cat: 2, at: 8 }, stickers: { ai: { ai: 2, ay: 1 } }, awards: [{ id: "1" }, { id: "2" }], equipped: { avatar: "cat" } });
  assert.deepEqual([out.name, out.stars, out.spent, out.bestScore, out.weeks.length, out.trophies, out.bank, out.stickers, out.awards.length, out.equipped.avatar, out.bankBuilt],
    ["Kit", 12, 2, 9, 2, { a: 3, b: 9 }, { cat: 2, at: 8 }, { ai: { ai: 3, ay: 1 } }, 2, "fox", false]);
});

test("the locker: a student arrives before any teacher has opened the class, and only for the day", async t => {
  const w = await world(t);
  assert.equal((await w.http("GET", "/play?code=x")).headers.get("location"), "/join#locker-again");
  w.my.play = { kind: "student", student: { id: "k-_9", name: "Kit", class: { id: "c-_9", name: "Rose" } } };
  const r = await w.http("GET", "/play?code=x");
  assert.equal(r.headers.get("location"), "/join#locker");
  const pass = /ws_student=([^;]+)/.exec(r.headers.get("set-cookie"))[1];
  const kid = w.device(), inn = await kid.call("student:resume", { pass });
  assert.deepEqual([inn.ok, inn.name, inn.className], [true, "Kit", "Rose"]);
  assert.equal(await w.store.passOwner(pass, w.clock.t + 13 * 3600e3), null);
});

test("unused for 360 days: WordShake's data goes, the class doesn't", async t => {
  const w = await world(t);
  w.my.classes.set("c1", { id: "c1", name: "A", code: "AAAAA", teachers: ["T1"], students: [{ id: "k1", name: "Kit", pin: P1, shown: 3 }] });
  const a = await w.signIn("T1");
  await a.call("GET", "/api/my-apps");
  await a.call("GET", "/api/my-apps/classes/c1");
  await w.store.saveRound(MY_APPS, "c1", "r1", record({ k1: 30 }), w.clock.t);
  await w.store.removeInactiveClasses(w.clock.t + INACTIVE_MS + 1000);
  assert.equal(w.db.raw.prepare("SELECT COUNT(*) AS n FROM students").get().n, 0);
  assert.equal((await a.call("GET", "/api/my-apps/classes/c1")).body.students.length, 1);
});

test("a room kept from before this version comes back as its teacher's own", () => {
  const old = { code: "BCDF", teacherId: "T1", classId: "c1", className: "4B", players: [], phase: "lobby", createdAt: 1 };
  let room; try { room = restoreRoom(old, Date.now()); } catch { room = restoreRoom({ ...old, roster: [], coopBest: {} }, Date.now()); }
  assert.equal(room.ownerId, "T1");
});
