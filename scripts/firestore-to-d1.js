/*
 * Turns a read of WordShake's Firestore (see copy-from-firestore.mjs) into SQL for D1 (migrations/0001_init.sql).
 * Pure: no Firebase, no Cloudflare, so test/copy.test.js can check it end to end.
 *
 * dump = { teachers: [{ id, data, classes: [{ id, data, students: [{ id, data }], games: [{ id, data }],
 *          homeGames: [{ id, data }], homeTask: data | null }] }], passes: [{ id, data }] }
 * Every Firestore Timestamp in it has already become milliseconds (plain()).
 * Teachers keep their Firebase id for now (firebase_uid = id); their first My apps sign-in moves them onto their
 * My apps id (worker/teacher-auth.js claimOldTeacher).
 */
const D1_STATEMENT_MAX = 100 * 1000;   // D1 refuses a single statement over 100 KB

// Firestore values in, JSON-safe values out: Timestamps become milliseconds.
export function plain(v) {
  if (v === null || v === undefined) return v ?? null;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

const lit = v => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(Math.round(v) === v ? v : v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  return `'${String(v).replace(/'/g, "''")}'`;
};
const json = v => (v === undefined || v === null ? "NULL" : lit(JSON.stringify(v)));
const row = (table, cols, vals) => `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${vals.join(", ")});`;
const num = v => (typeof v === "number" && Number.isFinite(v) ? v : null);

// The SQL starts by emptying every table: each run is a fresh, whole copy (re-run it as often as testing needs).
const RESET = ["sessions", "live_rooms", "student_passes", "home_tasks", "games", "students", "classes", "teachers", "meta"]
  .map(t => `DELETE FROM ${t};`);

export function toSql(dump) {
  const out = [...RESET], tooBig = [];
  const counts = { teachers: 0, classes: 0, students: 0, games: 0, homeGames: 0, homeTasks: 0, passes: 0, stars: 0, words: 0 };
  const push = (sql, what) => { if (sql.length > D1_STATEMENT_MAX) tooBig.push(what); else out.push(sql); };

  for (const t of dump.teachers) {
    const d = t.data || {};
    counts.teachers++;
    push(row("teachers", ["id", "name", "email", "settings", "firebase_uid", "created_at", "last_seen_at"],
      [lit(t.id), lit(d.name || ""), lit(d.email || ""), json(d.settings || null), lit(t.id), lit(num(d.createdAt)), lit(num(d.lastSeenAt))]), `teacher ${t.id}`);

    for (const c of t.classes || []) {
      const cd = c.data || {};
      counts.classes++;
      push(row("classes", ["teacher_id", "id", "name", "code", "students", "coop_best", "home_play", "home_task", "active_at", "created_at", "updated_at", "ver"],
        [lit(t.id), lit(c.id), lit(cd.name || ""), lit(cd.code || null), json(cd.students || []), json(cd.coopBest || null),
          cd.homePlay === false ? "0" : "1", json(cd.homeTask || null), lit(num(cd.activeAt)), lit(num(cd.createdAt)), lit(num(cd.updatedAt)), "1"]), `class ${c.id}`);

      for (const s of c.students || []) {
        counts.students++;
        counts.stars += num(s.data && s.data.stars) || 0;
        counts.words += num(s.data && s.data.words) || 0;
        push(row("students", ["teacher_id", "class_id", "id", "data", "ver"], [lit(t.id), lit(c.id), lit(s.id), json(s.data || {}), "1"]), `student ${s.id}`);
      }
      for (const [list, home] of [[c.games || [], 0], [c.homeGames || [], 1]]) {
        for (const g of list) {
          counts[home ? "homeGames" : "games"]++;
          const rec = g.data || {};
          push(row("games", ["teacher_id", "class_id", "home", "id", "ended_at", "record"], [lit(t.id), lit(c.id), String(home), lit(g.id), lit(num(rec.endedAt)), json(rec)]), `round ${g.id}`);
        }
      }
      if (c.homeTask) {
        const h = c.homeTask;
        counts.homeTasks++;
        push(row("home_tasks", ["teacher_id", "class_id", "id", "set_at", "settings", "game"],
          [lit(t.id), lit(c.id), lit(h.id), lit(num(h.setAt)), json(h.settings || null), lit(typeof h.game === "string" ? h.game : JSON.stringify(h.game || null))]), `home game ${c.id}`);
      }
    }
  }
  for (const p of dump.passes || []) {
    const d = p.data || {};
    counts.passes++;
    push(row("student_passes", ["hash", "teacher_id", "class_id", "student_id", "device", "created_at", "last_used_at"],
      [lit(p.id), lit(d.teacherId), lit(d.classId), lit(d.studentId), lit(d.device ?? null), lit(num(d.createdAt)), lit(num(d.lastUsedAt))]), `device ${p.id.slice(0, 8)}`);
  }
  return { sql: out.join("\n") + "\n", counts, tooBig };
}

// The same counts, read back from D1 after the copy: compare with toSql's counts.
export const COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM teachers) AS teachers,
  (SELECT COUNT(*) FROM classes) AS classes,
  (SELECT COUNT(*) FROM students) AS students,
  (SELECT COUNT(*) FROM games WHERE home = 0) AS games,
  (SELECT COUNT(*) FROM games WHERE home = 1) AS homeGames,
  (SELECT COUNT(*) FROM home_tasks) AS homeTasks,
  (SELECT COUNT(*) FROM student_passes) AS passes,
  (SELECT COALESCE(SUM(json_extract(data, '$.stars')), 0) FROM students) AS stars,
  (SELECT COALESCE(SUM(json_extract(data, '$.words')), 0) FROM students) AS words;`;
