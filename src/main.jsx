import "./app-reporter.js";   // crash reports; started by startReporting() below
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import { Join } from "./Join.jsx";
import { Preview } from "./Preview.jsx";
import { Privacy } from "./Privacy.jsx";
import { ErrorBoundary, startReporting } from "./ErrorBoundary.jsx";

// Students land on /join (or /join/CODE from the QR code); everything else is the teacher's screen.
const join = window.location.pathname.match(/^\/join(?:\/([A-Za-z0-9]{0,8}))?\/?$/i);
// /preview is the shop's proofing gallery (see Preview.jsx).
const preview = /^\/preview\/?$/i.test(window.location.pathname);
const privacy = /^\/privacy\/?$/i.test(window.location.pathname);

startReporting(join ? "student" : preview ? "preview" : privacy ? "privacy" : "teacher");
// The Render-era service worker (public/sw.js says why it went): take it off any device that still has it.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.getRegistrations().then(list => list.forEach(r => r.unregister())).catch(() => {});
}
ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ErrorBoundary>
      {join ? <Join initialCode={join[1] || ""} /> : preview ? <Preview /> : privacy ? <Privacy /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);
