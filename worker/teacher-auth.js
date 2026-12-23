import { accounts } from "./accounts/server.js";
import { AuthError } from "../server/lib/auth-error.js";

/*
 * Teacher sign-in through My apps (Accounts, D:\accounts\docs\HANDOVER-apps.md), for the Cloudflare version.
 *   GET  /auth/start          -> My apps' sign-in, with a random state in a short cookie
 *   GET  /auth/accounts       <- My apps comes back with ?code&state: the code is swapped (server to server) for the
 *                                teacher, and a 30-day WordShake session starts (an HttpOnly cookie; only its hash is kept)
 *   POST /auth/signout
 *   GET  /api/auth/token      -> { token, expiresIn, name, email } for the signed-in teacher's page. The app sends the
 *                                token as "Authorization: Bearer" and with host:open / host:resume, exactly where it
 *                                used to send a Google ID token, so server/core.js and the rooms didn't change.
 * Tokens last an hour, are signed with SESSION_SECRET (a Worker secret) and stop working when the session ends.
 *
 * Teachers from the Firebase days: the copy script (scripts/copy-from-firestore.mjs) brings each one over keyed on
 * their old Firebase id with their Google email. Their first My apps sign-in with that email moves everything onto
 * their My apps teacher id (claimOldTeacher).
 */
export const ACCOUNTS_APP = "wordshake";
const SESSION_COOKIE = "ws_t", START_COOKIE = "ws_start";
const SESSION_DAYS = 30, TOKEN_S = 3600;

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async text => b64url(await crypto.subtle.digest("SHA-256", enc.encode(text)));
const hmacKey = secret => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
export const readCookie = (header, name) => {
  for (const part of String(header || "").split(/;\s*/)) { const i = part.indexOf("="); if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1); }
  return null;
};
const cookie = (name, value, path, maxAge, secure) => `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

export function teacherAuth(env, { now = Date.now, accountsClient = null, onTeacherDeleted = async () => {} } = {}) {
  const db = env.DB;
  const secure = env.SECURE_COOKIES !== "off";
  const accountsUrl = env.ACCOUNTS_BASE || env.ACCOUNTS_URL || "https://accounts.robmakes.app";
  const acct = () => accountsClient || accounts({
    app: ACCOUNTS_APP, secret: env.ACCOUNTS_SECRET,
    ...(env.ACCOUNTS_BASE ? { base: env.ACCOUNTS_BASE } : { fetch: (u, i) => env.ACCOUNTS.fetch(u, i) }),
  });
  const configured = () => !!(env.ACCOUNTS_SECRET && env.SESSION_SECRET);

  async function sign(claims) {
    const body = b64url(enc.encode(JSON.stringify(claims)));
    const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode(body));
    return `${body}.${b64url(sig)}`;
  }

  // The teacher a page's token belongs to, for server/core.js: { id, name, email }, or throws AuthError.
  async function verifyTeacher(token) {
    if (!configured()) throw new AuthError(503, "sign-in-not-configured");
    const [body, sig] = String(token || "").split(".");
    if (!body || !sig) throw new AuthError(401, "token-invalid");
    let ok = false;
    try { ok = await crypto.subtle.verify("HMAC", await hmacKey(env.SESSION_SECRET), fromB64url(sig), enc.encode(body)); } catch { ok = false; }
    if (!ok) throw new AuthError(401, "token-invalid");
    let c;
    try { c = JSON.parse(new TextDecoder().decode(fromB64url(body))); } catch { throw new AuthError(401, "token-invalid"); }
    if (!c || typeof c.exp !== "number" || c.exp * 1000 < now()) throw new AuthError(401, "token-expired");
    const live = await db.prepare("SELECT 1 AS x FROM sessions WHERE hash = ? AND teacher_id = ? AND expires_at > ?").bind(c.sid, c.sub, now()).first();
    if (!live) throw new AuthError(401, "token-expired");
    return { id: c.sub, name: c.name || "", email: c.email || "" };
  }

  // Firebase-era data for this email moves onto the My apps teacher id, the first time they sign in.
  async function claimOldTeacher(teacher) {
    if (!teacher.email) return;
    const old = await db.prepare("SELECT id FROM teachers WHERE firebase_uid IS NOT NULL AND id = firebase_uid AND lower(email) = lower(?) AND id != ?")
      .bind(teacher.email, teacher.id).first();
    if (!old) return;
    const mine = await db.prepare("SELECT 1 AS x FROM teachers WHERE id = ?").bind(teacher.id).first();
    const from = old.id, to = teacher.id, move = table => db.prepare(`UPDATE ${table} SET teacher_id = ? WHERE teacher_id = ?`).bind(to, from);
    await db.batch([
      ...["classes", "students", "games", "home_tasks", "student_passes", "live_rooms"].map(move),
      mine
        ? db.prepare("UPDATE teachers SET firebase_uid = (SELECT firebase_uid FROM teachers WHERE id = ?), settings = COALESCE(settings, (SELECT settings FROM teachers WHERE id = ?)) WHERE id = ?").bind(from, from, to)
        : db.prepare("UPDATE teachers SET id = ? WHERE id = ?").bind(to, from),
      ...(mine ? [db.prepare("DELETE FROM teachers WHERE id = ?").bind(from)] : []),
    ]);
  }

  /*
   * My apps' deletions list: a teacher who deleted their My apps account has their WordShake data deleted too.
   * Read at each sign-in, at most once a minute (Accounts' own rule). WordShake's classes and students are its own,
   * so only "teacher" entries apply here. The cursor is kept in meta.
   */
  async function applyDeletions() {
    const last = await db.prepare("SELECT value FROM meta WHERE key = 'acctDeletedAt'").first();
    if (last && now() - Number(last.value) < 60e3) return;
    await db.prepare("INSERT INTO meta (key, value) VALUES ('acctDeletedAt', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(String(now())).run();
    const cur = await db.prepare("SELECT value FROM meta WHERE key = 'acctDeletedNext'").first();
    let after = cur ? Number(cur.value) : 0;
    for (let page = 0; page < 10; page++) {
      const r = await acct().deleted(after, 80);
      for (const d of r.deleted || []) if (d.kind === "teacher") await onTeacherDeleted(d.id);
      if (r.next != null) {
        after = r.next;
        await db.prepare("INSERT INTO meta (key, value) VALUES ('acctDeletedNext', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(String(after)).run();
      }
      if (!r.more) break;
    }
  }

  async function startSession(teacher) {
    await applyDeletions().catch(err => console.error("Reading My apps' deletions failed:", err && err.message));
    await claimOldTeacher(teacher);
    const tok = randomToken();
    await db.batch([
      db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now()),
      db.prepare("INSERT INTO sessions (hash, teacher_id, expires_at) VALUES (?, ?, ?)").bind(await sha256(tok), teacher.id, now() + SESSION_DAYS * 86400e3),
      db.prepare(`INSERT INTO teachers (id, name, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, last_seen_at = excluded.last_seen_at`)
        .bind(teacher.id, teacher.name || "", teacher.email || "", now(), now()),
    ]);
    return tok;
  }

  // The routes, on the server's router (worker/mini-express.js).
  function routes(app) {
    const back = (res, why) => res.set("Set-Cookie", cookie(START_COOKIE, "", "/auth", 0, secure)).redirect(`/?signin=${why}`);

    app.get("/auth/start", (req, res) => {
      if (!configured()) return res.redirect("/?signin=unavailable");
      const state = randomToken(18);
      const to = new URL("/signin", accountsUrl);
      to.searchParams.set("app", ACCOUNTS_APP);
      to.searchParams.set("return", new URL("/auth/accounts", req.request.url).toString());
      to.searchParams.set("state", state);
      res.set("Set-Cookie", cookie(START_COOKIE, state, "/auth", 900, secure)).redirect(to.toString());
    });

    app.get("/auth/accounts", async (req, res) => {
      const state = readCookie(req.get("cookie"), START_COOKIE);
      if (!state || req.query.state !== state || !req.query.code) return back(res, "again");
      let r;
      try { r = await acct().swapCode(String(req.query.code)); } catch { return back(res, "again"); }
      if (!r || r.kind !== "teacher" || !r.teacher) return back(res, "again");
      const tok = await startSession(r.teacher);
      res.set("Set-Cookie", cookie(START_COOKIE, "", "/auth", 0, secure))
        .set("Set-Cookie", cookie(SESSION_COOKIE, tok, "/", SESSION_DAYS * 86400, secure))
        .redirect("/");
    });

    app.post("/auth/signout", async (req, res) => {
      const tok = readCookie(req.get("cookie"), SESSION_COOKIE);
      if (tok) await db.prepare("DELETE FROM sessions WHERE hash = ?").bind(await sha256(tok)).run();
      res.set("Set-Cookie", cookie(SESSION_COOKIE, "", "/", 0, secure)).json({ ok: true });
    });

    app.get("/api/auth/token", async (req, res) => {
      res.set("Cache-Control", "no-store");
      const tok = readCookie(req.get("cookie"), SESSION_COOKIE);
      if (!tok || !/^[A-Za-z0-9_-]{20,64}$/.test(tok) || !configured()) return res.status(401).json({ error: "signed-out" });
      const hash = await sha256(tok);
      const s = await db.prepare(`SELECT s.teacher_id, t.name, t.email FROM sessions s JOIN teachers t ON t.id = s.teacher_id
        WHERE s.hash = ? AND s.expires_at > ?`).bind(hash, now()).first();
      if (!s) return res.set("Set-Cookie", cookie(SESSION_COOKIE, "", "/", 0, secure)).status(401).json({ error: "signed-out" });
      const token = await sign({ sub: s.teacher_id, sid: hash, name: s.name, email: s.email, exp: Math.floor(now() / 1000) + TOKEN_S });
      res.json({ token, expiresIn: TOKEN_S, name: s.name, email: s.email });
    });

    // Local testing only (wrangler dev, DEV_LOGIN=on in .dev.vars): sign in as a made-up teacher without My apps.
    app.post("/auth/dev", async (req, res) => {
      const host = new URL(req.request.url).hostname;
      if (env.DEV_LOGIN !== "on" || !["localhost", "127.0.0.1"].includes(host)) return res.status(404).json({ error: "not-found" });
      const b = req.body && typeof req.body === "object" ? req.body : {};
      const teacher = { id: String(b.id || "dev-teacher"), name: String(b.name || "Dev Teacher"), email: String(b.email || "dev@example.com") };
      const tok = await startSession(teacher);
      res.set("Set-Cookie", cookie(SESSION_COOKIE, tok, "/", SESSION_DAYS * 86400, secure)).json({ ok: true, teacher });
    });
  }

  const deleteSignIn = teacherId => db.prepare("DELETE FROM sessions WHERE teacher_id = ?").bind(teacherId).run();

  return { verifyTeacher, routes, deleteSignIn, configured, startSession, applyDeletions };
}
