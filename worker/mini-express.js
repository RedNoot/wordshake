/*
 * Just enough of Express for server/core.js to run its routes unchanged in a Worker:
 * app.use / get / post / put / delete with ":param" and ":param?" paths, req.params / query / body / get() / ip,
 * and res.status / set / type / json / send / end. Everything resolves to a Fetch Response (app.handle).
 * Bodies are read before the route runs: JSON when the request says so, otherwise text (as express.text gives).
 */
const compile = pattern => {
  const keys = [];
  const re = pattern.split("/").map(part => {
    const m = /^:(\w+)(\?)?$/.exec(part);
    if (!m) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    keys.push(m[1]);
    return m[2] ? "?([^/]*)" : "([^/]+)";
  }).join("/");
  return { keys, re: new RegExp(`^${re}/?$`) };
};

class Res {
  constructor() { this.statusCode = 200; this.headers = new Headers(); this.body = null; this.headersSent = false; }
  status(code) { this.statusCode = code; return this; }
  set(k, v) { if (k.toLowerCase() === "set-cookie") this.headers.append(k, v); else this.headers.set(k, v); return this; }
  get(k) { return this.headers.get(k); }
  type(t) { return this.set("Content-Type", t === "json" ? "application/json; charset=utf-8" : t); }
  json(data) { if (!this.headers.has("Content-Type")) this.type("json"); return this.send(JSON.stringify(data)); }
  send(body) {
    if (body && typeof body === "object" && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) return this.json(body);
    this.body = body ?? null; this.headersSent = true; return this;
  }
  end() { return this.send(null); }
  redirect(url, code = 302) { this.statusCode = code; this.headers.set("Location", url); return this.end(); }
  response() { return new Response(this.body, { status: this.statusCode, headers: this.headers }); }
}

export function miniExpress() {
  const stack = [];   // { method | null, match | null, handlers }
  const add = method => (path, ...handlers) => { stack.push({ method, path, ...compile(path), handlers }); return app; };
  const app = {
    use(...handlers) { if (typeof handlers[0] === "string") return add(null)(...handlers); stack.push({ method: null, handlers }); return app; },
    get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE"),

    // A Fetch Request in, a Response out (404 when no route answered).
    async handle(request, { ip = "" } = {}) {
      const url = new URL(request.url);
      const raw = ["GET", "HEAD"].includes(request.method) ? "" : await request.text();
      const isJson = /application\/json/i.test(request.headers.get("content-type") || "");
      let body = raw;
      if (isJson) { try { body = raw ? JSON.parse(raw) : {}; } catch { return new Response(JSON.stringify({ error: "bad-json" }), { status: 400 }); } }
      const req = {
        method: request.method, path: url.pathname, url: url.pathname + url.search, rawText: raw, body: isJson ? body : (raw || undefined),
        query: Object.fromEntries(url.searchParams), params: {}, headers: Object.fromEntries(request.headers), ip,
        get: name => request.headers.get(name) ?? undefined,
        request,
      };
      const res = new Res();
      for (const layer of stack) {
        if (layer.method && layer.method !== request.method) continue;
        let params = {};
        if (layer.re) {
          const m = layer.re.exec(url.pathname);
          if (!m) continue;
          params = Object.fromEntries(layer.keys.map((k, i) => [k, m[i + 1] ? decodeURIComponent(m[i + 1]) : undefined]));
        }
        req.params = params;
        req.route = layer.path ? { path: layer.path } : undefined;
        // Run this layer's handlers in order; each either answers or calls next().
        let i = 0, passed = false;
        const next = async () => {
          const h = layer.handlers[i++];
          if (!h) { passed = true; return; }
          await h(req, res, next);
        };
        await next();
        if (res.headersSent) return res.response();
        if (!passed && layer.method) return res.response();   // a route that finished without answering: an empty 200
      }
      return new Response(JSON.stringify({ error: "not-found" }), { status: 404, headers: { "Content-Type": "application/json" } });
    },
  };
  return app;
}

// express.text() for the one route that wants the raw body (/api/report).
export const textBody = (req, res, next) => { req.body = req.rawText; return next(); };
