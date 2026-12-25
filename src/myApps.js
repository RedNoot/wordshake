/*
 * Classes shared with My apps (worker/my-apps.js), as the teacher's pages use them.
 * My apps' own sign-in lasts an hour, so changing a class sometimes means a quick trip through /auth/start. What the
 * teacher was doing (`back`) waits in this tab's sessionStorage and is picked up when the page loads again.
 */
import { authFetch, signIn } from "./auth.js";

const BACK = "wordshake-back", TRIP = "wordshake-trip", MOVED = "wordshake-moved";
const TRIP_AGAIN_MS = 5 * 60 * 1000;   // a trip the page makes by itself isn't repeated straight away
const tab = {
  get: k => { try { return JSON.parse(sessionStorage.getItem(k)); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
  del: k => { try { sessionStorage.removeItem(k); } catch { /* private mode */ } },
};

// { ok, status, body, signIn }: signIn = My apps needs the teacher to pass through its sign-in first.
export async function send(url, method = "GET", body) {
  const res = await authFetch(url, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) }).catch(() => null);
  const out = res ? await res.json().catch(() => ({})) : {};
  return { ok: !!res && res.ok, status: res ? res.status : 0, body: out, signIn: out.error === "my-apps-sign-in" };
}

// null: this server has no My apps classes (the old one), or it didn't answer.
export async function myAppsState() {
  const r = await send("/api/my-apps");
  return r.ok && r.body.linked ? r.body : null;
}

// Leaves the page for My apps' sign-in. The teacher pressed something that needs it.
export function signInAgain(back) {
  if (back) tab.set(BACK, back);
  tab.set(TRIP, Date.now());
  return signIn();
}
// The same, when the page decides by itself: false (and stays here) if it has just been, or can't remember that it went.
export function signInQuietly(back) {
  if (Date.now() - (tab.get(TRIP) || 0) < TRIP_AGAIN_MS || !tab.set(TRIP, Date.now())) return false;
  signInAgain(back);
  return true;
}
export const peekBack = () => tab.get(BACK);
export const forgetBack = () => tab.del(BACK);

/* What came across, kept until the teacher has read it: { moved: [{ id, name, code, oldCode, clashes, students }], waiting, stuck } */
export const movedNews = () => tab.get(MOVED);
export const keepNews = news => (news ? tab.set(MOVED, news) : tab.del(MOVED));

// Moves every older class, one request at a time. onMoved(oldId, newId) after each.
export async function moveAll(onMoved) {
  const news = movedNews() || { moved: [], waiting: [], stuck: [] };
  for (let i = 0; i < 40; i++) {
    const r = await send("/api/my-apps/move", "POST");
    if (!r.ok) break;
    news.waiting = r.body.waiting || [];
    news.stuck = r.body.stuck || [];
    if (r.body.moved) {
      news.moved.push(r.body.moved);
      keepNews(news);
      onMoved(r.body.moved.from, r.body.moved.id);
    }
    if (!r.body.more) break;
  }
  return news.moved.length || news.stuck.length ? news : null;
}

// A paid school's lists are looked after by its super admin; anyone else changes their own.
export const canEdit = (cls, state) => !cls.myApps || !state || state.canMake || !cls.shared;

const grade = n => (n === 0 ? "Prep" : `Grade ${n}`);
// [3, 4] -> "Grade 3–4"
export function levelName(levels) {
  const l = [...new Set(levels || [])].sort((a, b) => a - b);
  if (!l.length) return "Year level not set";
  if (l.length === 1) return grade(l[0]);
  return `${grade(l[0])}–${l[l.length - 1]}`;
}
// Classes by year level, youngest first and the ones without a level last; the teacher's own first in each.
export function byLevel(classes) {
  const groups = new Map();
  for (const c of classes) { const k = levelName(c.levels); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
  const first = c => (c.levels && c.levels.length ? Math.min(...c.levels) * 100 + Math.max(...c.levels) : 1e6);
  return [...groups].sort((a, b) => first(a[1][0]) - first(b[1][0]))
    .map(([name, list]) => [name, [...list].sort((a, b) => b.mine - a.mine || a.name.localeCompare(b.name, undefined, { numeric: true }))]);
}

// What changed in the editor: only this is sent, so another app's edits to the same class aren't undone.
export function classChanges(cls, { name, code, homePlay, rows, add }) {
  const now = new Map(rows.map(s => [s.id, s.name.trim()])), out = {};
  if (name.trim() !== cls.name) out.name = name.trim();
  if (code && code !== cls.code) out.code = code;
  if (homePlay !== (cls.homePlay !== false)) out.homePlay = homePlay;
  const rename = Object.fromEntries(cls.students.filter(s => now.get(s.id) && now.get(s.id) !== s.name).map(s => [s.id, now.get(s.id)]));
  const remove = cls.students.filter(s => !now.has(s.id)).map(s => s.id);
  if (Object.keys(rename).length) out.rename = rename;
  if (remove.length) out.remove = remove;
  if (add.length) out.add = add;
  return out;
}
// A draft put back onto the class as it is now.
export const draftRows = (cls, draft) => cls.students.filter(s => !(draft.remove || []).includes(s.id)).map(s => ({ ...s, name: (draft.rename || {})[s.id] ?? s.name }));
