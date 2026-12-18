// Status ribbon: the realtime indicator of what the LLM backend is doing. It shows only while a generation is running (reply, narrator, summary,
// speaker pick) and is hidden when idle, together with its own stop button. Callers set the text with `setStatus`; `isGenerating` (reply.js) says whether anything runs.
// While a reply is being written, the "Stop generation" button in #statusNotifier is the stop button, so the ribbon's own button shows only when that one is absent.
import { touchReplyActivity } from './state.js';
import { stopGeneration, isGenerating } from './reply.js';

const idleText = "🧠 The model is working"; // shown when something runs but no caller has said what yet
let statusText = "";
let flashText = "";
let flashUntil = 0;
let stopListenerAdded = false;
let lastLine = null; // the newest line in the list; an unchanged status is not added again

// The ribbon text is a short list: a new status is added as a new line, and the line it replaces fades out after 1 second.
function showLine(listEl, text) {
  if(text === lastLine) return;
  const previous = listEl.lastElementChild;
  if(previous) {
    setTimeout(() => {
      previous.style.opacity = "0";
      setTimeout(() => previous.remove(), 400);
    }, 1000);
  }
  const line = document.createElement("div");
  line.textContent = text;
  line.style.transition = "opacity 0.4s";
  listEl.appendChild(line);
  lastLine = text;
}

// Called on every change and 4 times a second, so it also catches ends and stops that no caller reported.
function syncStatus() {
  const ribbon = document.getElementById("statusRibbon");
  const textEl = document.getElementById("statusRibbonText");
  const stopButton = document.getElementById("statusRibbonStop");
  if(!ribbon || !textEl || !stopButton) return;
  if(!stopListenerAdded) {
    stopListenerAdded = true;
    stopButton.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); stopGeneration(); });
  }
  const busy = isGenerating();
  const flashing = Date.now() < flashUntil;
  if(!busy && !flashing) { ribbon.style.display = "none"; stopButton.style.display = "none"; textEl.replaceChildren(); lastLine = null; return; } // idle: forget the list
  showLine(textEl, flashing ? flashText : (statusText || idleText));
  const replyStopButtonShown = !!document.querySelector("#statusNotifier button");
  stopButton.style.display = busy && !replyStopButtonShown ? "" : "none";
  ribbon.style.display = "flex";
}
setInterval(syncStatus, 250);

// Says what the backend is doing right now. (The old `stoppable` option is gone: the stop button follows the generation state.)
export function setStatus(text) {
  touchReplyActivity();
  statusText = text;
  syncStatus();
}

// Shows a short notice (e.g. "busy", "summary skipped") for a few seconds, even when idle. Does not count as activity for the watchdog.
export function flashStatus(text, ms=3500) {
  flashText = text;
  flashUntil = Date.now()+ms;
  syncStatus();
  setTimeout(syncStatus, ms+50);
}

// Forgets the current text (the ribbon itself follows the generation state).
export function clearStatus() {
  statusText = "";
  syncStatus();
}

// Turns the raw progress strings from prompt.js into plain descriptions of what is happening right now.
const progressText = {
  "starting...": "preparing the prompt",
  "get mem/lore queries": "working out which memories and lore are relevant",
  "got queries": "searching memories and lore",
  "embed queries": "searching memories and lore",
  "calc mem/lore scores": "ranking memories and lore by relevance",
  "get top mem/lore": "picking the best memories and lore",
  "dropping mem/lore": "trimming memories and lore to fit the context",
  "querying api...": "waiting for the model to answer",
  "finished": "finishing up",
  "existing summary in progress...": "waiting for another summary to finish",
  "error, retrying summary...": "a summary call failed, trying again",
  "waiting for custom code iframe...": "waiting for the custom code to load",
  "rendering messages...": "rendering messages",
  "shortening text": "shortening a long text to fit",
  "error, retrying compression...": "shortening a text failed, trying again",
};
export function describeProgress(raw, name) {
  if(typeof raw !== "string") return null; // progress-only events (embedding batches) carry no message
  const text = progressText[raw] ?? (raw.startsWith("compressing text") ? "shortening a long text to fit, "+raw.slice("compressing text".length).replace(/[()]/g, "").trim() : null) ?? (raw.startsWith("summarizing") ? "summarizing older messages to save space, "+raw.slice("summarizing".length).replace(/[()]/g, "").trim() : raw);
  return `⏳ ${name ? name+" is writing: " : ""}${text}`;
}
