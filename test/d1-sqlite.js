import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { statements } from "../worker/do-sql.js";

// A D1-shaped database on Node's built-in SQLite, for testing worker/store-d1.js without Cloudflare.
// batch() runs in one transaction, as D1's does.
const DIR = new URL("../migrations/", import.meta.url);
export function d1Sqlite() {
  const raw = new DatabaseSync(":memory:");
  for (const f of readdirSync(DIR).filter(f => f.endsWith(".sql")).sort()) {
    // Split the way the live server does it, and one at a time: Cloudflare refuses a piece with no statement in it.
    for (const part of statements(readFileSync(new URL(f, DIR), "utf8"))) {
      if (!/^(CREATE|ALTER|INSERT|UPDATE|DELETE|DROP)\b/i.test(part)) throw new Error(`${f}: not a statement: ${part.slice(0, 60)}`);
      raw.prepare(part).run();
    }
  }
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
