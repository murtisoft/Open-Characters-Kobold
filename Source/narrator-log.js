// Narrator debug widget: records every automatic narrator call (world/stat update, next-speaker pick) and shows them in a panel.
// A small 🔍 button sits in the top right corner of the chat column. Newest first. Kept in memory only (last 40 calls).
const maxEntries = 40;
const entries = [];
let counter = 0;
let panel = null;
let listEl = null;

const esc = t => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const clock = ms => new Date(ms).toLocaleTimeString();

// info: {kind, phase, threadId, lastMessageId, lastMessageText, messageCount}. Returns the entry; fill `prompt`, `raw`, `parsed`, push to `applied`, then call finishNarratorLog.
export function startNarratorLog(info) {
  const entry = {id:++counter, started:Date.now(), ms:null, status:"running", prompt:"", raw:"", parsed:null, applied:[], ...info};
  entries.unshift(entry);
  if(entries.length > maxEntries) entries.pop();
  render();
  return entry;
}

export function finishNarratorLog(entry, status) {
  entry.ms = Date.now()-entry.started;
  entry.status = status;
  render();
}

function render() {
  if(!listEl || panel.style.display === "none") return;
  if(entries.length === 0) { listEl.innerHTML = "<div style='opacity:0.6;'>No narrator calls yet in this session.</div>"; return; }
  listEl.innerHTML = entries.map(e => {
    const sees = e.messageCount === undefined ? "" : ` · sees ${e.messageCount} messages, last is #${e.lastMessageId}`;
    const applied = e.applied.length ? e.applied.map(a => `<li>${esc(a)}</li>`).join("") : `<li style="opacity:0.6;">${e.status === "running" ? "…" : "nothing changed"}</li>`;
    return `<details style="border:1px solid var(--border-color); border-radius:var(--border-radius); padding:0.3rem 0.5rem; margin-bottom:0.4rem;">
      <summary style="cursor:pointer;"><b>#${e.id}</b> ${clock(e.started)} · ${esc(e.kind)} · ${esc(e.phase)} · thread ${esc(e.threadId)} · <b>${esc(e.status)}</b>${e.ms === null ? "" : ` · ${e.ms} ms`}${sees}</summary>
      <div style="opacity:0.7; margin:0.3rem 0;">last message: ${esc(e.lastMessageText)}</div>
      <b>Applied:</b><ul style="margin:0.2rem 0 0.4rem 1.2rem;">${applied}</ul>
      <b>Parsed:</b><pre style="white-space:pre-wrap; margin:0.2rem 0 0.4rem;">${esc(e.parsed === null ? "-" : JSON.stringify(e.parsed, null, 1))}</pre>
      <b>Raw answer:</b><pre style="white-space:pre-wrap; margin:0.2rem 0 0.4rem;">${esc(e.raw || "-")}</pre>
      <b>Prompt sent:</b><pre style="white-space:pre-wrap; margin:0.2rem 0 0;">${esc(e.prompt || "-")}</pre>
    </details>`;
  }).join("");
}

function buildUi() {
  const column = document.getElementById("middleColumn");
  if(!column || panel) return;
  const button = document.createElement("button");
  button.textContent = "🔍";
  button.title = "Narrator debug log";
  button.style.cssText = "position:absolute; top:0.25rem; right:0.25rem; z-index:6; opacity:0.45; padding:0.1rem 0.3rem; font-size:0.8rem;";
  panel = document.createElement("div");
  panel.style.cssText = "display:none; position:absolute; top:2rem; right:0.5rem; bottom:0.5rem; width:min(46rem, calc(100% - 1rem)); z-index:25; flex-direction:column; background:var(--background); color:var(--text-color); border:1px solid var(--button-border-color); border-radius:var(--border-radius); padding:0.5rem; font-size:0.8rem;";
  panel.innerHTML = `<div style="display:flex; gap:0.5rem; align-items:center; margin-bottom:0.5rem;"><b style="flex-grow:1;">Narrator calls (newest first)</b><button data-act="clear">clear</button><button data-act="close">✕</button></div><div data-list style="overflow-y:auto; flex-grow:1;"></div>`;
  listEl = panel.querySelector("[data-list]");
  button.addEventListener("click", () => { panel.style.display = panel.style.display === "none" ? "flex" : "none"; render(); });
  panel.addEventListener("click", e => {
    const act = e.target?.dataset?.act;
    if(act === "close") panel.style.display = "none";
    if(act === "clear") { entries.length = 0; render(); }
  });
  column.append(button, panel);
}
if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildUi); else buildUi();
