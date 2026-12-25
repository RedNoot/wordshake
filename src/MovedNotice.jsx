import { useState } from "react";
import { T } from "./theme.js";
import { send, signInAgain } from "./myApps.js";

const card = { border: `1px solid ${T.faint}`, background: "rgb(var(--ws-fg) / .05)", borderRadius: 15, padding: 14, display: "grid", gap: 8 };
const h3 = { margin: 0, fontSize: 20 };
const input = { background: "rgb(var(--ws-fg) / .08)", border: "1px solid rgb(var(--ws-fg) / .25)", color: "var(--ws-text)", borderRadius: 10, padding: "9px 12px", minHeight: 44, boxSizing: "border-box", width: "100%", fontSize: 16, fontFamily: "inherit" };
const STUCK = {
  "app-not-on": "your school hasn't switched WordShake on in My apps. Ask your school's admin.",
  "too-many-classes": "you have as many classes as My apps allows. Delete one you don't use, then sign in again.",
  "class-full": "it has more students than My apps allows in one class.",
};
const list = names => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

// Shown once, after the teacher's classes have moved into My apps: what came across, new codes, and names to check.
export function MovedNotice({ news, onDone }) {
  const [names, setNames] = useState(() => Object.fromEntries(news.moved.flatMap(m => m.clashes.map(c => [`${m.id}/${c.id}`, c.name]))));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const recoded = news.moved.filter(m => m.oldCode && m.oldCode !== m.code);

  const done = async () => {
    setError("");
    const edits = [];
    for (const m of news.moved) {
      const typed = m.clashes.map(c => (names[`${m.id}/${c.id}`] || "").trim());
      if (typed.some(n => !n) || new Set(typed.map(n => n.toLowerCase())).size < typed.length) return setError("Each child needs a different name.");
      const rename = Object.fromEntries(m.clashes.map((c, i) => [c.id, typed[i]]).filter(([id, n]) => n !== m.clashes.find(c => c.id === id).name));
      if (Object.keys(rename).length) edits.push([m.id, rename]);
    }
    setBusy(true);
    for (const [id, rename] of edits) {
      const r = await send(`/api/my-apps/classes/${id}`, "PUT", { rename });
      if (r.signIn) return signInAgain();   // the notice is still here afterwards
      if (!r.ok) { setBusy(false); return setError("Those names didn't save. Check your connection and try again."); }
    }
    onDone();
  };

  return (
    <section aria-label="Your classes have moved" className="ws-fade" style={{ width: "min(760px, 94vw)", boxSizing: "border-box", background: "rgb(var(--ws-green-rgb) / .08)", border: "1px solid rgb(var(--ws-green-rgb) / .45)", borderRadius: 18, padding: "18px 20px", display: "grid", gap: 14, fontSize: 16, lineHeight: 1.45 }}>
      {news.moved.length > 0 && <>
        <h2 className="ws-display" style={{ margin: 0, fontSize: 26, lineHeight: 1.15 }}>Your class list has moved in with My apps</h2>
        <p style={{ margin: 0, color: T.mist }}>Same classes, same pictures, same stars. Nothing for students to relearn. {list(news.moved.map(m => m.name))} came across, with {news.moved.reduce((n, m) => n + m.students, 0)} students.</p>
      </>}
      {news.moved.filter(m => m.clashes.length).map(m => (
        <div key={m.id} style={card}>
          <h3 className="ws-display" style={h3}>Check these names in {m.name}</h3>
          <p style={{ margin: 0, color: T.mist, fontSize: 15 }}>My apps keeps a first name and an initial, so these would have looked the same. Change them if you'd like something clearer.</p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
            {m.clashes.map(c => (
              <label key={c.id} style={{ display: "grid", gap: 5, color: T.mist, fontSize: 15 }}>{c.was || c.name}
                <input value={names[`${m.id}/${c.id}`]} maxLength={30} autoComplete="off" onChange={e => setNames(n => ({ ...n, [`${m.id}/${c.id}`]: e.target.value }))} style={input} />
              </label>
            ))}
          </div>
        </div>
      ))}
      {recoded.length > 0 && (
        <div style={card}>
          <h3 className="ws-display" style={h3}>{recoded.length === 1 ? "One new class code" : `${recoded.length} new class codes`}</h3>
          {recoded.map(m => <p key={m.id} style={{ margin: 0 }}>Another class already uses <s>{m.oldCode}</s>. {m.name}'s new code is <b style={{ letterSpacing: "0.1em", color: T.amber }}>{m.code}</b>.</p>)}
          <p style={{ margin: 0, color: T.mist, fontSize: 15 }}>Students who are signed in stay signed in. Anyone signing in again needs the new code.</p>
        </div>
      )}
      {news.stuck.map(s => <p key={s.name} style={{ margin: 0 }}><b>{s.name}</b> hasn't moved: {STUCK[s.error] || "My apps couldn't take it yet."} It still works here as it did.</p>)}
      {news.waiting.length > 0 && <p style={{ margin: 0, color: T.mist }}>{list(news.waiting)} will move once nobody's playing.</p>}
      {error && <div role="alert" style={{ color: T.red }}>{error}</div>}
      <button className="ws-btn ws-display" onClick={done} disabled={busy} style={{ justifySelf: "start", background: T.amber, color: T.ink, border: "none", borderRadius: 11, padding: "10px 22px", minHeight: 44, cursor: "pointer", fontSize: 18, fontWeight: 700, boxShadow: "0 4px 0 var(--ws-amber-edge)" }}>{busy ? "Saving…" : "Looks right"}</button>
    </section>
  );
}
