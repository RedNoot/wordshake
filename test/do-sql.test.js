import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrate, statements } from "../worker/do-sql.js";

const DIR = new URL("../migrations/", import.meta.url);
const files = readdirSync(DIR).filter(f => f.endsWith(".sql")).sort().map(f => [f, readFileSync(new URL(f, DIR), "utf8")]);
// A Durable Object's storage, as strict as the real one: a piece with no statement in it is an error.
function storage() {
  const raw = new DatabaseSync(":memory:");
  const exec = (q, ...args) => {
    if (!q.replace(/--.*$/gm, "").trim()) throw new Error("SQL code did not contain a statement.");
    const rows = raw.prepare(q).all(...args);
    return { toArray: () => rows };
  };
  return { raw, sql: { exec }, transactionSync: f => f() };
}

test("comments after a statement don't become a statement of their own", () => {
  assert.deepEqual(statements("-- top\nALTER TABLE a ADD b;   -- why; and how\n\nCREATE TABLE c (\n  d TEXT  -- e\n);\n-- end"), ["ALTER TABLE a ADD b", "CREATE TABLE c (\n  d TEXT\n)"]);
});

test("each update runs once, and a site with data in it can take the later ones", () => {
  const s = storage();
  migrate(s, files.slice(0, 1));
  s.raw.exec("INSERT INTO classes (teacher_id, id, name, code) VALUES ('T', 'c', '3/4B', 'TIGER')");
  migrate(s, files);
  migrate(s, files);
  const c = s.raw.prepare("SELECT * FROM classes").get();
  assert.deepEqual([c.name, c.code, c.moved_to], ["3/4B", "TIGER", null]);
  assert.equal(s.raw.prepare("SELECT COUNT(*) AS n FROM _migrations").get().n, files.length);
});
