/*
 * WordShake and My apps (Accounts) running together on this computer, with fresh empty databases. Nothing live is touched.
 *     npx vite build && node scripts/both-apps.mjs <path to the accounts repo>
 * WordShake: http://localhost:8898   My apps: http://localhost:8897   Ctrl+C stops both.
 */
import { spawn, execSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = process.argv[2] || process.env.ACCOUNTS_REPO;
if (!repo) { console.error("Usage: node scripts/both-apps.mjs <path to the accounts repo>"); process.exit(1); }
const root = fileURLToPath(new URL("..", import.meta.url)), MY = 8897, WS = 8898, SECRET = "local-only";
const { startDevServer } = await import(pathToFileURL(path.join(repo, "test/devserver.mjs")).href);

const my = await startDevServer(MY);
const r = await fetch(`${my.base}/api/dev/apps`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
  id: "wordshake", name: "WordShake", return_urls: [`http://localhost:${WS}/auth/accounts`], play_urls: [`http://localhost:${WS}/play`], uses_pictures: true, secret: SECRET }) });
if (!r.ok) { my.stop(); throw new Error(`My apps didn't take WordShake: ${r.status}`); }

const state = path.join(root, ".wrangler", "both-apps");
rmSync(state, { recursive: true, force: true });
const vars = { ACCOUNTS_BASE: my.base, ACCOUNTS_SECRET: SECRET, SESSION_SECRET: "only-for-trying-things-on-this-computer", DEV_LOGIN: "on", SECURE_COOKIES: "off" };
const ws = spawn("npx", ["wrangler", "dev", "--port", String(WS), "--ip", "127.0.0.1", "--local-upstream", `localhost:${WS}`, "--persist-to", `"${state}"`,
  ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { cwd: root, shell: true, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" } });
const stop = () => {
  my.stop();
  if (process.platform === "win32") { try { execSync(`taskkill /pid ${ws.pid} /T /F`, { stdio: "ignore" }); } catch { /* already gone */ } } else ws.kill();
  process.exit(0);
};
process.on("SIGINT", stop); process.on("SIGTERM", stop); ws.on("exit", stop);
for (let i = 0; i < 90; i++) { if (await fetch(`http://localhost:${WS}/api/status`).then(x => x.ok, () => false)) break; await new Promise(k => setTimeout(k, 500)); }
console.log(`READY  WordShake http://localhost:${WS}  My apps ${my.base}`);
