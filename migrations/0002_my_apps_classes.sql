-- Classes from My apps (worker/shared-store.js). They're filed under the fixed owner '@myapps', so every teacher of a
-- class shares its rows, and their student rows are filed by student id alone (class_id '*').
ALTER TABLE classes ADD COLUMN acct_code TEXT;       -- a My apps class's code (My apps checks it; 'code' stays empty)
ALTER TABLE classes ADD COLUMN synced_at INTEGER;    -- when its students and pictures were last read from My apps
ALTER TABLE classes ADD COLUMN moved_to TEXT;        -- an older class that has moved: its My apps class id. Hidden, kept 30 days
ALTER TABLE classes ADD COLUMN moved_at INTEGER;

-- Which My apps classes each teacher may open, as My apps last said.
CREATE TABLE class_access (
  teacher_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  mine INTEGER NOT NULL DEFAULT 1,
  boss INTEGER NOT NULL DEFAULT 0,       -- the class's owner, or a super admin of its school
  shared INTEGER NOT NULL DEFAULT 0,     -- other apps use it too: removing it here only takes it off this teacher's list
  can_delete INTEGER NOT NULL DEFAULT 0,
  plan TEXT,
  owner_name TEXT,
  levels TEXT,                           -- JSON [year levels]
  size INTEGER,
  hidden INTEGER NOT NULL DEFAULT 0,     -- the teacher took it off their WordShake list
  seen_at INTEGER,
  PRIMARY KEY (teacher_id, class_id)
);
CREATE INDEX access_by_class ON class_access (class_id);

-- A moved class's old student ids and the My apps ids they became.
CREATE TABLE id_map (
  old_teacher TEXT NOT NULL,
  old_class TEXT NOT NULL,
  old_id TEXT NOT NULL,
  new_id TEXT NOT NULL,
  PRIMARY KEY (old_teacher, old_class, old_id)
);
CREATE INDEX id_map_new ON id_map (new_id);

ALTER TABLE sessions ADD COLUMN acct_token TEXT;     -- My apps' own token for this teacher (an hour), for reading and editing classes
ALTER TABLE sessions ADD COLUMN acct_until INTEGER;
ALTER TABLE student_passes ADD COLUMN expires_at INTEGER;   -- set for a sign-in from the My apps locker (a shared device)
