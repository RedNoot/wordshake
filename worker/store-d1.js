import { randomBytes } from "node:crypto";
import { applyRound } from "../shared/rewards.js";
import { newWords, bankFromGames } from "../shared/wordbank.js";
import { pickWallet, buyIn, equipIn } from "../server/lib/wallet.js";
import { suggestClassCode, validPin } from "../shared/pictures.js";
import { newPin } from "../server/lib/classes.js";
import { countHomeRound } from "../shared/home.js";

/*
 * WordShake's data in Cloudflare D1: the same functions as server/lib/store.js (Firestore), so server/core.js
 * runs on either. migrations/0001_init.sql has the tables. A Firestore document becomes a row; the parts that
 * were nested maps (a student's summary, wallet, word bank and sign-in state) are one JSON column, `data`.
 *
 * Firestore's transactions become optimistic writes: a student or class row carries a version number (`ver`),
 * and each write checks it hasn't moved since it was read. A D1 batch is all-or-nothing, so the check is a row
 * that can't be inserted (tx_guard's CHECK fails) whenever a version moved; the batch is then read and run again.
 *
 * db is a D1 database (env.DB), or anything with the same prepare/bind/first/all/run/batch (test/d1-sqlite.js).
 */
export const GAMES_SHOWN = 150;
export const INACTIVE_MS = 360 * 24 * 60 * 60 * 1000;
// How long a teacher's My apps list stands without reading it again: someone who has left a school loses its classes within a week.
const ACCESS_MS = 7 * 24 * 60 * 60 * 1000;
const TIDY_EVERY_MS = 20 * 60 * 60 * 1000;
const DEVICES_MAX = 5;
const TOUCH_MS = 12 * 60 * 60 * 1000;
const TRIES = 8;

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
// Same shape as a Firestore document id: 20 letters and digits.
export const newDocId = () => Array.from(randomBytes(20), b => ID_CHARS[b % 62]).join("");

const parse = (s, fallback) => { if (s == null) return fallback; try { return JSON.parse(s); } catch { return fallback; } };
const isPlain = v => v && typeof v === "object" && !Array.isArray(v);
// Firestore's set(..., { merge: true }): maps are merged key by key, everything else (arrays too) is replaced.
export function mergeDeep(base, patch) {
  const out = isPlain(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlain(v) && isPlain(out[k]) ? mergeDeep(out[k], v) : v;
  }
  return out;
}
const isConflict = err => /CHECK constraint failed|UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(String(err && err.message));

const SUMMARY_FIELDS = ["name", "rounds", "words", "stars", "bestScore", "bestWords", "weeks", "stickers", "spotted", "trophies"];
const pickSummary = data => Object.fromEntries(SUMMARY_FIELDS.filter(k => data[k] !== undefined).map(k => [k, data[k]]));
const SIGNIN_FIELDS = ["pinShown", "pinFails", "pinLockedUntil", "pinPractised", "pinStreak", "pinCheckedAt"];
const signinOut = data => Object.fromEntries(SIGNIN_FIELDS.map(k => [k, data ? data[k] ?? null : null]));
const studentOut = data => ({ ...pickSummary(data), ...pickWallet(data), awards: data.awards || [] });

// A document-like view of a row's JSON, for code written against Firestore (wallet.js).
const docOf = data => ({ exists: !!data, data: () => data || {}, get: k => (data ? data[k] : undefined) });

// Classes that live in My apps are all filed under this owner (worker/my-apps.js), so their teachers share one set of stars.
export const MY_APPS = "@myapps";
// ...and their student rows by student id alone, so stars follow a child who changes class.
const rowClass = (t, c) => (t === MY_APPS ? "*" : c);

export function createD1Store(db, { deleteSignIn = async () => {}, now = Date.now } = {}) {
  const q = (sql, ...args) => db.prepare(sql).bind(...args);

  /* ---- students: one row per student, (teacher_id, class_id, id), data = JSON ---- */
  const readStudents = async (t, c, ids) => {
    if (!ids.length) return new Map();
    const out = new Map();
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      const { results } = await q(`SELECT id, data, ver FROM students WHERE teacher_id = ? AND class_id = ? AND id IN (${part.map(() => "?").join(",")})`, t, rowClass(t, c), ...part).all();
      for (const r of results) out.set(r.id, { data: parse(r.data, {}), ver: r.ver });
    }
    return out;
  };
  // Checks a student row is still at the version read (-1: it didn't exist).
  const guardStudent = (t, c, id, ver) => q(
    "INSERT INTO tx_guard (ok) SELECT 1 WHERE COALESCE((SELECT ver FROM students WHERE teacher_id = ? AND class_id = ? AND id = ?), -1) != ?", t, rowClass(t, c), id, ver);
  const guardClass = (t, c, ver) => q(
    "INSERT INTO tx_guard (ok) SELECT 1 WHERE COALESCE((SELECT ver FROM classes WHERE teacher_id = ? AND id = ?), -1) != ?", t, c, ver);
  const writeStudent = (t, c, id, data) => q(
    `INSERT INTO students (teacher_id, class_id, id, data, ver) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (teacher_id, class_id, id) DO UPDATE SET data = excluded.data, ver = students.ver + 1`, t, rowClass(t, c), id, JSON.stringify(data));
  // Every student row of one class. A My apps class's are its current students'.
  async function classRows(t, c) {
    if (t === MY_APPS) { const cls = await getClass(t, c); return readStudents(t, c, cls ? cls.students.map(s => s.id) : []); }
    const { results } = await q("SELECT id, data, ver FROM students WHERE teacher_id = ? AND class_id = ?", t, c).all();
    return new Map(results.map(r => [r.id, { data: parse(r.data, {}), ver: r.ver }]));
  }

  /*
   * A transaction over some of one class's students, like Firestore's: fn(tx) reads with tx.get(id) and writes
   * with tx.set(id, patch) (merged) or tx.also(statement); if any row it read changed before the write lands,
   * it runs again.
   */
  async function studentsTx(t, c, ids, fn, { extra = async () => [] } = {}) {
    for (let i = 0; i < TRIES; i++) {
      const rows = await readStudents(t, c, ids);
      const patches = new Map(), more = [];
      const tx = {
        get: id => docOf(rows.has(id) ? rows.get(id).data : null),
        set: (id, patch) => patches.set(id, mergeDeep(patches.get(id) || {}, patch)),
        also: stmt => more.push(stmt),
      };
      const out = await fn(tx);
      const pre = await extra(tx);
      if (!patches.size && !more.length) return out;
      const stmts = [...pre];
      for (const id of ids) stmts.push(guardStudent(t, c, id, rows.has(id) ? rows.get(id).ver : -1));
      for (const [id, patch] of patches) stmts.push(writeStudent(t, c, id, mergeDeep(rows.has(id) ? rows.get(id).data : {}, patch)));
      stmts.push(...more);
      try { await db.batch(stmts); return out; }
      catch (err) { if (!isConflict(err)) throw err; }
    }
    throw new Error("Too many clashing writes to the same students");
  }

  /* ---- teachers ---- */
  async function loadTeacher(teacher) {
    const row = await q("SELECT settings FROM teachers WHERE id = ?", teacher.id).first();
    const t = now();
    await q(`INSERT INTO teachers (id, name, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, last_seen_at = excluded.last_seen_at`,
    teacher.id, teacher.name || "", teacher.email || "", t, t).run();
    const { theme, ...settings } = parse(row && row.settings, {}) || {};
    return { name: teacher.name, isNew: !row, settings: Object.keys(settings).length ? settings : null };
  }

  async function saveSettings(teacherId, settings) {
    for (let i = 0; i < TRIES; i++) {
      const row = await q("SELECT settings FROM teachers WHERE id = ?", teacherId).first();
      const next = JSON.stringify(mergeDeep(parse(row && row.settings, {}), settings));
      const res = row
        ? await q("UPDATE teachers SET settings = ? WHERE id = ? AND settings IS ?", next, teacherId, row.settings).run()
        : await q("INSERT OR IGNORE INTO teachers (id, name, email, settings, created_at) VALUES (?, '', '', ?, ?)", teacherId, next, now()).run();
      if (res.meta.changes) return;
    }
    throw new Error("Couldn't save settings");
  }

  /* ---- classes ---- */
  const classOut = r => ({
    id: r.id, name: r.name, code: r.code || null, students: parse(r.students, []), coopBest: parse(r.coop_best, {}) || {},
    homePlay: r.home_play !== 0, homeTask: parse(r.home_task, null),
    ...(r.teacher_id === MY_APPS ? { ownerId: MY_APPS, myApps: true, code: r.acct_code || null, syncedAt: r.synced_at || 0 } : {}),
  });

  async function listClasses(teacherId) {
    const { results } = await q("SELECT * FROM classes WHERE teacher_id = ? AND moved_to IS NULL", teacherId).all();
    const out = [];
    for (const r of results) {
      const cls = classOut(r);
      if (cls.code) { out.push(cls); continue; }
      const students = cls.students.map(s => (validPin(s.pin) ? s : { ...s, pin: newPin() }));
      const done = await writeWithCode(teacherId, cls.id, { name: cls.name, code: null, students, homePlay: cls.homePlay }, false);
      out.push(done.error ? cls : { ...cls, ...done });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  async function getClass(teacherId, classId) {
    const r = await q("SELECT * FROM classes WHERE teacher_id = ? AND id = ? AND moved_to IS NULL", teacherId, classId).first();
    return r ? classOut(r) : null;
  }

  async function countClasses(teacherId) {
    return (await q("SELECT COUNT(*) AS n FROM classes WHERE teacher_id = ? AND moved_to IS NULL", teacherId).first()).n;
  }

  // Writes a class and its code (the unique index keeps two classes from sharing one). Returns the class, or { error }.
  async function writeClass(teacherId, classId, cls, isNew) {
    const t = now();
    const taken = cls.code && await q("SELECT teacher_id, id FROM classes WHERE code = ?", cls.code).first();
    if (taken && !(taken.teacher_id === teacherId && taken.id === classId)) return { error: "code-taken" };
    try {
      if (isNew) {
        await q(`INSERT INTO classes (teacher_id, id, name, code, students, home_play, active_at, created_at, updated_at, ver)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`, teacherId, classId, cls.name, cls.code, JSON.stringify(cls.students), cls.homePlay === false ? 0 : 1, t, t, t).run();
      } else {
        const res = await q(`UPDATE classes SET name = ?, code = ?, students = ?, home_play = ?, active_at = ?, updated_at = ?, ver = ver + 1
          WHERE teacher_id = ? AND id = ?`, cls.name, cls.code, JSON.stringify(cls.students), cls.homePlay === false ? 0 : 1, t, t, teacherId, classId).run();
        if (!res.meta.changes) return { error: "class-not-found" };
      }
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(String(err.message))) return { error: "code-taken" };
      throw err;
    }
    return { id: classId, ...cls };
  }

  async function writeWithCode(teacherId, classId, cls, isNew) {
    if (cls.code) return writeClass(teacherId, classId, cls, isNew);
    for (let i = 0; i < 5; i++) {
      const out = await writeClass(teacherId, classId, { ...cls, code: suggestClassCode() }, isNew);
      if (out.error !== "code-taken") return out;
    }
    return { error: "code-taken" };
  }

  const createClass = (teacherId, cls) => writeWithCode(teacherId, newDocId(), cls, true);
  const updateClass = (teacherId, classId, cls) => writeWithCode(teacherId, classId, cls, false);

  /*
   * The class a teacher may open: one of their own older WordShake classes, or a My apps class My apps says is theirs
   * (class_access). Every teacher route comes through here: knowing a class's id opens nothing.
   */
  async function classFor(teacherId, classId) {
    const own = await getClass(teacherId, classId);
    if (own || teacherId === MY_APPS) return own;
    const ok = await q("SELECT * FROM class_access WHERE teacher_id = ? AND class_id = ? AND hidden = 0 AND seen_at > ?", teacherId, classId, now() - ACCESS_MS).first();
    const cls = ok && await getClass(MY_APPS, classId);
    return cls ? { ...cls, boss: !!ok.boss } : null;
  }

  // A class and everything in it: rounds, students' rows, the home game and every signed-in device.
  const deleteClassStmts = (teacherId, classId) => [
    q("DELETE FROM student_passes WHERE teacher_id = ? AND class_id = ?", teacherId, classId),
    q("DELETE FROM games WHERE teacher_id = ? AND class_id = ?", teacherId, classId),
    // (A My apps class's children keep their stars: they may be in another class. My apps' deletions list removes them.)
    q("DELETE FROM students WHERE teacher_id = ? AND class_id = ?", teacherId, classId),
    q("DELETE FROM home_tasks WHERE teacher_id = ? AND class_id = ?", teacherId, classId),
    q("DELETE FROM classes WHERE teacher_id = ? AND id = ?", teacherId, classId),
  ];
  async function deleteClass(teacherId, classId) {
    await db.batch(deleteClassStmts(teacherId, classId));
  }

  async function removeInactiveClasses(t) {
    const meta = await q("SELECT value FROM meta WHERE key = 'classTidy'").first();
    if (meta && t - Number(meta.value) < TIDY_EVERY_MS) return [];
    await q("INSERT INTO meta (key, value) VALUES ('classTidy', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(t)).run();
    await q("UPDATE classes SET active_at = ? WHERE active_at IS NULL", t).run();
    const { results } = await q("SELECT teacher_id, id FROM classes WHERE active_at < ? AND moved_to IS NULL", t - INACTIVE_MS).all();
    const gone = [];
    for (const r of results) { await (r.teacher_id === MY_APPS ? clearClass(r.id, t) : deleteClass(r.teacher_id, r.id)); gone.push({ teacherId: r.teacher_id, classId: r.id }); }
    return gone;
  }
  /*
   * WordShake's own data for a My apps class: games, home game, signed-in devices, and its students' stars (unless a
   * student is in another class here too). The class itself stays in My apps, so its students are read again on next use.
   * keepList: the teacher cleared the stars by hand and is still using the class.
   */
  async function clearClass(classId, t, { keepList = false } = {}) {
    const cls = await getClass(MY_APPS, classId);
    if (!cls) return;
    const { results } = await q("SELECT students FROM classes WHERE teacher_id = ? AND id != ?", MY_APPS, classId).all();
    const elsewhere = new Set(results.flatMap(r => parse(r.students, []).map(s => s.id)));
    const ids = cls.students.map(s => s.id).filter(id => !elsewhere.has(id));
    const rows = keepList ? await readStudents(MY_APPS, classId, ids) : new Map();
    await db.batch([
      q("DELETE FROM games WHERE teacher_id = ? AND class_id = ?", MY_APPS, classId),
      q("DELETE FROM home_tasks WHERE teacher_id = ? AND class_id = ?", MY_APPS, classId),
      ...(keepList ? [] : [q("DELETE FROM student_passes WHERE teacher_id = ? AND class_id = ?", MY_APPS, classId)]),
      ...ids.map(id => (rows.has(id) ? writeStudent(MY_APPS, classId, id, Object.fromEntries(Object.entries(signinOut(rows.get(id).data)).filter(([, v]) => v != null)))
        : q("DELETE FROM students WHERE teacher_id = ? AND class_id = '*' AND id = ?", MY_APPS, id))),
      keepList
        ? q("UPDATE classes SET coop_best = NULL, home_task = NULL, active_at = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", t, MY_APPS, classId)
        : q("UPDATE classes SET coop_best = NULL, home_task = NULL, students = '[]', synced_at = NULL, active_at = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", t, MY_APPS, classId),
    ]);
  }
  async function removeInactiveOf(teacherId, t) {
    await q("UPDATE classes SET active_at = ? WHERE teacher_id = ? AND active_at IS NULL", t, teacherId).run();
    const { results } = await q("SELECT id FROM classes WHERE teacher_id = ? AND active_at < ? AND moved_to IS NULL", teacherId, t - INACTIVE_MS).all();
    for (const r of results) await deleteClass(teacherId, r.id);
    return results.map(r => ({ teacherId, classId: r.id }));
  }

  // A teacher deleting their account: every class (and everything in it), their open room, their settings and their sign-in.
  async function deleteTeacher(teacherId) {
    const { results } = await q("SELECT id FROM classes WHERE teacher_id = ?", teacherId).all();
    for (const r of results) await deleteClass(teacherId, r.id);
    await db.batch([
      q("DELETE FROM live_rooms WHERE teacher_id = ?", teacherId),
      q("DELETE FROM meta WHERE key = ?", `list:${teacherId}`),   // what My apps last said about their list
      q("DELETE FROM class_access WHERE teacher_id = ?", teacherId),
      q("DELETE FROM id_map WHERE old_teacher = ?", teacherId),
      q("DELETE FROM teachers WHERE id = ?", teacherId),
    ]);
    await deleteSignIn(teacherId);
  }

  async function classByCode(code) {
    if (typeof code !== "string" || !code) return null;
    const r = await q("SELECT teacher_id, id FROM classes WHERE code = ?", code).first();
    return r ? { teacherId: r.teacher_id, classId: r.id } : null;
  }

  /* ---- signed-in devices (only the pass's hash is kept) ---- */
  const hashPass = async pass => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pass)))]
    .map(b => b.toString(16).padStart(2, "0")).join("");

  // expiresAt: a sign-in from the My apps locker, on a device other students use too.
  async function createPass({ teacherId, classId, studentId }, device, t, expiresAt = null) {
    const pass = randomBytes(24).toString("base64url");
    const { results } = await q("SELECT hash FROM student_passes WHERE teacher_id = ? AND class_id = ? AND student_id = ? AND (expires_at IS NULL) = ? ORDER BY last_used_at ASC",
      teacherId, classId, studentId, expiresAt ? 0 : 1).all();
    const old = results.slice(0, Math.max(0, results.length - DEVICES_MAX + 1));
    await db.batch([
      ...old.map(r => q("DELETE FROM student_passes WHERE hash = ?", r.hash)),
      q("INSERT INTO student_passes (hash, teacher_id, class_id, student_id, device, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        await hashPass(pass), teacherId, classId, studentId, device ?? null, t, t, expiresAt),
    ]);
    return pass;
  }

  async function passOwner(pass, t) {
    if (typeof pass !== "string" || pass.length < 20 || pass.length > 64) return null;
    const hash = await hashPass(pass);
    const r = await q("SELECT * FROM student_passes WHERE hash = ?", hash).first();
    if (!r || (r.expires_at && r.expires_at <= t)) return null;
    if (r.teacher_id === MY_APPS) {
      // Moved to another class since: the device stays signed in, in the class they're in now. Not on any list: signed out for now.
      const { results } = await q("SELECT id FROM classes WHERE teacher_id = ? AND instr(students, ?) > 0", MY_APPS, `"id":"${r.student_id}"`).all();
      if (!results.length) return null;
      if (!results.some(c => c.id === r.class_id)) {
        r.class_id = results[0].id;
        await q("UPDATE student_passes SET class_id = ? WHERE hash = ?", r.class_id, hash).run();
      }
    }
    if (t - (r.last_used_at || 0) > TOUCH_MS) q("UPDATE student_passes SET last_used_at = ? WHERE hash = ?", t, hash).run().catch(() => {});
    return { teacherId: r.teacher_id, classId: r.class_id, studentId: r.student_id };
  }

  async function forgetPass(pass) {
    if (typeof pass === "string" && pass.length >= 20 && pass.length <= 64) await q("DELETE FROM student_passes WHERE hash = ?", await hashPass(pass)).run();
  }

  async function listDevices(teacherId, classId) {
    const { results } = await q("SELECT * FROM student_passes WHERE teacher_id = ? AND class_id = ?", teacherId, classId).all();
    return results.map(r => ({ id: r.hash, studentId: r.student_id, device: r.device, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  async function forgetDevices(teacherId, classId, studentId = null, id = null) {
    if (id) {
      await q("DELETE FROM student_passes WHERE hash = ? AND teacher_id = ? AND class_id = ? AND (? IS NULL OR student_id = ?)",
        id, teacherId, classId, studentId, studentId).run();
      return;
    }
    if (studentId) await q("DELETE FROM student_passes WHERE teacher_id = ? AND class_id = ? AND student_id = ?", teacherId, classId, studentId).run();
    else await q("DELETE FROM student_passes WHERE teacher_id = ? AND class_id = ?", teacherId, classId).run();
  }

  /* ---- secret pictures: the picture code is in the class's student list; the rest is on the student's row ---- */
  async function getSignin(teacherId, classId, studentId) {
    const rows = await readStudents(teacherId, classId, [studentId]);
    return signinOut(rows.has(studentId) ? rows.get(studentId).data : null);
  }

  async function setSignin(teacherId, classId, studentId, patch) {
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => SIGNIN_FIELDS.includes(k)));
    await studentsTx(teacherId, classId, [studentId], tx => { tx.set(studentId, clean); });
  }

  async function listSignin(teacherId, classId) {
    return Object.fromEntries([...await classRows(teacherId, classId)].map(([id, r]) => [id, signinOut(r.data)]));
  }

  async function resetPin(teacherId, classId, studentId, pin) {
    for (let i = 0; i < TRIES; i++) {
      const cls = await q("SELECT students, ver FROM classes WHERE teacher_id = ? AND id = ?", teacherId, classId).first();
      const students = cls ? parse(cls.students, []) : [];
      if (!students.some(s => s.id === studentId)) return { error: "student-not-found" };
      const next = students.map(s => (s.id === studentId ? { ...s, pin } : s));
      const rows = await readStudents(teacherId, classId, [studentId]);
      const row = rows.get(studentId);
      try {
        await db.batch([
          guardClass(teacherId, classId, cls.ver),
          guardStudent(teacherId, classId, studentId, row ? row.ver : -1),
          q("UPDATE classes SET students = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", JSON.stringify(next), teacherId, classId),
          writeStudent(teacherId, classId, studentId, mergeDeep(row ? row.data : {}, { pinShown: false, pinFails: 0, pinLockedUntil: 0, pinPractised: 0, pinStreak: 0, pinCheckedAt: 0 })),
        ]);
        return { ok: true, pin };
      } catch (err) { if (!isConflict(err)) throw err; }
    }
    throw new Error("Couldn't reset the pictures");
  }

  /* ---- progress and rewards ---- */
  // A round that was still to be saved when its class moved to My apps: saved under the new ids, answered with the old ones.
  async function saveMovedRound(teacherId, classId, to, gameId, record, endedAt, home) {
    const { results } = await q("SELECT old_id, new_id FROM id_map WHERE old_teacher = ? AND old_class = ?", teacherId, classId).all();
    const swap = (o, pairs) => Object.fromEntries(pairs.filter(([a]) => o && o[a]).map(([a, b]) => [b, o[a]]));
    const there = results.map(r => [r.old_id, r.new_id]), back = results.map(r => [r.new_id, r.old_id]);
    const out = await saveRound(MY_APPS, to, gameId, { ...record, players: swap(record.players, there) }, endedAt, { home });
    return out.status === "saved" ? { ...out, earned: swap(out.earned, back), summaries: swap(out.summaries, back) } : out;
  }
  // Saves one finished round and folds it into every player's summary, all or nothing (see store.js saveRound).
  async function saveRound(teacherId, classId, gameId, record, endedAt, { home = false } = {}) {
    const sids = Object.keys(record.players);
    for (let i = 0; i < TRIES; i++) {
      const cls = await q("SELECT coop_best, ver, moved_to FROM classes WHERE teacher_id = ? AND id = ?", teacherId, classId).first();
      if (!cls) return { status: "no-class" };
      if (cls.moved_to) return saveMovedRound(teacherId, classId, cls.moved_to, gameId, record, endedAt, home);
      if (await q("SELECT 1 AS x FROM games WHERE teacher_id = ? AND class_id = ? AND home = ? AND id = ?", teacherId, classId, home ? 1 : 0, gameId).first()) {
        return { status: "already-saved" };
      }
      const rows = await readStudents(teacherId, classId, sids);
      const earned = {}, summaries = {}, stmts = [guardClass(teacherId, classId, cls.ver)];
      for (const sid of sids) {
        const row = rows.get(sid), data = row ? row.data : null;
        stmts.push(guardStudent(teacherId, classId, sid, row ? row.ver : -1));
        const { summary, earned: e } = applyRound(data ? pickSummary(data) : null, record.players[sid], record, endedAt);
        const today = home ? countHomeRound(data ? data.homeDay : null, endedAt) : null;
        if (today && !today.stars) { summary.stars -= e.stars; e.stars = 0; e.noStars = true; }
        const fresh = newWords(data ? data.bank : null, record.players[sid].words, endedAt);
        const p = record.players[sid], firstTask = home && record.task && !record.cutShort && !(data && (data.homeTasks || {})[record.task]);
        const patch = {
          ...(firstTask ? { homeTasks: { [record.task]: { at: endedAt, gameId, score: p.score, words: p.words.length, of: record.boardWords || 0 } } } : {}),
          ...pickSummary(summary), name: p.name, updatedAt: now(), ...(Object.keys(fresh).length ? { bank: fresh } : {}),
          ...(today ? { homeDay: { day: today.day, rounds: today.rounds } } : {}),
        };
        stmts.push(writeStudent(teacherId, classId, sid, mergeDeep(data || {}, patch)));
        earned[sid] = e;
        summaries[sid] = { ...pickSummary(summary), awards: (data && data.awards) || [], spent: (data && data.spent) || 0 };
      }
      stmts.push(q("INSERT INTO games (teacher_id, class_id, home, id, ended_at, record) VALUES (?, ?, ?, ?, ?, ?)",
        teacherId, classId, home ? 1 : 0, gameId, endedAt, JSON.stringify({ ...record, endedAt })));
      const c = record.coop, coopBest = parse(cls.coop_best, {}) || {}, best = c && coopBest[c.key];
      const newBest = c && !home && c.words.length && (!best || c.words.length > best.words);
      const nextBest = newBest ? { ...coopBest, [c.key]: { words: c.words.length, points: c.points, at: endedAt } } : coopBest;
      stmts.push(q("UPDATE classes SET active_at = ?, coop_best = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?",
        endedAt, JSON.stringify(nextBest), teacherId, classId));
      try { await db.batch(stmts); return { status: "saved", earned, summaries }; }
      catch (err) { if (!isConflict(err)) throw err; }
    }
    throw new Error("Couldn't save the round");
  }

  async function getStudent(teacherId, classId, studentId) {
    const rows = await readStudents(teacherId, classId, [studentId]);
    return rows.has(studentId) ? studentOut(rows.get(studentId).data) : null;
  }

  // The word jar: filled from the class's saved rounds the first time it's opened (see store.js getWords).
  async function getWords(teacherId, classId, studentId) {
    const rows = await readStudents(teacherId, classId, [studentId]);
    const row = rows.get(studentId);
    if (row && row.data.bankBuilt) return row.data.bank || {};
    // (A My apps student's rounds can be in more than one class.)
    const { results } = teacherId === MY_APPS
      ? await q("SELECT ended_at, record FROM games WHERE teacher_id = ? AND home = 0 AND instr(record, ?) > 0", teacherId, `"${studentId}"`).all()
      : await q("SELECT ended_at, record FROM games WHERE teacher_id = ? AND class_id = ? AND home = 0", teacherId, classId).all();
    const history = results.map(r => {
      const rec = parse(r.record, {}), p = rec.players && rec.players[studentId];
      return p ? { endedAt: r.ended_at ?? null, players: { [studentId]: { words: p.words || [] } } } : null;
    }).filter(Boolean);
    return studentsTx(teacherId, classId, [studentId], tx => {
      const now = tx.get(studentId);
      if (now.exists && now.get("bankBuilt")) return now.get("bank") || {};
      const bank = bankFromGames(history, studentId, (now.exists && now.get("bank")) || {});
      tx.set(studentId, { bank, bankBuilt: true });
      return bank;
    });
  }

  async function listSummaries(teacherId, classId) {
    return Object.fromEntries([...await classRows(teacherId, classId)].map(([id, r]) => [id, studentOut(r.data)]));
  }

  // The shop: wallet.js decides, as it does on Firestore.
  const shopTx = (teacherId, classId, studentId, run) => studentsTx(teacherId, classId, [studentId], tx => run({
    get: async () => tx.get(studentId),
    set: (ref, patch) => tx.set(studentId, patch),
  }, studentId));
  const buyItem = (teacherId, classId, studentId, itemId, t) => shopTx(teacherId, classId, studentId, (tx, ref) => buyIn(tx, ref, itemId, t));
  const equipItem = (teacherId, classId, studentId, slot, id) => shopTx(teacherId, classId, studentId, (tx, ref) => equipIn(tx, ref, slot, id));

  async function addAward(teacherId, classId, studentId, award, max) {
    return studentsTx(teacherId, classId, [studentId], tx => {
      const awards = tx.get(studentId).get("awards") || [];
      if (awards.length >= max) return { error: "too-many-awards" };
      tx.set(studentId, { awards: [...awards, award] });
      return { ok: true, award };
    });
  }

  async function removeAward(teacherId, classId, studentId, awardId) {
    await studentsTx(teacherId, classId, [studentId], tx => {
      const doc = tx.get(studentId);
      if (!doc.exists) return;
      tx.set(studentId, { awards: (doc.get("awards") || []).filter(a => a.id !== awardId) });
    });
  }

  async function listGames(teacherId, classId) {
    const read = async home => (await q(`SELECT id, ended_at, record FROM games WHERE teacher_id = ? AND class_id = ? AND home = ?
      ORDER BY ended_at DESC LIMIT ?`, teacherId, classId, home ? 1 : 0, GAMES_SHOWN).all()).results
      .map(r => ({ ...parse(r.record, {}), id: r.id, endedAt: r.ended_at ?? null, ...(home ? { home: true } : {}) }));
    const [lessons, homes] = await Promise.all([read(false), read(true)]);
    return [...lessons, ...homes].sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
  }

  async function deleteGame(teacherId, classId, gameId, { home = false } = {}) {
    await q("DELETE FROM games WHERE teacher_id = ? AND class_id = ? AND home = ? AND id = ?", teacherId, classId, home ? 1 : 0, gameId).run();
  }

  /* ---- the teacher's home game ---- */
  async function setHomeTask(teacherId, classId, settings, game, t) {
    const task = { id: randomBytes(8).toString("hex"), settings, tiles: game.tiles, setAt: t };
    const exists = await q("SELECT 1 AS x FROM classes WHERE teacher_id = ? AND id = ?", teacherId, classId).first();
    if (!exists) return { error: "class-not-found" };
    await db.batch([
      q(`INSERT INTO home_tasks (teacher_id, class_id, id, set_at, settings, game) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (teacher_id, class_id) DO UPDATE SET id = excluded.id, set_at = excluded.set_at, settings = excluded.settings, game = excluded.game`,
      teacherId, classId, task.id, t, JSON.stringify(settings), JSON.stringify(game)),
      q("UPDATE classes SET home_task = ?, active_at = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", JSON.stringify(task), t, teacherId, classId),
    ]);
    return { task };
  }

  async function clearHomeTask(teacherId, classId, t) {
    await db.batch([
      q("DELETE FROM home_tasks WHERE teacher_id = ? AND class_id = ?", teacherId, classId),
      q("UPDATE classes SET home_task = NULL, active_at = ?, ver = ver + 1 WHERE teacher_id = ? AND id = ?", t, teacherId, classId),
    ]);
  }

  async function homeTaskFor(teacherId, classId, studentId) {
    const task = await q("SELECT * FROM home_tasks WHERE teacher_id = ? AND class_id = ?", teacherId, classId).first();
    if (!task) return null;
    const rows = await readStudents(teacherId, classId, [studentId]);
    const data = rows.has(studentId) ? rows.get(studentId).data : null;
    return { id: task.id, settings: parse(task.settings, null), game: parse(task.game, null), done: !!(data && (data.homeTasks || {})[task.id]) };
  }

  async function homeTaskResults(teacherId, classId, taskId) {
    return Object.fromEntries([...await classRows(teacherId, classId)].map(([id, r]) => [id, (r.data.homeTasks || {})[taskId]]).filter(([, r]) => r));
  }

  /* ---- live rooms: one per teacher, kept so a restart of the room server doesn't close a lesson ---- */
  const liveRoomStore = {
    async save(teacherId, { code, createdAt, data }) {
      await q(`INSERT INTO live_rooms (teacher_id, code, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (teacher_id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at, updated_at = excluded.updated_at, data = excluded.data`,
      teacherId, code, createdAt, now(), data).run();
    },
    async byTeacher(teacherId) {
      const r = await q("SELECT data FROM live_rooms WHERE teacher_id = ?", teacherId).first();
      return r ? JSON.parse(r.data) : null;
    },
    // The newest kept lesson of one class, whoever is hosting it.
    async byClass(ownerId, classId) {
      const r = await q(`SELECT data FROM live_rooms WHERE json_extract(data, '$.classId') = ?
        AND COALESCE(json_extract(data, '$.ownerId'), json_extract(data, '$.teacherId')) = ? ORDER BY created_at DESC LIMIT 1`, classId, ownerId).first();
      return r ? JSON.parse(r.data) : null;
    },
    async byCode(code) {
      const r = await q("SELECT data FROM live_rooms WHERE code = ? LIMIT 1", code).first();
      return r ? JSON.parse(r.data) : null;
    },
    async remove(teacherId, code) {
      await q("DELETE FROM live_rooms WHERE teacher_id = ? AND code = ?", teacherId, code).run();
    },
    async removeOlder(t) {
      await q("DELETE FROM live_rooms WHERE created_at < ?", t).run();
    },
  };

  return {
    storeReady: true, GAMES_SHOWN, INACTIVE_MS, ACCESS_MS, classFor, clearClass,
    loadTeacher, saveSettings, listClasses, getClass, countClasses, createClass, updateClass, deleteClass,
    removeInactiveClasses, removeInactiveOf, deleteTeacher, classByCode,
    createPass, passOwner, forgetPass, listDevices, forgetDevices, getSignin, setSignin, listSignin, resetPin,
    saveRound, getStudent, getWords, listSummaries, buyItem, equipItem, addAward, removeAward,
    listGames, deleteGame, setHomeTask, clearHomeTask, homeTaskFor, homeTaskResults, liveRoomStore,
  };
}
