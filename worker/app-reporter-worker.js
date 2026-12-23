/* AppReporter kit for Cloudflare Workers and Durable Objects.
 *
 * Reports unhandled errors from a Worker's handlers and a Durable Object's methods to the relay,
 * then rethrows, so the Worker behaves exactly as it did before. It never sends request headers,
 * bodies or WebSocket messages; paths go through scrubPaths and every text is scrubbed here first.
 *
 * Workers on the same account can't fetch each other by their workers.dev URL, so give the app a
 * service binding to the relay (wrangler.toml):
 *     [[services]]
 *     binding = "REPORTER"
 *     service = "app-reporter"
 *
 *   import { reporting } from "./app-reporter-worker.js";
 *   const r = reporting({ app: "taskgrid", version: env => env.APP_VERSION,
 *                         scrubPaths: [[/\/api\/boards\/[^/]+/, "/api/boards/:id"]] });
 *   export default r.worker({ fetch(req, env, ctx) { ... } });
 *   export const Board = r.durableObject(BoardClass, ["fetch", "webSocketMessage", "alarm"]);
 *   // a handled error worth knowing about:  await r.capture(err, env, { context: { op: "create" } });
 */

const SECRETY = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[jwt]"],
  [/\b(token|key|secret|password|pass|pin|auth|bearer)\s*[=:]\s*\S+/gi, "$1=[hidden]"],
  [/\bBearer\s+\S+/gi, "Bearer [hidden]"],
  [/(https?:\/\/[^\s?#)]+)[?#][^\s)]*/g, "$1"],
  // ids and tokens: long runs that mix letters and digits (board ids, teacher/kiosk tokens)
  [/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{16,}\b/g, "[id]"],
];
const scrub = s => SECRETY.reduce((t, [re, to]) => t.replace(re, to), String(s || ""));

export function reporting(opts) {
  const cfg = {
    app: opts.app,
    binding: opts.binding || "REPORTER",
    endpoint: opts.endpoint || "https://relay.robmakes.app",
    version: opts.version || (() => ""),
    env: opts.env || "prod",
    scrubPaths: opts.scrubPaths || [],
    maxPerMinute: opts.maxPerMinute || 10,
    ignore: opts.ignore || [],
  };
  // Per isolate: a busy Durable Object can hit the same bug on every message, so repeats and floods stay home.
  const recent = new Map();   // message -> last sent (ms)
  let windowStart = 0, sentInWindow = 0;

  function allowed(key) {
    const now = Date.now();
    if (now - windowStart > 60e3) { windowStart = now; sentInWindow = 0; }
    if (recent.has(key) && now - recent.get(key) < 10 * 60e3) return false;
    if (sentInWindow >= cfg.maxPerMinute) return false;
    recent.set(key, now);
    if (recent.size > 200) recent.delete(recent.keys().next().value);
    sentInWindow++;
    return true;
  }

  function cleanPath(p) {
    p = String(p || "").split(/[?#]/)[0];
    for (const [re, to] of cfg.scrubPaths) p = p.replace(re, to);
    return scrub(p);
  }

  async function send(env, report) {
    const body = JSON.stringify(report);
    const init = { method: "POST", headers: { "Content-Type": "application/json" }, body };
    const svc = env && env[cfg.binding];
    const res = svc && typeof svc.fetch === "function"
      ? await svc.fetch("https://relay/report", init)
      : await fetch(cfg.endpoint.replace(/\/+$/, "") + "/report", init);
    return res.status;
  }

  /** Reports one error. Never throws; resolves once sent (or after 2 s). */
  async function capture(err, env, extra = {}) {
    try {
      const e = err instanceof Error ? err : new Error(String(err));
      const message = scrub(`${e.name || "Error"}: ${e.message}`).slice(0, 500);
      if (cfg.ignore.some(r => (typeof r === "string" ? message.includes(r) : r.test(message)))) return;
      if (!allowed(message)) return;
      const context = {};
      for (const [k, v] of Object.entries(extra.context || {})) context[k] = scrub(v).slice(0, 200);
      const report = {
        app: cfg.app, kind: extra.kind || "error", platform: "worker", env: cfg.env,
        version: String((typeof cfg.version === "function" ? cfg.version(env) : cfg.version) || ""),
        message, stack: scrub(e.stack || "").slice(0, 4000),
        page: extra.page ? cleanPath(extra.page) : "", context,
        session: extra.session ? String(extra.session).slice(0, 40) : "",
      };
      await Promise.race([send(env, report), new Promise(ok => setTimeout(ok, 2000))]);
    } catch { /* reporting must never break the app */ }
  }

  const where = req => { try { return new URL(req.url).pathname; } catch { return ""; } };

  /** Wraps a Worker's default export: fetch, scheduled and queue errors are reported, then rethrown. */
  function worker(handler) {
    const out = { ...handler };
    if (handler.fetch) out.fetch = async (req, env, ctx) => {
      try { return await handler.fetch(req, env, ctx); }
      catch (err) {
        const p = capture(err, env, { page: where(req), context: { handler: "fetch", method: req.method } });
        if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
        throw err;
      }
    };
    for (const name of ["scheduled", "queue"]) if (handler[name]) out[name] = async (event, env, ctx) => {
      try { return await handler[name](event, env, ctx); }
      catch (err) {
        const p = capture(err, env, { context: { handler: name } });
        if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
        throw err;
      }
    };
    return out;
  }

  /** Subclass of a Durable Object class whose listed methods report errors, then rethrow.
   *  Only wraps methods the class already has, so the runtime sees the same handlers as before. */
  function durableObject(Base, methods = ["fetch", "webSocketMessage", "webSocketClose", "webSocketError", "alarm"]) {
    const wrapped = class extends Base {};
    for (const name of methods) {
      if (typeof Base.prototype[name] !== "function") continue;
      Object.defineProperty(wrapped.prototype, name, {
        configurable: true, writable: true,
        value: async function (...args) {
          try { return await Base.prototype[name].apply(this, args); }
          catch (err) {
            const req = name === "fetch" ? args[0] : null;
            // The object's own id (a one-way hash, not the name it was opened by) counts "objects affected".
            let session = "";
            try { session = this.ctx.id.toString().slice(0, 16); } catch { /* not a real Durable Object */ }
            await capture(err, this.env, { page: req ? where(req) : "", session, context: { handler: `${Base.name}.${name}` } });
            throw err;
          }
        },
      });
    }
    Object.defineProperty(wrapped, "name", { value: Base.name });
    return wrapped;
  }

  return { worker, durableObject, capture, scrub };
}
