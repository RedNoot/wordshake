// Starts My apps (Accounts) and WordShake on this computer, for scripts/both-apps.mjs and upgrade checks. Nothing live is touched.
import { spawn, execSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), SECRET = "local-only";
export const MY = "http://localhost:8897", WS = "http://localhost:8898";
export const STATE = path.join(root, ".wrangler", "both-apps");

export async function startMyApps(repo) {
  const { startDevServer } = await import(pathToFileURL(path.join(repo, "test/devserver.mjs")).href);
  const my = await startDevServer(8897);
  const r = await fetch(`${MY}/api/dev/apps`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    id: "wordshake", name: "WordShake", return_urls: [`${WS}/auth/accounts`], play_urls: [`${WS}/play`], uses_pictures: true, secret: SECRET }) });
  if (!r.ok) { my.stop(); throw new Error(`My apps didn't take WordShake: ${r.status}`); }
  return my;
}

// code: another checkout to run (built already), e.g. the live version. keep: go on with the data already in `state`.
export async function startWordShake({ code = root, state = STATE, keep = false, stdio = "inherit" } = {}) {
  if (!keep) rmSync(state, { recursive: true, force: true });
  const vars = { ACCOUNTS_BASE: MY, ACCOUNTS_SECRET: SECRET, SESSION_SECRET: "only-for-trying-things-on-this-computer", DEV_LOGIN: "on", SECURE_COOKIES: "off" };
  const p = spawn("npx", ["wrangler", "dev", "--port", "8898", "--ip", "127.0.0.1", "--local-upstream", "localhost:8898", "--persist-to", `"${state}"`,
    ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { cwd: code, shell: true, stdio: ["ignore", stdio, stdio], env: { ...process.env, CI: "1" } });
  let over = false;
  p.on("exit", () => { over = true; });
  const stop = () => { if (process.platform === "win32") { try { execSync(`taskkill /pid ${p.pid} /T /F`, { stdio: "ignore" }); } catch { /* already gone */ } } else p.kill(); };
  for (let i = 0; i < 90 && !over; i++) {
    if (await fetch(`${WS}/api/status`).then(x => x.ok, () => false)) return { stop, process: p };
    await new Promise(k => setTimeout(k, 500));
  }
  stop();
  throw new Error("WordShake didn't start");
}
