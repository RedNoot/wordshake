-- WordShake on Cloudflare D1. One row per Firestore document (see worker/store-d1.js).
-- Teacher ids are Accounts (My apps) teacher ids. firebase_uid remembers the teacher's old id, for the copy from Firestore.

CREATE TABLE teachers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  settings TEXT,                         -- JSON: the teacher's saved game settings
  firebase_uid TEXT UNIQUE,
  created_at INTEGER,
  last_seen_at INTEGER
);

CREATE TABLE classes (
  teacher_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT,                             -- the class code students type; unique across WordShake
  students TEXT NOT NULL DEFAULT '[]',   -- JSON [{ id, name, pin }]
  coop_best TEXT,                        -- JSON { [coopKey]: { words, points, at } }
  home_play INTEGER NOT NULL DEFAULT 1,
  home_task TEXT,                        -- JSON { id, settings, tiles, setAt }, without the answers
  active_at INTEGER,                     -- last made, edited or played (ms); unused for 360 days = deleted
  created_at INTEGER,
  updated_at INTEGER,
  ver INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (teacher_id, id)
);
CREATE UNIQUE INDEX classes_code ON classes (code) WHERE code IS NOT NULL;
CREATE INDEX classes_active ON classes (active_at);

-- A student's summary, wallet, awards, word bank, home game results and secret-picture state, as JSON.
CREATE TABLE students (
  teacher_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  ver INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (teacher_id, class_id, id)
);

-- Finished rounds: lessons (home = 0) and students' home games (home = 1).
CREATE TABLE games (
  teacher_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  home INTEGER NOT NULL DEFAULT 0,
  id TEXT NOT NULL,
  ended_at INTEGER,
  record TEXT NOT NULL,                  -- JSON: the round (see roundRecord in server/lib/round.js)
  PRIMARY KEY (teacher_id, class_id, home, id)
);
CREATE INDEX games_by_time ON games (teacher_id, class_id, home, ended_at);

-- The teacher's home game: the whole board, answers and all.
CREATE TABLE home_tasks (
  teacher_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  id TEXT NOT NULL,
  set_at INTEGER,
  settings TEXT,
  game TEXT NOT NULL,
  PRIMARY KEY (teacher_id, class_id)
);

-- Signed-in student devices: only the SHA-256 of each device's pass.
CREATE TABLE student_passes (
  hash TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  device TEXT,
  created_at INTEGER,
  last_used_at INTEGER
);
CREATE INDEX passes_by_student ON student_passes (teacher_id, class_id, student_id);

-- Open rooms, so a restart doesn't end a lesson. One per teacher.
CREATE TABLE live_rooms (
  teacher_id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX live_rooms_code ON live_rooms (code);

-- Teacher sign-in sessions (My apps). Only the SHA-256 of the session token is kept.
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_by_teacher ON sessions (teacher_id);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);

-- Never holds a row: inserting one fails, which undoes the whole batch (worker/store-d1.js uses it to check
-- that nothing it read has changed before its writes land).
CREATE TABLE tx_guard (ok INTEGER CHECK (ok = 0));
