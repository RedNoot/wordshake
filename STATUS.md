# WordShake: status

_Updated 2026-12-23. Read this first in a new session, and update it as each step finishes. This repo is public: keep this file free of names, keys and anything private._

**LIVE 2026-12-26 as 141-fc5a185** (way back `9d339a23-a850-4422-80b3-59be28a89bc9`): Shake says so and gives the button back when the server doesn't answer (g-018bf4cf), and the newer AppReporter kit (g-032afabc). Pages only; `/api/status` keeps saying 134 until the game server restarts.

**LIVE 2026-12-25 as 134-a915495** (`9d339a23-a850-4422-80b3-59be28a89bc9`; way back `f40368c1-f12d-442f-818e-043f4c5f2e8e` = 132-69bf93b): nothing on My apps' deletions list is applied while joins are still waiting (`readFeeds` in `worker/my-apps.js`). Before, over 100 joins waiting could erase an old class copy before its games moved; it never happened to real data. A class of 28 with 100 games took about half a second on Rob's PC.

**LIVE 2026-12-23 as 132-69bf93b (Rob's go):** one class list shared with My apps. Plan, mockup and rules: the accounts repo, `docs/wordshake-connection.md`. **No class has moved yet:** each teacher's classes move at their next sign-in, and nobody has signed in since the release. Rob goes first and checks class names, codes and one student's stars.
- Before it: version `2a1bf37f-0df0-4827-bfc8-a4eb4cd30689` (120-d0557eb). Going back to it: `npx wrangler rollback 2a1bf37f-0df0-4827-bfc8-a4eb4cd30689`, then register WordShake in My apps the old way (accounts STATUS.md).
- Data as it was before the release: 2026-12-23T10:25:00Z. Cloudflare keeps 30 days (`cf durable-objects export --worker wordshake --class WordShakeServer --name main --timestamp ...` downloads a copy without touching the live site; `cf` needs its own `cf auth login` first). This is new (22 Dec 2026) and is how to rehearse on real data.
- [x] 1 Live rooms: the host is kept apart from whose data it is
- [x] 2 Store: My apps classes under one fixed owner, behind one access check (migration 0002)
- [x] 3 `worker/my-apps.js`: class lists, the move, edits, joined/deleted lists, class codes, the locker (`/play`). Tests: `test/my-apps.test.js` (a pretend My apps)
- [x] 4 The same against a real local My apps, and its deletion check (`node scripts/my-apps-check.mjs <accounts repo>`)
- [x] 5 Screens: moved notice, dice class picker, editor, Remove/Delete, clear stars, sign-in list, student sign-in, locker, privacy page. Walked through in Chrome at phone and iPad sizes with both real apps (`npx vite build && node scripts/both-apps.mjs <accounts repo>`: WordShake :8898, My apps :8897), 2026-12-23. A lesson with a shared class was played too (two teachers, both student sign-ins, one record). That run found and fixed Progress sticking on Loading when opened before the class list arrived, and migration 0002 crashing on Cloudflare (a comment after a `;`); the tests now split migrations the live way.
  Upgrade tried too (2026-12-23, `scripts/local-pair.mjs`): the live version's code with a class of 28, 6 rounds, awards and a signed-in student, then the new version on the same data. All 28 students' stars, trophies, awards and word jars matched after the move, the student stayed signed in, a class doesn't move while its round is on, and Clear wipes stars but keeps names and sign-ins.
  **Way back:** redeploy the old version. It runs on the new data and still has each class as it was before it moved (old copies are kept 30 days), but with a NEW class code, and without anything played since the move.
  Not tried yet: a real iPad or phone, joining two classes through the real screens, the move on real live data.
- [x] 6 Released 2026-12-23: Accounts (migration 0012, rehearsed on a private copy), Owner Console, WordShake registered with `--play --pictures`, WordShake. Checked live in Chrome: home, class code page, locker address, privacy, sign-in trip. No pass is switched on.
- [ ] 7 Rob signs in first and checks the move. Then a real round, a real iPad, and joining two copies of a class.

## Live
- **DevNotes kit LIVE (2026-12-22):** pages load `https://devnotes.robmakes.app/kit/devnotes.js` (Rob's Ctrl+Alt+N / two-finger-hold dev notes, `D:\GodotDevNotes\web`). Live as Render b993a30.
- **Hosted on Cloudflare since 2026-12-23: https://wordshake.robmakes.app** (backup: wordshake.app-reporter-relay.workers.dev). Never sleeps. Deploys only with `npm run deploy`.
- Class games on the big screen, plus:
  - student sign-in by class code and a 3-picture PIN, with picture practice;
  - home games with guests;
  - stars, a shop and seasonal shelves;
  - word of the game, Class together and teams mode;
  - the word jar, the Progress page and the end-of-round stars beat;
  - "Send feedback" in the teacher's settings drawer (AppReporter).
  - The end-of-round reveal uses small ← / Next → corner buttons, and there's a ⛶ Full screen button during games (F toggles it on the reveal). Live from 24 Nov.

## Live: family icon (2026-12-10)
- Rob: "roll into the rest of the suite". Tab icon, favicon.ico and iPad home-screen icon now come from the RedNut app icon family (`D:\Branding\wordshake\icon\`, made by `D:\Branding\app-icons\build\build.py`; never hand-edit). Files in public/, links in index.html (WordShake had no icon before). Built with [skip render], then deployed 2026-12-10 when Rob said "Deploy all".

## In progress
- Nothing. Full screen hasn't been tried on the classroom projector yet.

## The move to Cloudflare: DONE 2026-12-23
- All Firestore data copied and every count matched. A real teacher signed in through My apps and found their class. Import secret and local copy deleted. Branch `cloudflare` merged into `main`.
- How it runs: `worker/index.js`. One Durable Object (placed in Oceania) runs `server/core.js`'s routes and every live room over WebSockets (`worker/socket-server.js`, browser side `src/net.js`). Its data is in the object's own SQLite storage (`worker/do-sql.js`, `migrations/`), not D1: the account had the free plan's 10 D1 databases. 30 days of point-in-time recovery.
- Teacher sign-in is My apps (`worker/teacher-auth.js`). (Until 2026-12-23 WordShake kept its own classes, codes and picture PINs.) An old teacher's first My apps sign-in with the same email takes over their classes.
- Never load a Firestore copy again (`scripts/load-copy.mjs`): it REPLACES everything on the live site.
- Trap: after `wrangler secret put`, the running object keeps its old secrets while requests keep arriving. Leave the site alone for about 2 minutes, then test once.
- Trap: the same goes for a deploy: pages update at once, but a busy server keeps the old version for up to 5 minutes (Cloudflare's default since Oct 2026), then restarts and drops live games. `/api/status` shows the version really running; check it after every deploy.
- Trap: no service worker. The Render-era one broke the sign-in redirect; `public/sw.js` now only removes it. Keep that file until the end of 2027.
- **Old address:** wordshake.onrender.com sends every page to the new site (`server/lib/moved.js`).
- **The way back:** Render runs c42eea3, kept as branch `render-fallback`; with STAY_ON_RENDER=1 set on Render it's the old app on Firebase. Anything saved on Cloudflare since the move would not be there. Keep Render and Firebase until at least the end of February 2027, then shut both down (Rob's yes).

### Left over
- A live round with real student devices at school; open `/check` there first (there's no fallback if the network blocks WebSockets).
- No `POST /api/accounts/poke`: a teacher deleted in My apps is deleted here at the next teacher sign-in, not overnight.

## Next (ideas waiting for a yes)
- Home rounds on the Progress page, the teacher's board for home games, and a printable home note with the class code.

## Run, test, deploy
- `npm test` (prebuild runs it too).
- Deploy = commit and push main, then `npm run deploy` (tests, build, Cloudflare).
- Until Render's auto-deploy is switched off, put `[skip render]` in every commit message on main, or Render rebuilds and the way back is lost.

## Rules for this repo
- **Never deploy during a lesson:** it restarts the server under live rooms.
- Rewards compare a student only with their own past. No leaderboards or levels.
- Emoji must be below U+1FA70 (Windows 10 shows boxes); a test enforces this.
