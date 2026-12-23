import { pickWordOfGame } from "./lib/wordOfGame.js";
import { QUALITY } from "./lib/dice.js";
import { generateGame } from "./lib/generate.js";
import { loadDictionary } from "./lib/dictionary.js";
import { PH_STATS, SW_WORDS, resolveSound } from "./lib/phonics.js";
import { AuthError } from "./lib/auth-error.js";
import { PASS_COOKIE, PRACTICE_STREAK } from "./lib/signin.js";
import { AWARD_PRESETS, CUSTOM_AWARD_EMOJI, AWARD_LABEL_MAX, AWARDS_MAX } from "../shared/rewards.js";
import { randomBytes } from "crypto";
import { pickSettings, pickRoundSettings } from "./lib/settings.js";
import { homeRoundSettings } from "../shared/home.js";
import { pickClass, newPin, LIMITS } from "./lib/classes.js";
import { attachRooms } from "./lib/rooms.js";
import { RELAY } from "./lib/relay.js";

/*
 * Everything WordShake's server does, whatever runs it: the API routes and the live rooms.
 * Two hosts call this: server/index.js (Node, Express and Socket.IO, Firestore) and worker/server.js (Cloudflare:
 * a Durable Object with a small Express-like router, a Socket.IO-like layer over WebSockets, and D1).
 *   app       Express, or worker/mini-express.js
 *   io        a Socket.IO server, or worker/socket-server.js
 *   store     server/lib/store.js (Firestore) or worker/store-d1.js (D1): the same functions
 *   verifyTeacher(token) -> { id, name, email }, throws AuthError
 *   hostClass, shared   classes from My apps, on Cloudflare only (see server/lib/rooms.js and worker/my-apps.js)
 *   mw        { text, json }: body parsers (Express needs them; the Worker router parses bodies itself)
 * Returns { roomsApi, tidyClasses }: the host runs tidyClasses about once a day.
 */
export function buildServer({
  app, io, store, verifyTeacher, authConfigured, mw = {}, relayFetch = fetch, secureCookies = false,
  version = "0-dev", reportServerError = () => {}, hostClass = null, shared = null,
}) {
  const VERSION = version;
  const { storeReady, loadTeacher, saveSettings, listClasses, getClass, countClasses, createClass, updateClass, deleteClass, deleteTeacher, removeInactiveClasses, saveRound, listGames, deleteGame, GAMES_SHOWN, setHomeTask, clearHomeTask, homeTaskFor, homeTaskResults,
    getStudent, getWords, listSummaries, addAward, removeAward, buyItem, equipItem, liveRoomStore,
    classByCode, createPass, passOwner, forgetPass, listDevices, forgetDevices, getSignin, setSignin, listSignin, resetPin } = store;

  /*
   * Crash reports from the app (the AppReporter kit, see src/main.jsx), passed on to AppReporter so students' devices
   * only ever talk to WordShake, and a school filter that blocks the relay can't stop them.
   * Open to anyone, so: up to 100 per IP (a whole school can share one) per 10 minutes, and the relay checks and
   * cleans everything again. Only the first line is logged.
   */
  const reportsFrom = new Map();
  app.post("/api/report", mw.text, async (req, res) => {
    const ip = (req.get("x-forwarded-for") || req.ip || "").split(",")[0].trim(), t = Date.now();
    const r = reportsFrom.get(ip);
    if (!r || r.until <= t) reportsFrom.set(ip, { count: 1, until: t + 10 * 60 * 1000 });
    else if (++r.count > 100) return res.status(429).end();
    if (reportsFrom.size > 5000) for (const [k, v] of reportsFrom) if (v.until <= t) reportsFrom.delete(k);
    let report;
    try { report = JSON.parse(req.body); } catch { return res.status(400).end(); }
    if (!report || report.app !== "wordshake") return res.status(400).end();
    console.error(`Client ${String(report.kind).slice(0, 10)}: ${String(report.message || "").replace(/[^\x20-\x7E]/g, "?").slice(0, 200)}`);
    const out = await relayFetch(`${RELAY}/report`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: req.body, signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!out) return res.status(502).end();   // the kit keeps it and tries again later
    res.status(out.status).type("json").send(await out.text().catch(() => "{}"));
  });

  if (mw.json) app.use(mw.json);

  // Kick off the dictionary load immediately so the first /api/game call doesn't stall.
  const dictPromise = loadDictionary();

  // Express 4 doesn't catch rejected promises, and an unhandled one would stop the server for every class.
  const route = handler => (req, res) => handler(req, res).catch(e => {
    console.error(e);
    reportServerError(e, { page: (req.route && req.route.path) || "", context: { method: req.method } });
    if (!res.headersSent) res.status(500).json({ error: "server-error" });
  });

  const teacherRoute = handler => route(async (req, res) => {
    if (!storeReady) return res.status(503).json({ error: "accounts-not-configured" });
    let teacher;
    try {
      teacher = await verifyTeacher((req.get("authorization") || "").replace(/^Bearer /, ""));
    } catch (e) {
      if (e instanceof AuthError) return res.status(e.status).json({ error: e.code });
      throw e;
    }
    await handler(req, res, teacher);
  });

  app.get("/api/status", route(async (req, res) => {
    const dict = await dictPromise;
    res.json({
      dictStatus: dict.status, dictCount: dict.words.length, phonicsStats: PH_STATS,
      accounts: storeReady && authConfigured,
      version: VERSION,
    });
  }));

  // Builds a board and its answers, or returns { error } for bad settings.
  async function makeGame({ size = 4, minLen = 3, phSound = null, phTicked = [], wordOfGame = false }) {
    if (![4, 5, 6].includes(size)) return { error: "invalid size" };
    if (![2, 3, 4].includes(minLen)) return { error: "invalid minLen" };
    const soundDef = resolveSound(phSound, phTicked);
    if (soundDef === undefined) return { error: "invalid sound" };

    // A target sound switches the whole round to the Sounds-Write word list; Off uses the full dictionary.
    let words, quality;
    if (soundDef) {
      words = SW_WORDS;
      quality = QUALITY.soundswrite[size];
    } else {
      const dict = await dictPromise;
      words = dict.words;
      quality = QUALITY[dict.status === "full" ? "full" : "fallback"][size];
    }
    const phon = soundDef && phTicked.length ? { soundId: phSound, ticked: new Set(phTicked) } : null;
    const game = generateGame(size, minLen, words, quality, phon);
    if (wordOfGame === true) game.solution.wordOfGame = pickWordOfGame(game.solution, minLen);
    return game;
  }

  // Any real word, used to tell a student "not on today's list" rather than "not a word" in a Sounds-Write round.
  let fullDictSet = null;
  const isRealWord = async w => {
    const dict = await dictPromise;
    fullDictSet ??= new Set(dict.words);
    return fullDictSet.has(w);
  };

  app.post("/api/game", route(async (req, res) => {
    const game = await makeGame(req.body || {});
    if (game.error) return res.status(400).json(game);
    res.json(game);
  }));

  app.get("/api/me", teacherRoute(async (req, res, teacher) => {
    res.json(await loadTeacher(teacher));
  }));

  app.put("/api/me/settings", teacherRoute(async (req, res, teacher) => {
    const settings = pickSettings(req.body);
    if (!settings) return res.status(400).json({ error: "invalid settings" });
    await saveSettings(teacher.id, settings);
    res.json({ ok: true });
  }));

  // Deleting a teacher's account: their rooms close first, then every class, their settings and their Google sign-in go.
  app.delete("/api/me", teacherRoute(async (req, res, teacher) => {
    const classes = await listClasses(teacher.id);
    await roomsApi.teacherDeleted(teacher.id, classes.map(c => c.id));
    await deleteTeacher(teacher.id);
    res.json({ ok: true });
  }));

  /* ---- class lists ---- */
  const validClassId = id => /^[A-Za-z0-9_-]{1,40}$/.test(id);
  // The class a teacher may open, and whose name its data is filed under (not theirs, for a class from My apps: worker/my-apps.js).
  const classFor = store.classFor || getClass;
  const own = (cls, teacher) => cls.ownerId || teacher.id;

  app.get("/api/classes", teacherRoute(async (req, res, teacher) => {
    res.json(await listClasses(teacher.id));
  }));

  app.post("/api/classes", teacherRoute(async (req, res, teacher) => {
    if (await countClasses(teacher.id) >= LIMITS.classes) return res.status(400).json({ error: "too-many-classes" });
    const cls = pickClass(req.body);
    if (cls.error) return res.status(400).json(cls);
    const out = await createClass(teacher.id, cls);
    if (out.error) return res.status(400).json(out);
    res.json(out);
  }));

  app.put("/api/classes/:id", teacherRoute(async (req, res, teacher) => {
    const existing = validClassId(req.params.id) && await getClass(teacher.id, req.params.id);
    if (!existing) return res.status(404).json({ error: "class-not-found" });
    const cls = pickClass(req.body, existing.students);
    if (cls.error) return res.status(400).json(cls);
    const out = await updateClass(teacher.id, existing.id, cls);
    if (out.error) return res.status(out.error === "class-not-found" ? 404 : 400).json(out);
    // A student taken off the list is signed out everywhere.
    const kept = new Set(cls.students.map(s => s.id));
    for (const s of existing.students.filter(s => !kept.has(s.id))) {
      await forgetDevices(teacher.id, existing.id, s.id);
      roomsApi.signedOut(teacher.id, existing.id, s.id);
    }
    res.json(out);
  }));

  app.delete("/api/classes/:id", teacherRoute(async (req, res, teacher) => {
    if (!validClassId(req.params.id)) return res.status(404).json({ error: "class-not-found" });
    await deleteClass(teacher.id, req.params.id);
    await roomsApi.classDeleted(teacher.id, req.params.id);
    res.json({ ok: true });
  }));

  /* ---- progress (teacher only): finished rounds for one class ---- */
  app.get("/api/classes/:id/games", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && await classFor(teacher.id, req.params.id);
    if (!cls) return res.status(404).json({ error: "class-not-found" });
    const [games, summaries] = await Promise.all([listGames(own(cls, teacher), cls.id), listSummaries(own(cls, teacher), cls.id)]);
    res.json({ class: cls, games, summaries, limit: GAMES_SHOWN });
  }));

  app.delete("/api/classes/:id/games/:gameId", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && validClassId(req.params.gameId) && await classFor(teacher.id, req.params.id);
    if (!cls) return res.status(404).json({ error: "not-found" });
    await deleteGame(own(cls, teacher), cls.id, req.params.gameId, { home: req.query.home === "1" });
    res.json({ ok: true });
  }));

  /* ---- the teacher's home game: one board for the class, played at home before a student's own boards ---- */
  app.get("/api/classes/:id/home-task", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && await classFor(teacher.id, req.params.id);
    if (!cls) return res.status(404).json({ error: "class-not-found" });
    res.json({ task: cls.homeTask, results: cls.homeTask ? await homeTaskResults(own(cls, teacher), cls.id, cls.homeTask.id) : {} });
  }));

  // A new board (everyone plays it, even those who finished the last one).
  app.put("/api/classes/:id/home-task", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && await classFor(teacher.id, req.params.id);
    if (!cls) return res.status(404).json({ error: "class-not-found" });
    // The board choices a student has at home, plus today's sound (Sounds-Write words only), which only the teacher sets.
    const board = homeRoundSettings(req.body), { phSound = null, phTicked = [], phBonus = false } = req.body || {};
    const settings = board && pickRoundSettings({ ...board, phSound, phTicked, phBonus });
    if (!settings) return res.status(400).json({ error: "invalid settings" });
    const game = await makeGame(settings);
    if (game.error) return res.status(400).json(game);
    const out = await setHomeTask(own(cls, teacher), cls.id, settings, game, Date.now());
    if (out.error) return res.status(404).json(out);
    res.json({ task: out.task, results: {} });
  }));

  app.delete("/api/classes/:id/home-task", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && await classFor(teacher.id, req.params.id);
    if (!cls) return res.status(404).json({ error: "class-not-found" });
    await clearHomeTask(own(cls, teacher), cls.id, Date.now());
    res.json({ ok: true });
  }));

  /* ---- teacher awards: given by hand from the Progress page, shown in the student's trophy cabinet ---- */
  app.post("/api/classes/:id/students/:sid/awards", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && await classFor(teacher.id, req.params.id);
    if (!cls || !cls.students.some(s => s.id === req.params.sid)) return res.status(404).json({ error: "student-not-found" });
    const { preset, label } = req.body || {};
    let award;
    if (preset === "custom") {
      const text = typeof label === "string" ? label.normalize("NFC").replace(/\s+/g, " ").trim() : "";
      if (!text || text.length > AWARD_LABEL_MAX) return res.status(400).json({ error: "award-label" });
      award = { emoji: CUSTOM_AWARD_EMOJI, label: text };
    } else {
      const p = AWARD_PRESETS.find(a => a.id === preset);
      if (!p) return res.status(400).json({ error: "award-label" });
      award = { emoji: p.emoji, label: p.label };
    }
    const out = await addAward(own(cls, teacher), cls.id, req.params.sid, { id: randomBytes(6).toString("base64url"), ...award, at: Date.now() }, AWARDS_MAX);
    if (out.error) return res.status(400).json(out);
    roomsApi.rewardsChanged(own(cls, teacher), cls.id, req.params.sid);
    res.json(out);
  }));

  app.delete("/api/classes/:id/students/:sid/awards/:awardId", teacherRoute(async (req, res, teacher) => {
    const { id, sid, awardId } = req.params;
    if (![id, sid].every(validClassId) || !/^[A-Za-z0-9_-]{1,20}$/.test(awardId)) return res.status(404).json({ error: "not-found" });
    const cls = await classFor(teacher.id, id);
    if (!cls) return res.status(404).json({ error: "not-found" });
    await removeAward(own(cls, teacher), id, sid, awardId);
    roomsApi.rewardsChanged(own(cls, teacher), id, sid);
    res.json({ ok: true });
  }));

  /*
   * ---- student sign-in (teacher only): each student's secret pictures, whether they've seen them, a wait after
   *      too many wrong tries, and the devices they're signed in on ----
   */
  const classStudent = async (teacher, req) => {
    const { id, sid } = req.params;
    if (![id, sid].every(validClassId)) return null;
    const cls = await classFor(teacher.id, id);
    return cls && cls.students.some(s => s.id === sid) ? cls : null;
  };

  app.get("/api/classes/:id/signin", teacherRoute(async (req, res, teacher) => {
    const cls = validClassId(req.params.id) && await classFor(teacher.id, req.params.id);
    if (!cls) return res.status(404).json({ error: "class-not-found" });
    const [states, devices] = await Promise.all([listSignin(own(cls, teacher), cls.id), listDevices(own(cls, teacher), cls.id)]);
    const t = Date.now();
    res.json({
      code: cls.code,
      students: cls.students.map(s => {
        const st = states[s.id] || {};
        return {
          id: s.id, name: s.name, pin: s.pin || null, shown: !!st.pinShown, learned: (st.pinStreak || 0) >= PRACTICE_STREAK,
          lockedUntil: st.pinLockedUntil && st.pinLockedUntil > t ? st.pinLockedUntil : 0,
          devices: devices.filter(d => d.studentId === s.id).map(({ studentId, ...d }) => d).sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0)),
        };
      }),
    });
  }));

  // New pictures: the student is shown them the next time they join in class. Their signed-in devices stay signed in.
  app.post("/api/classes/:id/students/:sid/pictures", teacherRoute(async (req, res, teacher) => {
    const cls = await classStudent(teacher, req);
    if (!cls) return res.status(404).json({ error: "student-not-found" });
    const out = await resetPin(own(cls, teacher), cls.id, req.params.sid, newPin());
    if (out.error) return res.status(404).json(out);
    res.json(out);
  }));

  app.post("/api/classes/:id/students/:sid/unlock", teacherRoute(async (req, res, teacher) => {
    const cls = await classStudent(teacher, req);
    if (!cls) return res.status(404).json({ error: "student-not-found" });
    await setSignin(own(cls, teacher), cls.id, req.params.sid, { pinFails: 0, pinLockedUntil: 0 });
    res.json({ ok: true });
  }));

  // Signs out one device, or all of a student's devices.
  app.delete("/api/classes/:id/students/:sid/devices/:deviceId?", teacherRoute(async (req, res, teacher) => {
    const cls = await classStudent(teacher, req);
    if (!cls) return res.status(404).json({ error: "student-not-found" });
    const deviceId = req.params.deviceId || null;
    if (deviceId && !/^[0-9a-f]{64}$/.test(deviceId)) return res.status(404).json({ error: "not-found" });
    await forgetDevices(own(cls, teacher), cls.id, req.params.sid, deviceId);
    roomsApi.signedOut(own(cls, teacher), cls.id, req.params.sid, deviceId);
    res.json({ ok: true });
  }));

  /*
   * A signed-in device's pass is also kept in a cookie: Safari clears what a page saves itself after a week or so
   * without a visit, which would quietly sign out a student who only plays now and then. The live connection
   * sends the cookie along, so a device whose saved pass was cleared still comes back signed in.
   */
  const passCookie = (pass, maxAge) => `${PASS_COOKIE}=${pass}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureCookies ? "; Secure" : ""}`;
  app.post("/api/student/remember", (req, res) => {
    const pass = req.body && req.body.pass;
    if (typeof pass !== "string" || !/^[A-Za-z0-9_-]{20,64}$/.test(pass)) return res.status(400).json({ error: "bad-pass" });
    res.set("Set-Cookie", passCookie(pass, 400 * 24 * 60 * 60)).json({ ok: true });   // 400 days: the most browsers allow
  });
  app.post("/api/student/forget", (req, res) => {
    res.set("Set-Cookie", passCookie("", 0)).json({ ok: true });
  });

  // The big screen calls this every few minutes while a room is open: Render's free plan puts the server to sleep
  // after 15 minutes without a web request, and a lesson's live connection alone may not count.
  app.get("/api/ping", (req, res) => res.set("Cache-Control", "no-store").json({ ok: true }));


  const roomsApi = attachRooms(io, {
    reportServerError,
    verifyTeacher: async token => {
      if (!storeReady) throw new AuthError(503, "accounts-not-configured");
      return verifyTeacher(token);
    },
    getClass,
    hostClass, shared,   // classes from My apps (worker/my-apps.js)
    makeGame,
    isRealWord,
    // Progress tracking never gets in the way of a lesson: a failed save is retried by the room in the background.
    saveRound: async (teacherId, classId, gameId, record, endedAt) => {
      if (!storeReady) return { status: "no-class" };
      return saveRound(teacherId, classId, gameId, record, endedAt);
    },
    saveHomeRound: async (teacherId, classId, gameId, record, endedAt) => {
      if (!storeReady) return { status: "no-class" };
      return saveRound(teacherId, classId, gameId, record, endedAt, { home: true });
    },
    getStudent: async (teacherId, classId, studentId) => (storeReady ? getStudent(teacherId, classId, studentId) : null),
    getWords: async (teacherId, classId, studentId) => (storeReady ? getWords(teacherId, classId, studentId) : {}),
    homeTaskFor: async (teacherId, classId, studentId) => (storeReady ? homeTaskFor(teacherId, classId, studentId) : null),
    // The shop: without a database there are no wallets, so nothing can be bought or worn.
    buyItem: async (...a) => (storeReady ? buyItem(...a) : { error: "no-item" }),
    equipItem: async (...a) => (storeReady ? equipItem(...a) : { error: "no-item" }),
    // Open rooms are kept in the database, so a restart (a deploy, or the free plan sleeping) doesn't close them.
    liveStore: storeReady ? liveRoomStore : null,
    // Student sign-in needs the database: without it, students join by tapping their name as before.
    signin: storeReady ? { classByCode, createPass, passOwner, forgetPass, getSignin, setSignin, resetPin } : null,
  });

  // Classes unused for 360 days are deleted: checked a minute after starting and then daily (the store makes sure it runs at most once a day).
  const tidyClasses = () => {
    if (!storeReady) return Promise.resolve();
    return removeInactiveClasses(Date.now())
      .then(async gone => { for (const c of gone) await roomsApi.classDeleted(c.teacherId, c.classId); if (gone.length) console.log(`Deleted ${gone.length} unused class(es)`); })
      .catch(err => console.error("Deleting unused classes failed:", err.message));
  };

  return { roomsApi, tidyClasses };
}
