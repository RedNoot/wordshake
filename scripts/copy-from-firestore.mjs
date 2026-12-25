#!/usr/bin/env node
/*
 * Stage 2 of the move to Cloudflare: reads everything WordShake keeps in Firestore and writes it as SQL for D1.
 * It only READS Firebase; nothing there changes. Run it on your own computer, in the WordShake folder, with the
 * service account file that Render uses (firebase-service-account.json, git-ignored; never paste it anywhere):
 *
 *   node scripts/copy-from-firestore.mjs                 -> copy/wordshake.sql and copy/counts.json
 *   npx wrangler d1 execute wordshake --local --file copy/wordshake.sql     (a local copy, to test against)
 *   npx wrangler d1 execute wordshake --local --command "<COUNTS_SQL>"     (the script prints it: compare)
 *
 * The same with --remote writes the real D1 database: that's only for the switch-over, when Rob says go.
 * The SQL empties every table first, so each run is a whole fresh copy. Open live rooms aren't copied.
 * copy/ is git-ignored: it holds student names.
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { plain, toSql, COUNTS_SQL } from "./firestore-to-d1.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const keyFile = path.join(root, "firebase-service-account.json");
if (!existsSync(keyFile)) {
  console.error("firebase-service-account.json isn't in the WordShake folder. Put the same file Render uses there (it's git-ignored).");
  process.exit(1);
}
const db = getFirestore(initializeApp({ credential: cert(JSON.parse(readFileSync(keyFile, "utf8"))) }));
const docs = async ref => (await ref.get()).docs.map(d => ({ id: d.id, data: plain(d.data()) }));

const dump = { teachers: [], passes: [] };
for (const tRef of await db.collection("teachers").listDocuments()) {
  const tSnap = await tRef.get();
  const teacher = { id: tRef.id, data: plain(tSnap.exists ? tSnap.data() : {}), classes: [] };
  for (const c of (await tRef.collection("classes").get()).docs) {
    const cRef = c.ref;
    const task = await cRef.collection("homeTask").doc("current").get();
    teacher.classes.push({
      id: c.id, data: plain(c.data()),
      students: await docs(cRef.collection("students")),
      games: await docs(cRef.collection("games")),
      homeGames: await docs(cRef.collection("homeGames")),
      homeTask: task.exists ? plain(task.data()) : null,
    });
  }
  dump.teachers.push(teacher);
  process.stdout.write(".");
}
dump.passes = await docs(db.collection("studentPasses"));

const { sql, counts, tooBig } = toSql(dump);
const outDir = path.join(root, "copy");
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, "wordshake.sql"), sql);
writeFileSync(path.join(outDir, "counts.json"), JSON.stringify(counts, null, 2));
console.log("\nRead from Firestore:", counts);
if (tooBig.length) console.warn(`Too big for one D1 statement, so NOT in the copy (tell Claude): ${tooBig.join(", ")}`);
console.log("\nAfter running copy/wordshake.sql, check D1 gives the same numbers with:\n" + COUNTS_SQL.replace(/\s+/g, " "));
