/*
 * Teacher sign-in through My apps (accounts.robmakes.app), the sign-in shared by Rob's school apps.
 * Signing in leaves the page for My apps and comes back signed in (worker/teacher-auth.js); the session is an
 * HttpOnly cookie. Pages ask /api/auth/token for a short-lived token, which they send the way they used to send
 * a Google ID token: as "Authorization: Bearer" on API calls and with host:open / host:resume.
 */
export const signInConfigured = true;
export const MY_APPS_URL = "https://accounts.robmakes.app";

let session = null;   // { token, until, user: { displayName, email } }
let ready = null;

async function fetchToken() {
  const res = await fetch("/api/auth/token", { credentials: "same-origin", cache: "no-store" });
  if (res.status === 401) { session = null; return null; }
  if (!res.ok) throw new Error(`sign-in check failed (${res.status})`);
  const b = await res.json();
  session = { token: b.token, until: Date.now() + (b.expiresIn - 60) * 1000, user: { displayName: b.name, email: b.email } };
  return session;
}

// Resolves to the signed-in teacher ({ displayName, email }) or null.
export function initAuth() {
  ready ??= fetchToken().then(s => (s ? s.user : null));
  return ready;
}

// Goes to My apps to sign in; the page comes back signed in, so this never resolves.
export function signIn() {
  window.location.assign("/auth/start");
  return new Promise(() => {});
}

// Signs out of WordShake only; the teacher stays signed in to My apps.
export async function signOut() {
  await fetch("/auth/signout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  session = null;
  ready = null;
}

// A current token for the signed-in teacher, for opening or resuming a live room.
export async function getIdToken(fresh = false) {
  if (fresh || !session || session.until < Date.now()) await fetchToken();
  if (!session) throw new Error("signed-out");
  return session.token;
}

// Fetch with the teacher's token; retries once with a fresh token if the server says it has expired.
export async function authFetch(url, options = {}) {
  for (const fresh of [false, true]) {
    const token = await getIdToken(fresh);
    const res = await fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
    if (res.status !== 401 || fresh) return res;
  }
}
