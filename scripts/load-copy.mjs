#!/usr/bin/env node
/*
 * Sends copy/wordshake.sql (from copy-from-firestore.mjs) to the Cloudflare version, which REPLACES all its data
 * with it, then checks the counts match copy/counts.json. It needs the same IMPORT_SECRET the Worker has:
 *
 *   PowerShell:  $env:IMPORT_SECRET = "<the secret>"; node scripts/load-copy.mjs https://wordshake.robmakes.app
 *
 * Anyone signed in to the Cloudflare version is signed out (sessions are part of the copy's clean start).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = (process.argv[2] || "").replace(/\/$/, "");
const secret = process.env.IMPORT_SECRET || "";
if (!/^https?:\/\//.test(base) || !secret) {
  console.error("Usage: IMPORT_SECRET=... node scripts/load-copy.mjs https://wordshake.robmakes.app");
  process.exit(1);
}
const sql = readFileSync(path.join(root, "copy", "wordshake.sql"), "utf8");
const expected = JSON.parse(readFileSync(path.join(root, "copy", "counts.json"), "utf8"));
const res = await fetch(`${base}/admin/import`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "text/plain" }, body: sql });
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.ok) { console.error(`The copy didn't load (HTTP ${res.status}):`, body); process.exit(1); }
const diff = Object.keys(expected).filter(k => Number(body.counts[k]) !== Number(expected[k]));
console.log("Firestore:", expected);
console.log("Cloudflare:", body.counts);
if (diff.length) { console.error(`✗ These don't match: ${diff.join(", ")}. Don't switch over; tell Claude.`); process.exit(1); }
console.log("✓ Everything matches.");
