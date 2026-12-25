import { useEffect, useState } from "react";
import { T } from "./theme.js";
import { authFetch } from "./auth.js";
import { ClassSignin } from "./ClassSignin.jsx";
import { HomeTask } from "./HomeTask.jsx";
import { ClassPicker } from "./ClassPicker.jsx";
import { canEdit, classChanges, draftRows, forgetBack, peekBack, send, signInAgain } from "./myApps.js";
import { CLASS_CODE_MAX, cleanClassCode, suggestClassCode, validClassCode } from "../shared/pictures.js";

const MAX_STUDENTS = 60;

const btn = { background: "none", border: `1px solid ${T.faint}`, color: T.mist, borderRadius: 10, padding: "8px 14px", cursor: "pointer", fontSize: 15 };
const primary = { background: T.amber, color: T.ink, border: "none", borderRadius: 12, padding: "10px 22px", cursor: "pointer", fontSize: 17, fontWeight: 700 };
const input = { background: "rgb(var(--ws-fg) / .06)", border: `1px solid rgb(var(--ws-fg) / .18)`, color: "var(--ws-text)", borderRadius: 10, padding: "9px 12px", fontSize: 16, fontFamily: "inherit" };

const ERRORS = {
  "class-name": "Give the class a name (up to 40 characters).",
  "too-many-students": `A class can have up to ${MAX_STUDENTS} students.`,
  "too-many-classes": "You've reached the limit of 30 classes. Delete an old one first.",
  "class-not-found": "That class no longer exists. It may have been deleted in another tab.",
  "class-code": "A class code is 5 to 10 letters or numbers.",
  "code-taken": "Another class already uses that code. Try a different one.",
  "my-apps-down": "My apps isn't answering, so that didn't save. Try again in a minute.",
  "super-admin-only": "Your school's admin looks after this class list. Ask them to change it.",
  "class-full": "That's more students than one class can hold.",
  "app-not-on": "Your school hasn't switched WordShake on in My apps. Ask your school's admin.",
  "class-playing": "This class is playing right now. Try again when the game has finished.",
  "owner-only": "Only the class's own teacher or your school's admin can do that.",
};
const errorText = body => body.error === "duplicate-student" ? `"${body.name}" is in the list twice. Add an initial to tell them apart, e.g. "${body.name} R".`
  : body.error === "student-name" ? `"${body.name}" is too long (30 characters at most).`
  : ERRORS[body.error] || "That didn't save. Check your connection and try again.";

// Names from pasted text or a spreadsheet export. In a CSV with a header row, prefer the first-name column.
export function parseNames(text) {
  const rows = text.split(/\r?\n/).map(line => line.split(/[,\t;]/).map(c => c.trim().replace(/^"|"$/g, "").trim()));
  let col = 0, start = 0;
  if (rows.length && rows[0].length > 1) {
    const head = rows[0].map(c => c.toLowerCase());
    const pick = [/^(preferred|first|given) ?name$/, /^(name|student|student name|full name)$/].map(re => head.findIndex(h => re.test(h))).find(i => i >= 0);
    if (pick !== undefined) { col = pick; start = 1; }
  } else if (rows.length && /^(names?|students?|first ?names?)$/i.test(rows[0][0] || "")) start = 1;
  return rows.slice(start).map(r => r[col] || r.find(Boolean) || "").filter(Boolean);
}

/*
 * shared: this class is (or will be) the same one My apps has. Then only the changes are sent, and if My apps needs the
 * teacher to sign in again on the way, the draft waits in this tab and Save carries on from it.
 */
function Editor({ cls, shared, draft, onSaved, onCancel }) {
  const d = draft || {};
  const [name, setName] = useState(d.name ?? (cls ? cls.name : ""));
  const [code, setCode] = useState(d.code || (cls && cls.code) || suggestClassCode());
  const [rows, setRows] = useState(cls ? draftRows(cls, d) : []);
  const [homePlay, setHomePlay] = useState(d.homePlay ?? (!cls || cls.homePlay !== false));
  const [paste, setPaste] = useState((d.add || []).join("\n"));
  const [note, setNote] = useState(draft ? "You're signed in again. Your changes are still here: press Save." : "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const added = parseNames(paste);
  const total = rows.length + added.length;

  const readFile = async e => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 200_000) return setError("That file is too big for a class list. Save it as a .csv with just the names.");
    const names = parseNames(await file.text());
    if (!names.length) return setError("No names found in that file. Try saving it as a .csv, or paste the names instead.");
    setError("");
    setPaste(p => (p.trim() ? p.trim() + "\n" : "") + names.join("\n"));
  };

  const save = async () => {
    setError("");
    if (total > MAX_STUDENTS) return setError(ERRORS["too-many-students"]);
    if (!validClassCode(code)) return setError(ERRORS["class-code"]);
    setSaving(true);
    setNote("");
    if (shared) {
      if (cls && rows.some(s => !s.name.trim())) { setSaving(false); return setError("A student's name is empty. Type a name, or press ✕ to take them off the list."); }
      const change = cls ? classChanges(cls, { name, code, homePlay, rows, add: added }) : { name: name.trim(), code, homePlay, add: added };
      const r = await send(cls ? `/api/my-apps/classes/${cls.id}` : "/api/my-apps/classes", cls ? "PUT" : "POST", change);
      if (r.signIn) return signInAgain({ at: "edit", id: cls ? cls.id : null, draft: change });
      setSaving(false);
      if (!r.ok) return setError(errorText(r.body));
      const missed = [];
      const same = r.body.skipped || [];
      if (same.length) {
        // My apps shortens names to a first name and an initial, so two children can look the same: ask, then keep both.
        const both = window.confirm(`${r.body.class.name} already has the same first name and initial as: ${same.join(", ")}.\n\nIs this a different child? OK adds them with a name you can tell apart. Cancel leaves them out.`);
        const again = both && await send(`/api/my-apps/classes/${encodeURIComponent(r.body.class.id)}`, "PUT", { add: same, keepBoth: true });
        if (again && again.ok) return onSaved(again.body.class, "");
        missed.push(`Not added: ${same.join(", ")}.${both ? " Something went wrong. Open Edit and try again." : ""}`);
      }
      if (r.body.failed) missed.push("The class was made, but its students weren't added. Open Edit and add them again.");
      return onSaved(r.body.class, missed.join(" "));
    }
    const body = { name, code: code || null, homePlay, students: [...rows.map(({ id, name }) => ({ id, name })), ...added.map(n => ({ name: n }))] };
    const res = await authFetch(cls ? `/api/classes/${cls.id}` : "/api/classes", {
      method: cls ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch(() => null);
    const out = res && await res.json().catch(() => ({}));
    setSaving(false);
    if (!res || !res.ok) return setError(errorText(out || {}));
    onSaved(out);
  };

  return (
    <div className="ws-fade" style={{ display: "grid", gap: 16, width: "min(720px, 94vw)" }}>
      <h2 className="ws-display" style={{ margin: 0, fontSize: 30 }}>{cls ? `Edit ${cls.name}` : "New class"}</h2>
      <label style={{ display: "grid", gap: 6, color: T.mist, fontSize: 14 }}>
        Class name
        <input value={name} onChange={e => setName(e.target.value)} maxLength={40} placeholder="e.g. 3/4B" style={input} autoFocus={!cls} />
      </label>
      <label style={{ display: "grid", gap: 6, color: T.mist, fontSize: 14 }}>
        Class code — students type this to sign in on a new device or at home. One is made up for you; change it to anything 5 to 10 letters or numbers long
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input value={code} onChange={e => setCode(cleanClassCode(e.target.value))} maxLength={CLASS_CODE_MAX} placeholder="e.g. BIRDS34"
            style={{ ...input, width: "12em", fontSize: 20, fontWeight: 700, letterSpacing: "0.1em", textTransform: "uppercase" }} />
          <button type="button" className="ws-btn" onClick={() => setCode(suggestClassCode())} style={btn}>Make up another</button>
        </div>
      </label>

      <label style={{ display: "flex", gap: 10, alignItems: "flex-start", color: "var(--ws-text)", fontSize: 15, lineHeight: 1.4, cursor: "pointer" }}>
        <input type="checkbox" checked={homePlay} onChange={e => setHomePlay(e.target.checked)} style={{ width: 18, height: 18, marginTop: 2 }} />
        <span>Students can play at home<br /><span style={{ color: T.mist, fontSize: 14 }}>Signed in with the class code and their pictures, they can play their own games (with family as guests) and earn stars from their first 5 home rounds a day.</span></span>
      </label>

      {rows.length > 0 && (
        <div>
          <div style={{ color: T.mist, fontSize: 14, marginBottom: 8 }}>Students ({rows.length})</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 8 }}>
            {rows.map((s, i) => (
              <div key={s.id || i} style={{ display: "flex", gap: 6 }}>
                <input aria-label={`Student ${i + 1}`} value={s.name} maxLength={30} onChange={e => setRows(r => r.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} style={{ ...input, flex: 1, minWidth: 0, padding: "7px 10px", fontSize: 15 }} />
                <button className="ws-btn" aria-label={`Remove ${s.name}`} title="Remove" onClick={() => setRows(r => r.filter((_, j) => j !== i))} style={{ ...btn, padding: "4px 10px" }}>✕</button>
              </div>
            ))}
          </div>
        </div>
      )}

      <label style={{ display: "grid", gap: 6, color: T.mist, fontSize: 14 }}>
        {rows.length ? "Add more students" : "Students"} — one name per line, or paste a column from a spreadsheet
        <textarea value={paste} onChange={e => setPaste(e.target.value)} rows={8} placeholder={"Ava\nBen\nChloe R\nChloe T"} style={{ ...input, resize: "vertical", lineHeight: 1.5 }} />
      </label>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", fontSize: 14, color: T.mist }}>
        <label className="ws-btn" style={{ ...btn, display: "inline-block" }}>
          Upload a .csv or .txt file
          <input type="file" accept=".csv,.txt,text/csv,text/plain" onChange={readFile} style={{ display: "none" }} />
        </label>
        {added.length > 0 && <span>{added.length} name{added.length > 1 ? "s" : ""} to add: {added.slice(0, 6).join(", ")}{added.length > 6 ? "…" : ""}</span>}
      </div>
      <p style={{ margin: 0, fontSize: 13.5, color: "rgb(var(--ws-fg) / .5)", lineHeight: 1.5 }}>
        Use first names only. If two students share a name, add an initial (Chloe R, Chloe T). Students see this list when they join your game,
        so check it before class. {shared ? "This is the same list you see in My apps, and you can delete names at any time." : "Names are saved in your WordShake account and you can delete them at any time."}
      </p>
      {note && <div role="status" style={{ color: T.green, fontSize: 15 }}>{note}</div>}
      {error && <div role="alert" style={{ color: T.red, fontSize: 15 }}>{error}</div>}
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <button className="ws-btn ws-display" onClick={save} disabled={saving} style={{ ...primary, opacity: saving ? 0.7 : 1 }}>{saving ? "Saving…" : `Save class (${total} student${total === 1 ? "" : "s"})`}</button>
        <button className="ws-btn" onClick={onCancel} style={btn}>Cancel</button>
      </div>
    </div>
  );
}

// myApps: the teacher's My apps state (null: this server has none). refresh: read it and the classes again.
export function ClassLists({ classes, setClasses, myApps, refresh, picking, onCreated, onDone, onAccountDeleted }) {
  const [editing, setEditing] = useState(null); // null | "new" | class
  const [draft, setDraft] = useState(null);     // changes brought back from a trip to My apps' sign-in
  const [picker, setPicker] = useState(!!picking);
  const [note, setNote] = useState("");
  const [homeFor, setHomeFor] = useState(null);  // the id of the class whose home game is open
  const [signin, setSignin] = useState(null);   // the class whose sign-in page is open
  const [error, setError] = useState("");

  // Back from My apps' sign-in: carry on with what the teacher was doing.
  useEffect(() => {
    const back = peekBack();
    if (!back || !classes) return;
    if (back.at === "edit" && !back.id && !myApps) return;   // still finding out about My apps
    forgetBack();
    const cls = back.id && classes.find(c => c.id === back.id);
    if (back.at === "edit" && (cls || !back.id)) edit(cls || "new", back.draft);
    if (back.at === "signin" && cls) setSignin(cls);
  }, [classes, myApps]); // eslint-disable-line

  // A shared class may have been changed in another app: the editor starts from how it is now.
  const edit = async (cls, saved = null) => {
    setError(""); setNote("");
    if (cls !== "new" && cls.myApps) {
      const r = await send(`/api/my-apps/classes/${cls.id}`);
      if (!r.ok || !r.body || !r.body.id) return setError(r.status === 404 ? ERRORS["class-not-found"] : "That class didn't open. Check your connection and try again.");
      cls = r.body;
    }
    setDraft(saved);
    setEditing(cls);
  };

  const removeShared = async cls => {
    const off = cls.shared || !cls.canDelete;
    if (!window.confirm(off ? `Take ${cls.name} off your WordShake list? Its stars and games stay, and your other apps keep the class.`
      : `Delete ${cls.name}? It leaves WordShake and My apps, and waits 7 days in the bin in My apps in case you change your mind.`)) return;
    const r = await send(`/api/my-apps/classes/${cls.id}`, "DELETE");
    if (r.signIn) return signInAgain({ at: "classes" });
    if (!r.ok && r.status !== 404) return setError(r.body.error === "my-apps-down" ? "My apps isn't answering. Try again in a minute." : "That didn't work. Check your connection and try again.");
    setNote(r.body.hidden ? `${cls.name} is off your list. To bring it back, press Choose classes.` : `${cls.name} is in the bin in My apps. You have 7 days to bring it back there.`);
    refresh();
  };

  const remove = async cls => {
    setError(""); setNote("");
    if (cls.myApps) return removeShared(cls);
    if (!window.confirm(`Delete ${cls.name}, its ${cls.students.length} student names and all its saved progress? This can't be undone.`)) return;
    const res = await authFetch(`/api/classes/${cls.id}`, { method: "DELETE" }).catch(() => null);
    if (!res || !res.ok) return setError("That didn't delete. Check your connection and try again.");
    setClasses(cs => cs.filter(c => c.id !== cls.id));
  };

  const saved = (cls, missed = "") => {
    if (!cls) { setEditing(null); return refresh(); }
    if (cls.myApps) { setNote(missed || (editing === "new" ? `${cls.name} is in My apps too.` : "")); refresh(); }
    setClasses(cs => [...cs.filter(c => c.id !== cls.id), cls].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })));
    // A class just made is the one the teacher means to play with next.
    if (editing === "new") onCreated(cls.id);
    setEditing(null);
  };

  if (editing) return <Editor cls={editing === "new" ? null : editing} shared={editing === "new" ? !!myApps : !!editing.myApps} draft={draft} onSaved={(c, missed) => { saved(c, missed); if (signin && c) setSignin(c); }} onCancel={() => setEditing(null)} />;
  if (picker && myApps) return <ClassPicker choices={myApps.choices} onDone={async () => { await refresh(); setPicker(false); }} />;
  if (signin) return <ClassSignin cls={signin} onBack={() => setSignin(null)} onEdit={() => edit(signin)} />;
  if (homeFor) {
    const cls = classes.find(c => c.id === homeFor);
    if (cls) return <HomeTask cls={cls} onBack={() => setHomeFor(null)} onChange={task => setClasses(cs => cs.map(c => (c.id === cls.id ? { ...c, homeTask: task } : c)))} />;
  }

  // Everything goes: every class, every student's progress, the teacher's settings and their sign-in.
  const deleteAccount = async () => {
    const n = classes.length;
    const typed = window.prompt(`Delete your WordShake account? This deletes ${myApps ? "the stars and games of classes only you use, " : n ? `your ${n} class${n === 1 ? "" : "es"}, every student's progress, ` : ""}your settings and your sign-in. ${myApps ? "Your class lists stay in My apps. " : ""}It can't be undone.

Type DELETE to go ahead.`);
    if ((typed || "").trim().toUpperCase() !== "DELETE") return;
    const res = await authFetch("/api/me", { method: "DELETE" }).catch(() => null);
    if (!res || !res.ok) return setError("Your account wasn't deleted. Check your connection and try again.");
    onAccountDeleted();
  };

  const canMake = !myApps || myApps.canMake;
  const choosable = !!myApps && myApps.choices.some(c => !c.on || !c.mine || c.shared);
  return (
    <div className="ws-fade" style={{ display: "grid", gap: 18, width: "min(720px, 94vw)" }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <h1 className="ws-display" style={{ margin: 0, fontSize: 38 }}>My classes</h1>
        <button className="ws-btn" onClick={onDone} style={btn}>← Back to game settings</button>
      </div>
      <p style={{ margin: 0, color: T.mist, fontSize: 16.5 }}>
        Add a class list and your students join a game by tapping their name. Their device remembers them after that.{myApps ? " These are the same classes you see in My apps." : ""}
      </p>
      {myApps && !myApps.up && <div role="status" style={{ color: T.amber, fontSize: 15 }}>My apps isn't answering right now. You can still play with these classes, but changes to them have to wait.</div>}
      {choosable && <div><button className="ws-btn ws-display" onClick={() => setPicker(true)} style={canMake ? { ...btn, fontSize: 17, color: "var(--ws-text)", minHeight: 44 } : primary}>🎲 Choose classes</button></div>}
      {classes === null && <div style={{ color: T.mist }}>Loading your classes…</div>}
      {classes && classes.length === 0 && (
        <div style={{ border: `1px dashed rgb(var(--ws-fg) / .2)`, borderRadius: 14, padding: 20, color: T.mist, textAlign: "center" }}>{canMake ? "No classes yet." : "No classes chosen yet. Press Choose classes to pick from your school's list."}</div>
      )}
      {classes && classes.map(c => (
        <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 12, border: `1px solid ${T.faint}`, background: "rgb(var(--ws-fg) / .04)", borderRadius: 14, padding: "12px 16px", flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 160 }}>
            <div className="ws-display" style={{ fontSize: 22, fontWeight: 700 }}>{c.name}</div>
            <div style={{ color: T.mist, fontSize: 14 }}>{c.students.length || c.size || 0} student{(c.students.length || c.size) === 1 ? "" : "s"}{c.myApps && !c.mine && c.owner ? ` · ${c.owner}'s class` : ""}{c.students.length ? `: ${c.students.slice(0, 5).map(s => s.name).join(", ")}${c.students.length > 5 ? "…" : ""}` : ""}</div>
            <div style={{ fontSize: 14, color: c.code ? T.mist : T.amber }}>{c.code ? <>Class code <b style={{ letterSpacing: "0.08em", color: "var(--ws-text)" }}>{c.code}</b></> : "No class code yet: edit the class to add one"}</div>
          </div>
          <button className="ws-btn" onClick={() => setSignin(c)} style={btn}>Sign-in</button>
          <button className="ws-btn" onClick={() => setHomeFor(c.id)} style={{ ...btn, ...(c.homeTask ? { color: T.amber, borderColor: "rgb(var(--ws-amber-rgb) / .5)" } : {}) }}>{c.homeTask ? "Home game ✓" : "Home game"}</button>
          {canEdit(c, myApps) && <button className="ws-btn" onClick={() => edit(c)} style={btn}>Edit</button>}
          <button className="ws-btn" onClick={() => remove(c)} style={{ ...btn, color: T.red }}>{c.myApps && (c.shared || !c.canDelete) ? "Remove" : "Delete"}</button>
        </div>
      ))}
      {note && <div role="status" style={{ color: T.green, fontSize: 15.5, lineHeight: 1.45 }}>{note}</div>}
      {error && <div role="alert" style={{ color: T.red }}>{error}</div>}
      {classes && canMake && <div><button className="ws-btn ws-display" onClick={() => edit("new")} style={primary}>+ New class</button></div>}
      {classes && !canMake && <div style={{ color: T.mist, fontSize: 15 }}>Need a new class? Your school's admin makes them, then they show up in Choose classes.</div>}
      {classes && (
        <div style={{ marginTop: 24, paddingTop: 14, borderTop: `1px solid ${T.faint}`, color: T.mist, fontSize: 14.5, display: "flex", gap: 12, alignItems: "baseline", flexWrap: "wrap" }}>
          <span style={{ flex: 1, minWidth: 220 }}>{myApps ? "If nobody plays with a class for 360 days, its stars and games are cleared. The class stays in My apps." : "Classes nobody has played or edited for 360 days are deleted automatically."}</span>
          <button className="ws-btn" onClick={deleteAccount} style={{ ...btn, color: T.red }}>Delete my account</button>
        </div>
      )}
    </div>
  );
}
