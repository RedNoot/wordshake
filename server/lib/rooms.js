import { createHash, randomBytes, randomInt } from "crypto";
import { openSeasons } from "../../shared/seasons.js";
import { cleanGuestName, uniqueName } from "./names.js";
import { pickRoundSettings } from "./settings.js";
import { newRound, setClock, remainingMs, playerView, checkWord, giveHint, roundRecord, teamResults, coopResult, coopKey, classFound, standouts, GRACE_MS } from "./round.js";
import { emptySummary } from "../../shared/rewards.js";
import { ITEM_BY_ID, balanceOf, wornLooks } from "../../shared/shop.js";
import { walletOut } from "./wallet.js";
import { MIN_TEAMS, MAX_TEAMS } from "../../shared/teams.js";
import { snapshotRoom, restoreRoom } from "./snapshot.js";
import { checkPin, deviceLabel, passFromCookie, practiceMode, practised, signedInFromMemory } from "./signin.js";
import { cleanClassCode, validClassCode, validPin } from "../../shared/pictures.js";
import { newPin } from "./classes.js";

// No vowels, so a code can't spell a word; no 0/O or 1/I to confuse.
const CODE_CHARS = "BCDFGHJKLMNPQRSTVWXZ23456789";
const CODE_LEN = 4;
const PHASES = ["lobby", "playing", "reveal"];
const CLOCK_STATES = ["playing", "paused", "over"];
const HOST_GONE_MS = 2 * 60 * 60 * 1000;   // a room with no teacher for 2 hours is closed
const MAX_AGE_MS = 12 * 60 * 60 * 1000;    // and no room outlives a school day
const LOOKUP_FAILS = { max: 500, windowMs: 10 * 60 * 1000 }; // per IP, and a whole school can share one: room codes can't be guessed
const SAVE_RETRY_MS = [1000, 3000, 10000, 30000];      // a failed save is tried again after these waits...
const SAVE_RETRY_LATER_MS = 5 * 60 * 1000;            // ...then every 5 minutes for as long as the server runs
const SNAPSHOT_MS = 10000;                            // a room's changes are written to the database at most this often
const SNAPSHOT_MAX = 900 * 1000;                      // Firestore's limit is 1MB a document
const WALL_MS = 500;                                  // Class together: the big screen's word wall is updated at most this often
const HOME_GONE_MS = 30 * 60 * 1000;                  // a home game whose student's device has gone for half an hour is closed
const HOME_COUNTDOWN_MS = 3000;                       // a home game has no big screen: the server says "Get ready" for this long
const HOME_START_MS = 5000;                           // and can't start another round sooner than this
const TIDY_MS = 60 * 60 * 1000;                       // kept rooms left behind are looked for in the database this often
const PINS_FRESH_MS = 12 * 60 * 60 * 1000;            // My apps classes: how old the copy of the secret pictures may be
const MISSED_MAX = 40;                                 // the words a home player missed, longest first, shown after the round

const newToken = () => randomBytes(16).toString("base64url");
const newCode = () => Array.from({ length: CODE_LEN }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join("");
const normCode = c => (typeof c === "string" ? c.toUpperCase().replace(/[^A-Z0-9]/g, "") : "");
const obj = d => (d && typeof d === "object" ? d : {});

/*
 * Live rooms, held in server memory and copied to the database (liveStore), so a server restart doesn't close them.
 * teacherId is who is hosting; ownerId is whose data the class is filed under (the same, unless the class comes from
 * My apps: then several teachers can host it, and they share one set of stars; see worker/my-apps.js).
 * room = { code, teacherId, ownerId, hostSocket, classId, className, roster: [{ id, name }] | null,
 *          players: Map<playerId, { id, name, studentId, token, socketId, avatar: emoji | null }>, phase, createdAt, hostSeenAt,
 *          round: see round.js | null, roundNo, teams: null | { count, of: Map<playerId, team number> }, ownLooks,
 *          coop: Class together on, coopBest: { [coopKey]: { words, points, at } } the class's own bests,
 *          home: null | { studentId, name, task, done: Set of teacher's-board ids finished here } a student's own game at home (see "home games") }
 * Socket.IO rooms: host:CODE (the big screen), players:CODE (joined devices), lookup:CODE (devices on the name grid).
 */
export function attachRooms(io, {
  verifyTeacher, getClass, makeGame, isRealWord,
  saveRound = null, saveHomeRound = null, getStudent = null, getWords = null, buyItem = null, equipItem = null, liveStore = null,
  // The teacher's home game (store.js homeTaskFor): (teacherId, classId, studentId) -> { id, settings, game, done } | null.
  homeTaskFor = null,
  // The class a teacher asked to host: (teacherId, classId, idToken) -> the class (with ownerId if it isn't filed under them) | null.
  hostClass = null,
  // Class codes and pictures checked by My apps (worker/my-apps.js): { owner, join(code, ip), pick(code, studentId, taps, ip) }.
  shared = null,
  // Student sign-in (store.js): classByCode, createPass, passOwner, forgetPass, getSignin, setSignin, resetPin. null: no accounts.
  signin = null,
  now = Date.now, later = (fn, ms) => setTimeout(fn, ms),
  // Crash reporting (server/lib/reporting.js on Node, AppReporter's Worker kit on Cloudflare).
  reportServerError = () => {},
}) {
  const rooms = new Map();
  const byTeacher = new Map();
  const byHome = new Map();   // "ownerId/classId/studentId" -> the code of that student's home game
  const lookupFails = new Map();

  /*
   * Keeping rooms through a restart. Every change marks the room; it's written at most every 10 seconds
   * (a whole class swiping words would otherwise be a write per word), and straight away for the big moments
   * (start, pause, end of the round, phase, teams, kick). A crash loses at most the last few seconds of words. One write per room at a time, so an older copy can never land after a newer one.
   * A failed write is only logged and tried again: the lesson carries on from memory either way.
   * A room picked up from the database after a restart isn't written back until its teacher's screen reconnects,
   * so a copy loaded while the old server is still finishing up can't overwrite the old server's last word.
   */
  function markDirty(room) {
    if (!liveStore || !room.live || room.closed || room.replaced || room.home) return;
    room.dirty = true;
    if (room.writeTimer) return;
    room.writeTimer = true;
    later(() => { room.writeTimer = false; writeRoom(room); }, SNAPSHOT_MS);
  }
  const saveNow = room => { if (liveStore && room.live && !room.home) { room.dirty = true; return writeRoom(room); } return Promise.resolve(true); };
  // Resolves true once every change so far is in the database.
  function writeRoom(room) {
    if (!liveStore || !room.live || room.closed || room.replaced || room.home) return Promise.resolve(true);
    if (room.writing) return room.writing.then(() => writeRoom(room));
    if (!room.dirty) return Promise.resolve(true);
    room.dirty = false;
    const snap = snapshotRoom(room, now());
    room.savedAt = snap.savedAt;
    const data = JSON.stringify(snap);
    room.writing = Promise.resolve()
      .then(() => {
        if (data.length > SNAPSHOT_MAX) throw new Error(`room is too big to keep (${data.length} bytes)`);
        return liveStore.save(room.teacherId, { code: room.code, createdAt: room.createdAt, data });
      })
      .then(() => true, err => { console.error(`Keeping room ${room.code} failed:`, err.message); return false; })
      .finally(() => { room.writing = null; });
    return room.writing.then(ok => {
      if (ok) return writeRoom(room);
      markDirty(room);   // try again in a moment
      return false;
    });
  }

  // Finding a room the server doesn't have in memory (it restarted): one database read per room, however many devices ask.
  const loads = new Map();
  function loadOnce(key, read) {
    if (!liveStore) return Promise.resolve(null);
    if (!loads.has(key)) {
      loads.set(key, Promise.resolve().then(read)
        .catch(err => { console.error("Loading a kept room failed:", err.message); return undefined; })
        .finally(() => loads.delete(key)));
    }
    return loads.get(key);
  }
  // Puts a kept room back (replacing an older copy of it, if there is one) and restarts what was running.
  function adopt(snap, prev = null) {
    if (now() - snap.createdAt > MAX_AGE_MS) {
      Promise.resolve().then(() => liveStore.remove(snap.teacherId, snap.code)).catch(() => {});
      return null;
    }
    // Another teacher's open room already has this code (host:open checks kept rooms too, so this shouldn't happen).
    const clash = rooms.get(snap.code);
    if (clash && clash !== prev && clash.teacherId !== snap.teacherId) {
      console.error(`Kept room ${snap.code} clashes with an open room; not picked up`);
      return null;
    }
    const room = restoreRoom(snap);
    room.hostSeenAt = now();
    room.live = false;
    if (prev) {
      prev.replaced = true;   // its timers stand down; devices already attached carry over
      for (const [id, p] of prev.players) { const q = room.players.get(id); if (q) q.socketId = p.socketId; }
    }
    rooms.set(room.code, room);
    const mine = byTeacher.get(room.teacherId);
    if (!mine || mine === room.code || !rooms.has(mine)) byTeacher.set(room.teacherId, room.code);
    const r = room.round;
    if (r) {
      if (r.state === "playing") watchClock(room, r);          // its time may have run out while the server was down
      if (r.save === "pending") flushRound(room, r);
      if (r.state === "over" && r.teams && !r.teamResult && !r.aborted) finishTeams(room, r);
      if (r.state === "over" && r.coop && !r.coopResult && !r.aborted) finishCoop(room, r);
    }
    console.log(`Room ${room.code} picked up again after a restart`);
    return room;
  }
  async function roomByCode(code) {
    if (rooms.has(code)) return rooms.get(code);
    const snap = await loadOnce(`code:${code}`, () => liveStore.byCode(code));
    if (rooms.has(code)) return rooms.get(code);
    return snap ? adopt(snap) : null;
  }
  // The teacher's screen reconnecting: always takes the newest kept copy if the room hasn't had its teacher back yet.
  async function roomForTeacher(teacherId) {
    let room = rooms.get(byTeacher.get(teacherId)) || null;
    if (!liveStore || (room && room.live)) return room;
    const snap = await loadOnce(`teacher:${teacherId}`, () => liveStore.byTeacher(teacherId));
    room = rooms.get(byTeacher.get(teacherId)) || null;
    if (room && room.live) return room;
    if (snap === undefined) return room;   // the database couldn't be reached: carry on with what's here
    if (!snap) { if (room) closeRoom(room); return null; }   // closed on the other server
    if (room && room.code !== snap.code) { closeRoom(room, "replaced"); room = null; }
    // Until its teacher is back, the kept copy is the newest word on the room (devices already here carry over).
    return adopt(snap, room);
  }

  const players = room => [...room.players.values()];
  const teamOf = (room, playerId) => (room.teams && room.teams.of.has(playerId) ? room.teams.of.get(playerId) : null);
  const hostView = room => ({
    code: room.code, className: room.className, phase: room.phase, ownLooks: room.ownLooks, teams: room.teams ? room.teams.count : 0, coop: !!room.coop,
    roster: room.roster && room.roster.map(s => ({ id: s.id, name: s.name })),
    players: players(room).map(p => ({ id: p.id, name: p.name, studentId: p.studentId, guest: !p.studentId, connected: !!p.socketId, team: teamOf(room, p.id), avatar: p.avatar || null })),
    ...(room.home ? { task: room.home.task } : {}),
  });
  const lookupView = room => ({
    code: room.code, className: room.className, phase: room.phase,
    roster: room.roster && room.roster.map(s => ({
      id: s.id, name: s.name, taken: players(room).some(p => p.studentId === s.id && p.socketId),
    })),
  });
  // Signed-in students' devices listen on their class's channel, so the game appears when the teacher opens it.
  const classChannel = (ownerId, classId) => `class:${ownerId}:${classId}`;
  // This class's open lessons, newest first (two teachers can each have one).
  const lessonsOf = (ownerId, classId) => [...rooms.values()].filter(r => !r.home && r.classId === classId && r.ownerId === ownerId).sort((a, b) => b.createdAt - a.createdAt);
  const tellClass = room => {
    if (!room.classId || room.home) return;
    const open = rooms.get(room.code) === room ? room : lessonsOf(room.ownerId, room.classId)[0];
    io.to(classChannel(room.ownerId, room.classId)).emit("class:room", { code: open ? open.code : null });
  };
  const notify = room => {
    io.to(`host:${room.code}`).emit("room:update", hostView(room));
    io.to(`lookup:${room.code}`).emit("room:roster", lookupView(room));
  };

  /*
   * Progress tracking: a finished class-list round is saved (with every student's rewards) exactly once.
   * A round is finished when the answers are shown (time up or End now) or when the server's own copy of the clock
   * runs out, so a lost message from the big screen (wifi blip, laptop asleep) can never drop a round.
   * The save waits out the grace window so a word swiped at zero is included, and is retried until the database
   * takes it. A round abandoned mid-way (back to the lobby, close the room) is never saved.
   */
  // A home game's rounds are kept apart from the class's lessons (store.js saveHomeRound).
  const saverFor = room => (room.home ? saveHomeRound : saveRound);
  const saving = new Set();    // save jobs under way
  const savingFor = test => [...saving].some(job => test(job.room));
  const unsaved = new Set();   // save jobs waiting for a retry, across every room (a closed room's round still counts)
  let saveRuns = Promise.resolve();

  const timeUp = round => round.state === "over" || (round.state === "playing" && now() >= round.endsAt);
  function finishRound(room, round = room.round, { grace = true } = {}) {
    if (!round || round.aborted || round.save || room.replaced || !room.classId || !saverFor(room)) return;
    round.save = "pending";
    round.endedAt = round.state === "playing" ? Math.min(now(), round.endsAt) : now();
    // The teacher's home game counts as done once it's over (the save follows, and "Play again" mustn't wait for it).
    if (room.home && round.task) {
      room.home.done.add(round.task);
      if (room.home.task && room.home.task.id === round.task) { room.home.task = { ...room.home.task, done: true }; notify(room); }
    }
    if (round.state !== "over") setClock(round, "over", 0, now());
    if (grace) later(() => flushRound(room, round), GRACE_MS + 100);
    else flushRound(room, round);
  }
  // The server's own end-of-round: fires when its copy of the clock runs out, whatever the big screen did.
  function watchClock(room, round) {
    if (round.state !== "playing") return;
    later(() => {
      if (round.state === "playing" && now() >= round.endsAt && !round.aborted && !room.replaced) {
        finishRound(room, round);
        finishTeams(room, round);
        finishCoop(room, round);
        sendClassFound(room, round);
        if (room.round === round) io.to(`players:${room.code}`).emit("round:clock", { n: round.n, state: "over", remainingMs: 0 });
        if (room.home) homeReveal(room, round);
        saveNow(room);
      }
    }, Math.max(0, round.endsAt - now()) + 50);
  }

  function flushRound(room, round) {
    if (round.save !== "pending") return;
    round.save = "saving";
    const record = roundRecord(round);
    if (round.cutShort) record.cutShort = true;
    if (round.task) record.task = round.task;
    if (!Object.keys(record.players).length) { round.save = "done"; markDirty(room); return; }
    runSave({ room, round, record, tries: 0 });
  }
  // Saves run one after another (a round waiting on a retry doesn't hold up the rounds after it).
  function runSave(job) {
    saving.add(job);
    const p = saveRuns.then(() => attemptSave(job)).catch(err => console.error("Saving a round:", err));
    saveRuns = p;
    return p;
  }
  async function attemptSave(job) {
    try { await trySave(job); } finally { if (!unsaved.has(job)) saving.delete(job); }
  }
  async function trySave(job) {
    const { room, round, record } = job;
    let out;
    try { out = await saverFor(room)(room.ownerId, room.classId, round.id, record, round.endedAt); }
    catch (err) { out = { error: err }; }
    if (!out || out.error) {
      job.tries++;
      const wait = SAVE_RETRY_MS[job.tries - 1] ?? SAVE_RETRY_LATER_MS;
      console.error(`Saving round ${round.n} for class ${room.classId} failed (try ${job.tries}), trying again in ${wait / 1000}s:`, out && out.error && out.error.message);
      if (job.tries === 1 || job.tries === SAVE_RETRY_MS.length + 1) tellHost(room, "round:saved", { n: round.n, ok: false, retrying: true });
      unsaved.add(job);
      later(() => { if (unsaved.delete(job)) runSave(job); }, wait);
      return;
    }
    round.save = "done";
    saveNow(room);
    if (out.status === "no-class") return;   // the class was deleted mid-lesson
    tellHost(room, "round:saved", { n: round.n, ok: true });
    if (out.status === "saved") giveRewards(room, round, out.earned || {}, out.summaries || {});
  }
  const tellHost = (room, event, data) => { if (rooms.get(room.code) === room) io.to(`host:${room.code}`).emit(event, data); };

  // Each student's device hears only its own rewards, with its own updated collection for the end-of-round splash;
  // the big screen gets the class's totals, and the names of everyone on a new personal best, to celebrate them.
  function giveRewards(room, round, bySid, summaries) {
    const tally = { trophies: 0, stickers: 0, bests: 0, bestNames: [] };
    for (const e of Object.values(bySid)) {
      tally.trophies += e.trophies.length;
      tally.stickers += e.stickers.length;
      tally.bests += e.best.length ? 1 : 0;
    }
    const named = new Set();
    for (const [playerId, who] of round.who || []) {
      const e = who.studentId && bySid[who.studentId];
      if (!e || !e.best.length || !round.eligible.has(playerId) || named.has(who.studentId)) continue;
      named.add(who.studentId);
      tally.bestNames.push(who.name);
    }
    tally.bestNames.sort((a, b) => a.localeCompare(b));
    round.rewards = new Map();
    for (const [playerId, who] of round.who || []) {
      if (!who.studentId || !bySid[who.studentId] || !round.eligible.has(playerId)) continue;
      const summary = summaries[who.studentId] || null;
      const mine = { ...bySid[who.studentId], summary, balance: balanceOf(summary) };
      round.rewards.set(playerId, mine);
      const p = rooms.get(room.code) === room && room.players.get(playerId), s = p && p.socketId && io.sockets.sockets.get(p.socketId);
      if (s) s.emit("round:rewards", { n: round.n, ...mine });
    }
    tellHost(room, "round:rewards-summary", { n: round.n, ...tally });
  }

  /*
   * Teams mode. Teams are shared out evenly at random; anyone joining later goes into the smallest team.
   * Each device is told its own team whenever it changes.
   */
  function shareOutTeams(room, count) {
    const ids = players(room).map(p => p.id);
    for (let i = ids.length - 1; i > 0; i--) { const j = randomInt(i + 1); [ids[i], ids[j]] = [ids[j], ids[i]]; }
    // Start from a random team, so with uneven numbers it isn't always the same team that gets the extra player.
    const first = randomInt(count);
    room.teams = { count, of: new Map(ids.map((id, i) => [id, (first + i) % count])) };
  }
  function addToTeam(room, playerId) {
    if (!room.teams || room.teams.of.has(playerId)) return;
    const sizes = Array(room.teams.count).fill(0);
    for (const t of room.teams.of.values()) sizes[t]++;
    room.teams.of.set(playerId, sizes.indexOf(Math.min(...sizes)));
  }
  function sendTeams(room) {
    for (const p of players(room)) {
      const s = p.socketId && io.sockets.sockets.get(p.socketId);
      if (s) s.emit("player:team", teamOf(room, p.id));
    }
  }
  // The team scores are added up once late words have had their grace window; devices see them when the big screen does.
  function finishTeams(room, round = room.round) {
    if (!round || !round.teams || round.teamResult || round.teamsPending) return;
    round.teamsPending = true;
    later(() => {
      round.teamResult = teamResults(round);
      markDirty(room);
      if (room.round !== round) return;
      io.to(`host:${room.code}`).emit("round:teams", round.teamResult);
      if (round.teamsShown) io.to(`players:${room.code}`).emit("round:teams", round.teamResult);
    }, GRACE_MS + 100);
  }

  /*
   * Class together (a third way to play, instead of teams): every word the class finds drops onto the big screen's
   * word pile (no names), and grows each time another student finds it too; sent at most every WALL_MS so a busy class
   * doesn't flood it; devices just get the count. At the end the class's total is compared with its own best on the
   * same kind of board, never with anyone else.
   * counts[i]: how many students have found words[i] (read from round.found, so a restart keeps it).
   */
  const wallView = round => {
    const words = [...round.coop.wall.keys()];
    const counts = words.map(w => { let c = 0; for (const mine of round.found.values()) if (mine.has(w)) c++; return c; });
    return { n: round.n, words, counts, of: round.game.solution.total };
  };
  function sendWall(room, round = room.round) {
    if (!round || !round.coop || round.wallTimer) return;
    round.wallTimer = true;
    later(() => {
      round.wallTimer = false;
      if (room.round !== round) return;
      const wall = wallView(round);
      io.to(`host:${room.code}`).emit("round:wall", wall);
      io.to(`players:${room.code}`).emit("round:coop", { n: round.n, words: wall.words.length, of: wall.of });
    }, WALL_MS);
  }
  function finishCoop(room, round = room.round) {
    if (!round || !round.coop || round.coopResult || round.coopPending) return;
    round.coopPending = true;
    later(() => {
      const key = coopKey(round.settings), best = (room.coopBest || {})[key] || null;
      round.coopResult = coopResult(round, best);
      // The room remembers its new best straight away; the saved round makes it last (see saveRound).
      if (round.coopResult.newBest) room.coopBest = { ...room.coopBest, [key]: { words: round.coopResult.words, points: round.coopResult.points, at: now() } };
      markDirty(room);
      if (room.round !== round) return;
      io.to(`host:${room.code}`).emit("round:wall", wallView(round));
      io.to(`host:${room.code}`).to(`players:${room.code}`).emit("round:coop-result", round.coopResult);
    }, GRACE_MS + 100);
  }

  // The end-of-round celebration: every different word the class found, once late words have had their grace window.
  // Sent once per round (the big screen's "answers" message can arrive more than once), in guests-only rooms too.
  function sendClassFound(room, round = room.round) {
    if (!round || round.aborted || round.classSent) return;
    round.classSent = true;
    later(() => {
      if (room.round === round) io.to(`host:${room.code}`).emit("round:class-found", { n: round.n, words: classFound(round), standouts: standouts(round) });
    }, GRACE_MS + 100);
  }

  /*
   * Home games: a signed-in student's own game, run from their own device (it is the big screen and a player at once).
   * Family and friends join with its code as guests; a signed-in classmate joins as themselves and earns their own stars.
   * A home game isn't kept through a restart, never shows the class list, and never touches the class's lessons:
   * its rounds are saved apart (saveHomeRound), and the server runs the clock and shows the answers itself.
   */
  const homeKey = (ownerId, classId, studentId) => `${ownerId}/${classId}/${studentId}`;
  // The teacher's home game, read afresh (the teacher may have changed it or switched it off): what the lobby shows, and
  // the board itself for a round on it. A board finished in this game counts as done even before its save lands.
  async function readTask(room) {
    const t = homeTaskFor ? await homeTaskFor(room.ownerId, room.classId, room.home.studentId) : null;
    room.home.task = t ? { id: t.id, settings: t.settings, done: t.done || room.home.done.has(t.id) } : null;
    return t;
  }
  // The words this player didn't find, longest first: only once the round is over.
  function missedWords(round, playerId) {
    const mine = round.found.get(playerId) || new Map();
    return [...round.words].filter(w => !mine.has(w)).sort((a, b) => b.length - a.length || a.localeCompare(b)).slice(0, MISSED_MAX);
  }
  // Time's up in a home game: once late words have had their grace window, every device moves on to its own answers.
  function homeReveal(room, round) {
    later(() => {
      if (rooms.get(room.code) !== room || room.round !== round || room.phase !== "playing") return;
      room.phase = "reveal";
      io.to(`players:${room.code}`).emit("room:phase", "reveal");
      sendRound(room);
      notify(room);
    }, GRACE_MS + 100);
  }
  // "Get ready" for a moment, then the clock starts (in class, the big screen does this after its dice shake).
  function homeCountdown(room, round) {
    later(() => {
      if (rooms.get(room.code) !== room || room.round !== round || round.state !== "countdown" || round.aborted) return;
      setClock(round, "playing", round.settings.seconds * 1000, now());
      watchClock(room, round);
      io.to(`players:${room.code}`).emit("round:clock", { n: round.n, state: "playing", remainingMs: remainingMs(round, now()) });
    }, HOME_COUNTDOWN_MS);
  }
  // Not a code in use here, nor one a kept room is waiting to be picked up with after a restart.
  async function freshCode() {
    const kept = c => (liveStore ? Promise.resolve().then(() => liveStore.byCode(c)).catch(() => null) : null);
    let code;
    do code = newCode(); while (rooms.has(code) || await kept(code));
    return code;
  }

  function closeRoom(room, reason = "closed") {
    // A finished round whose clock has run out is saved even if the room closes straight away.
    if (room.round && timeUp(room.round)) finishRound(room, room.round, { grace: false });
    if (room.round && room.round.save === "pending") flushRound(room, room.round);
    io.to(`players:${room.code}`).to(`lookup:${room.code}`).emit("room:closed", reason);
    for (const r of ["host", "players", "lookup"]) io.socketsLeave(`${r}:${room.code}`);
    for (const p of players(room)) { const s = p.socketId && io.sockets.sockets.get(p.socketId); if (s) s.data.player = null; }
    rooms.delete(room.code);
    if (room.home) { const k = homeKey(room.ownerId, room.classId, room.home.studentId); if (byHome.get(k) === room.code) byHome.delete(k); }
    else if (byTeacher.get(room.teacherId) === room.code) byTeacher.delete(room.teacherId);
    room.closed = true;
    tellClass(room);
    if (liveStore && !room.home) {
      Promise.resolve(room.writing).then(() => liveStore.remove(room.teacherId, room.code))
        .catch(err => console.error(`Forgetting room ${room.code} failed:`, err.message));
    }
  }

  function attachHost(socket, room) {
    const old = room.hostSocket && room.hostSocket !== socket.id && io.sockets.sockets.get(room.hostSocket);
    if (old) { old.emit("host:replaced"); old.leave(`host:${room.code}`); old.data.hostOf = null; }
    room.hostSocket = socket.id;
    room.hostSeenAt = now();
    socket.data.hostOf = room.code;
    socket.join(`host:${room.code}`);
    // From now on this server owns the room, so its changes are kept.
    room.live = true;
    saveNow(room);
  }

  function detachPlayer(socket) {
    const ref = socket.data.player;
    socket.data.player = null;
    const room = ref && rooms.get(ref.code);
    if (!room) return;
    socket.leave(`players:${room.code}`);
    const p = room.players.get(ref.id);
    if (p && p.socketId === socket.id) { p.socketId = null; notify(room); }
  }

  // A class-list student's saved wallet and trophies, read as they join so the device dresses itself before it draws.
  // The lesson never waits on a broken database: the default looks will do until the next join.
  // undefined = couldn't be read (so the avatar the room already knows stays); null = nothing saved yet.
  const loadStudent = (room, studentId) => (getStudent && room.classId && studentId
    ? Promise.resolve().then(() => getStudent(room.ownerId, room.classId, studentId)).catch(() => undefined) : Promise.resolve(undefined));
  const avatarOf = worn => (worn && worn.avatar && ITEM_BY_ID[worn.avatar] ? ITEM_BY_ID[worn.avatar].emoji : null);
  function attachPlayer(socket, room, p, saved) {
    const guest = !p.studentId || !room.classId;
    const looks = guest ? null : wornLooks(saved, saved && saved.trophies);
    if (!guest && saved !== undefined) p.avatar = avatarOf(looks);
    detachPlayer(socket);
    const old = p.socketId && p.socketId !== socket.id && io.sockets.sockets.get(p.socketId);
    if (old) { old.emit("room:replaced"); old.leave(`players:${room.code}`); old.data.player = null; }
    p.socketId = socket.id;
    socket.data.player = { code: room.code, id: p.id };
    socket.leave(`lookup:${room.code}`);
    socket.join(`players:${room.code}`);
    notify(room);
    addToTeam(room, p.id);
    return {
      ok: true, token: p.token, name: p.name, guest, phase: room.phase, className: room.className, team: teamOf(room, p.id), round: roundFor(room, p.id),
      looks, ownLooks: room.ownLooks, home: room.home ? { host: room.home.name } : null,
      // stars to spend, for the lobby (null: a guest, or the wallet couldn't be read)
      balance: guest || saved === undefined ? null : balanceOf(saved),
    };
  }

  // The round a device should see: none in the lobby, otherwise its own view of the current round.
  const roundFor = (room, playerId) => {
    if (!room.round || room.phase === "lobby") return null;
    const view = playerView(room.round, playerId, now());
    if (room.home && room.phase === "reveal" && room.round.state === "over") view.missed = missedWords(room.round, playerId);
    return view;
  };
  const hostRound = room => room.round && {
    n: room.round.n, settings: room.round.settings, game: room.round.game, state: room.round.state, remainingMs: remainingMs(room.round, now()),
    teams: room.round.teams ? room.round.teams.count : 0, teamResult: room.round.teamResult || null,
    wall: room.round.coop ? wallView(room.round) : null, coopResult: room.round.coopResult || null,
    classFound: room.round.state === "over" && !room.round.aborted ? classFound(room.round) : null,
    standouts: room.round.state === "over" && !room.round.aborted ? standouts(room.round) : null,
  };
  // Each device gets its own copy (its own words, and whether it joined in time to play).
  function sendRound(room) {
    for (const p of players(room)) {
      const s = p.socketId && io.sockets.sockets.get(p.socketId);
      if (s) s.emit("round:state", roundFor(room, p.id));
    }
  }

  const clientIp = socket => (socket.handshake.headers["x-forwarded-for"] || socket.handshake.address || "").split(",")[0].trim();
  function tooManyFails(ip) {
    const f = lookupFails.get(ip);
    return f && f.until > now() && f.count >= LOOKUP_FAILS.max;
  }
  function recordFail(ip) {
    const f = lookupFails.get(ip);
    if (!f || f.until <= now()) lookupFails.set(ip, { count: 1, until: now() + LOOKUP_FAILS.windowMs });
    else f.count++;
  }

  // Every student message names a room code, so all of them count towards the guessing limit.
  // Checked against the guessing limit before the database is asked, and only well-formed codes are looked up.
  const validCode = c => c.length === CODE_LEN && [...c].every(ch => CODE_CHARS.includes(ch));
  const studentRoom = async (socket, code) => {
    const ip = clientIp(socket);
    if (tooManyFails(ip)) return { error: "too-many" };
    const c = normCode(code);
    const room = validCode(c) ? await roomByCode(c) : null;
    if (!room) { recordFail(ip); return { error: "no-room" }; }
    return { room };
  };

  const hostRoom = socket => {
    const room = socket.data.hostOf && rooms.get(socket.data.hostOf);
    if (room && room.hostSocket === socket.id) { room.hostSeenAt = now(); return room; }
    return null;
  };

  /*
   * Student sign-in (signin.js). A signed-in device has socket.data.student = { teacherId, classId, studentId, name, className, pass }
   * and listens on its class's channel. Its pass is kept by the device, so it stays signed in from one visit to the next.
   */
  // Who wants their trophies, word jar or shop: the class-list student in a game, or the student this device is signed in as.
  function whoAmI(socket) {
    const ref = socket.data.player;
    const room = ref && rooms.get(ref.code);
    const p = room && room.players.get(ref.id);
    if (p) return p.studentId && room.classId ? { teacherId: room.ownerId, classId: room.classId, studentId: p.studentId, room, p } : { error: "guest" };
    const s = socket.data.student;
    return s ? { teacherId: s.teacherId, classId: s.classId, studentId: s.studentId, room: null, p: null } : { error: "not-joined" };
  }
  // The game open for this class right now, if there is one.
  async function classRoom(ownerId, classId) {
    const open = lessonsOf(ownerId, classId)[0];
    const kept = open || !liveStore || !liveStore.byClass ? null : await loadOnce(`class:${ownerId}/${classId}`, () => liveStore.byClass(ownerId, classId));
    const room = await roomForTeacher(open ? open.teacherId : kept ? kept.teacherId : ownerId).catch(() => null);
    return room && room.classId === classId && room.ownerId === ownerId ? room : null;
  }
  function setStudent(socket, owner, name, className, pass) {
    const old = socket.data.student;
    if (old) socket.leave(classChannel(old.teacherId, old.classId));
    socket.data.student = { ...owner, name, className, pass };
    socket.join(classChannel(owner.teacherId, owner.classId));
  }
  // Signs this device in, and tells it its class's open game, its stars and its looks.
  async function signIn(socket, owner, className, name, pass) {
    setStudent(socket, owner, name, className, pass);
    const saved = getStudent ? await Promise.resolve().then(() => getStudent(owner.teacherId, owner.classId, owner.studentId)).catch(() => undefined) : null;
    const room = await classRoom(owner.teacherId, owner.classId);
    return {
      ok: true, pass, name, className, room: room ? room.code : null, ownLooks: room ? room.ownLooks : true,
      looks: saved === undefined ? null : wornLooks(saved, saved && saved.trophies),
      balance: saved === undefined ? null : balanceOf(saved),
    };
  }
  const newPass = (socket, owner) => signin.createPass(owner, deviceLabel(socket.handshake.headers["user-agent"]), now());
  // The student's secret pictures, now marked as shown (a class saved before sign-in existed is given them here).
  async function revealPin(owner, student) {
    let pin = student.pin;
    if (!validPin(pin)) pin = (await signin.resetPin(owner.teacherId, owner.classId, owner.studentId, newPin())).pin;
    if (!validPin(pin)) throw new Error("no secret pictures for this student");
    await signin.setSignin(owner.teacherId, owner.classId, owner.studentId, { pinShown: true, pinFails: 0, pinLockedUntil: 0 });
    return pin;
  }
  // A My apps class's pictures are a copy: only ones refreshed today are shown or practised (they may have been changed since).
  const stalePins = cls => cls.syncedAt !== undefined && now() - (cls.syncedAt || 0) > PINS_FRESH_MS;
  // Tapped their name in class on a device that isn't signed in: it's remembered, and the very first time the
  // student is shown their pictures. Joining the game never waits on this going wrong.
  async function rememberInClass(socket, room, student) {
    if (!signin || !room.classId) return {};
    try {
      const owner = { teacherId: room.ownerId, classId: room.classId, studentId: student.id };
      const [state, cls] = await Promise.all([signin.getSignin(owner.teacherId, owner.classId, owner.studentId), getClass(owner.teacherId, owner.classId)]);
      const full = cls && cls.students.find(s => s.id === student.id);
      if (!full) return {};
      const mine = !(shared && owner.teacherId === shared.owner);   // My apps gives out its own pictures
      const reveal = !stalePins(cls) && (validPin(full.pin) ? !state.pinShown : mine) ? await revealPin(owner, full) : null;
      const pass = await newPass(socket, owner);
      setStudent(socket, owner, full.name, cls.name, pass);
      return { pass, reveal };
    } catch (e) {
      console.error("Remembering a device failed:", e.message);
      return {};
    }
  }
  // Joining the class's game: practise the secret pictures (signin.js practiceMode). { pin, mode } or null.
  // Only in the lobby (never holding a student out of a round) and once per game.
  async function practiceFor(room, studentId, p) {
    if (!signin || !room.classId || room.home || room.phase !== "lobby" || p.pinDone) return null;
    try {
      const [state, cls] = await Promise.all([signin.getSignin(room.ownerId, room.classId, studentId), getClass(room.ownerId, room.classId)]);
      const full = cls && cls.students.find(s => s.id === studentId);
      if (!full || !state.pinShown || !validPin(full.pin) || stalePins(cls)) return null;
      const mode = practiceMode(state, now());
      return mode ? { pin: full.pin, mode } : null;
    } catch (e) {
      console.error("Picture practice failed:", e.message);
      return null;
    }
  }
  // The teacher signed out a device (deviceId: the hash of its pass), one student's devices, or the whole class.
  function signedOut(teacherId, classId, studentId = null, deviceId = null) {
    const ids = io.sockets.adapter.rooms.get(classChannel(teacherId, classId));
    for (const id of ids ? [...ids] : []) {
      const socket = io.sockets.sockets.get(id);
      const s = socket && socket.data.student;
      if (!s || (studentId && s.studentId !== studentId) || (deviceId && createHash("sha256").update(s.pass).digest("hex") !== deviceId)) continue;
      socket.data.student = null;
      socket.leave(classChannel(teacherId, classId));
      socket.emit("student:signed-out");
      // The home game this device is running ends with it (it would otherwise go on earning stars).
      const home = socket.data.hostOf && rooms.get(socket.data.hostOf);
      if (home && home.home) closeRoom(home);
    }
    // A student or a whole class signed out: their home games end too, even with no device connected right now.
    if (!deviceId) {
      for (const [key, code] of [...byHome]) {
        const room = rooms.get(code);
        if (room && room.ownerId === teacherId && room.classId === classId && (!studentId || room.home.studentId === studentId)) closeRoom(room);
        else if (!room) byHome.delete(key);
      }
    }
  }


  io.on("connection", socket => {
    // Every handler gets a validated payload and an ack it can always call; errors never reach the event loop.
    const on = (event, handler) => socket.on(event, async (...args) => {
      // A message sent with no data arrives as just the reply callback.
      const ack = args.findLast(a => typeof a === "function");
      const data = typeof args[0] === "function" ? undefined : args[0];
      const reply = ack || (() => {});
      const touched = () => [socket.data.hostOf, socket.data.player && socket.data.player.code];
      const before = touched();
      try { await handler(obj(data), reply); }
      catch (e) {
        if (e && e.code && e.status) return reply({ error: e.code });
        console.error(`${event}:`, e);
        reportServerError(e, { page: `socket:${event}`, context: { event } });
        reply({ error: "server-error" });
      }
      finally {
        // Whatever the message changed is kept (a device on the name grid isn't tied to a room yet, and changes nothing).
        for (const code of new Set([...before, ...touched()])) { const room = code && rooms.get(code); if (room) markDirty(room); }
      }
    });

    /* ---- the teacher's big screen ---- */
    on("host:open", async ({ idToken, classId, ownLooks }, ack) => {
      const teacher = await verifyTeacher(String(idToken || ""));
      let cls = null;
      if (classId != null) {
        if (typeof classId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(classId)) return ack({ error: "class-not-found" });
        cls = await (hostClass || getClass)(teacher.id, classId, String(idToken || ""));
        if (cls && cls.error) return ack({ error: cls.error });
        if (!cls) return ack({ error: "class-not-found" });
      }
      const existing = rooms.get(byTeacher.get(teacher.id));
      if (existing) closeRoom(existing, "replaced");
      const code = await freshCode();
      const room = {
        code, teacherId: teacher.id, ownerId: (cls && cls.ownerId) || teacher.id, hostSocket: null, classId: cls ? classId : null, className: cls ? cls.name : null,
        roster: cls ? cls.students.map(s => ({ id: s.id, name: s.name })) : null,
        players: new Map(), phase: "lobby", createdAt: now(), hostSeenAt: now(), round: null, roundNo: 0,
        ownLooks: ownLooks !== false, teams: null, coop: false, coopBest: (cls && cls.coopBest) || {},
      };
      rooms.set(code, room);
      byTeacher.set(teacher.id, code);
      attachHost(socket, room);
      tellClass(room);
      ack({ ok: true, room: hostView(room) });
    });

    // After a refresh or a dropped connection, the signed-in teacher gets their open room back.
    on("host:resume", async ({ idToken }, ack) => {
      const teacher = await verifyTeacher(String(idToken || ""));
      const room = await roomForTeacher(teacher.id);
      if (!room) return ack({ error: "no-room" });
      attachHost(socket, room);
      ack({ ok: true, room: hostView(room), round: hostRound(room) });
    });

    // A new round: the server builds the board and keeps the answers; devices get the letters only.
    on("host:start", async ({ settings, task: askTask }, ack) => {
      const room = hostRoom(socket);
      const wantTask = askTask === true;
      if (!room) return ack({ error: "no-room" });
      // At home the teacher's board comes first: until it's done, it's the only board a student can play.
      let task = null;
      if (room.home) {
        task = await readTask(room).catch(() => undefined);
        if (task === undefined) return ack({ error: "offline" });
        if (wantTask && !task) { notify(room); return ack({ error: "no-task" }); }
        if (!wantTask && task && !room.home.task.done) { notify(room); return ack({ error: "task-first" }); }
        if (!wantTask) task = null;
      }
      const picked = task ? task.settings : pickRoundSettings(settings);
      if (!picked) return ack({ error: "invalid settings" });
      // Building a board is the server's heaviest job: a home game (anyone signed in) can't ask for them back to back.
      if (room.home && room.startedAt && now() - room.startedAt < HOME_START_MS) return ack({ error: "slow-down" });
      room.startedAt = now();
      const game = task ? task.game : await makeGame(picked);
      if (game.error) return ack({ error: game.error });
      // The last round ran out of time but the big screen's "answers" message never arrived: it still counts.
      if (room.round && timeUp(room.round)) finishRound(room, room.round);
      room.round = newRound(++room.roundNo, picked, game, [...room.players.keys()]);
      room.round.id = randomBytes(10).toString("hex");  // the saved round's id, so a retried save can't count it twice
      if (task) room.round.task = task.id;
      // Who played, captured now so the saved record doesn't depend on who is still in the room later.
      room.round.who = new Map(players(room).map(p => [p.id, { studentId: p.studentId, name: p.name }]));
      // The teams as they stand now; moving someone mid-round only counts from the next round.
      if (room.teams) room.round.teams = { count: room.teams.count, of: new Map(room.teams.of) };
      if (room.coop) room.round.coop = { wall: new Map() };
      room.phase = "playing";
      sendRound(room);
      notify(room);
      saveNow(room);
      // At home the host is a player too, so its device never gets the answers before the round is over.
      if (room.home) {
        io.to(`players:${room.code}`).emit("room:phase", "playing");   // "Play again" goes straight from the answers to a new round
        homeCountdown(room, room.round);
        return ack({ ok: true, n: room.round.n });
      }
      ack({ ok: true, n: room.round.n, game, teams: room.round.teams ? room.round.teams.count : 0, coop: !!room.round.coop });
    });

    // The big screen runs the clock; the server mirrors it so it knows when to stop accepting words.
    on("host:clock", async ({ n, state, remainingMs: ms }, ack) => {
      const room = hostRoom(socket);
      if (!room || !room.round || room.round.n !== n) return ack({ error: "no-round" });
      if (!CLOCK_STATES.includes(state)) return ack({ error: "invalid state" });
      // Once the server has ended a round (its clock ran out), it can't be reopened: what's saved is what was played.
      if (room.round.save) return ack({ error: "round-over" });
      setClock(room.round, state, ms, now());
      watchClock(room, room.round);
      io.to(`players:${room.code}`).emit("round:clock", { n, state, remainingMs: remainingMs(room.round, now()) });
      saveNow(room);
      ack({ ok: true });
    });

    on("host:phase", async ({ phase }, ack) => {
      const room = hostRoom(socket);
      if (!room) return ack({ error: "no-room" });
      if (!PHASES.includes(phase)) return ack({ error: "invalid phase" });
      // Leaving a round early (back to the lobby) ends it for every device. If its time had already run out,
      // it finished normally (the "answers" message was lost), so it is saved, not thrown away.
      if (phase !== "playing" && room.round && room.round.state !== "over") {
        if (phase === "lobby" && !timeUp(room.round)) room.round.aborted = true;
        else finishRound(room);
        if (room.round.state !== "over") setClock(room.round, "over", 0, now());
      }
      if (phase === "reveal") { finishRound(room); if (!room.round || !room.round.aborted) { finishTeams(room); finishCoop(room); sendClassFound(room); } }
      const changed = room.phase !== phase;
      room.phase = phase;
      io.to(`players:${room.code}`).emit("room:phase", phase);
      if (changed) sendRound(room);
      notify(room);
      saveNow(room);
      ack({ ok: true });
    });

    // The teacher switched "Let students use their own looks" in Settings: every device follows straight away.
    on("host:own-looks", async ({ on: ownLooks }, ack) => {
      const room = hostRoom(socket);
      if (!room) return ack({ error: "no-room" });
      if (typeof ownLooks !== "boolean") return ack({ error: "invalid" });
      room.ownLooks = ownLooks;
      io.to(`players:${room.code}`).emit("room:looks", { ownLooks });
      notify(room);
      ack({ ok: true });
    });

    // Teams mode on (2–6 teams, shared out afresh: also the Shuffle button) or off (0).
    on("host:teams", async ({ count }, ack) => {
      const room = hostRoom(socket);
      if (!room) return ack({ error: "no-room" });
      if (count === 0) room.teams = null;
      else if (Number.isInteger(count) && count >= MIN_TEAMS && count <= MAX_TEAMS) { shareOutTeams(room, count); room.coop = false; }
      else return ack({ error: "invalid teams" });
      sendTeams(room);
      notify(room);
      saveNow(room);
      ack({ ok: true });
    });

    // Class together on or off. It replaces teams: the whole class is one team.
    on("host:coop", async ({ on: coop }, ack) => {
      const room = hostRoom(socket);
      if (!room) return ack({ error: "no-room" });
      if (typeof coop !== "boolean") return ack({ error: "invalid" });
      room.coop = coop;
      if (coop && room.teams) { room.teams = null; sendTeams(room); }
      notify(room);
      saveNow(room);
      ack({ ok: true });
    });

    on("host:team-move", async ({ playerId, team }, ack) => {
      const room = hostRoom(socket);
      if (!room || !room.teams) return ack({ error: "no-teams" });
      if (!room.players.has(playerId)) return ack({ error: "no-player" });
      if (!Number.isInteger(team) || team < 0 || team >= room.teams.count) return ack({ error: "invalid team" });
      room.teams.of.set(playerId, team);
      const p = room.players.get(playerId), s = p.socketId && io.sockets.sockets.get(p.socketId);
      if (s) s.emit("player:team", team);
      notify(room);
      ack({ ok: true });
    });

    // The big screen has reached "Which team won?": now the devices can see it too.
    on("host:teams-reveal", async ({ n }, ack) => {
      const room = hostRoom(socket);
      const round = room && room.round;
      if (!round || round.n !== n || !round.teams) return ack({ error: "no-round" });
      if (!round.teamsShown) {
        round.teamsShown = true;
        if (round.teamResult) io.to(`players:${room.code}`).emit("round:teams", round.teamResult);
      }
      ack({ ok: true });
    });

    on("host:kick", async ({ playerId }, ack) => {
      const room = hostRoom(socket);
      if (!room) return ack({ error: "no-room" });
      const p = room.players.get(playerId);
      if (!p) return ack({ error: "no-player" });
      room.players.delete(p.id);
      if (room.teams) room.teams.of.delete(p.id);
      if (room.round) { room.round.found.delete(p.id); room.round.eligible.delete(p.id); room.round.who && room.round.who.delete(p.id); }
      const s = p.socketId && io.sockets.sockets.get(p.socketId);
      if (s) { s.emit("room:kicked"); s.leave(`players:${room.code}`); s.data.player = null; }
      notify(room);
      saveNow(room);
      ack({ ok: true });
    });

    on("host:close", async (_, ack) => {
      const room = hostRoom(socket);
      if (room) closeRoom(room);
      socket.data.hostOf = null;
      ack({ ok: true });
    });

    /* ---- home games (see "home games" above) ---- */
    // Opens this student's home game, or picks it up again (after a refresh, or on another of their devices).
    // The device is its host and joins it as the student; the reply is the same as a join's, plus the host's view.
    on("home:open", async (_, ack) => {
      const s = socket.data.student;
      if (!s) return ack({ error: "signed-out" });
      const cls = await getClass(s.teacherId, s.classId);
      const student = cls && cls.students.find(x => x.id === s.studentId);
      if (!student) return ack({ error: "signed-out" });
      if (cls.homePlay === false) return ack({ error: "home-off" });
      const key = homeKey(s.teacherId, s.classId, student.id);
      let room = rooms.get(byHome.get(key));
      if (!room) {
        const code = await freshCode();
        room = {
          code, teacherId: s.teacherId, ownerId: s.teacherId, hostSocket: null, classId: s.classId, className: `${student.name}'s game`,
          roster: null, homeRoster: cls.students.map(x => ({ id: x.id, name: x.name })),
          players: new Map(), phase: "lobby", createdAt: now(), hostSeenAt: now(), round: null, roundNo: 0,
          ownLooks: true, teams: null, coop: false, coopBest: {}, home: { studentId: student.id, name: student.name, task: null, done: new Set() },
        };
        rooms.set(code, room);
        byHome.set(key, code);
      }
      const [saved] = await Promise.all([loadStudent(room, student.id), readTask(room).catch(() => null)]);
      if (rooms.get(room.code) !== room) return ack({ error: "no-room" });
      attachHost(socket, room);
      let p = players(room).find(x => x.studentId === student.id);
      if (p) p.token = newToken();
      else {
        p = { id: newToken(), name: student.name, studentId: student.id, token: newToken(), socketId: null, avatar: null };
        room.players.set(p.id, p);
      }
      const out = attachPlayer(socket, room, p, saved);
      ack({ ...out, code: room.code, host: hostView(room) });
    });

    /* ---- student sign-in: class code, name, secret pictures; then the device is remembered ---- */
    on("student:resume", async ({ pass }, ack) => {
      const p = typeof pass === "string" && pass ? pass : passFromCookie(socket.handshake.headers.cookie);
      if (!signin || !p) return ack({ error: "signed-out" });
      const owner = await signin.passOwner(p, now());
      const cls = owner && await getClass(owner.teacherId, owner.classId);
      const student = cls && cls.students.find(s => s.id === owner.studentId);
      // Signed out by the teacher, or no longer on the class list.
      if (!student) { if (owner && !(shared && owner.teacherId === shared.owner)) Promise.resolve().then(() => signin.forgetPass(p)).catch(() => {}); return ack({ error: "signed-out" }); }
      ack(await signIn(socket, owner, cls.name, student.name, p));
    });

    // Class codes count towards the same guessing limit as game codes.
    const classFromCode = async code => {
      const ip = clientIp(socket);
      if (tooManyFails(ip)) return { error: "too-many" };
      const c = cleanClassCode(code);
      const ref = signin && validClassCode(c) ? await signin.classByCode(c) : null;
      const cls = ref && await getClass(ref.teacherId, ref.classId);
      if (!cls) { recordFail(ip); return { error: "no-class" }; }
      return { teacherId: ref.teacherId, cls };
    };

    // Class codes for My apps' classes are looked up there (it counts the wrong pictures too). Only a code no older WordShake class has.
    const sharedCode = async code => {
      const ip = clientIp(socket), c = cleanClassCode(code);
      if (!shared || !validClassCode(c) || tooManyFails(ip) || await signin.classByCode(c)) return null;
      const r = await shared.join(c, ip);
      if (r.error === "no-class") recordFail(ip);
      return { ...r, code: c, ip };
    };

    on("student:class", async ({ code }, ack) => {
      const my = await sharedCode(code);
      if (my) return ack(my.error ? { error: my.error } : { ok: true, className: my.cls.name, roster: my.cls.students.map(s => ({ id: s.id, name: s.name })) });
      const { cls, error } = await classFromCode(code);
      if (error) return ack({ error });
      ack({ ok: true, className: cls.name, roster: cls.students.map(s => ({ id: s.id, name: s.name })) });
    });

    // Without pin: { error: "need-pin" } (or "locked"), unless the student has never seen their pictures: then the
    // class code is enough and they're shown them ({ reveal }), in class or not (a student away on game day still gets in).
    on("student:signin", async ({ code, studentId, pin }, ack) => {
      const my = await sharedCode(code);
      if (my) {
        if (my.error) return ack({ error: my.error });
        const student = my.cls.students.find(s => s.id === studentId);
        if (!student) return ack({ error: "no-student" });
        // Still learning: My apps sends the pictures to copy ({ error: "need-pin", pictures }).
        const r = await shared.pick(my.code, student.id, pin === undefined || pin === null ? null : pin, my.ip);
        if (r.error === "need-pin") socket.data.learning = r.pictures ? student.id : null;
        if (r.error) { if (r.error === "wrong-pin") recordFail(my.ip); return ack(r); }
        const owner = { teacherId: shared.owner, classId: my.cls.id, studentId: student.id };
        const state = await signin.getSignin(owner.teacherId, owner.classId, owner.studentId);
        await signin.setSignin(owner.teacherId, owner.classId, owner.studentId, { pinShown: true, ...(socket.data.learning === student.id ? {} : signedInFromMemory(state, now())) });
        return ack(await signIn(socket, owner, my.cls.name, student.name, await newPass(socket, owner)));
      }
      const { teacherId, cls, error } = await classFromCode(code);
      if (error) return ack({ error });
      const student = cls.students.find(s => s.id === studentId);
      if (!student) return ack({ error: "no-student" });
      const owner = { teacherId, classId: cls.id, studentId: student.id };
      const state = await signin.getSignin(teacherId, cls.id, student.id);
      if (!state.pinShown || !validPin(student.pin)) {
        const reveal = await revealPin(owner, student);
        const pass = await newPass(socket, owner);
        return ack({ ...await signIn(socket, owner, cls.name, student.name, pass), reveal, practice: { pin: reveal, mode: "first" } });
      }
      if (pin === undefined || pin === null) {
        const until = state.pinLockedUntil || 0;
        return ack(until > now() ? { error: "locked", until } : { error: "need-pin" });
      }
      const check = checkPin(state, pin, student.pin, now());
      if (check.patch) await signin.setSignin(teacherId, cls.id, student.id, check.ok ? { ...check.patch, ...signedInFromMemory(state, now()) } : check.patch);
      if (!check.ok) {
        if (check.patch) recordFail(clientIp(socket));
        return ack(check.error === "locked" ? { error: "locked", until: check.until } : { error: "wrong-pin", left: check.left });
      }
      const pass = await newPass(socket, owner);
      ack(await signIn(socket, owner, cls.name, student.name, pass));
    });

    // A practice of the secret pictures is finished. mode: the one practiceFor gave (or "first");
    // fromMemory: right first go without asking to see them. It's practice, so the device's word is taken.
    on("student:practised", async ({ mode, fromMemory }, ack) => {
      const who = whoAmI(socket);
      if (who.error) return ack({ error: who.error });
      if (!signin || !["first", "shown", "memory"].includes(mode)) return ack({ error: "bad-practice" });
      if (socket.data.practisedAt && now() - socket.data.practisedAt < 2000) return ack({ error: "slow-down" });
      socket.data.practisedAt = now();
      if (who.p) who.p.pinDone = true;
      try {
        const state = await signin.getSignin(who.teacherId, who.classId, who.studentId);
        await signin.setSignin(who.teacherId, who.classId, who.studentId, practised(state, mode, fromMemory === true, now()));
        ack({ ok: true });
      } catch (e) {
        ack({ error: "offline" });
      }
    });

    // Forgets this device's pass, even if the device was already signed out here (by the teacher, say).
    on("student:signout", async ({ pass }, ack) => {
      const s = socket.data.student;
      socket.data.student = null;
      if (s) socket.leave(classChannel(s.teacherId, s.classId));
      const p = (s && s.pass) || (typeof pass === "string" && pass) || passFromCookie(socket.handshake.headers.cookie);
      if (signin && p) await Promise.resolve().then(() => signin.forgetPass(p)).catch(() => {});
      ack({ ok: true });
    });


    /* ---- student devices ---- */
    on("player:lookup", async ({ code }, ack) => {
      const { room, error } = await studentRoom(socket, code);
      if (error) return ack({ error });
      socket.join(`lookup:${room.code}`);
      ack({ ok: true, room: lookupView(room) });
    });

    // A class-list student joins: by tapping their name (studentId), or as the student this device is signed in as (me).
    // A device that tapped a name and isn't signed in yet is remembered from now on (remember: true),
    // and the very first time, the student is shown their secret pictures (their teacher is in the room).
    on("player:join", async ({ code, studentId, guestName, me, remember }, ack) => {
      const { room, error } = await studentRoom(socket, code);
      if (error) return ack({ error });
      if (me === true) {
        const s = socket.data.student;
        if (!s) return ack({ error: "signed-out" });
        if (s.teacherId !== room.ownerId || s.classId !== room.classId) return ack({ error: "not-your-class" });
        studentId = s.studentId;
      }
      if (studentId != null) {
        // A home game shows no names (parents and friends join it), so only a signed-in classmate can join as themselves.
        const list = room.home ? (me === true ? room.homeRoster : null) : room.roster;
        const student = list && list.find(s => s.id === studentId);
        if (!student) return ack({ error: "no-student" });
        const saved = await loadStudent(room, student.id);
        if (rooms.get(room.code) !== room) return ack({ error: "no-room" });   // closed while it was being read
        const existing = players(room).find(p => p.studentId === student.id);
        // One device per name. A device that dropped out can be replaced by a new one, which takes over the name.
        if (existing && existing.socketId && existing.socketId !== socket.id) return ack({ error: "already-in" });
        let p = existing;
        if (p) p.token = newToken();
        else {
          p = { id: newToken(), name: student.name, studentId: student.id, token: newToken(), socketId: null, avatar: null };
          room.players.set(p.id, p);
        }
        const out = attachPlayer(socket, room, p, saved);
        if (me !== true && remember === true && !room.home) Object.assign(out, await rememberInClass(socket, room, student));
        const practice = out.reveal ? { pin: out.reveal, mode: "first" } : await practiceFor(room, student.id, p);
        if (practice) out.practice = practice;
        return ack(out);
      }
      const clean = cleanGuestName(guestName);
      if (!clean) return ack({ error: "bad-name" });
      const taken = [...players(room).map(p => p.name), ...(room.roster || room.homeRoster || []).map(s => s.name)];
      const p = { id: newToken(), name: uniqueName(clean, taken), studentId: null, token: newToken(), socketId: null, avatar: null };
      room.players.set(p.id, p);
      ack(attachPlayer(socket, room, p, null));
    });

    // A device that joined before (saved token) comes straight back, e.g. after the iPad slept.
    // remember: as player:join; a device that was in the game before it was signed in is remembered (and shown its pictures) now.
    on("player:rejoin", async ({ code, token, remember }, ack) => {
      const { room, error } = await studentRoom(socket, code);
      if (error) return ack({ error });
      const find = () => typeof token === "string" && players(room).find(x => x.token === token);
      const p = find();
      if (!p) return ack({ error: "no-player" });
      const saved = await loadStudent(room, p.studentId);
      // Closed, kicked, or taken over by another device while the wallet was being read.
      if (rooms.get(room.code) !== room || find() !== p) return ack({ error: "no-player" });
      const out = attachPlayer(socket, room, p, saved);
      const student = p.studentId != null && !room.home && room.roster && room.roster.find(s => s.id === p.studentId);
      if (student && remember === true && !socket.data.student) Object.assign(out, await rememberInClass(socket, room, student));
      const practice = out.reveal ? { pin: out.reveal, mode: "first" } : student ? await practiceFor(room, student.id, p) : null;
      if (practice) out.practice = practice;
      ack(out);
    });

    on("player:word", async ({ n, word }, ack) => {
      const ref = socket.data.player;
      const room = ref && rooms.get(ref.code);
      if (!room || !room.players.has(ref.id)) return ack({ error: "not-joined" });
      // Still allowed just after the answers appear: checkWord's grace window decides whether it counts.
      if (!room.round || room.round.n !== n || room.phase === "lobby") return ack({ result: "late" });
      const out = await checkWord(room.round, ref.id, word, now(), isRealWord);
      if (out.result === "ok" && room.round.coop) sendWall(room);   // a new word drops in, a repeat makes it grow
      ack(out);
    });

    // A stuck student's device asks for a hint; the server decides whether it's due and which word to show.
    on("player:hint", async ({ n }, ack) => {
      const ref = socket.data.player;
      const room = ref && rooms.get(ref.code);
      if (!room || !room.players.has(ref.id)) return ack({ error: "not-joined" });
      if (!room.round || room.round.n !== n || room.phase !== "playing") return ack({ result: "late" });
      ack(giveHint(room.round, ref.id, now()));
    });

    // A student's own trophies, stickers and teacher awards (never anyone else's).
    on("player:trophies", async (_, ack) => {
      const who = whoAmI(socket);
      if (who.error) return ack({ error: who.error });
      if (socket.data.trophiesAt && now() - socket.data.trophiesAt < 2000) return ack({ error: "slow-down" });
      socket.data.trophiesAt = now();
      const saved = getStudent ? await Promise.resolve().then(() => getStudent(who.teacherId, who.classId, who.studentId)).catch(() => null) : null;
      ack({ ok: true, summary: { ...emptySummary(), ...(saved || {}), awards: (saved && saved.awards) || [] } });
    });

    // The word jar: every different word this student has found in a saved round, with when (shared/wordbank.js).
    on("player:words", async (_, ack) => {
      const who = whoAmI(socket);
      if (who.error) return ack({ error: who.error });
      if (socket.data.wordsAt && now() - socket.data.wordsAt < 2000) return ack({ error: "slow-down" });
      socket.data.wordsAt = now();
      const bank = getWords ? await Promise.resolve().then(() => getWords(who.teacherId, who.classId, who.studentId)).catch(() => null) : {};
      if (!bank) return ack({ error: "not-loaded" });
      ack({ ok: true, bank });
    });

    /*
     * The shop (docs/SHOP.md). Only a class-list student has a wallet; the database decides every buy and equip in
     * one transaction, so this only checks who's asking and when. Buying and wearing are for the lobby, not mid-round.
     * Each message has its own limit, so buying something and then wearing it straight away isn't held up.
     */
    const shopper = (key, ms) => {
      const who = whoAmI(socket);
      if (who.error) return who;
      if (key !== "shopAt" && who.room && who.room.phase !== "lobby") return { error: "not-now" };
      if (socket.data[key] && now() - socket.data[key] < ms) return { error: "slow-down" };
      socket.data[key] = now();
      return who;
    };

    on("player:shop", async (_, ack) => {
      const { teacherId, classId, studentId, error } = shopper("shopAt", 2000);
      if (error) return ack({ error });
      const saved = getStudent ? await getStudent(teacherId, classId, studentId) : null;
      const trophies = (saved && saved.trophies) || {};
      ack({ ok: true, wallet: walletOut(saved || {}), trophies, worn: wornLooks(saved, trophies), seasons: openSeasons(now()) });
    });

    // A bought item isn't worn until the student chooses to wear it.
    on("player:buy", async ({ id }, ack) => {
      const { teacherId, classId, studentId, error } = shopper("buyAt", 1000);
      if (error) return ack({ error });
      if (typeof id !== "string" || !ITEM_BY_ID[id] || !buyItem) return ack({ error: "no-item" });
      ack(await buyItem(teacherId, classId, studentId, id, now()));
    });

    // Wearing something (or null: the default look). A new avatar shows in the big-screen lobby straight away.
    on("player:equip", async ({ slot, id }, ack) => {
      const { teacherId, classId, studentId, room, p, error } = shopper("equipAt", 500);
      if (error) return ack({ error });
      if ((id !== null && typeof id !== "string") || !equipItem) return ack({ error: "no-item" });
      const out = await equipItem(teacherId, classId, studentId, slot, id);
      if (out.ok && p) {
        const avatar = avatarOf(out.worn);
        if (p.avatar !== avatar) { p.avatar = avatar; notify(room); }
      }
      ack(out);
    });

    // "That's not me": frees the name for its owner.
    on("player:leave", async (_, ack) => {
      const ref = socket.data.player;
      const room = ref && rooms.get(ref.code);
      const removed = room && room.players.delete(ref.id);
      if (removed && room.teams) room.teams.of.delete(ref.id);
      detachPlayer(socket);
      if (removed) notify(room);
      ack({ ok: true });
    });

    socket.on("disconnect", () => {
      detachPlayer(socket);
      const room = socket.data.hostOf && rooms.get(socket.data.hostOf);
      if (room && room.hostSocket === socket.id) { room.hostSocket = null; room.hostSeenAt = now(); }
    });
  });

  /*
   * The server is stopping (a deploy, or the host putting it to sleep). Finished rounds are saved now, then every room
   * is kept, so after the restart the big screen and the devices carry on, even mid-round.
   * A round still being played whose room can't be kept (no database, or the write failed) is saved as it stands,
   * marked as cut short, rather than lost.
   */
  async function shutdown() {
    const cutShort = room => {
      const round = room.round;
      if (!round || round.aborted || round.save || round.state === "countdown") return;
      if (!timeUp(round)) round.cutShort = true;
      finishRound(room, round, { grace: false });
    };
    for (const room of rooms.values()) {
      if (room.round && timeUp(room.round)) finishRound(room, room.round, { grace: false });
      else if (!liveStore || room.home) cutShort(room);
    }
    for (const room of rooms.values()) if (room.round && room.round.save === "pending") flushRound(room, room.round);
    for (const job of unsaved) { unsaved.delete(job); runSave(job); }
    await saveRuns;
    if (liveStore) {
      const live = [...rooms.values()].filter(r => r.live);
      const kept = await Promise.all(live.map(r => saveNow(r)));
      live.forEach((room, i) => { if (!kept[i]) cutShort(room); });
      for (const room of live) if (room.round && room.round.save === "pending") flushRound(room, room.round);
      await saveRuns;
    }
    return unsaved.size;
  }

  function sweep() {
    const t = now();
    for (const room of [...rooms.values()]) {
      const gone = room.home ? HOME_GONE_MS : HOST_GONE_MS;
      if (t - room.createdAt > MAX_AGE_MS || (!room.hostSocket && t - room.hostSeenAt > gone)) closeRoom(room, "expired");
    }
    for (const [ip, f] of lookupFails) if (f.until <= t) lookupFails.delete(ip);
    // Kept rooms nobody came back to after a restart (their names and words) go once they're past a school day.
    if (liveStore && liveStore.removeOlder && t - lastTidy >= TIDY_MS) {
      lastTidy = t;
      Promise.resolve().then(() => liveStore.removeOlder(t - MAX_AGE_MS))
        .catch(err => console.error("Tidying kept rooms failed:", err.message));
    }
  }
  let lastTidy = 0;
  const timer = setInterval(sweep, 10 * 60 * 1000);
  timer.unref();

  // A teacher gave or took away an award: tell that student's device, so an open trophy cabinet refreshes.
  function rewardsChanged(teacherId, classId, studentId) {
    const told = new Set();
    for (const p of lessonsOf(teacherId, classId).flatMap(players)) {
      const s = p.studentId === studentId && p.socketId && io.sockets.sockets.get(p.socketId);
      if (s) { s.emit("player:rewards-changed"); told.add(s.id); }
    }
    // Signed in at home (not in a game).
    for (const id of io.sockets.adapter.rooms.get(classChannel(teacherId, classId)) || []) {
      const s = io.sockets.sockets.get(id);
      if (s && !told.has(id) && s.data.student && s.data.student.studentId === studentId) s.emit("player:rewards-changed");
    }
  }

  // A class was deleted: its open room closes (which forgets its kept copy), and a kept copy waiting for a restart goes too.
  async function classDeleted(teacherId, classId) {
    signedOut(teacherId, classId);
    const open = lessonsOf(teacherId, classId);
    for (const room of open) closeRoom(room);
    if (!liveStore) return;
    for (const room of open) await room.writing;
    const kept = liveStore.byClass ? () => liveStore.byClass(teacherId, classId) : () => liveStore.byTeacher(teacherId);
    for (let i = 0; i < 10; i++) {   // more than one teacher's room can be waiting
      const snap = await kept();
      if (!snap || snap.classId !== classId) return;
      await liveStore.remove(snap.teacherId, snap.code);
      if (!liveStore.byClass) return;
    }
  }

  // Is this class being played, or is a round of it still to be saved? (Its data mustn't be moved then.)
  async function classBusy(ownerId, classId) {
    const its = room => room.ownerId === ownerId && room.classId === classId;
    if ([...rooms.values()].some(its) || [...unsaved].some(job => its(job.room)) || savingFor(its)) return true;
    return !!(liveStore && liveStore.byClass && await liveStore.byClass(ownerId, classId));
  }
  // A class's data has moved to My apps ids: devices signed in to it carry on as the same student under the new ids.
  // (studentIds null: two My apps classes became one, and the students' ids stay.)
  function classMoved(from, to, studentIds) {
    const ids = io.sockets.adapter.rooms.get(classChannel(from.ownerId, from.classId));
    for (const id of ids ? [...ids] : []) {
      const socket = io.sockets.sockets.get(id), s = socket && socket.data.student;
      if (!s) continue;
      const studentId = studentIds ? studentIds[s.studentId] : s.studentId;
      if (studentId) setStudent(socket, { teacherId: to.ownerId, classId: to.classId, studentId }, s.name, s.className, s.pass);
      else { socket.data.student = null; socket.leave(classChannel(from.ownerId, from.classId)); socket.emit("student:signed-out"); }
    }
  }

  // A teacher is deleting their account: every class's room and devices go, and an open room of guests too.
  async function teacherDeleted(teacherId, classIds) {
    for (const classId of classIds) await classDeleted(teacherId, classId);
    const open = rooms.get(byTeacher.get(teacherId));
    if (open) closeRoom(open);
    await (open && open.writing);
  }

  // Two My apps copies of one student became one: their devices carry on as the one that was kept.
  function studentJoined(ownerId, from, to) {
    for (const socket of io.sockets.sockets.values()) {
      const s = socket.data.student;
      if (s && s.teacherId === ownerId && s.studentId === from) s.studentId = to;
    }
  }
  return { rooms, sweep, studentJoined, rewardsChanged, signedOut, classDeleted, teacherDeleted, classBusy, classMoved, shutdown };
}
