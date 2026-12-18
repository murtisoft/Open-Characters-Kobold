// Getting the bot to reply: doBotReplyIfNeeded, regenerating a message, auto-naming a thread.
import { triggerMessageActionCustomCodeEvent } from './custom-code.js';
import { db } from './db.js';
import { $, delay, hideEl, showEl } from './dom.js';
import { addMessageToFeed, createPaddedTypingIndicatorHtml, handleStreamingReplyChunk, messageFeedIsNearBottom, updateInlineReminderMessage } from './feed.js';
import { getChatCompletion } from './llm.js';
import { clearStatus, describeProgress, flashStatus, setStatus } from './status.js';
import { computeAndSaveThreadSummaryIfNeeded, getBotReply, prepareMessagesForBot } from './prompt.js';
import { activeCharacterId, activeThreadId, liveReply, setLiveReply, clearLiveReply, alreadyRecomputingBotReply, botIsCurrentlyReplying, currentBotReplySignals, lastBotReplyTime, lastReplyActivity, pendingFetches, abortAllFetches, touchReplyActivity, setAlreadyRecomputingBotReply, setBotIsCurrentlyReplying, setBotIsCurrentlyReplyingPromise, setLastBotReplyTime } from './state.js';
import { createMessageObj, defaultThreadName, ensureThreadParticipants, getUserCharacterObj } from './store.js';
import { addMessageToDb, renderThreadList, runShortcut } from './threads.js';
import { countTokensInMessages } from './tokens.js';
import { isMobile } from './app.js';
import { getFitMessagesInContextMethod } from './settings.js';

      async function autoNameThreadIfNeeded(threadId) {
        let thread = await db.threads.get(threadId);
        let userCharacter = await getUserCharacterObj(threadId);
        let aiCharacter = await db.characters.get(thread.characterId);
        let messages = await db.messages.where("threadId").equals(threadId).toArray();
        messages.sort((a,b) => a.order - b.order);
        messages = messages.slice(0, 10);

        if(thread.name === defaultThreadName && messages.length > 8) {

          let modelName = thread.modelName;

          let preparedMessages = await prepareMessagesForBot({messages});

          for(let m of preparedMessages) {
            m.content = m.content.length > 1000 ? m.content.slice(0, 1000)+"..... (message has been truncated)" : m.content;
          }

          while(await countTokensInMessages(preparedMessages, modelName) > 2000 && preparedMessages.length > 1) {
            preparedMessages.pop();
          }

          let chatCompletionMessages = [
            {role: "system", content: "You are an expert chat thread naming assistant. You help the user come up with a very short name that succinctly summarizes a text chat."},
            {role: "user", content: `Here are some logs from a text chat:\n\n---\n\n${preparedMessages.map(m => `[[${m.name}]]: ${m.content}`).join("\n\n")}\n\n---\n\nPlease come up with a very short name for this thread (just a few words) that succinctly summarizes the chat. You MUST reply with this exact template:\n\nSUMMARY: <a couple of sentences describing the chat thread>\nSHORT NAME: <proposed name of the thread - only a few words>`},
          ];
          let response = await getChatCompletion({messages:chatCompletionMessages, modelName, temperature:0.7, threadId});
          let newName = response.match(/\nSHORT NAME: (.*)/)?.[1]?.slice(0, 50);
          if(newName?.trim()) {
            await db.threads.update(threadId, { name: newName });
            await renderThreadList();
          }
        }
      }

      // After a user message: ticked characters take turns (narrator picks the order when there are several), then every ticked shortcut runs, in order. None ticked = nothing happens.
      // `autoRepliesRunning` stops a shortcut that sends a message (autoSend) from starting another round, which would loop forever.
      let autoRepliesRunning = false;
      let stopEpoch = 0; // `stopGeneration` bumps it; an auto-reply round that started earlier ends at its next check
      const maxChainReplies = 8; // safety cap for one round of narrator-picked turns
      export async function doAutoReplies() {
        if(autoRepliesRunning) return;
        autoRepliesRunning = true;
        try {
          const threadId = activeThreadId;
          const epochAtStart = stopEpoch;
          const stopped = () => stopEpoch !== epochAtStart;
          const thread = await db.threads.get(threadId);
          if(!thread) return;
          const participants = await ensureThreadParticipants(thread);

          // decided before anyone replies: shortcuts only run when the user spoke last (so opening an old thread doesn't run them)
          const messages = await db.messages.where("threadId").equals(threadId).toArray();
          messages.sort((a,b) => a.order - b.order);
          const lastMessage = messages.at(-1);
          const userSpokeLast = lastMessage?.characterId === -1 && lastMessage.expectsReply !== false;

          // the stop button sets `signals.stop` on the reply that was running; if that happened, don't continue with the next participant
          const wasStopped = signalsBefore => stopped() || (currentBotReplySignals !== signalsBefore && currentBotReplySignals?.stop);

          // Characters: ticked ones take turns. One ticked character just replies once. With more, a random one speaks next
          // (after the user's message: any ticked character; after a character: any other ticked character, or the user, which ends the round).
          const pickRandom = list => list[Math.floor(Math.random()*list.length)];
          const ticked = [];
          for(let entry of participants.characters) {
            if(!entry.autoReply) continue;
            const character = await db.characters.get(entry.characterId);
            if(character) ticked.push(character); // deleted characters are skipped
          }
          // a character's shortcut can carry an instruction (e.g. `/ai @Alice#3 be rude`): auto replies use it too
          const instructionFor = (characterId) => {
            const m = participants.characters.find(e => e.characterId === characterId)?.shortcut?.message;
            const match = typeof m === "string" ? m.trim().match(/^\/ai(?:\s+@[^#]+#\d+)?(?:\s+([\s\S]*))?$/) : null;
            return match?.[1]?.trim() || null;
          };
          let next = null;
          if(ticked.length === 1) next = ticked[0];
          else if(ticked.length > 1) next = pickRandom(ticked);
          for(let turns = 0; next && turns < maxChainReplies; turns++) {
            if(stopped()) return; // Stop generation ends the round; switching to another thread does not
            const signalsBefore = currentBotReplySignals;
            await doBotReplyIfNeeded({characterOverride:next, threadIdOverride:threadId, replyInstruction:instructionFor(next.id)});
            if(wasStopped(signalsBefore)) return;
            // a failed reply adds no message: end the round instead of asking again
            const last = (await db.messages.where("threadId").equals(threadId).toArray()).sort((a,b) => a.order - b.order).at(-1);
            if(last?.characterId !== next.id) break;
            const others = ticked.filter(c => c.id !== next.id);
            if(others.length === 0) break; // only the user is left
            const pick = pickRandom([...others, null]); // null = the user: the chain ends and waits for the user
            next = pick;
          }

          if(!userSpokeLast) return;
          for(let shortcut of participants.shortcuts) {
            if(!shortcut.autoReply) continue;
            if(activeThreadId !== threadId || messageFeed.offsetHeight === 0 || stopped()) return; // shortcuts act on the viewed thread, so they are skipped if the user switched away
            const signalsBefore = currentBotReplySignals;
            await runShortcut({type:"message", ...shortcut});
            if(wasStopped(signalsBefore)) return;
          }
        } finally {
          autoRepliesRunning = false;
        }
      }

      // Reply state recovery. Every flag that can block posting is released by `releaseReplyLocks` (normal end of a reply, in a `finally`)
      // or by `resetReplyState` (watchdog: also stops the running chain). `replyGeneration` makes a stale reply's
      // `finally` a no-op once a newer reply has started or a reset happened, so it can't unlock someone else's reply.
      let replyGeneration = 0;
      let resolveReplyPromise = null;

      // The one stop button (status ribbon) calls `stopGeneration`, which runs this one-shot hook set by the running reply (clears its placeholder).
      let onStopHook = null;
      export function setOnStop(fn) { onStopHook = fn; }

      function releaseReplyLocks() {
        onStopHook = null;
        clearLiveReply();
        setBotIsCurrentlyReplying(false);
        if(resolveReplyPromise) resolveReplyPromise();
        resolveReplyPromise = null;
        setBotIsCurrentlyReplyingPromise(null);
        $.sendButton.disabled = false;
      }

      export function resetReplyState({message=null}={}) {
        replyGeneration++;
        if(currentBotReplySignals) currentBotReplySignals.stop = true;
        autoRepliesRunning = false;
        setAlreadyRecomputingBotReply(false);
        $.statusNotifier.innerHTML = "";
        hideEl($.statusNotifier);
        releaseReplyLocks();
        clearStatus();
        if(message) {
          flashStatus(message, 8000);
        }
      }

      // The one emergency stop ("Stop generation"): flags the running reply chain and every in-flight request.
      // The normal unwinding (`finally` in the reply functions) releases the locks; if that has not happened after 1.5 s, everything is force-reset.
      // True while anything is generating: a reply, a regenerate, or an auto-reply round (including narrator picks between replies).
      export function isGenerating() { return botIsCurrentlyReplying || alreadyRecomputingBotReply || autoRepliesRunning; }

      export function stopGeneration() {
        stopEpoch++;
        const hook = onStopHook; onStopHook = null;
        if(hook) hook();
        if(currentBotReplySignals) currentBotReplySignals.stop = true;
        abortAllFetches();
        const generationAtStop = replyGeneration;
        setTimeout(() => { if(generationAtStop === replyGeneration && (botIsCurrentlyReplying || alreadyRecomputingBotReply)) resetReplyState(); }, 1500);
      }

      // Watchdog: a reply is marked as running, but nothing has happened for 60 s and no request is in flight.
      setInterval(() => {
        if(!botIsCurrentlyReplying || pendingFetches > 0) return;
        if(Date.now()-lastReplyActivity < 60000) return;
        resetReplyState({message:"🔓 a reply was stuck for 60 s, so it was unlocked"});
      }, 5000);

      // Runs a one-off generation that is not a reply (e.g. the summary behind `/sum`) under the same rules as a reply: it shows in the status label,
      // blocks other generations (no queue), and the one Stop generation button ends it. `run(signals, onProgressMessage)` returns the result;
      // returns undefined if busy or stopped.
      export async function runStoppable(statusText, run) {
        if(refuseIfBusy()) return undefined;
        setAlreadyRecomputingBotReply(true);
        touchReplyActivity();
        const signals = {stop:false};
        setOnStop(() => { signals.stop = true; });
        setStatus(statusText);
        try {
          const result = await run(signals, (e) => setStatus(describeProgress(e.message)));
          return signals.stop ? undefined : result;
        } finally {
          onStopHook = null;
          setAlreadyRecomputingBotReply(false);
          clearStatus();
        }
      }

      // No queue: while a reply is being written (or a message regenerated), new send / regenerate / reply requests are refused, never stacked.
      // Returns true if the caller must stop. The user has to press stop first.
      export function refuseIfBusy() {
        if(!botIsCurrentlyReplying && !alreadyRecomputingBotReply) return false;
        if(liveReply && liveReply.threadId !== activeThreadId) flashStatus("⛔ Busy: a reply is still being written in another thread. Wait for it, or press Stop generation.");
        else flashStatus("⛔ Busy: a reply is already being written. Press Stop generation, then try again.");
        return true;
      }

      export async function doBotReplyIfNeeded({forceReply=false, replyInstruction=null, signals=null, result={}, characterOverride=null, expectsReply=undefined, threadIdOverride=null}={}) {
        while(Date.now()-lastBotReplyTime < 1000) {
          await delay(200); // don't reply too fast in case of infinite bot reply loop (e.g. due to custom code stuff)
        }

        setLastBotReplyTime(Date.now());

        // if thread is not currently visible, don't reply (an auto-reply round names its thread and keeps going even if the user looks at another thread)
        let messageThreadIsVisible = messageFeed.offsetHeight > 0;
        if(!messageThreadIsVisible && !threadIdOverride) return;

        // if page is not visible, wait for it to become visible (don't want to accidentally burn credits in the background - e.g. if character's custom code is causing a reply loop)
        while(document.visibilityState !== "visible") {
          await delay(300);
        }

        // get all messages in the thread so far, so we can send them to bot
        const threadId = threadIdOverride ?? activeThreadId;
        const messages = await db.messages.where("threadId").equals(threadId).toArray();
        messages.sort((a,b) => a.order - b.order);

        let messagesVisibleToAi = messages.filter(m => {
          if(m.hiddenFrom && m.hiddenFrom.includes("ai")) return false;
          return true;
        });

        const characterId = characterOverride?.id ?? (threadId === activeThreadId ? activeCharacterId : (await db.threads.get(threadId))?.characterId);
        const character = await db.characters.get(characterId);
        
        if(!forceReply) {
          let lastMessage = messagesVisibleToAi.at(-1);
          if(botIsCurrentlyReplying) return;
          if(!lastMessage) return;
          if(lastMessage.expectsReply === false) {
            return; // there is a message, and bot isn't replying, but the message explicitely says not to reply
          } else if(lastMessage.expectsReply === true) {
            // do response
          } else {
            // expectsReply was neither false, nor true, so we use the default behavior:
            if(lastMessage.characterId === characterId) {
              return; // last message was from bot, so don't reply
            } else {
              // do response
            }
          }
        }
        if(refuseIfBusy()) return; // also covers forceReply (/ai): never two replies at once
        setBotIsCurrentlyReplying(true);

        // this is to prevent custom code data updates during bot replies, because otherwise it deletes the "typing indicator" and streaming response message during the renderMessageFeed() that follows
        let botIsCurrentlyReplyingPromiseResolve;
        setBotIsCurrentlyReplyingPromise(new Promise(r => botIsCurrentlyReplyingPromiseResolve = r));
        resolveReplyPromise = botIsCurrentlyReplyingPromiseResolve;
        const myGeneration = ++replyGeneration;
        touchReplyActivity();
        try {
          let messageObj = createMessageObj({threadId, message:"...", characterId, instruction:replyInstruction || null});
          
          let messageEl = await addMessageToFeed(messageObj, {character, skipReaderRendering:true});
          messageEl.querySelector(".messageText").innerHTML = createPaddedTypingIndicatorHtml();
          messageEl.dataset.canDelete = "false"; // to tell delete handler that this message "doesn't exist" yet - we handle the deletion in this function instead
          setLiveReply(threadId, messageEl); // so the thread's feed can show this reply if the user leaves and comes back

          if(!signals) signals = {stop:false, wasDeleted:false};
          let streamingChunkCount = 0;

          messageEl.querySelector(".info .deleteButton").addEventListener("click", async e => {
            e.preventDefault(); e.stopPropagation();
            signals.stop = true;
            signals.wasDeleted = true;
            setBotIsCurrentlyReplying(false);
            messageEl.remove();
            await updateInlineReminderMessage();
            $.sendButton.disabled = false;
            stopGeneration(); // deleting the message being written also stops generation (aborts the request, ends auto-reply rounds)
          });

          setOnStop(() => {
            signals.stop = true;
            // a partially-streamed message is kept: getBotReply returns it normally
            if(!character.streamingResponse || streamingChunkCount === 0) {
              messageEl.remove();
              signals.wasDeleted = true;
              setBotIsCurrentlyReplying(false);
            }
            updateInlineReminderMessage();
            $.sendButton.disabled = false;
          });

          if(signals.stop) { // stopped before any text exists: clear the placeholder
            messageEl.remove();
            signals.wasDeleted = true;
            hideEl($.statusNotifier);
            $.statusNotifier.innerHTML = "";
            return;
          }
          setStatus(`✍️ ${character.name} is writing a reply`);

          function onStreamingReplyChunk(c) {
            handleStreamingReplyChunk(c, messageEl);
            touchReplyActivity();
            streamingChunkCount++;
          }

          const onProgressMessage = (e) => { if(e.message) setStatus(describeProgress(e.message, character.name)); };
          const {message, memoryIdBatchesUsed, loreIdsUsed, summaryHashUsed, memoryQueriesUsed, messageIdsUsed} = await getBotReply({messages, replyingCharacter:character, threadId, replyInstruction, onProgressMessage, onStreamingReplyChunk, signals}).catch(e => {
            if(e.name !== "AbortError") {
              alert("There was an error during doBotReplyIfNeeded:\n\n"+e.stack);
            }
            messageEl.remove();
            return {};
          });

          hideEl($.statusNotifier);
          $.statusNotifier.innerHTML = "";

          if(signals.wasDeleted || message === undefined) {
            // we don't need to set botIsCurrentlyReplying=false here because it's done in delete handler, and setting it here would disrupt other calls to this function since it's global
            return;
          }

          messageObj.memoryIdBatchesUsed = memoryIdBatchesUsed;
          messageObj.loreIdsUsed = loreIdsUsed;
          messageObj.summaryHashUsed = summaryHashUsed;
          messageObj.memoryQueriesUsed = memoryQueriesUsed;
          messageObj.messageIdsUsed = messageIdsUsed;

          messageObj.expectsReply = expectsReply;
          
          // if `message` is not a string, it means the bot failed to reply, so delete the message
          if(typeof message !== "string" && message) { // I've added `&& message` because I think with streaming enabled, it could be an empty string even though there was an error? no harm either way.
            messageEl.remove();
          } else {
            messageObj.message = message;
            result.message = message;

            messageObj.id = await addMessageToDb(messageObj);
            messageEl.dataset.id = messageObj.id;

            let shouldScrollDown = activeThreadId === threadId && messageFeedIsNearBottom();
            await addMessageToFeed(messageObj, {character, inPlaceOf:messageEl})
            if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;

            messageEl.dataset.canDelete = "true";
            if(activeThreadId === threadId) await triggerMessageActionCustomCodeEvent({threadId, eventData:{}, eventName:"MessageAdded"}); // custom code belongs to the viewed thread
          }

        } catch(e) {
          if(e.name !== "AbortError") { // AbortError is thrown by AbortController.abort() when user clicks "Stop generation" - for some reason I can't catch it
            console.error(e);
            alert(e.stack);
          }
        } finally {
          // runs on every exit, including the early `return`s inside the `try`
          if(myGeneration === replyGeneration) {
            clearStatus();
            releaseReplyLocks();
          }
        }

        autoNameThreadIfNeeded(threadId);
      }

      // Stops whatever generates and waits (at most 3 s) until it has unwound, so the caller can start something new without being refused as busy.
      export async function stopGenerationAndWait() {
        if(!isGenerating()) return;
        stopGeneration();
        for(let waited = 0; isGenerating() && waited < 3000; waited += 50) await delay(50);
      }

      export async function regenerateMessage(messageEl, opts={}) {
        // regenerating while something generates stops that first, then regenerates as usual
        if(isGenerating()) {
          const isPlaceholder = isNaN(parseInt(messageEl.dataset.id)); // the reply still being written has no database id yet
          const threadId = activeThreadId;
          const newestMessageId = async () => (await db.messages.where("threadId").equals(threadId).toArray()).sort((x, y) => y.order-x.order)[0]?.id;
          const idBefore = isPlaceholder ? await newestMessageId() : null;
          await stopGenerationAndWait();
          if(isPlaceholder) {
            const idAfter = await newestMessageId();
            if(idAfter !== undefined && idAfter !== idBefore) { // the partly streamed reply was kept: regenerate it
              const keptEl = [...$.messageFeed.querySelectorAll(".message")].find(el => parseInt(el.dataset.id) === idAfter);
              if(keptEl) return await regenerateMessage(keptEl);
            }
            return await doBotReplyIfNeeded({forceReply:true}); // nothing was kept: write the reply again
          }
        }
        if(refuseIfBusy()) return;
        setAlreadyRecomputingBotReply(true);
        // a new generation number, so a stop timeout from an earlier Stop click can't reset this regeneration; the promise keeps custom code from re-rendering the feed meanwhile (like in a normal reply)
        const myGeneration = ++replyGeneration;
        let resolveRegenPromise;
        setBotIsCurrentlyReplyingPromise(new Promise(r => resolveRegenPromise = r));
        touchReplyActivity();
        try {

          messageEl.querySelector(".messageText").innerHTML = createPaddedTypingIndicatorHtml();

          let messageId = parseInt(messageEl.dataset.id);
          const messageObj = await db.messages.get(messageId);
          const threadId = messageObj.threadId;
          let thread = await db.threads.get(threadId);
          
          let messages = await db.messages.where("threadId").equals(threadId).toArray();
          messages.sort((a,b) => a.order - b.order);


          // remove this message and all following messages from the array
          let contextMessages = messages.slice(0, messages.findIndex(m => m.id === messageObj.id));

          const threadCharacter = await db.characters.get(thread.characterId);
          let replyingCharacter; // <-- can of course be the same as the thread character
          if(messageObj.characterId === -1) {
            replyingCharacter = await getUserCharacterObj(threadId);
          } else {
            replyingCharacter = await db.characters.get(messageObj.characterId);
          }

          let signals = {stop:false, wasDeleted:false};

          messageEl.querySelector(".info .deleteButton").addEventListener("click", async e => {
            e.preventDefault(); e.stopPropagation();
            signals.stop = true;
            signals.wasDeleted = true;
            messageEl.remove();
            stopGeneration(); // deleting the message being regenerated also stops generation
          });

          setOnStop(() => { signals.stop = true; });

          let streamingChunkCount = 0;
          function onStreamingReplyChunk(c) {
            handleStreamingReplyChunk(c, messageEl);
            touchReplyActivity();
            streamingChunkCount++;
          }

          const onProgressMessage = (e) => { if(e.message) setStatus(describeProgress(e.message, replyingCharacter.name)); };

          let botReplyOpts = {messages:contextMessages, threadId, signals, onProgressMessage, onStreamingReplyChunk};
          if(messageObj.instruction) botReplyOpts.replyInstruction = messageObj.instruction;
          if(messageObj.characterId !== threadCharacter.id) {
            botReplyOpts.replyingCharacter = replyingCharacter;
          }
          
          let botReply = {};
          try {
            botReply = (await getBotReply(botReplyOpts)) ?? {};
          } catch(e) {
            if(e.name !== "AbortError") alert("There was an error during regenerateMessage:\n\n"+e.stack);
          }
          const {message, memoryIdBatchesUsed, summaryHashUsed, memoryQueriesUsed, messageIdsUsed} = botReply;

          hideEl($.statusNotifier);
          $.statusNotifier.innerHTML = "";
          clearStatus();

          if(signals.wasDeleted) return;

          if(message === undefined) { // stopped or failed: put the original message back instead of leaving the typing dots
            await addMessageToFeed(messageObj, {character:replyingCharacter, inPlaceOf:messageEl});
            return;
          }

          messageObj.memoryIdBatchesUsed = memoryIdBatchesUsed;
          messageObj.summaryHashUsed = summaryHashUsed;
          messageObj.memoryQueriesUsed = memoryQueriesUsed;
          messageObj.messageIdsUsed = messageIdsUsed;

          if(message) {
            messageObj.variants[messageObj.variants.findIndex(v => v===null)] = messageObj.message;
            messageObj.variants.push(null);
            messageObj.message = message;

            let shouldScrollDown = activeThreadId === threadId && messageFeedIsNearBottom();
            let newMessageEl = await addMessageToFeed(messageObj, {inPlaceOf:messageEl});
            if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;

            let currentVariantNumber = messageObj.variants.findIndex(v => v===null) + 1;
            newMessageEl.querySelector(".currentVariantNumber").innerHTML = `${currentVariantNumber}<span style="opacity:0.5">/${messageObj.variants.length}</span>`;
            
            if(isMobile) showEl(newMessageEl.querySelector(".messageVariantsCtn"));

            // update db with bot's reply
            await db.messages.put(messageObj);
            // update thread's lastMessageTime
            await db.threads.update(threadId, { lastMessageTime: Date.now() });

            // if this isn't at the top of the thread list, re-render the thread list
            let threadElements = [...$.chatThreads.querySelectorAll(".thread")];
            if(!thread.isFav) threadElements = threadElements.filter(el => el.querySelector(".favStar").dataset.isFav==="false");
            if(threadElements[0].dataset.threadId !== threadId.toString()) {
              await renderThreadList();
            }

            if(!signals.stop) { // <-- don't call custom code if they stopped the message
              await triggerMessageActionCustomCodeEvent({threadId, eventData:{messageId:messageObj.id}, eventName:"MessageEdited"});
            }
          }
        } catch(e) {
          console.error(e);
          alert("regenerateMessage failed:\n"+e.stack);
        } finally {
          // runs on every exit, including the early `return`s inside the `try`
          resolveRegenPromise();
          if(myGeneration === replyGeneration) setBotIsCurrentlyReplyingPromise(null);
          setAlreadyRecomputingBotReply(false);
          $.statusNotifier.innerHTML = "";
          hideEl($.statusNotifier);
          clearStatus();
          $.sendButton.disabled = false;
        }
      }
