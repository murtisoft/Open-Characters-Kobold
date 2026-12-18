// State shared between modules. Importers read these live bindings directly;
// to change one, call its setter (an imported binding cannot be assigned from another module).

export let activeThreadId = null;
export let activeCharacterId = null;
export let threadLoadingModal = undefined;
export let currentBotReplySignals = undefined;
export let lastBotReplyTime = 0;
export let botIsCurrentlyReplying = false;
export let botIsCurrentlyReplyingPromise = null;
export let alreadyRecomputingBotReply = false;

export function setActiveThreadId(value) { activeThreadId = value; return value; }
export function setActiveCharacterId(value) { activeCharacterId = value; return value; }
export function setThreadLoadingModal(value) { threadLoadingModal = value; return value; }
export function setCurrentBotReplySignals(value) { currentBotReplySignals = value; return value; }
export function setLastBotReplyTime(value) { lastBotReplyTime = value; return value; }
export function setBotIsCurrentlyReplying(value) { botIsCurrentlyReplying = value; return value; }
export function setBotIsCurrentlyReplyingPromise(value) { botIsCurrentlyReplyingPromise = value; return value; }
export function setAlreadyRecomputingBotReply(value) { alreadyRecomputingBotReply = value; return value; }

// The reply being written right now: its thread and its message element (typing indicator / streamed text). The element keeps updating even while the user
// looks at another thread; `renderMessageFeed` puts it back into the feed when its thread is opened again.
export let liveReply = null; // {threadId, el} or null
export function setLiveReply(threadId, el) { liveReply = {threadId, el}; }
export function clearLiveReply() { liveReply = null; }

// Reply watchdog support: time of the last sign of life, and how many network requests are in flight.
export let lastReplyActivity = Date.now();
export let pendingFetches = 0;
const activeFetchControllers = new Set();
export function abortAllFetches() { for(const c of [...activeFetchControllers]) c.abort(); }
export function touchReplyActivity() { lastReplyActivity = Date.now(); }
if(typeof window !== "undefined" && !window.__fetchTracked) { // count in-flight requests so the watchdog can tell "waiting on the server" from "stuck"
  window.__fetchTracked = true;
  const realFetch = window.fetch.bind(window);
  // every request gets its own AbortController (linked to the caller's signal), so `abortAllFetches` can cut every in-flight request at once
  window.fetch = (input, init={}) => {
    if(typeof Request !== "undefined" && input instanceof Request) { pendingFetches++; return realFetch(input, init).finally(() => { pendingFetches--; touchReplyActivity(); }); }
    const controller = new AbortController();
    const callerSignal = init?.signal;
    if(callerSignal) { if(callerSignal.aborted) controller.abort(); else callerSignal.addEventListener("abort", () => controller.abort(), {once:true}); }
    activeFetchControllers.add(controller);
    pendingFetches++;
    return realFetch(input, {...init, signal:controller.signal}).finally(() => { activeFetchControllers.delete(controller); pendingFetches--; touchReplyActivity(); });
  };
}
