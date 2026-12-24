/* Accounts kit, server side. An app copies this folder's server.js and jwt.js into its server.
   Works in Cloudflare Workers and Node 20+ (both have fetch and WebCrypto). The secret never goes to a browser.

     import { accounts } from './accounts/server.js';
     const acct = accounts({ app: 'wordshake', secret: env.ACCOUNTS_SECRET });

   Teacher sign-in: send the teacher to <base>/signin?app=wordshake&return=<registered address>&state=<random>.
   "Make a new class": the same address plus &new=class. They come back with ?code=&state=&class=<new class id>.
   Students from the Accounts front door (QR / class iPad / locker) arrive at your registered PLAY address with ?code=.
   Either way, swap the code on your server (check state yourself for teachers):
     const r = await acct.swapCode(code);   // { kind: 'teacher', token, teacher } or { kind: 'student', token, student: { id, name, class } }
     const claims = await acct.verifyToken(r.token);   // throws TokenError when it's no good

   Students signing in inside your app (class code → name → pictures):
     await acct.join(code)                         // { class, pictures, students: [{ id, name }] }
     await acct.pick(code, studentId)              // pictures off: { token, student }; on: { need: 'pictures', learning, pictures? }
     await acct.pick(code, studentId, [1, 4, 6])   // { token, student } | throws AccountsError err 'wrong' (left) / 'locked' (until)

   Teacher calls (pass the teacher token from swapCode):
     await acct.classes(teacherToken)              // this teacher's classes in your app
     await acct.roster(teacherToken, classId)      // students with pictures, waits and year_level (0 = Prep, 1-12, null = not set)
     await acct.unlock(teacherToken, studentId)    // end a picture wait
     classes() entries say what this teacher may do: { plan: 'free'|'pass'|'school', shared, can_delete }, and the list
     carries can_make (false for a teacher in a paid school who isn't a super admin).

   Editing the one class list from inside your app (teacher token; Accounts checks permission every time):
     await acct.makeClass(t, { name, code? })                 // { id, code } | 403 super-admin-only | 409 code-taken
     await acct.renameClass(t, classId, name)
     await acct.deleteClass(t, classId)                       // 7-day bin, everywhere | 409 shared-class: take it off YOUR list only
     await acct.newCode(t, classId, code?)                    // { code }
     await acct.addStudents(t, classId, names, { year_level?, keep_both? })   // { added: [{ id, name }], skipped: [name], skipped_typed }
     await acct.renameStudent(t, classId, studentId, name)    // { name } as saved: always different from the rest of the class
     await acct.removeStudent(t, classId, studentId)          // { binned }: false = they only left this class
     await acct.moveStudent(t, classId, studentId, toClassId) // same student id, so what you hold for them follows
     await acct.setPictures(t, classId, studentId, 'new' | 'show')
     await acct.bin(t); await acct.restore(t, binId)
   Moving classes you already had into Accounts (docs/wordshake-connection.md):
     await acct.reserveCodes(codes)                           // first, for every code still in use: nobody else can take them
     await acct.importClass(t, { old_id, name, code, students: [{ old_id, name, pictures?, shown? }] })
       // { class_id, code, code_changed, students: { oldId: newId }, clashes, again }. Safe to repeat: same answer.
     Student details (sport apps): roster entries also carry gender ('G' | 'B' | null), birth_year (year only) and house_id.
     A house_id that isn't in acct.houses() reads as "not set".
     await acct.houses(teacherToken)               // { houses: [{ id, name, colour }], scope: 'school' | 'teacher' }
     await acct.saveHouses(teacherToken, houses)   // replace the list: [{ id?, name, colour '#RRGGBB' }], at most 12
     await acct.saveDetails(teacherToken, classId, [{ id, gender?, birth_year?, house_id? }])   // only keys sent change

   Forgetting (no teacher token): students, classes and teachers deleted for good in Accounts (a teacher's delete waits
   7 days in Accounts' bin first), so your app deletes everything it holds for them. Read it at sign-ins (at most once a
   minute) and when Accounts pokes POST /api/accounts/poke; keep `next` and pass it back; ids only, kept 180 days.
   Handle students before classes: a class's students that are really gone come as their own 'student' entries.
     await acct.deleted(after, limit?)             // { deleted: [{ kind: 'student'|'class'|'teacher', id }], next, more }
   Prove it with kit/deletion-check.mjs in your end-to-end test.
   Merging (no teacher token): a teacher joined a school and two copies of a child became one. Move whatever you hold
   for `from` onto `to` (keep your own copy for `to` if you have both). Same cursor rules as deleted:
     await acct.merged(after, limit?)              // { merged: [{ from, to }], classes: [{ from, to }], next, more }
   classes: two copies of a class became one; move its games and settings too. The old class id is ALSO on the deletions
   list, so the order matters. Each time: 1. read a page of deleted; 2. read ALL of merged and apply it; 3. apply that
   page of deleted. (Merges first and deletions second can miss a join made between the two reads.)

   Supporter pass (every app is free; teachers are asked once a year to chip in). Show your own card, in your app's look,
   only when state.ask is set ('first', or 'renew' for a past supporter). Never to students, never blocking anything:
     await acct.support(teacherToken)             // { state: { ask, supporter_until, school_pass, active_weeks }, prices }
     await acct.supportLater(teacherToken)        // "Maybe later": hides the card for 2 months, in every app and My apps
   The buy button goes to <base>/#support (My apps takes the payment).

   `fetch` can be swapped in: Workers on the same Cloudflare account can't reach each other's
   workers.dev address, so a Cloudflare app may need to pass a service binding's fetch. */
import { TokenError, importPublicJwk, verifyJwt } from './jwt.js';

export { TokenError };
export const ISSUER = 'https://accounts.robmakes.app';

export class AccountsError extends Error {
  constructor(status, data) { super(`Accounts said ${data?.err || status}`); this.status = status; this.err = data?.err; this.data = data; }
}

const enc = encodeURIComponent;

export function accounts({ app, secret, base = ISSUER, issuer = ISSUER, fetch: f = globalThis.fetch.bind(globalThis), now }) {
  if (!app) throw new Error('accounts(): app id needed');
  let cache = { keys: null, until: 0 };

  async function getKey(kid) {
    const fresh = async () => {
      const res = await f(`${base}/.well-known/jwks.json`);
      if (!res.ok) throw new Error(`Accounts keys: ${res.status}`);
      const { keys } = await res.json();
      const map = new Map();
      for (const jwk of keys) map.set(jwk.kid, await importPublicJwk(jwk));
      cache = { keys: map, until: Date.now() + 300e3 };
    };
    if (!cache.keys || Date.now() > cache.until) await fresh();
    // A kid we haven't seen may be a just-rotated key: look once more before giving up.
    else if (!cache.keys.has(kid) && Date.now() > cache.until - 240e3) await fresh();
    return cache.keys.get(kid) ?? null;
  }

  async function call(method, path, { body, teacher, clientIp } = {}) {
    if (!secret) throw new Error('accounts(): secret needed');
    const headers = { 'x-accounts-app': app, 'x-accounts-secret': secret };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (teacher) headers.authorization = `Bearer ${teacher}`;
    if (clientIp) headers['x-accounts-client-ip'] = clientIp;
    const res = await f(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new AccountsError(res.status, data);
    return data;
  }

  return {
    verifyToken: token => verifyJwt(token, { getKey, issuer, audience: app, now: now ? now() : Date.now() }),
    async swapCode(code) {
      if (!secret) throw new Error('accounts(): secret needed to swap codes');
      const res = await f(`${base}/api/token`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app, secret, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new TokenError(`Accounts refused the code (${data.err || res.status})`);
      return data;
    },
    join: (code, opts = {}) => call('POST', '/api/app/join', { body: { code }, ...opts }),
    pick: (code, student, taps, opts = {}) => call('POST', '/api/app/pick', { body: { code, student, taps }, ...opts }),
    classes: teacher => call('GET', '/api/app/classes', { teacher }),
    roster: (teacher, classId) => call('GET', `/api/app/classes/${encodeURIComponent(classId)}/students`, { teacher }),
    unlock: (teacher, studentId) => call('POST', `/api/app/students/${encodeURIComponent(studentId)}/unlock`, { teacher, body: {} }),
    makeClass: (teacher, b) => call('POST', '/api/app/classes', { teacher, body: b }),
    renameClass: (teacher, id, name) => call('PATCH', `/api/app/classes/${enc(id)}`, { teacher, body: { name } }),
    deleteClass: (teacher, id) => call('DELETE', `/api/app/classes/${enc(id)}`, { teacher }),
    newCode: (teacher, id, code) => call('POST', `/api/app/classes/${enc(id)}/code`, { teacher, body: { code } }),
    addStudents: (teacher, id, names, opts = {}) => call('POST', `/api/app/classes/${enc(id)}/students`, { teacher, body: { names, ...opts } }),
    renameStudent: (teacher, id, sid, name) => call('PATCH', `/api/app/classes/${enc(id)}/students/${enc(sid)}`, { teacher, body: { name } }),
    removeStudent: (teacher, id, sid) => call('DELETE', `/api/app/classes/${enc(id)}/students/${enc(sid)}`, { teacher }),
    moveStudent: (teacher, id, sid, to) => call('POST', `/api/app/classes/${enc(id)}/students/${enc(sid)}/move`, { teacher, body: { to } }),
    setPictures: (teacher, id, sid, action) => call('POST', `/api/app/classes/${enc(id)}/students/${enc(sid)}/pictures`, { teacher, body: { action } }),
    bin: teacher => call('GET', '/api/app/bin', { teacher }),
    restore: (teacher, id) => call('POST', `/api/app/bin/${enc(id)}/restore`, { teacher, body: {} }),
    reserveCodes: codes => call('POST', '/api/app/reserve-codes', { body: { codes } }),
    importClass: (teacher, b) => call('POST', '/api/app/import', { teacher, body: b }),
    houses: teacher => call('GET', '/api/app/houses', { teacher }),
    saveHouses: (teacher, houses) => call('PUT', '/api/app/houses', { teacher, body: { houses } }),
    saveDetails: (teacher, classId, students) => call('PUT', `/api/app/classes/${encodeURIComponent(classId)}/details`, { teacher, body: { students } }),
    deleted: (after = 0, limit) => call('GET', `/api/app/deleted?after=${Number(after) || 0}${limit ? `&limit=${Number(limit)}` : ''}`),
    merged: (after = 0, limit) => call('GET', `/api/app/merged?after=${Number(after) || 0}${limit ? `&limit=${Number(limit)}` : ''}`),
    support: teacher => call('GET', '/api/app/support', { teacher }),
    supportLater: teacher => call('POST', '/api/app/support/later', { teacher, body: {} }),
  };
}
