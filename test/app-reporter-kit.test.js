import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

// Runs the real browser kit against a bare-bones page and returns the messages it would send
// when each script fails to load.
async function reportsFor(...srcs) {
  const sent = [], handlers = {};
  const store = { getItem: () => null, setItem() {}, removeItem() {} };
  const window = { addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); }, localStorage: store, sessionStorage: store };
  const sandbox = {
    window, localStorage: store, sessionStorage: store,
    location: { host: "wordshake.robmakes.app", hostname: "wordshake.robmakes.app", pathname: "/join", href: "https://wordshake.robmakes.app/join", protocol: "https:" },
    navigator: { userAgent: "test", onLine: true }, screen: { width: 1, height: 1 },
    history: {}, document: { body: {}, currentScript: null, readyState: "complete", addEventListener() {}, querySelector: () => null },
    fetch: async (_url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) }; },
    console: {},
  };
  vm.runInNewContext(readFileSync(new URL("../src/app-reporter.js", import.meta.url), "utf8"), sandbox);
  window.AppReporter.init({ app: "wordshake", endpoint: "https://relay.example", version: "1-abc1234", button: false });
  for (const src of srcs) handlers.error.forEach(fn => fn({ target: { tagName: "SCRIPT", src } }));
  await new Promise(r => setTimeout(r, 20));
  return sent.map(r => r.message);
}

// Cloudflare adds its analytics script to our pages; ad blockers and private browsing stop it.
test("a blocked Cloudflare analytics beacon isn't reported, our own scripts still are", async () => {
  assert.deepEqual(
    await reportsFor("https://static.cloudflareinsights.com/beacon.min.js/v833ccba57c9e4d2798f2e76cebdd09a11778172276447",
      "https://wordshake.robmakes.app/assets/index-3f9a1c.js"),
    ["LoadError: script failed to load: /assets/index-3f9a1c.js"]);
});
