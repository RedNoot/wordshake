import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// A service worker that answers page loads broke the /auth/start redirect to My apps (2026-12-23).
test("the service worker only removes itself, and the app never registers one", () => {
  const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.match(sw, /registration\.unregister\(\)/);
  assert.doesNotMatch(sw, /addEventListener\("fetch"/);
  assert.doesNotMatch(readFileSync(new URL("../src/main.jsx", import.meta.url), "utf8"), /serviceWorker\.register\(/);
});
