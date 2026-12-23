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

## In progress: Cloudflare version on branch `cloudflare`
Nothing is live: no D1 database, secrets, address or deploy yet. Render and main are untouched.
- Done: `server/core.js` (routes + rooms shared by Node and Cloudflare), `worker/store-d1.js` + `migrations/0001_init.sql`,
  `worker/index.js` (one Durable Object runs the API and every room), `worker/socket-server.js` + `src/net.js` (plain
  WebSockets in place of Socket.IO), `worker/teacher-auth.js` (My apps sign-in; Firebase-era teachers move onto their
  My apps id by email on first sign-in), `wrangler.toml`, privacy and /check wording.
- Checked with `wrangler dev` (copy `.dev.vars.example` to `.dev.vars`): dev sign-in, classes, open a room, a student
  joins, a round is played and saved to D1 and shows on Progress. `npm test` 167 pass.
- Copy script (Stage 2): `node scripts/copy-from-firestore.mjs` reads Firestore only (needs firebase-service-account.json)
  and writes `copy/wordshake.sql` + `copy/counts.json` (git-ignored: student names). Load it with
  `npx wrangler d1 execute wordshake --local --file copy/wordshake.sql`, then compare the counts it prints.
  Tested in test/copy.test.js with made-up data, including a teacher's first My apps sign-in taking over their classes.
- Next: Rob runs the copy against a local D1 (his key file), then a full class test in the browser.
- Open question for Rob: WordShake keeps its own classes, class codes and picture PINs (only teacher sign-in moves to
  My apps), or classes move into My apps too (students get My apps codes and pictures; Accounts has no import yet).
- Needs Rob's yes before it happens: create D1 `wordshake --location oc`, register the app in Accounts
  (`add-app.mjs`), set `ACCOUNTS_SECRET` and `SESSION_SECRET`, deploy, add wordshake.robmakes.app.
- Plan: Claude Doc "WordShake move to Cloudflare".

## Next (ideas waiting for a yes)
- Home rounds on the Progress page, the teacher's board for home games, and a printable home note with the class code.

## Run, test, deploy
- `npm test` (prebuild runs it too).
- Deploy = push to main, which Render picks up. Add `[skip render]` to a commit message that shouldn't deploy, such as a docs-only change.

## Rules for this repo
- **Never push during a lesson:** a Render deploy restarts the server and wipes live rooms.
- Rewards compare a student only with their own past. No leaderboards or levels.
- Emoji must be below U+1FA70 (Windows 10 shows boxes); a test enforces this.
