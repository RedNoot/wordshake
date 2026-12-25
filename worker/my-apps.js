import { AccountsError } from "./accounts/server.js";
import { MY_APPS } from "./store-d1.js";
import { AuthError } from "../server/lib/auth-error.js";
import { validPin, cleanClassCode, validClassCode } from "../shared/pictures.js";
import { bankFromGames } from "../shared/wordbank.js";
import { AWARDS_MAX } from "../shared/rewards.js";
import { LIMITS } from "../server/lib/classes.js";

/*
 * One class list with My apps (Accounts; the plan is docs/wordshake-connection.md in its repo). The class list lives
 * there: WordShake reads and edits it, and keeps a copy so a lesson never waits on another site. Stars, games and word
 * jars live here, under the fixed owner MY_APPS (store-d1.js), so every teacher of a class shares them.
 *   - lists     which classes a teacher may open (class_access), read again whenever they've just signed in
 *   - the move  a teacher's older WordShake classes go into My apps, one per request, after they sign in
 *   - feeds     My apps' joined and deleted students and classes
 *   - students  class codes and secret pictures checked by My apps, and the My apps locker (/play)
 * My apps' teacher token lasts an hour (sessions.acct_token). Without one, edits answer "my-apps-sign-in": the page
 * keeps what was typed and goes through My apps and back.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_OLD_MS = 30 * DAY_MS;          // a moved class's old rows
const LOCKER_PASS_MS = 12 * 60 * 60 * 1000;
const QUICK_MS = 2500;                    // the longest a lesson waits for a fresh list
const CHECK_AGAIN_MS = 12 * 60 * 60 * 1000;
const LISTS_AT_ONCE = 30;
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(id);
const parse = (s, fallback) => { try { return s == null ? fallback : JSON.parse(s) ?? fallback; } catch { return fallback; } };
const within = (p, ms) => { let timer; return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error("too slow")), ms); })]).finally(() => clearTimeout(timer)); };

// Two copies of one child: their stars, words and stickers are added together. `to` keeps its name, pictures and looks.
export function combine(to = {}, from = {}) {
  const sum = (a, b) => (a || 0) + (b || 0);
  const early = (a = {}, b = {}) => { const o = { ...a }; for (const [k, v] of Object.entries(b)) o[k] = k in o ? Math.min(o[k], v) : v; return o; };
  const pages = (a = {}, b = {}) => {
    const o = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, { ...v }]));
    for (const [snd, page] of Object.entries(b)) for (const [g, n] of Object.entries(page)) (o[snd] ||= {})[g] = sum(o[snd] && o[snd][g], n);
    return o;
  };
  const awards = [...(to.awards || [])];
  for (const a of from.awards || []) if (!awards.some(x => x.id === a.id)) awards.push(a);
  const da = to.homeDay, db = from.homeDay;
  const homeDay = da && db ? (da.day === db.day ? { day: da.day, rounds: da.rounds + db.rounds } : da.day > db.day ? da : db) : da || db;
  return {
    ...from, ...to,
    rounds: sum(to.rounds, from.rounds), words: sum(to.words, from.words), stars: sum(to.stars, from.stars), spent: sum(to.spent, from.spent),
    bestScore: Math.max(to.bestScore || 0, from.bestScore || 0), bestWords: Math.max(to.bestWords || 0, from.bestWords || 0),
    weeks: [...new Set([...(to.weeks || []), ...(from.weeks || [])])].sort(),
    stickers: pages(to.stickers, from.stickers), spotted: pages(to.spotted, from.spotted),
    trophies: early(to.trophies, from.trophies), owned: early(to.owned, from.owned), bank: early(to.bank, from.bank),
    equipped: { ...(from.equipped || {}), ...(to.equipped || {}) }, homeTasks: { ...(from.homeTasks || {}), ...(to.homeTasks || {}) },
    awards: awards.slice(-AWARDS_MAX), bankBuilt: !!(to.bankBuilt && from.bankBuilt), ...(homeDay ? { homeDay } : {}),
  };
}

export function createMyApps({ db, store, auth, rooms, now = Date.now }) {
  const q = (sql, ...args) => db.prepare(sql).bind(...args);
  const all = async (sql, ...args) => (await q(sql, ...args).all()).results;
  const acct = auth.accounts;
  const getMeta = async key => { const r = await q("SELECT value FROM meta WHERE key = ?", key).first(); return r ? r.value : null; };
  const putMeta = (key, value) => q("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, String(value));
  const json = JSON.stringify;
  const batch = list => (list.length ? db.batch(list) : null);

  // What went wrong at My apps, as { status, error }.
  function trouble(e) {
    if (!(e instanceof AccountsError)) return { status: 503, error: "my-apps-down" };
    if (e.status === 401) return { status: 401, error: "my-apps-sign-in" };
    if (e.status >= 500) return { status: 503, error: "my-apps-down" };
    return { status: e.status, error: e.err || "my-apps-down", ...(e.data && e.data.max ? { max: e.data.max } : {}), ...(e.data && e.data.message ? { message: e.data.message } : {}) };
  }
  async function tokenOf(teacher) {
    const r = teacher.sid && await q("SELECT acct_token FROM sessions WHERE hash = ? AND acct_until > ?", teacher.sid, now() + 30e3).first();
    return r ? r.acct_token : null;
  }

  /* ---- the copies of classes ---- */
  // Writes what My apps said about a class. Students keep the pictures already here when they weren't sent.
  // A child who isn't on the list any more keeps their stars: only the deletions list erases anything.
  async function keepClass(id, { name, code, students, pictures = false }) {
    for (let i = 0; i < 8; i++) {
      const old = await q("SELECT students, ver FROM classes WHERE teacher_id = ? AND id = ?", MY_APPS, id).first();
      const pins = new Map(parse(old && old.students, []).map(s => [s.id, s.pin]));
      const list = students && json(students.map(s => {
        const pin = pictures && validPin(s.pictures) ? s.pictures : pins.get(s.id);
        return { id: s.id, name: s.name, ...(pin ? { pin } : {}) };
      }));
      const t = now();
      if (!old) {
        const r = await q(`INSERT OR IGNORE INTO classes (teacher_id, id, name, acct_code, students, synced_at, active_at, created_at, updated_at, ver)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`, MY_APPS, id, name || "My class", code || null, list || "[]", pictures ? t : null, t, t, t).run();
        if (r.meta.changes) return;
        continue;
      }
      const r = await q(`UPDATE classes SET name = COALESCE(?, name), acct_code = COALESCE(?, acct_code), students = COALESCE(?, students),
        synced_at = COALESCE(?, synced_at), updated_at = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ? AND ver = ?`,
      name || null, code || null, list || null, pictures ? t : null, t, MY_APPS, id, old.ver).run();
      if (r.meta.changes) return;
    }
    throw new Error("Couldn't save a class's list");
  }
  // The class's students, read again from My apps. With a teacher's token their pictures come too.
  async function refresh(classId, token) {
    if (token) {
      const { students } = await acct().roster(token, classId);
      await keepClass(classId, { students, pictures: true });
      return students;
    }
    const cls = await store.getClass(MY_APPS, classId);
    if (!cls || !cls.code) return null;
    const r = await acct().join(cls.code);
    if (r.class.id === classId) await keepClass(classId, { name: r.class.name, students: r.students });
    return null;
  }

  /* ---- which classes a teacher may open ---- */
  async function readList(teacher, token) {
    const r = await acct().classes(token), t = now(), admin = !!(r.school && r.school.role === "admin"), paid = r.school && r.school.plan === "school";
    for (const c of r.classes) await keepClass(c.id, { name: c.name, code: c.code });
    await db.batch([
      q("UPDATE class_access SET seen_at = NULL WHERE teacher_id = ?", teacher.id),
      ...r.classes.map(c => q(`INSERT INTO class_access (teacher_id, class_id, mine, boss, shared, can_delete, plan, owner_name, levels, size, hidden, seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (teacher_id, class_id) DO UPDATE SET mine = excluded.mine, boss = excluded.boss,
        shared = excluded.shared, can_delete = excluded.can_delete, plan = excluded.plan, owner_name = excluded.owner_name, levels = excluded.levels,
        size = excluded.size, seen_at = excluded.seen_at`,
      teacher.id, c.id, +!!c.mine, +(c.owner_id === teacher.id || (admin && !!c.school_id)), +!!c.shared, +!!c.can_delete, c.plan || null, c.owner || null,
      json(c.levels || []), c.students || 0, +(!!paid && !c.mine), t)),   // a school's other classes wait to be chosen
      putMeta(`list:${teacher.id}`, json({ at: t, canMake: r.can_make !== false, school: r.school ? { name: r.school.name, paid: r.school.plan === "school", role: r.school.role } : null })),
    ]);
    // Students' names and pictures, for classes that have none here yet or haven't been read today. The teacher's own
    // first, and only so many at once (a super admin can see a whole school): the rest are read when they're opened.
    const old = [];
    const off = new Set((await all("SELECT class_id FROM class_access WHERE teacher_id = ? AND hidden = 1", teacher.id)).map(a => a.class_id));
    for (const c of [...r.classes].filter(c => !off.has(c.id)).sort((a, b) => !!b.mine - !!a.mine)) {
      const cls = await store.getClass(MY_APPS, c.id);
      if (cls && t - (cls.syncedAt || 0) > CHECK_AGAIN_MS / 2) old.push(c.id);
    }
    for (let i = 0; i < Math.min(old.length, LISTS_AT_ONCE); i += 6) {
      await Promise.all(old.slice(i, Math.min(i + 6, LISTS_AT_ONCE)).map(id => refresh(id, token).catch(e => console.error("Reading a class's list failed:", e && e.message))));
    }
  }
  const listState = async teacher => parse(await getMeta(`list:${teacher.id}`), null);
  async function myClasses(teacher) {
    const rows = await all("SELECT * FROM class_access WHERE teacher_id = ? AND hidden = 0 AND seen_at > ?", teacher.id, now() - store.ACCESS_MS);
    const out = [];
    for (const a of rows) {
      const cls = await store.getClass(MY_APPS, a.class_id);
      if (!cls) continue;
      const size = cls.students.length || a.size || 0;
      out.push({
        ...cls, students: cls.students.map(s => ({ id: s.id, name: s.name })), size, mine: !!a.mine, boss: !!a.boss, shared: !!a.shared,
        canDelete: !!a.can_delete, owner: a.owner_name, levels: parse(a.levels, []),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  // Every class this teacher could play WordShake with, for the dice picker. on: it's on their WordShake list.
  async function choices(teacher) {
    const rows = await all(`SELECT a.*, c.name FROM class_access a JOIN classes c ON c.teacher_id = ? AND c.id = a.class_id
      WHERE a.teacher_id = ? AND a.seen_at > ?`, MY_APPS, teacher.id, now() - store.ACCESS_MS);
    return rows.map(a => ({ id: a.class_id, name: a.name, size: a.size || 0, mine: !!a.mine, owner: a.owner_name, shared: !!a.shared, levels: parse(a.levels, []), on: !a.hidden }))
      .sort((a, b) => b.mine - a.mine || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  const hideClass = (teacher, classId) => q("UPDATE class_access SET hidden = 1 WHERE teacher_id = ? AND class_id = ?", teacher.id, classId).run();

  // For host:open. A fresh list if My apps answers quickly; otherwise the copy.
  const moving = new Set();
  async function hostClass(teacherId, classId, idToken) {
    if (moving.has(`${teacherId}/${classId}`)) return { error: "class-moving" };
    const cls = await store.classFor(teacherId, classId);
    if (!cls || !cls.myApps) return cls;
    let lost = false;
    try {
      const token = await tokenOf(await auth.verifyTeacher(idToken));
      await within(refresh(classId, token).catch(e => { if (token && e.status === 404) lost = true; throw e; }), QUICK_MS);
    } catch (e) {
      if (lost) { await q("UPDATE class_access SET seen_at = NULL WHERE teacher_id = ? AND class_id = ?", teacherId, classId).run(); return null; }
    }
    const fresh = await store.classFor(teacherId, classId);
    return fresh && !fresh.students.length && !fresh.syncedAt ? { error: "my-apps-down" } : fresh;
  }

  /* ---- moving older WordShake classes into My apps ---- */
  // Every code still in use here is held in My apps first, so nobody can take one before its class arrives.
  async function holdCodes() {
    if (await getMeta("acctCodesHeld")) return;
    const codes = (await all("SELECT code FROM classes WHERE code IS NOT NULL AND teacher_id != ?", MY_APPS)).map(r => r.code);
    for (let i = 0; i < codes.length; i += 400) await acct().reserveCodes(codes.slice(i, i + 400));
    await putMeta("acctCodesHeld", now()).run();
  }
  const oldClasses = teacherId => all("SELECT id, name FROM classes WHERE teacher_id = ? AND moved_to IS NULL ORDER BY created_at, id", teacherId);

  // Moves the first class that can be moved. → { moved?, left, waiting: [names being played right now], stuck, more: ask again }
  async function moveOne(teacher, token) {
    await holdCodes();
    await store.listClasses(teacher.id);   // gives a code and pictures to any class from before there were any
    const waiting = [], stuck = [];
    for (const c of await oldClasses(teacher.id)) {
      const key = `${teacher.id}/${c.id}`;
      if (moving.has(key) || await rooms().classBusy(teacher.id, c.id)) { waiting.push(c.name); continue; }
      moving.add(key);
      try {
        const moved = await moveClass(teacher, token, c.id);
        if (moved === "busy") { waiting.push(c.name); continue; }
        const left = (await oldClasses(teacher.id)).length;
        return { moved, left, waiting, stuck, more: left > waiting.length + stuck.length };
      } catch (e) {
        // This school has WordShake switched off, or the teacher has too many classes: the class goes on working here as it was.
        if (e instanceof AccountsError && ["app-not-on", "too-many-classes", "class-full"].includes(e.err)) { stuck.push({ name: c.name, error: e.err }); continue; }
        throw e;
      } finally { moving.delete(key); }
    }
    return { moved: null, left: waiting.length + stuck.length, waiting, stuck, more: false };
  }

  const readOld = async (teacherId, classId) => ({
    cls: await q("SELECT * FROM classes WHERE teacher_id = ? AND id = ? AND moved_to IS NULL", teacherId, classId).first(),
    rows: await all("SELECT id, data FROM students WHERE teacher_id = ? AND class_id = ?", teacherId, classId),
  });
  async function moveClass(teacher, token, classId) {
    const T = teacher.id, before = await readOld(T, classId);
    if (!before.cls) return null;
    const learnt = new Map(before.rows.map(r => [r.id, parse(r.data, {})]));
    const r = await acct().importClass(token, {
      old_id: classId, name: before.cls.name, code: before.cls.code,
      students: parse(before.cls.students, []).map(s => {
        const d = learnt.get(s.id) || {};
        return { old_id: s.id, name: s.name, ...(validPin(s.pin) ? { pictures: s.pin, shown: Math.min(3, Math.max(d.pinPractised || 0, d.pinShown ? 1 : 0)) } : {}) };
      }),
    });
    if (r.gone) {   // moved before, and since deleted for good in My apps
      await rooms().classDeleted(T, classId);
      await store.deleteClass(T, classId);
      return null;
    }
    // Something may have started while My apps was answering. Asking again later gets the same answer.
    if (await rooms().classBusy(T, classId)) return "busy";

    // From here on: read, then write in one go. The guard undoes it all if a round or an edit lands in between.
    const { cls, rows } = await readOld(T, classId);
    if (!cls) return null;
    const to = r.class_id, map = r.students, t = now(), newName = new Map((r.clashes || []).map(c => [c.id, c.name]));
    const games = await all("SELECT home, id, ended_at, record FROM games WHERE teacher_id = ? AND class_id = ?", T, classId);
    const history = games.filter(g => !g.home).map(g => ({ endedAt: g.ended_at, players: parse(g.record, {}).players || {} }));
    const data = new Map(rows.map(x => [x.id, parse(x.data, {})]));
    for (const g of history) for (const id of Object.keys(g.players)) if (map[id] && !data.has(id)) data.set(id, {});
    const there = new Map();
    for (const id of data.keys()) if (map[id]) {
      const x = await q("SELECT data FROM students WHERE teacher_id = ? AND class_id = '*' AND id = ?", MY_APPS, map[id]).first();
      if (x) there.set(id, parse(x.data, {}));
    }
    const students = parse(cls.students, []).filter(s => map[s.id]).map(s => ({ id: map[s.id], name: newName.get(map[s.id]) || s.name, ...(validPin(s.pin) ? { pin: s.pin } : {}) }));
    const was = new Map(parse(cls.students, []).map(s => [map[s.id], s.name]));
    const settings = parse((await q("SELECT settings FROM teachers WHERE id = ?", T).first() || {}).settings, null);
    const reId = players => Object.fromEntries(Object.entries(players || {}).filter(([id]) => map[id]).map(([id, p]) => [map[id], p]));
    await db.batch([
      q("INSERT INTO tx_guard (ok) SELECT 1 WHERE COALESCE((SELECT ver FROM classes WHERE teacher_id = ? AND id = ? AND moved_to IS NULL), -1) != ?", T, classId, cls.ver),
      q("UPDATE classes SET code = NULL, acct_code = ?, moved_to = ?, moved_at = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", cls.code, to, t, T, classId),
      q("INSERT OR IGNORE INTO classes (teacher_id, id, name, created_at) VALUES (?, ?, ?, ?)", MY_APPS, to, cls.name, t),
      q(`UPDATE classes SET name = ?, acct_code = ?, students = ?, coop_best = ?, home_play = ?, home_task = ?, active_at = ?, updated_at = ?, synced_at = ?, ver = ver + 1
        WHERE teacher_id = ? AND id = ?`, cls.name, r.code, json(students), cls.coop_best, cls.home_play, cls.home_task, cls.active_at || t, t, students.every(s => s.pin) ? t : null, MY_APPS, to),
      q(`INSERT INTO class_access (teacher_id, class_id, mine, boss, size, seen_at) VALUES (?, ?, 1, 1, ?, ?)
        ON CONFLICT (teacher_id, class_id) DO UPDATE SET seen_at = excluded.seen_at`, T, to, students.length, r.binned ? null : t),
      ...Object.entries(map).map(([a, b]) => q("INSERT OR REPLACE INTO id_map (old_teacher, old_class, old_id, new_id) VALUES (?, ?, ?, ?)", T, classId, a, b)),
      ...[...data].filter(([id]) => map[id]).map(([id, d]) => {
        // The word jar is filled now, so it can't shrink if the child changes class later.
        const full = { ...d, bank: d.bankBuilt ? d.bank || {} : bankFromGames(history, id, d.bank || {}), bankBuilt: true };
        const next = there.has(id) ? combine(full, there.get(id)) : full;
        return q(`INSERT INTO students (teacher_id, class_id, id, data, ver) VALUES (?, '*', ?, ?, 1)
          ON CONFLICT (teacher_id, class_id, id) DO UPDATE SET data = excluded.data, ver = students.ver + 1`, MY_APPS, map[id], json(next));
      }),
      ...games.map(g => {
        const rec = parse(g.record, {});
        return q("INSERT OR IGNORE INTO games (teacher_id, class_id, home, id, ended_at, record) VALUES (?, ?, ?, ?, ?, ?)", MY_APPS, to, g.home, g.id, g.ended_at, json({ ...rec, players: reId(rec.players) }));
      }),
      q("INSERT OR IGNORE INTO home_tasks (teacher_id, class_id, id, set_at, settings, game) SELECT ?, ?, id, set_at, settings, game FROM home_tasks WHERE teacher_id = ? AND class_id = ?", MY_APPS, to, T, classId),
      ...Object.entries(map).map(([a, b]) => q("UPDATE student_passes SET teacher_id = ?, class_id = ?, student_id = ? WHERE teacher_id = ? AND class_id = ? AND student_id = ?", MY_APPS, to, b, T, classId, a)),
      ...(settings && settings.classId === classId ? [q("UPDATE teachers SET settings = ? WHERE id = ?", json({ ...settings, classId: to }), T)] : []),
    ]);
    rooms().classMoved({ ownerId: T, classId }, { ownerId: MY_APPS, classId: to }, map);
    if (!r.binned) await refresh(to, token).catch(() => {});
    return { from: classId, id: to, name: cls.name, code: r.code, oldCode: r.code_changed ? cls.code : null, clashes: (r.clashes || []).map(c => ({ ...c, was: was.get(c.id) || c.name })), students: students.length };
  }

  /* ---- My apps' joined and deleted students and classes ---- */
  const inGames = id => all("SELECT rowid AS n, class_id, home, record FROM games WHERE instr(record, ?) > 0", `"${id}"`);
  async function listsWith(id) {
    return (await all("SELECT teacher_id, id, students FROM classes WHERE instr(students, ?) > 0", `"${id}"`)).map(c => ({ ...c, students: parse(c.students, []) }));
  }
  const putList = (c, students) => q("UPDATE classes SET students = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", json(students), c.teacher_id, c.id);

  // Everything about one student goes, including what's left under their old WordShake id.
  async function eraseStudent(id) {
    const olds = await all("SELECT * FROM id_map WHERE new_id = ?", id), stmts = [];
    for (const c of await all("SELECT class_id FROM student_passes WHERE teacher_id = ? AND student_id = ? UNION SELECT id FROM classes WHERE teacher_id = ? AND instr(students, ?) > 0", MY_APPS, id, MY_APPS, `"${id}"`)) rooms().signedOut(MY_APPS, c.class_id, id);
    stmts.push(q("DELETE FROM students WHERE teacher_id = ? AND id = ?", MY_APPS, id), q("DELETE FROM student_passes WHERE teacher_id = ? AND student_id = ?", MY_APPS, id));
    for (const o of olds) stmts.push(
      q("DELETE FROM students WHERE teacher_id = ? AND class_id = ? AND id = ?", o.old_teacher, o.old_class, o.old_id),
      q("DELETE FROM id_map WHERE old_teacher = ? AND old_class = ? AND old_id = ?", o.old_teacher, o.old_class, o.old_id));
    for (const x of new Set([id, ...olds.map(o => o.old_id)])) {
      for (const c of await listsWith(x)) stmts.push(putList(c, c.students.filter(s => s.id !== x)));
      for (const g of await inGames(x)) {
        const rec = parse(g.record, {});
        if (!rec.players || !(x in rec.players)) continue;
        const { [x]: _, ...players } = rec.players;
        stmts.push(Object.keys(players).length ? q("UPDATE games SET record = ? WHERE rowid = ?", json({ ...rec, players }), g.n) : q("DELETE FROM games WHERE rowid = ?", g.n));
      }
    }
    await db.batch(stmts);
  }
  async function eraseClass(id) {
    await rooms().classDeleted(MY_APPS, id);
    for (const o of await all("SELECT teacher_id, id FROM classes WHERE moved_to = ?", id)) await dropOld(o.teacher_id, o.id);
    await store.deleteClass(MY_APPS, id);
    await q("DELETE FROM class_access WHERE class_id = ?", id).run();
  }
  async function dropOld(teacherId, classId) {
    await store.deleteClass(teacherId, classId);
    await q("DELETE FROM id_map WHERE old_teacher = ? AND old_class = ?", teacherId, classId).run();
  }

  async function joinStudents(from, to) {
    const read = async id => { const r = await q("SELECT data FROM students WHERE teacher_id = ? AND class_id = '*' AND id = ?", MY_APPS, id).first(); return r ? parse(r.data, {}) : null; };
    const a = await read(to), b = await read(from), stmts = [];
    if (b) stmts.push(
      q(`INSERT INTO students (teacher_id, class_id, id, data, ver) VALUES (?, '*', ?, ?, 1)
        ON CONFLICT (teacher_id, class_id, id) DO UPDATE SET data = excluded.data, ver = students.ver + 1`, MY_APPS, to, json(a ? combine(a, b) : b)),
      q("DELETE FROM students WHERE teacher_id = ? AND class_id = '*' AND id = ?", MY_APPS, from));
    for (const c of await listsWith(from)) {
      const kept = c.students.some(s => s.id === to);
      stmts.push(putList(c, kept ? c.students.filter(s => s.id !== from) : c.students.map(s => (s.id === from ? { id: to, name: s.name } : s))));
    }
    for (const g of await inGames(from)) {
      const rec = parse(g.record, {});
      if (!rec.players || !rec.players[from]) continue;
      const { [from]: p, ...players } = rec.players;
      stmts.push(q("UPDATE games SET record = ? WHERE rowid = ?", json({ ...rec, players: { [to]: p, ...players } }), g.n));
    }
    stmts.push(q("UPDATE student_passes SET student_id = ? WHERE teacher_id = ? AND student_id = ?", to, MY_APPS, from), q("UPDATE id_map SET new_id = ? WHERE new_id = ?", to, from));
    await db.batch(stmts);
    rooms().studentJoined(MY_APPS, from, to);
  }
  async function joinClasses(from, to) {
    const read = id => q("SELECT * FROM classes WHERE teacher_id = ? AND id = ?", MY_APPS, id).first();
    const a = await read(from);
    if (!a) return;
    const b = await read(to), best = parse(b && b.coop_best, {});
    for (const [k, v] of Object.entries(parse(a.coop_best, {}))) if (!best[k] || v.words > best[k].words) best[k] = v;
    const have = new Set(parse(b && b.students, []).map(s => s.id));
    const students = [...parse(b && b.students, []), ...parse(a.students, []).filter(s => !have.has(s.id))];
    await db.batch([
      q("INSERT OR IGNORE INTO classes (teacher_id, id, name, home_play, created_at) VALUES (?, ?, ?, ?, ?)", MY_APPS, to, a.name, a.home_play, now()),
      q("UPDATE classes SET students = ?, coop_best = ?, home_task = COALESCE(home_task, ?), active_at = MAX(COALESCE(active_at, 0), ?), ver = ver + 1 WHERE teacher_id = ? AND id = ?", json(students), json(best), a.home_task, a.active_at || now(), MY_APPS, to),
      q("UPDATE OR IGNORE games SET class_id = ? WHERE teacher_id = ? AND class_id = ?", to, MY_APPS, from),
      q("UPDATE OR IGNORE home_tasks SET class_id = ? WHERE teacher_id = ? AND class_id = ?", to, MY_APPS, from),
      q("DELETE FROM home_tasks WHERE teacher_id = ? AND class_id = ?", MY_APPS, from),
      q("UPDATE student_passes SET class_id = ? WHERE teacher_id = ? AND class_id = ?", to, MY_APPS, from),
      q("UPDATE OR IGNORE class_access SET class_id = ? WHERE class_id = ?", to, from),
      q("DELETE FROM class_access WHERE class_id = ?", from),
      q("UPDATE classes SET moved_to = ? WHERE moved_to = ?", to, from),
      q("UPDATE teachers SET settings = replace(settings, ?, ?) WHERE instr(settings, ?) > 0", `"${from}"`, `"${to}"`, `"${from}"`),
      q("DELETE FROM classes WHERE teacher_id = ? AND id = ?", MY_APPS, from),
    ]);
    rooms().classMoved({ ownerId: MY_APPS, classId: from }, { ownerId: MY_APPS, classId: to }, null);
  }

  // One page of deletions, all the joins, the joins applied, then that page. In that order: a joined class's old id is
  // on the deletions list too, so while any join is still waiting nothing is deleted. A class being played waits (its stars are still on the way): next time will do.
  let feedsAt = 0, feedsRun = null;
  function feeds({ force = false } = {}) {
    if (feedsRun) return feedsRun;
    if (!force && now() - feedsAt < 60e3) return Promise.resolve({ more: false });
    feedsAt = now();
    feedsRun = readFeeds().catch(e => { feedsAt = 0; throw e; }).finally(() => { feedsRun = null; });
    return feedsRun;
  }
  async function readFeeds() {
    const page = await acct().deleted(Number(await getMeta("acctDeletedNext")) || 0, 80);
    for (let i = 0; ; i++) {
      const m = await acct().merged(Number(await getMeta("acctMergedNext")) || 0, 60);
      const busy = new Set((m.classes || []).flatMap(c => [c.from, c.to]));
      for (const s of m.merged || []) for (const c of [...await listsWith(s.from), ...await listsWith(s.to)]) if (c.teacher_id === MY_APPS) busy.add(c.id);
      for (const id of busy) if (await rooms().classBusy(MY_APPS, id)) return { more: false, waiting: true };
      for (const s of m.merged || []) await joinStudents(s.from, s.to);
      for (const c of m.classes || []) await joinClasses(c.from, c.to);
      if (m.next != null) await putMeta("acctMergedNext", m.next).run();
      if (!m.more) break;
      if (i >= 4) { feedsAt = 0; return { more: true }; }   // the rest next time, before any deletion
    }
    const order = ["student", "class", "teacher"];
    for (const d of [...(page.deleted || [])].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))) {
      if (d.kind === "student") await eraseStudent(d.id);
      else if (d.kind === "class") await eraseClass(d.id);
      else if (d.kind === "teacher") await auth.teacherDeleted(d.id);
    }
    if (page.next != null) await putMeta("acctDeletedNext", page.next).run();
    return { more: !!page.more };
  }

  // Once a day: the rest of the feeds, moved classes' old rows after 30 days, and locker sign-ins that have run out.
  async function tidy() {
    for (let i = 0; i < 20; i++) if (!(await feeds({ force: true })).more) break;
    for (const o of await all("SELECT teacher_id, id FROM classes WHERE moved_to IS NOT NULL AND moved_at < ?", now() - KEEP_OLD_MS)) await dropOld(o.teacher_id, o.id);
    await q("DELETE FROM student_passes WHERE expires_at IS NOT NULL AND expires_at < ?", now()).run();
  }

  /* ---- students ---- */
  // The room server's view of a class code (rooms.js "shared"): names from My apps, pictures checked by My apps.
  const shared = {
    owner: MY_APPS,
    async join(code, ip) {
      try {
        const r = await acct().join(code, { clientIp: ip });
        await keepClass(r.class.id, { name: r.class.name, code, students: r.students });
        return { cls: { id: r.class.id, name: r.class.name, students: r.students } };
      } catch (e) {
        return { error: e instanceof AccountsError && e.status === 404 ? "no-class" : e instanceof AccountsError && e.status === 429 ? "too-many" : "my-apps-down" };
      }
    },
    async pick(code, studentId, taps, ip) {
      try {
        const r = await acct().pick(code, studentId, taps ?? undefined, { clientIp: ip });
        if (taps == null) {
          if (r.need !== "pictures") return { error: "my-apps-down" };   // never lets a student in without their pictures
          return r.locked_until ? { error: "locked", until: r.locked_until } : { error: "need-pin", ...(r.learning && validPin(r.pictures) ? { pictures: r.pictures } : {}) };
        }
        return r.token ? { ok: true } : { error: "my-apps-down" };
      } catch (e) {
        if (!(e instanceof AccountsError)) return { error: "my-apps-down" };
        if (e.err === "wrong") return { error: "wrong-pin", left: e.data.left };
        if (e.err === "locked") return { error: "locked", until: e.data.until };
        return { error: e.err === "no-student" ? "no-student" : e.status === 404 ? "no-class" : e.status === 429 ? "too-many" : "my-apps-down" };
      }
    },
  };

  // A student sent from the My apps locker. Their class may never have been opened here: it's started from what My apps says.
  async function play(code) {
    const r = await acct().swapCode(code), s = r && r.kind === "student" && r.student;
    if (!s || !validId(s.id) || !s.class || !validId(s.class.id)) return null;
    const cls = await store.getClass(MY_APPS, s.class.id);
    if (!cls || !cls.students.some(x => x.id === s.id)) {
      await keepClass(s.class.id, { name: s.class.name, students: [...(cls ? cls.students : []), { id: s.id, name: s.name }] });
    }
    return store.createPass({ teacherId: MY_APPS, classId: s.class.id, studentId: s.id }, "My apps locker", now(), now() + LOCKER_PASS_MS);
  }

  /* ---- routes, before server/core.js's own (a path they share goes on to core for an older WordShake class) ---- */
  function routes(app, { onError = () => {} } = {}) {
    const teacherRoute = handler => async (req, res, next) => {
      try {
        const teacher = await auth.verifyTeacher((req.get("authorization") || "").replace(/^Bearer /, ""));
        await handler(req, res, teacher, next);
      } catch (e) {
        if (e instanceof AuthError) return res.status(e.status).json({ error: e.code });
        if (e instanceof AccountsError || e.name === "TimeoutError") { const { status, ...body } = trouble(e); return res.status(status === 401 ? 409 : status).json(body); }
        onError(e, { page: (req.route && req.route.path) || "", context: { method: req.method } });
        res.status(500).json({ error: "server-error" });
      }
    };
    // With My apps' token, for anything that changes the class list. 409, not 401: they're still signed in to WordShake.
    const editRoute = handler => teacherRoute(async (req, res, teacher, next) => {
      const token = await tokenOf(teacher);
      if (!token) return res.status(409).json({ error: "my-apps-sign-in" });
      await handler(req, res, teacher, token, next);
    });
    const myClass = async (teacher, id) => { const c = validId(id) && await store.classFor(teacher.id, id); return c && c.myApps ? c : null; };
    const view = async (teacher, id) => (await myClasses(teacher)).find(c => c.id === id) || null;
    const missing = res => res.status(404).json({ error: "class-not-found" });

    app.post("/api/accounts/poke", async (req, res) => {
      try { res.json({ ok: true, more: (await feeds({ force: true })).more }); }
      catch (e) { console.error("Reading My apps' lists failed:", e && e.message); res.json({ ok: true, more: false }); }
    });

    app.get("/play", async (req, res) => {
      let pass = null;
      try { pass = req.query.code ? await play(String(req.query.code)) : null; } catch (e) { console.error("A locker sign-in failed:", e && e.message); }
      if (!pass) return res.redirect("/join#locker-again");
      res.set("Set-Cookie", auth.studentCookie(pass, LOCKER_PASS_MS / 1000)).set("Cache-Control", "no-store").redirect("/join#locker");
    });

    // How this teacher's list stands. renew: My apps is up and it's time to go through it again for a fresh list.
    app.get("/api/my-apps", teacherRoute(async (req, res, teacher) => {
      const token = await tokenOf(teacher);
      let up = true;
      try {
        await feeds();
        if (token) await readList(teacher, token);
      } catch (e) { up = false; if (!(e instanceof AccountsError)) console.error("My apps didn't answer:", e && e.message); }
      const s = await listState(teacher), stale = !s || now() - s.at > CHECK_AGAIN_MS;
      res.json({
        linked: true, up, ready: !!token && up, renew: up && !token && stale, canMake: s ? s.canMake : true, school: s ? s.school : null,
        toMove: (await oldClasses(teacher.id)).length, choices: await choices(teacher),
      });
    }));
    app.post("/api/my-apps/move", editRoute(async (req, res, teacher, token) => { res.json(await moveOne(teacher, token)); }));

    app.get("/api/classes", teacherRoute(async (req, res, teacher) => {
      const out = [...await store.listClasses(teacher.id), ...await myClasses(teacher)];
      res.json(out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })));
    }));

    const names = v => (Array.isArray(v) ? v.filter(n => typeof n === "string" && n.trim()).map(n => n.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 80)) : []);
    const badCode = code => code != null && code !== "" && !validClassCode(cleanClassCode(code));
    app.post("/api/my-apps/classes", editRoute(async (req, res, teacher, token) => {
      const b = req.body || {}, name = typeof b.name === "string" ? b.name.trim() : "", add = names(b.add);
      if (!name || name.length > LIMITS.className) return res.status(400).json({ error: "class-name" });
      if (add.length > LIMITS.students) return res.status(400).json({ error: "too-many-students" });
      if (badCode(b.code)) return res.status(400).json({ error: "class-code" });
      const made = await acct().makeClass(token, { name, ...(b.code ? { code: cleanClassCode(b.code) } : {}) });
      const out = add.length ? await acct().addStudents(token, made.id, add).catch(e => ({ failed: trouble(e).error })) : {};
      await readList(teacher, token);
      if (b.homePlay === false) await q("UPDATE classes SET home_play = 0 WHERE teacher_id = ? AND id = ?", MY_APPS, made.id).run();
      await refresh(made.id, token);
      res.json({ class: await view(teacher, made.id), skipped: out.skipped_typed || out.skipped || [], failed: out.failed || null });
    }));

    // The class as My apps has it now, for the editor.
    app.get("/api/my-apps/classes/:id", teacherRoute(async (req, res, teacher) => {
      if (!await myClass(teacher, req.params.id)) return missing(res);
      const token = await tokenOf(teacher);
      await refresh(req.params.id, token).catch(e => { if (e.status === 404 && token) throw e; });
      res.json(await view(teacher, req.params.id));
    }));

    // Only what the teacher changed is sent: { name?, code?, homePlay?, add: [name], rename: { id: name }, remove: [id] }.
    app.put("/api/my-apps/classes/:id", editRoute(async (req, res, teacher, token) => {
      const cls = await myClass(teacher, req.params.id), b = req.body || {}, id = req.params.id;
      if (!cls) return missing(res);
      const rename = b.rename && typeof b.rename === "object" ? Object.entries(b.rename).filter(([sid, n]) => validId(sid) && typeof n === "string" && n.trim()) : [];
      const remove = Array.isArray(b.remove) ? b.remove.filter(validId) : [], add = names(b.add);
      if (b.name != null && (typeof b.name !== "string" || !b.name.trim() || b.name.trim().length > LIMITS.className)) return res.status(400).json({ error: "class-name" });
      if (badCode(b.code)) return res.status(400).json({ error: "class-code" });
      if (rename.length + remove.length > 2 * LIMITS.students || add.length > LIMITS.students) return res.status(400).json({ error: "too-many-students" });
      let skipped = [], failed = null;
      try {
        // The code first: it's the one that's likely to be refused, and then nothing else has changed.
        if (b.code && cleanClassCode(b.code) !== cls.code) await acct().newCode(token, id, cleanClassCode(b.code));
        if (b.name && b.name.trim() !== cls.name) await acct().renameClass(token, id, b.name.trim());
        const ignoreGone = e => { if (!(e instanceof AccountsError && e.err === "no-student")) throw e; };   // someone else removed them first
        for (const sid of remove) {
          await acct().removeStudent(token, id, sid).catch(ignoreGone);
          await store.forgetDevices(MY_APPS, id, sid);
          rooms().signedOut(MY_APPS, id, sid);
        }
        for (const [sid, n] of rename) await acct().renameStudent(token, id, sid, n.trim().slice(0, 80)).catch(ignoreGone);
        if (add.length) { const r = await acct().addStudents(token, id, add, b.keepBoth === true ? { keep_both: true } : {}); skipped = r.skipped_typed || r.skipped || []; }
      } catch (e) { if (!(e instanceof AccountsError || e.name === "TimeoutError")) throw e; failed = trouble(e); }
      if (typeof b.homePlay === "boolean") await q("UPDATE classes SET home_play = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", b.homePlay ? 1 : 0, MY_APPS, id).run();
      await readList(teacher, token).catch(() => {});
      await refresh(id, token).catch(() => {});
      if (failed) { const { status, ...body } = failed; return res.status(status === 401 ? 409 : status).json({ ...body, class: await view(teacher, id) }); }
      res.json({ class: await view(teacher, id), skipped });
    }));

    // Used by other apps too: it only leaves this teacher's WordShake list. Otherwise it goes to My apps' 7-day bin.
    app.delete("/api/my-apps/classes/:id", teacherRoute(async (req, res, teacher) => {
      const id = req.params.id, cls = await myClass(teacher, id);
      if (!cls) return missing(res);
      const a = await q("SELECT shared, can_delete FROM class_access WHERE teacher_id = ? AND class_id = ?", teacher.id, id).first();
      const hide = async () => { await hideClass(teacher, id); return res.json({ ok: true, hidden: true }); };
      if (a.shared || !a.can_delete) return hide();
      const token = await tokenOf(teacher);
      if (!token) return res.status(409).json({ error: "my-apps-sign-in" });
      try { await acct().deleteClass(token, id); }
      catch (e) { if (e instanceof AccountsError && ["shared-class", "owner-only"].includes(e.err)) return hide(); if (!(e instanceof AccountsError && e.status === 404)) throw e; }
      await q("UPDATE class_access SET seen_at = NULL WHERE class_id = ?", id).run();
      await rooms().classDeleted(MY_APPS, id);
      res.json({ ok: true, binned: true });
    }));
    // The dice picker: exactly these classes are on this teacher's WordShake list. Stars stay with a class that's off it.
    app.put("/api/my-apps/chosen", teacherRoute(async (req, res, teacher) => {
      const on = new Set(req.body && Array.isArray(req.body.ids) ? req.body.ids.filter(validId) : []), token = await tokenOf(teacher);
      const list = await choices(teacher), added = list.filter(c => on.has(c.id) && !c.on);
      await batch([...added.map(c => [c.id, 0]), ...list.filter(c => !on.has(c.id) && c.on).map(c => [c.id, 1])]
        .map(([id, hidden]) => q("UPDATE class_access SET hidden = ? WHERE teacher_id = ? AND class_id = ?", hidden, teacher.id, id)));
      for (let i = 0; i < Math.min(added.length, LISTS_AT_ONCE); i += 6) await Promise.all(added.slice(i, i + 6).map(c => refresh(c.id, token).catch(() => {})));
      res.json({ ok: true });
    }));
    // Every star, game and word jar in the class, for every teacher who shares it: the class's owner or a super admin only.
    app.post("/api/my-apps/classes/:id/clear", editRoute(async (req, res, teacher, token) => {
      await readList(teacher, token);   // may have changed since
      const cls = await myClass(teacher, req.params.id);
      if (!cls) return missing(res);
      if (!cls.boss) return res.status(403).json({ error: "owner-only" });
      if (await rooms().classBusy(MY_APPS, cls.id)) return res.status(409).json({ error: "class-playing" });
      await store.clearClass(cls.id, now(), { keepList: true });
      rooms().rewardsChanged(MY_APPS, cls.id);
      res.json({ ok: true });
    }));

    // Secret pictures belong to My apps, and are the same in every app.
    app.get("/api/classes/:id/signin", teacherRoute(async (req, res, teacher, next) => {
      const cls = await myClass(teacher, req.params.id);
      if (!cls) return next();
      const token = await tokenOf(teacher);
      if (!token) return res.status(409).json({ error: "my-apps-sign-in" });
      const students = await refresh(cls.id, token), devices = await store.listDevices(MY_APPS, cls.id);
      res.json({
        code: cls.code, myApps: true,
        students: students.map(s => ({
          id: s.id, name: s.name, pin: validPin(s.pictures) ? s.pictures : null, shown: true, learned: !s.learning, lockedUntil: s.locked_until || 0,
          devices: devices.filter(d => d.studentId === s.id).map(({ studentId, ...d }) => d).sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0)),
        })),
      });
    }));
    const pictures = act => editRouteOrNext(async (req, res, teacher, token, cls) => {
      const sid = req.params.sid;
      if (!cls.students.some(s => s.id === sid)) return res.status(404).json({ error: "student-not-found" });
      await act(token, cls.id, sid);
      const s = (await refresh(cls.id, token)).find(x => x.id === sid);
      await store.setSignin(MY_APPS, cls.id, sid, act === fresh ? { pinShown: false, pinFails: 0, pinLockedUntil: 0, pinPractised: 0, pinStreak: 0, pinCheckedAt: 0 } : { pinFails: 0, pinLockedUntil: 0 });
      res.json({ ok: true, ...(s ? { pin: s.pictures } : {}) });
    });
    const editRouteOrNext = handler => teacherRoute(async (req, res, teacher, next) => {
      const cls = await myClass(teacher, req.params.id);
      if (!cls) return next();
      const token = await tokenOf(teacher);
      if (!token) return res.status(409).json({ error: "my-apps-sign-in" });
      await handler(req, res, teacher, token, cls);
    });
    const fresh = (token, id, sid) => acct().setPictures(token, id, sid, "new");
    app.post("/api/classes/:id/students/:sid/pictures", pictures(fresh));
    app.post("/api/classes/:id/students/:sid/unlock", pictures((token, id, sid) => acct().unlock(token, sid)));

    // Deleting a WordShake account: the stars of classes only this teacher uses go too. The classes stay in My apps.
    app.delete("/api/me", teacherRoute(async (req, res, teacher, next) => {
      for (const a of await all("SELECT class_id FROM class_access WHERE teacher_id = ? AND boss = 1 AND shared = 0", teacher.id)) {
        const others = await q("SELECT 1 AS x FROM class_access WHERE class_id = ? AND teacher_id != ? AND seen_at IS NOT NULL", a.class_id, teacher.id).first();
        if (others) continue;
        await rooms().classDeleted(MY_APPS, a.class_id);
        await store.clearClass(a.class_id, now());
      }
      return next();
    }));
  }

  return { routes, hostClass, shared, feeds, tidy, moveOne, readList, myClasses, play, refresh, keepClass, holdCodes, combine };
}
