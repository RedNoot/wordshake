import test from "node:test";
import assert from "node:assert/strict";
import { moved, MOVED_TO } from "../server/lib/moved.js";

const ask = (path, accept = "text/html", method = "GET") => {
  let body = null, passed = false;
  const res = { set: () => res, type: () => res, send: b => { body = b; return res; } };
  moved({ method, path, get: () => accept }, res, () => { passed = true; });
  return { body, passed };
};
test("pages on the old address go to the same page on the new one", () => {
  for (const p of ["/", "/join", "/privacy", "/check"]) assert.match(ask(p).body, new RegExp(`location.replace\\("${MOVED_TO}" \\+ location.pathname`));
});
test("the old service worker is switched off", () => assert.match(ask("/sw.js", "*/*").body, /unregister/));
test("the API, live rooms and files still answer", () => {
  for (const [p, a] of [["/api/ping"], ["/socket.io/"], ["/assets/x.js", "*/*"], ["/waking.html", "*/*"]]) assert.equal(ask(p, a).passed, true, p);
  assert.equal(ask("/", "text/html", "POST").passed, true);
});
