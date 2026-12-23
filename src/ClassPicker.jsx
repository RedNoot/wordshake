import { useState } from "react";
import { T } from "./theme.js";
import { byLevel, send } from "./myApps.js";

const btn = { background: "none", border: `1px solid ${T.faint}`, color: "var(--ws-text)", borderRadius: 11, padding: "8px 11px", minHeight: 44, cursor: "pointer", fontSize: 15.5, whiteSpace: "nowrap" };

// "Which classes play WordShake with you?": every class the teacher can use in My apps, as dice. Lit ones are on their list.
export function ClassPicker({ choices, onDone }) {
  const [on, setOn] = useState(() => new Set(choices.filter(c => c.on).map(c => c.id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flip = id => setOn(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  const save = async () => {
    setBusy(true); setError("");
    const r = await send("/api/my-apps/chosen", "PUT", { ids: [...on] });
    if (r.ok) return onDone();
    setBusy(false);
    setError("That didn't save. Check your connection and try again.");
  };

  return (
    <div className="ws-fade" style={{ display: "grid", gap: 20, width: "min(760px, 94vw)" }}>
      <style>{`
.ws-cdie { background: #0F4D5C; color: #EFF4F9; border: 0; box-shadow: 0 6px 0 #0A3540; width: 108px; min-height: 104px; border-radius: 17px; padding: 8px 6px; cursor: pointer; overflow-wrap: anywhere;
  display: grid; align-content: center; gap: 2px; transition: transform .18s cubic-bezier(.3,1.5,.6,1), background .15s, box-shadow .15s; }
.ws-cdie[aria-pressed=true] { background: #F6F1E3; color: #1B2A41; transform: rotate(-3deg); box-shadow: 0 6px 0 #2f9d5d, 0 0 0 4px #57C785; }
.ws-cdie small { font: 14px 'Atkinson Hyperlegible', sans-serif; color: #C3D1DF; }
.ws-cdie[aria-pressed=true] small { color: #46566e; }
@media (prefers-reduced-motion: reduce) { .ws-cdie { transition: none; } }`}</style>
      <h1 className="ws-display" style={{ margin: 0, fontSize: "clamp(27px, 6vw, 36px)", lineHeight: 1.15 }}>Which classes play WordShake with you?</h1>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "22px 26px" }}>
      {byLevel(choices).map(([level, list]) => (
        <section key={level} style={{ display: "grid", gap: 12, alignContent: "start" }}>
          <h2 className="ws-display" style={{ margin: 0, fontSize: 21 }}>{level}</h2>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
            {list.map(c => (
              <button key={c.id} type="button" className="ws-cdie" aria-pressed={on.has(c.id)} onClick={() => flip(c.id)}>
                <span className="ws-display" style={{ fontSize: c.name.length > 9 ? 18 : 23, fontWeight: 700, lineHeight: 1.1 }}>{c.name}</span>
                <small>{c.mine ? "Yours" : c.owner || "Your school"}</small>
                <small>{on.has(c.id) ? "✓ playing" : `${c.size} student${c.size === 1 ? "" : "s"}`}</small>
              </button>
            ))}
          </div>
        </section>
      ))}
      </div>
      <p style={{ margin: 0, color: T.mist, fontSize: 14.5, lineHeight: 1.5 }}>Taking a class off your list keeps its stars and games, and doesn't change anyone else's list.</p>
      <div style={{ position: "sticky", bottom: 0, background: "#13243a", border: "1px solid rgb(var(--ws-fg) / .17)", borderRadius: "14px 14px 0 0", padding: "12px 14px", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <b aria-live="polite" style={{ flex: 1, minWidth: 74, whiteSpace: "nowrap", color: "#EFF4F9" }}>{on.size} chosen</b>
        {error && <span role="alert" style={{ color: T.red, fontSize: 15 }}>{error}</span>}
        {choices.length > 7 && <button className="ws-btn" type="button" onClick={() => setOn(new Set(choices.filter(c => c.mine).map(c => c.id)))} style={btn}>Just mine</button>}
        {choices.length > 7 && <button className="ws-btn" type="button" onClick={() => setOn(new Set())} style={btn}>Clear</button>}
        <button className="ws-btn ws-display" type="button" onClick={save} disabled={busy} style={{ background: T.amber, color: T.ink, border: "none", borderRadius: 11, padding: "9px 18px", minHeight: 44, cursor: "pointer", fontSize: 18, fontWeight: 700, boxShadow: "0 4px 0 var(--ws-amber-edge)" }}>{busy ? "Saving…" : "Done"}</button>
      </div>
    </div>
  );
}
