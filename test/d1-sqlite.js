import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// A D1-shaped database on Node's built-in SQLite, for testing worker/store-d1.js without Cloudflare.
// batch() runs in one transaction, as D1's does.
export function d1Sqlite(migration = new URL("../migrations/0001_init.sql", import.meta.url)) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(migration, "utf8"));
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    async first() { return raw.prepare(sql).get(...args) ?? null; },
    async all() { return { results: raw.prepare(sql).all(...args) }; },
    async run() { const r = raw.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return {
    raw,
    prepare: sql => stmt(sql),
    async batch(list) {
      raw.exec("BEGIN");
      try {
        const out = list.map(s => { const r = raw.prepare(s.sql).run(...s.args); return { meta: { changes: Number(r.changes) } }; });
        raw.exec("COMMIT");
        return out;
      } catch (err) { raw.exec("ROLLBACK"); throw err; }
    },
  };
}
