/*
 * A D1-shaped database (prepare / bind / first / all / run / batch) on the Durable Object's own SQLite storage,
 * so worker/store-d1.js and worker/teacher-auth.js run on it unchanged.
 * Why not D1: the account already has the free plan's 10 D1 databases. The object's storage is SQLite too, sits
 * in the same place as the object (placed in Oceania, see worker/index.js), and has 30 days of point-in-time recovery.
 * batch() is one transaction: if any statement fails (a tx_guard check, a unique code), none of it is kept.
 */
export function doSql(storage) {
  const sql = storage.sql;
  const exec = (q, args) => sql.exec(q, ...args.map(v => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v)));
  const stmt = (q, args = []) => ({
    sql: q, args,
    bind: (...a) => stmt(q, a),
    async first() { return exec(q, args).toArray()[0] ?? null; },
    async all() { return { results: exec(q, args).toArray() }; },
    async run() { const c = exec(q, args); c.toArray(); return { meta: { changes: c.rowsWritten } }; },
  });
  return {
    prepare: q => stmt(q),
    async batch(list) {
      return storage.transactionSync(() => list.map(s => { const c = exec(s.sql, s.args); c.toArray(); return { meta: { changes: c.rowsWritten } }; }));
    },
    // Several statements, one per line (the copy from Firestore), in one transaction.
    runScript(text) {
      const lines = text.split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("--"));
      storage.transactionSync(() => { for (const l of lines) exec(l, []).toArray(); });
      return lines.length;
    },
  };
}

// A migration file's statements: each ends with ";" at the end of a line. Comments go first, on their own line or after
// a statement (so a file must not have "--" inside a string).
export const statements = text => text.split(/\r?\n/).map(l => l.replace(/--.*$/, "").trimEnd()).join("\n")
  .split(/;[ \t]*(?:\n|$)/).map(s => s.trim()).filter(Boolean);

// Applies migrations/*.sql once each, in order, remembering which ran in _migrations.
export function migrate(storage, migrations) {
  const sql = storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, at INTEGER)");
  const done = new Set(sql.exec("SELECT name FROM _migrations").toArray().map(r => r.name));
  for (const [name, text] of migrations) {
    if (done.has(name)) continue;
    storage.transactionSync(() => {
      for (const part of statements(text)) sql.exec(part);
      sql.exec("INSERT INTO _migrations (name, at) VALUES (?, ?)", name, Date.now());
    });
  }
}
