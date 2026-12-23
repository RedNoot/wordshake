/*
 * WordShake and My apps (Accounts) running together on this computer, with fresh empty databases. Nothing live is touched.
 *     npx vite build && node scripts/both-apps.mjs <path to the accounts repo>
 * WordShake: http://localhost:8898   My apps: http://localhost:8897   Ctrl+C stops both.
 */
import { startMyApps, startWordShake, MY, WS } from "./local-pair.mjs";

const repo = process.argv[2] || process.env.ACCOUNTS_REPO;
if (!repo) { console.error("Usage: node scripts/both-apps.mjs <path to the accounts repo>"); process.exit(1); }
const my = await startMyApps(repo);
let ws = null;
const stop = () => { my.stop(); if (ws) ws.stop(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
try { ws = await startWordShake(); } catch (e) { console.error(e.message); stop(); }
ws.process.on("exit", stop);
console.log(`READY  WordShake ${WS}  My apps ${MY}`);
