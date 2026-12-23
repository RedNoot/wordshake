# WordShake: status

_Updated 2026-11-24. Read this first in a new session, and update it as each step finishes. This repo is public: keep this file free of names, keys and anything private._

## Live
- **DevNotes kit LIVE (2026-12-22):** pages load `https://devnotes.robmakes.app/kit/devnotes.js` (Rob's Ctrl+Alt+N / two-finger-hold dev notes, `D:\GodotDevNotes\web`). Live as Render b993a30.
- Hosted on Render (free tier, sleeps when idle; a waking page covers the cold start). It auto-deploys on every push to main.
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

## Planned: move to Cloudflare (end of Dec 2026, after school finishes)
Agreed 2026-12-08. The goal is to lose no player data (stars, words, shop items, awards, PINs, class codes, games, home tasks).
1. Build the Cloudflare version next to Render (Render stays live): D1 in Oceania for data, Durable Objects for live rooms in place of socket.io, Worker for the API and static files.
2. Write a Firestore → D1 copy script. Re-run it while testing and check the counts match (classes, students, total stars).
3. Test at wordshake.robmakes.app against a copy of real data.
4. Switch over outside school time: pause Render, do a final copy, point the address at Cloudflare, redirect onrender.
5. Keep Firebase untouched for a month as the rollback.
- Open question: move to Accounts sign-in in the same go (map Firebase teachers/classes to Accounts ids)? Recommended.
- Do the student-data check (privacy page, deletion, export) as part of the plan.
- This replaces the old "Render custom domain" idea.

## In progress: the move to Cloudflare, on branch `cloudflare` (Rob 2026-12-23: "no test copy needed, just do the move asap")
Render (main) stays live and untouched until the switch; Firebase stays untouched as the way back.
- How it runs: `worker/index.js`. One Durable Object (placed in Oceania) runs `server/core.js`'s routes and every live
  room over WebSockets (`worker/socket-server.js`, browser side `src/net.js`). Its data is in the object's own SQLite
  storage (`worker/do-sql.js`): the account already had the free plan's 10 D1 databases. Same code as D1 would use
  (`worker/store-d1.js`, `migrations/`). No Socket.IO fallback to plain web requests: check `/check` at school.
- Teacher sign-in through My apps (`worker/teacher-auth.js`). WordShake keeps its own classes, codes and picture PINs
  (Rob 2026-12-23). A Firebase-era teacher's first My apps sign-in with the same email takes over their classes.
  A teacher deleted in My apps is deleted here (My apps' deletions list, read at sign-ins).
- Copy: `node scripts/copy-from-firestore.mjs` (reads Firebase only; needs firebase-service-account.json) then
  `node scripts/load-copy.mjs https://wordshake.robmakes.app` with `IMPORT_SECRET` set: replaces everything and
  checks the counts. `copy/` is git-ignored (student names).
- Local: copy `.dev.vars.example` to `.dev.vars`, `npm run cf:dev` (http://localhost:8799, dev sign-in POST /auth/dev).
- Tests: `npm test` 172 pass (D1 store, copy, sign-in). Checked with wrangler dev: sign-in, classes, room, a student
  joins, a round is played and saved, copy loads and counts match.
- After the switch: point wordshake.onrender.com at wordshake.robmakes.app, delete IMPORT_SECRET, keep Firebase until
  at least the end of February, then shut Render down (Rob's yes).

## Cloudflare version LIVE at wordshake.robmakes.app (2026-12-23)
- Deployed from branch `cloudflare` (3aa85af), added to My apps, all three secrets set. Firestore copy loaded and every count matched. robmakes.app's Open button and /wordshake go there now. Backup address: wordshake.app-reporter-relay.workers.dev.
- Render is still up as the way back, with its own Firebase data: anything played there after the copy is not on the new site. Loading a copy again REPLACES everything on the new site, so never do it once people have used it.
- Trap: after `wrangler secret put`, the running Durable Object kept its old secrets for as long as requests kept arriving (150 s of polling never saw the new one; 100 s of silence did). After setting a secret, leave the site alone for about 2 minutes, then test once.
- Old address: since c42eea3 on `main`, every page on wordshake.onrender.com sends people to the same page on the new site (`server/lib/moved.js`; a 200 page, not a 302, because the old service worker would trap a redirect). Way back: set STAY_ON_RENDER=1 on Render, or revert it.
- My apps, checked 2026-12-23: registered, secret accepted by live Accounts, sign-in page opens for WordShake. No real sign-in had been completed yet.
- My apps gaps: no `POST /api/accounts/poke`, so a deleted teacher's data goes at the next teacher sign-in rather than overnight. Classes and students are WordShake's own (Rob's choice), so My apps class lists and student/class deletions don't reach it.
- Never check out `main` while `copy/` exists without care: only this branch's .gitignore covers it (student names).
- Still to do: a teacher sign-in showing their old classes, a live round with student devices, delete IMPORT_SECRET, delete the local `copy/` folder (student names), merge `cloudflare` into main when Render is retired.

## Next (ideas waiting for a yes)
- Home rounds on the Progress page, the teacher's board for home games, and a printable home note with the class code.

## Run, test, deploy
- `npm test` (prebuild runs it too).
- Deploy = push to main, which Render picks up. Add `[skip render]` to a commit message that shouldn't deploy, such as a docs-only change.

## Rules for this repo
- **Never push during a lesson:** a Render deploy restarts the server and wipes live rooms.
- Rewards compare a student only with their own past. No leaderboards or levels.
- Emoji must be below U+1FA70 (Windows 10 shows boxes); a test enforces this.
