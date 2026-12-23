/* npm run deploy: tests, build, then publish WordShake to Cloudflare with the live version stamped as <commits>-<sha>,
   so a crash report names the exact commit. Only from main, committed and pushed. A deploy restarts the server and
   drops live games for a moment: never during a lesson. */
import { execSync } from "node:child_process";
import fs from "node:fs";

const sh = cmd => execSync(cmd, { encoding: "utf8" }).trim();
const run = cmd => execSync(cmd, { stdio: "inherit" });
const fail = msg => { console.error(msg); process.exit(1); };
if (sh("git rev-parse --abbrev-ref HEAD") !== "main") fail("Refusing to deploy: switch to main first.");
const dirty = sh("git status --porcelain");
if (dirty) fail("Refusing to deploy: commit your changes first.\n" + dirty);
run("git fetch -q origin main");
if (sh("git rev-parse HEAD") !== sh("git rev-parse origin/main")) fail("Refusing to deploy: main isn't the same as origin/main. Pull or push first.");
if (/^\s*DEV_LOGIN\s*=/m.test(fs.readFileSync("wrangler.toml", "utf8"))) fail("DEV_LOGIN is set in wrangler.toml. It must only ever live in .dev.vars.");
run("npm run build");   // prebuild runs the tests
const { version } = JSON.parse(fs.readFileSync("dist/version.json", "utf8"));
run(`npx wrangler deploy --var APP_VERSION:${version}`);
console.log(`\nLive as version ${version}`);
