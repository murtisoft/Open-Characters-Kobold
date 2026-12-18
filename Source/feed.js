// The message feed: rendering messages, message elements and their buttons, typing indicator, inline reminder.
import { triggerMessageActionCustomCodeEvent } from './custom-code.js';
import { db } from './db.js';
import { prompt2 } from './dialogs.js';
import { $, delay, hideEl, importStylesheet, showEl } from './dom.js';
import { activeCharacterId, activeThreadId, liveReply } from './state.js';
import { createMessageObj, repairDeletedCharacterReferences, getSystemCharacterObj, getUserCharacterObj, messageObjToCharacterName, safelyDeleteMessagesByIds } from './store.js';
import { getDefaultAvatar, sanitizeHtml, sha256Text } from './text.js';
import { addMessageToDb } from './threads.js';
import { domPurifyOptions, getDateTimeString, isMobile } from './app.js';
import { doAutoReplies, regenerateMessage, isGenerating, stopGeneration } from './reply.js';
import { prepareMessagesForBot, renderMessagesForReader } from './prompt.js';
import { cleanReplyText } from './reply-clean.js';

      // Given a threadId, this renders the message feed for that thread in the middle column.
      const numMessagesPerDisplayBatch = 50;

      let previouslyRenderedMessageFeedThreadId = null;

      export async function renderMessageFeed(threadId, opts={}) {
        $.messageFeed.dataset.threadId = threadId;

        await repairDeletedCharacterReferences(threadId); // anything pointing to a deleted character moves to "Deleted character", for this thread only
        const thread = (await db.threads.where("id").equals(threadId).toArray())[0];
        const messages = await db.messages.where("threadId").equals(threadId).toArray();
        messages.sort((a,b) => a.order - b.order);
        const character = (await db.characters.where("id").equals(thread.characterId).toArray())[0];
        let userCharacter = await getUserCharacterObj(threadId);
        let systemCharacter = await getSystemCharacterObj(threadId);
        let showInlineReminder = (await db.misc.get("showInlineReminder"))?.value || "yes";

        let displayedMessages = messages.slice(-numMessagesPerDisplayBatch);

        displayedMessages = await renderMessagesForReader({messages:displayedMessages, reader:"user", threadId});

        let characterIdToCharacterObj = {
          "-1": userCharacter,
          "-2": systemCharacter,
          [character.id]: character,
        };

        // for(let message of displayedMessages) {
        //   if(message.characterId === -1) {
        //     message.character = userCharacter;
        //   } else if(message.characterId === -2) {
        //     message.character = systemCharacter;
        //   } else {
        //     message.character = character;
        //   }
        // }

        // get message feed scroll position:
        // let originalScrollPosition = $.messageFeed.scrollTop;
        
        let messagesWeNeedToAdd = displayedMessages.slice(0);

        // shift messages off `messagesWeNeedToAdd` until we find one that doesn't *exactly* match the same-index element that is already in the feed
        let lastMatchingMessageEl;
        let preexistingMessageEls = [];
        if(!opts.forceFullRender) {
          for(let messageEl of $.messageFeed.querySelectorAll(".message")) {
            let messageObj = messagesWeNeedToAdd[0];
            let messageObjHash = await sha256Text(JSON.stringify(messageObj));
            if(messageEl.dataset.hash === messageObjHash) {
              lastMatchingMessageEl = messageEl;
              messagesWeNeedToAdd.shift();
              preexistingMessageEls.push(messageEl);
            } else {
              break;
            }
          }
        }

        // remove all elements after the last matching element (including non-message elements - e.g. "undo deletion" buttons):
        if(lastMatchingMessageEl) {
          if(lastMatchingMessageEl !== [...$.messageFeed.querySelectorAll(".message")].at(-1)) { // if it's the last one, we don't need to do anything (and we want to avoid removing an 'undo delete' button that might come after it, for example)
            let el = lastMatchingMessageEl.nextSibling;
            while(el) {
              let nextEl = el.nextSibling;
              el.remove();
              el = nextEl;
            }
          }
        } else {
          // no messages matched, so clear the feed:
          $.messageFeed.innerHTML = "";
        }

        $.messageFeed.dataset.characterId = character.id;
        let messageEls = await Promise.all(messagesWeNeedToAdd.map(m => createMessageElement(m, {character:characterIdToCharacterObj[m.characterId]})));
        for(let el of messageEls) {
          $.messageFeed.appendChild(el);
        }
        $.messageFeed.querySelectorAll(".message").forEach(messageEl => {
          if(preexistingMessageEls.includes(messageEl)) return;

          attachEventHandlersToMessageEl(messageEl);
        });

        // if(previouslyRenderedMessageFeedThreadId === threadId) {
        //   // restore message feed scroll position:
        //   $.messageFeed.scrollTop = originalScrollPosition;
        // } else {
        //   // scroll to bottom of feed
        //   $.messageFeed.scrollTop = $.messageFeed.scrollHeight;
        // }

        // a reply is being written in this thread (the user switched away and back): put its live element back, it keeps streaming
        const liveReplyIsHere = !!liveReply && liveReply.threadId === threadId;
        if(liveReplyIsHere && !liveReply.el.parentNode) $.messageFeed.appendChild(liveReply.el);

        $.messageFeed.scrollTop = $.messageFeed.scrollHeight
        
        if(displayedMessages.length === 0 && !liveReplyIsHere) {
          showEl($.noMessagesNotice);
        } else {
          hideEl($.noMessagesNotice);
        }

        if(messages.length > displayedMessages.length) {
          setTimeout(() => { // <-- do this in a set timeout so the message feed has time to render, else it might get triggered right away
            // add a "load earlier" element at the top of the feed with an intersection observer that triggers when it's scrolled into view
            let triggerEl = document.createElement("div");
            triggerEl.cssText = `height:50px;`;
            let triggerIsEnabled = true;
            $.messageFeed.insertBefore(triggerEl, $.messageFeed.firstChild);
            // add intersection observer
            let observer = new IntersectionObserver((entries, observer) => {
              entries.forEach(async entry => {
                if(entry.isIntersecting && triggerIsEnabled) {
                  triggerIsEnabled = false;
                  let { finished } = await prependEarlierMessagesToFeed();
                  if(finished) {
                    observer.unobserve(triggerEl);
                    triggerEl.remove();
                  } else {
                    // move trigger to top of message feed and enable:
                    $.messageFeed.prepend(triggerEl);
                    triggerIsEnabled = true;
                  }
                }
              });
            });
            observer.observe(triggerEl);
          }, 100);
        }

        await updateInlineReminderMessage({aiCharacter:character, thread, showInlineReminder});

        previouslyRenderedMessageFeedThreadId = threadId;

        if(opts.triggerBotReply !== false) {
          doAutoReplies(); // we shouldn't `await` this because thread is already rendered.
        }
      }

      // for debugging:
      window.renderMessageFeed = renderMessageFeed;

      async function prependEarlierMessagesToFeed() {
        let threadId = activeThreadId;
        // get id of first message in feed
        let firstMessageOrder = parseInt($.messageFeed.querySelector(".message").dataset.order);
        // get all messages before that from db
        let messages = await db.messages.where("threadId").equals(threadId).and(m => m.order < firstMessageOrder).toArray();
        messages.sort((a,b) => a.order - b.order);
        if(messages.length === 0) {
          return {finished:true};
        }
        // grab the last `numMessagesPerDisplayBatch` messages
        let displayedMessages = messages.slice(-numMessagesPerDisplayBatch);
        const thread = (await db.threads.where("id").equals(threadId).toArray())[0];
        const character = (await db.characters.where("id").equals(thread.characterId).toArray())[0];

        let characterIdToCharacterObj = {
          "-1": await getUserCharacterObj(threadId),
          "-2": await getSystemCharacterObj(threadId),
          [character.id]: character,
        };

        // get top element in feed
        let topEl = $.messageFeed.querySelector(".message");
        // get scroll distance from top element
        let scrollDistanceFromTopEl = topEl.getBoundingClientRect().top - $.messageFeed.getBoundingClientRect().top;

        let messageEls = await Promise.all(displayedMessages.map(m => createMessageElement(m, {character:characterIdToCharacterObj[m.characterId]})));
        messageEls.reverse();
        for(let el of messageEls) {
          $.messageFeed.prepend(el);
          attachEventHandlersToMessageEl(el);
        }

        // scroll to original top element, restoring original distance
        $.messageFeed.scrollTop = topEl.getBoundingClientRect().top - $.messageFeed.getBoundingClientRect().top - scrollDistanceFromTopEl;
        
        return {finished:false};
      }

      function createInlineReminderMessage(reminderMessage) {
        let tmp = document.createElement("div");
        if(reminderMessage.length > 50) reminderMessage = reminderMessage.slice(0, 30) + "…";
        tmp.innerHTML = `
          <div class="inlineReminderMessage" style="margin-bottom: 0.25rem;">
            <div style="opacity: 0.5;font-size: 0.7rem;text-align: center;"><span>${reminderMessage}</span> <span class="inlineReminderMessageEditButton" style="cursor: pointer;">✏️</span></div>
          </div>
        `;
        let el = tmp.firstElementChild;
        el.querySelector(".inlineReminderMessageEditButton").addEventListener("click", async function() {
          let threadId = activeThreadId;
          let thread = await db.threads.get(threadId);
          let characterId = thread.characterId;
          let character = await db.characters.get(characterId);

          let reminderMessage = character.reminderMessage || "";
          
          let usingThreadReminderMessage = false;
          if(typeof thread.character.reminderMessage === "string") {
            usingThreadReminderMessage = true;
            reminderMessage = thread.character.reminderMessage;
          }

          let result = await prompt2({
            reminderMessage: {label: "Edit the character's reminder message. <b>Note:</b> This text is placed in a 'hidden' message right before the character responds. Be careful that your reminder message doesn't 'throw off' the conversation. You can try putting your reminder message in parentheses like (Reminder: ...) or (Note: ...) or (Thought: ...) or (OOC: ...) if your character is responding to the reminder message. The <a href='https://github.com/josephrocca/OpenCharacters/blob/main/docs/instruction-and-reminder.md' target='_blank'>advanced syntax</a> may also be useful.", height:"fit-content", type: "text", defaultValue: reminderMessage, focus:true, placeholder: "Enter a reminder message here. A reminder message is a 'system' message that helps remind/command/instruct the AI on how to respond."}
          });
          // debugger;
          if(result) {
            if(usingThreadReminderMessage) {
              await db.transaction('rw', db.threads, async tx => {
                thread = await tx.table("threads").get(threadId);
                thread.character.reminderMessage = result.reminderMessage;
                await tx.table("threads").put(thread);
              });
            } else {
              await db.characters.update(characterId, {reminderMessage:result.reminderMessage});
            }
            await updateInlineReminderMessage();
          }
        });
        return el;
      }

      export async function updateInlineReminderMessage(opts={}) {
        // note: opts.aiCharacter and opt.thread can be passed for performance reasons if the caller already has the aiCharacter object

        // place reminder element before the most recent bot message
        let characterId = activeCharacterId;
        let threadId = activeThreadId;
        let character;
        if(!opts.aiCharacter){
          character = await db.characters.get(characterId);
        } else {
          character = opts.aiCharacter;
        }

        let thread;
        if(!opts.thread){
          thread = await db.threads.get(threadId);
        } else {
          thread = opts.thread;
        }

        let showInlineReminder;
        if(!opts.showInlineReminder) {
          showInlineReminder = (await db.misc.get("showInlineReminder"))?.value || "yes";
        } else {
          showInlineReminder = opts.showInlineReminder;
        }

        let reminderMessage = character.reminderMessage || "";
        let usingThreadReminderMessage = false;
        if(typeof thread.character.reminderMessage === "string") {
          usingThreadReminderMessage = true;
          reminderMessage = thread.character.reminderMessage;
        }

        let botMessages = [...$.messageFeed.querySelectorAll(`.message[data-character-id='${characterId}']`)];

        // remove existing inline reminder messages (important to do this after the async db call above to be sure that if updateInlineReminderMessage is for some reason called twice very close together, we won't get too inline reminders)
        $.messageFeed.querySelectorAll(".inlineReminderMessage").forEach(el => el.remove());

        if(!reminderMessage.trim() || botMessages.length === 0) {
          return;
        }

        let lastBotMessageEl = botMessages.at(-1);

        if($.messageFeed.querySelector(".message") === lastBotMessageEl) {
          return; // don't put it on the very first message in the feed, because it looks weird and is probably unnecessary anyway
        }

        let el = createInlineReminderMessage(reminderMessage);

        if(showInlineReminder === "no") {
          el.style.display = "none";
        }

        let shouldScrollDown = messageFeedIsNearBottom();
          
        lastBotMessageEl.before(el);

        if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;
      }

      let hljs = null;

      let initiatedHighlightJsLoad = false;

      async function highlightCodeBlocks(el) {
        if(el.querySelectorAll("pre").length === 0) return;
        if(!initiatedHighlightJsLoad) {
          initiatedHighlightJsLoad = true;
          // importStylesheet("https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11.7.0/build/styles/default.min.css");
          importStylesheet("https://cdn.jsdelivr.net/npm/highlight.js@11.7.0/styles/atom-one-dark.css");
          hljs = await import("https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.7.0/es/highlight.min.js").then(m => m.default);
        }
        while(!hljs) {
          await new Promise(r => setTimeout(r, 100));
        }
        // i was originally checking el.isConnected as an optimisation, but it sometimes returns false (not exactly sure why) so I'm not checking it anymore
        el.querySelectorAll("pre[data-markdown-codeblock]").forEach(pre => {
          let language = pre.dataset.markdownCodeblock;
          if(language && hljs.getLanguage(language)) {
            hljs.highlightElement(pre, { language });
          } else {
            hljs.highlightElement(pre); // auto-detect language
          }
        });
      }

      export function handleStreamingReplyChunk(chunk, messageEl) {
        let messageTextEl = messageEl.querySelector(".messageText");
        if(chunk.isFirst) messageEl.dataset.streamedMessageText = "";
        messageEl.dataset.streamedMessageText += chunk.text;
        // show what the final text will be (quotes, newlines, dashes, asterisks cleaned), so nothing changes shape when generation ends; the raw text stays in the dataset
        let streamedMessageText = cleanReplyText(messageEl.dataset.streamedMessageText, {final:false});

        let shouldScrollDown = messageFeedIsNearBottom();

        // if there's an unclosed codeblock, close it during streaming:
        if([...streamedMessageText.matchAll(/\n```/g)].length % 2 === 1) {
          streamedMessageText += "\n```";
        }

        messageTextEl.innerHTML = DOMPurify.sanitize(marked.parse(streamedMessageText), domPurifyOptions);
        // messageTextEl.querySelectorAll("pre > code").forEach(el => el.outerHTML = el.innerHTML); // not sure why `marked` is adding <pre><code>...</code></pre> around code blocks, but this fixes it
        
        highlightCodeBlocks(messageTextEl);

        if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;
      }

      export function createPaddedTypingIndicatorHtml() {
        return `<div style="margin-top:0.25rem; margin-left:0.25rem;">${createTypingIndicatorHtml()}</div>`;
      }

      export function createTypingIndicatorHtml() {
        return `<div class="ticontainer"><div class="tiblock"><div class="tidot"></div><div class="tidot"></div><div class="tidot"></div></div></div>`;
      }

      export function messageFeedIsNearBottom() {
        return $.messageFeed.scrollHeight - $.messageFeed.scrollTop - $.messageFeed.offsetHeight < 50;
      }

      export async function addMessageToFeed(originalMessageObj, opts={}) {
        let threadId = originalMessageObj.threadId;
        let thread = await db.threads.get(threadId);

        let messageObj;
        if(opts.skipReaderRendering) {
          messageObj = originalMessageObj;
        } else {
          [ messageObj ] = await renderMessagesForReader({messages:[originalMessageObj], reader:"user", threadId});
        }
        
        let userCharacter = await getUserCharacterObj(threadId);
        let character = opts.character;
        if(!character) {
          if(messageObj.characterId === -1) character = userCharacter;
          else if(messageObj.characterId === -2) character = await getSystemCharacterObj(threadId);
          else character = await db.characters.get(messageObj.characterId);
        }
        let el = await createMessageElement(messageObj, {character});
        
        // A generation keeps running while the user looks at another thread. Messages of a thread that is not the viewed one never go into the visible feed:
        // the element is built but left detached, and the message is only in the database (the thread's own feed renders it when it is opened).
        const threadIsViewed = threadId === activeThreadId;
        if(opts.inPlaceOf) {
          if(opts.inPlaceOf.parentNode) opts.inPlaceOf.replaceWith(el);
          else if(threadIsViewed && messageObj.id !== undefined && !$.messageFeed.querySelector(`[data-id="${messageObj.id}"]`)) $.messageFeed.appendChild(el); // placeholder was lost when the feed was re-rendered meanwhile
        } else if(opts.insertAfter) {
          opts.insertAfter.after(el);
        } else if(opts.insertBefore) {
          opts.insertBefore.before(el);
        } else if(threadIsViewed) {
          // otherwise we append:
          let shouldScrollDown = messageFeedIsNearBottom();
          $.messageFeed.appendChild(el);
          if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;
        }

        if(threadIsViewed) hideEl($.noMessagesNotice);
        attachEventHandlersToMessageEl(el, {showVariantsSelector:opts.showVariantsSelector});
        
        if(threadIsViewed) {
          await updateInlineReminderMessage();

          for(let undoButton of $.messageFeed.querySelectorAll(".undoMessageDeleteButton")) {
            undoButton.remove();
          }
        }

        return el;
      }

      let mousePos = {x:0, y:0};

      window.addEventListener("mousemove", function(e) {
        mousePos = {x:e.clientX, y:e.clientY};
      });

      async function switchMessageVariant(messageEl, nextOrPrevious) {
        if(nextOrPrevious === "previous") {
          let message = await db.messages.get(parseInt(messageEl.dataset.id));
          let currentIndex = message.variants.findIndex(v => v===null); // current message is represented with `null` in variant array
          message.variants[currentIndex] = message.message;
          if(currentIndex-1 < 0) currentIndex = message.variants.length;
          message.message = message.variants[currentIndex-1];
          message.variants[currentIndex-1] = null;
          await db.messages.put(message);
          let newMessageEl = await addMessageToFeed(message, {inPlaceOf:messageEl, showVariantsSelector:true});
          newMessageEl.querySelector(".currentVariantNumber").innerHTML = `${(currentIndex-1) + 1}<span style="opacity:0.5">/${message.variants.length}</span>`; // +1 because 1-indexed
        } else if(nextOrPrevious === "next") {
          let message = await db.messages.get(parseInt(messageEl.dataset.id));
          let currentIndex = message.variants.findIndex(v => v===null); // current message is represented with `null` in variant array
          message.variants[currentIndex] = message.message;
          if(currentIndex+1 >= message.variants.length) currentIndex = -1;
          message.message = message.variants[currentIndex+1];
          message.variants[currentIndex+1] = null;
          await db.messages.put(message);
          let newMessageEl = await addMessageToFeed(message, {inPlaceOf:messageEl, showVariantsSelector:true});
          newMessageEl.querySelector(".currentVariantNumber").innerHTML = `${(currentIndex+1) + 1}<span style="opacity:0.5">/${message.variants.length}</span>`; // +1 because 1-indexed
        } else {
          throw new Error("Invalid nextOrPrevious value: "+nextOrPrevious);
        }
      }

      function attachEventHandlersToMessageEl(messageEl, opts={}) {
        const recomputeButton = messageEl.querySelector(".recomputeButton");

        messageEl.querySelector(".editButton").addEventListener("click", messageEditButtonClickHandler);
        messageEl.querySelector(".messageText").addEventListener("dblclick", messageTextDoubleClickHandler);
        recomputeButton.addEventListener("click", async function() {
          await regenerateMessage(messageEl);
        });


        messageEl.querySelector(".prevMessageVariantButton").addEventListener("click", async function() {
          await switchMessageVariant(messageEl, "previous");
        });
        messageEl.querySelector(".nextMessageVariantButton").addEventListener("click", async function() {
          await switchMessageVariant(messageEl, "next");
        });


        messageEl.querySelector(".deleteButton").addEventListener("click", messageDeleteButtonClickHandler);
        messageEl.querySelector(".showHiddenMessageButton").addEventListener("click", showHiddenMessageClickHandler);
        // messageEl.querySelector(".messageText").querySelectorAll("pre > code").forEach(el => el.outerHTML = el.innerHTML); // not sure why `marked` is adding <pre><code>...</code></pre> around code blocks, but this fixes it

        messageEl.querySelector(".brainButton")?.addEventListener("click", async function() {
          let message = await db.messages.get(parseInt(messageEl.dataset.id));
          
          let summary;
          let summaryUsed;
          if(message.summaryHashUsed) {
            summary = await db.summaries.get(message.summaryHashUsed);
            summaryUsed = summary.summary;
          }

          let memoriesUsed = await db.memories.where("id").anyOf(message.memoryIdBatchesUsed.flat()).toArray();
          let memoryBatchesUsed = message.memoryIdBatchesUsed;
          // replace ids in memoryBatchesUsed with memories from memoriesUsed:
          for(let batch of memoryBatchesUsed) {
            for(let i = 0; i < batch.length; i++) {
              batch[i] = memoriesUsed.find(m => m.id === batch[i]) ?? {text:"(memory not found - likely because it has since been edited or deleted)"};
            }
          }
          let loreEntriesUsed = await db.lore.where("id").anyOf(message.loreIdsUsed).toArray();

          let content = [];

          if(message.instruction) {
            content.push(`<b>Instruction Used:</b> ${message.instruction}`);
          }

          if(message.summaryHashUsed === undefined) {
            content.push(`<b>Summary Used:</b><div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(This message was created before message-summary-usage tracking was implemented)</div>`);
          } else if(message.summaryHashUsed === null) {
            content.push(`<b>Summary Used:</b><div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(No summary was used to generate this message. This is likely because the conversation was not yet long enough to warrant summarization)</div>`);
          } else {

            let summarySummarized = summary.prevSummaryHash ? await db.summaries.get(summary.prevSummaryHash) : null;
            let messagesSummarized = await db.messages.where("id").anyOf(summary.messageIds).toArray();
            messagesSummarized.sort((a,b) => a.order - b.order);

            messagesSummarized = await prepareMessagesForBot({messages:messagesSummarized});

            let messagesSummarizedHtml = `<details style="opacity:0.5; padding:1rem;"><summary style="cursor:pointer;">Click here to show what was summarized</summary>${summarySummarized ? "\n"+summarySummarized.summary : ""}\n\n${messagesSummarized.map(m => `<b>[${m.name}]:</b> ${sanitizeHtml(m.content)}`).join("\n\n")}</details>`;

            content.push(`<b>Summary Used:</b>\n${sanitizeHtml(summaryUsed)}<div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(you can edit the latest summary by typing <b>/sum</b> in the chat)</div>${messagesSummarizedHtml}`);
          }

          if(memoryBatchesUsed.length > 0) {
            content.push(`<b>Memories Used:</b>\n${sanitizeHtml(memoryBatchesUsed.map(batch => batch.map(m => m.text).join(" ⮕ ")).join("\n\n"))}<div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(you can add and edit memories by typing <b>/mem</b> in the chat)</div>`);
          } else {
            content.push(`<b>Memories Used:</b>\n<div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(No memories were used to generate this message. This is either because the conversation was not yet long enough to warrant memory storage/retrieval, or you don't have memories enabled in the character settings, or lore entries took precedence)</div>`);
          }
          
          if(loreEntriesUsed.length > 0) {
            content.push(`<b>Lore Entries Used:</b>\n${sanitizeHtml(loreEntriesUsed.map(m => m.text).join("\n\n"))}<div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(you can add and edit lore by typing <b>/lore</b> in the chat)</div>`);
          } else {
            content.push(`<b>Lore Entries Used:</b>\n<div style="opacity:0.5;font-size: 80%; margin-top:0.5rem;">(No lore entries were used to generate this message. This is either because the conversation was not yet long enough to warrant memory storage/retrieval, or you don't have memories enabled in the character settings, or memory entries took precedence. You can add and edit lore by typing <b>/lore</b> in the chat.)</div>`);
          }

          if(message.memoryQueriesUsed.length > 0) {
            content.push(`<b>Memory/Lore Queries Used:</b>\n${sanitizeHtml(message.memoryQueriesUsed.join("\n"))}`);
          }

          if(message.messageIdsUsed.length > 0) {
            let messages = await db.messages.where("id").anyOf(message.messageIdsUsed.filter(id => id !== -1)).toArray();
            messages.sort((a,b) => a.order - b.order);

            messages = await prepareMessagesForBot({messages});
            
            // we want `null` "holes" in the array for the messages that no longer exist:
            let messagesMap = {};
            messages.forEach((message) => { messagesMap[message.id] = message; });
            let messagesWithHoles = message.messageIdsUsed.map(id => id === -1 ? null : messagesMap[id]);

            content.push(`<b>Messages Used:</b>\n<details style="opacity:0.5; padding:1rem;"><summary style="cursor:pointer;">Click here to show messages</summary>\n${messagesWithHoles.map(m => m ? `<b>[${m.name}]:</b> ${sanitizeHtml(m.content)}` : "<b>[???]</b>: <span style='opacity:0.5;'>(Message no longer exists. May have been deleted by user, or by custom code.)</span>").join("\n\n")}</details>`);
          }
          
          // one item per block of data, so the popup can lay them out in columns
          const dataSpecs = {intro:{type:"none", html:`<div style="white-space:pre-wrap;">Here's some data that the character used to generate this message:</div>`}};
          content.forEach((block, i) => { dataSpecs["block"+i] = {type:"none", html:`<div style="white-space:pre-wrap;">${block}</div>`}; });
          prompt2(dataSpecs, { multiColumn: true, submitButtonText: "close", cancelButtonText: null });
        });
      }

      // right/left arrow to switch message variants:
      window.addEventListener("keydown", async function(e) {
        // if active element is a textarea/input, then return
        if(document.activeElement.tagName === "TEXTAREA" || document.activeElement.tagName === "INPUT") {
          return;
        }
        if($.messageFeed.offsetWidth === 0 || activeThreadId === null) {
          return;
        }

        // if they press right arrow, and the last message is on the final variant, then recompute the final message:
        if(e.key === "ArrowRight" || e.key === "ArrowLeft") {
          let threadId = parseInt($.messageFeed.dataset.threadId);
          let thread = await db.threads.get(threadId);
          let messages = await db.messages.where("threadId").equals(threadId).toArray();
          messages.sort((a,b) => a.order - b.order);
          let lastMessage = messages[messages.length-1];
          let lastMessageEl = [...$.messageFeed.querySelectorAll(".message")].pop();
          if(e.key === "ArrowRight") {
            // the `lastMessage.variants` array has `null` in the position of the 'current' message, so if null is at the end of the array, and they pressed right arrow, then we recompute:
            if(lastMessage.variants[lastMessage.variants.length-1] === null) {
              await regenerateMessage(lastMessageEl);
            } else {
              // otherwise we just move to the next variant:
              await switchMessageVariant(lastMessageEl, "next");
            }
          }
          if(e.key === "ArrowLeft") {
            // if the first variant is null, then we recompute:
            if(lastMessage.variants[0] === null) {
              await regenerateMessage(lastMessageEl);
            } else {
              // otherwise we just move to the previous variant:
              await switchMessageVariant(lastMessageEl, "previous");
            }
          }
        }
      });

      async function showHiddenMessageClickHandler() {
        let messageEl = this.closest(".message");
        let messageObj = db.messages.get(parseInt(messageEl.dataset.id));
        messageEl.classList.remove("hiddenFromUser");
      }

      let dataUrlToBlobUrlCache = new Map();

      export async function dataUrlToCachedBlobUrl(dataUrl) {
        if(dataUrlToBlobUrlCache.has(dataUrl)) return dataUrlToBlobUrlCache.get(dataUrl);
        let blob = await fetch(dataUrl).then(r => r.blob()); 
        let blobUrl = URL.createObjectURL(blob);
        dataUrlToBlobUrlCache.set(dataUrl, blobUrl);
        return blobUrl;
      }

      async function createMessageElement(messageObj, opts={}) {

        let messageObjHash = await sha256Text(JSON.stringify(messageObj));

        if(messageObj.character) debugger;

        let thread = await db.threads.get(messageObj.threadId);

        let character = opts.character;

        if(!character && messageObj.characterId === -1) character = await getUserCharacterObj(messageObj.threadId)
        if(!character && messageObj.characterId === -2) character = await getSystemCharacterObj(messageObj.threadId);
        if(!character && messageObj.characterId >= 0) character = await db.characters.get(messageObj.characterId);

        let tmp = document.createElement("div");
        let currentVariantNumber = messageObj.variants.findIndex(v => v === null) + 1;

        let variantCtnCss = "margin-left:0.25rem; display:flex; align-items:center; gap:0.25rem; font-size:0.8rem;"; // always visible, right of the regenerate button

        let avatarUrl = character.avatar.url;
        if(thread.character.avatar.url) avatarUrl = thread.character.avatar.url;
        if(messageObj.avatar?.url) avatarUrl = messageObj.avatar.url;
        if(avatarUrl && avatarUrl.startsWith("data:")) {
          avatarUrl = await dataUrlToCachedBlobUrl(avatarUrl);
        }

        let wrapperStyle = messageObj.wrapperStyle || thread.messageWrapperStyle || "";

        let avatarWidth = 50; // avatars have one fixed size
        let avatarHeight = 50;
        let avatarBorderRadius = "var(--border-radius)"; // avatars are always square

        let characterName = messageObjToCharacterName(messageObj, {thread, character});
        let defaultAvatar = avatarUrl ? null : getDefaultAvatar({name:characterName, uuid:character.uuid}); // initials on a colored background

        tmp.innerHTML = `
          <div class="message ${messageObj.hiddenFrom?.includes("user") ? "hiddenFromUser" : ""}" data-id="${sanitizeHtml(messageObj.id)}" data-order="${sanitizeHtml(messageObj.order)}" data-character-id="${sanitizeHtml(messageObj.characterId)}" data-can-delete="true" data-hash="${messageObjHash}" style="${sanitizeHtml(wrapperStyle)}; position:relative;">
            <div style="text-align:center;"><button class="showHiddenMessageButton" style="cursor:pointer; font-size:0.65rem;">Show hidden message</button></div>
            <div class="messageWrap">
              <div class="avatar" style="${defaultAvatar ? sanitizeHtml(defaultAvatar.style) : `background-image:url(${sanitizeHtml(avatarUrl)})`};width:${sanitizeHtml(avatarWidth)}px; min-width:${sanitizeHtml(avatarWidth)}px; height:${sanitizeHtml(avatarHeight)}px; border-radius:${sanitizeHtml(avatarBorderRadius)};">${defaultAvatar ? sanitizeHtml(defaultAvatar.initials) : ""}</div>
              <div style="padding-left:0.5rem; min-width: 0; width:100%;">
                <div class="info" style="flex-grow:1; display:flex; flex-wrap:wrap; font-size:80%; align-items:center; user-select:none;">
                  <div class="characterName" style="font-weight:bold;">${sanitizeHtml(characterName)}</div>
                  ${messageObj.hiddenFrom?.includes("ai") ? `<div class="hiddenFromAiIcon" onclick="alert('This icon indicates that this message is hidden from the AI.')" title="The AI cannot see this message." style="font-size:0.8rem; margin-left:1rem; display:flex; align-items: center; cursor:pointer;">🙈</div>` : ""}
                  <div class="messageButtons" style="display:flex; align-items:center; flex-basis:100%; margin-top:0.2rem;">
                    <div class="brainButton emojiButton" style="font-size:0.8rem; margin-right:0.75rem; display: flex; align-items: center; cursor:pointer;">🧠</div>
                    <div class="editButton emojiButton" style="font-size:0.8rem; margin-right:0.75rem; display: flex; align-items: center; cursor:pointer;">✏️</div>
                    <div class="deleteButton emojiButton" style="font-size:0.8rem; margin-right:0.75rem; display: flex; align-items: center; cursor:pointer;">🗑️</div>
                    <div style="position:relative;display:flex; align-items:center;">
                      <div class="recomputeButton emojiButton" style="font-size:0.8rem; display:flex; align-items: center; cursor:pointer;">♻️</div>
                      <div class="messageVariantsCtn" style="user-select:none; min-width:max-content; ${sanitizeHtml(variantCtnCss)}">
                        <span class="prevMessageVariantButton emojiButton">◄</span>
                        <span class="currentVariantNumber">${sanitizeHtml(currentVariantNumber)}<span style="opacity:0.5">/${sanitizeHtml(messageObj.variants.length)}</span></span>
                        <span class="nextMessageVariantButton emojiButton">►</span>
                      </div>
                    </div>
                  </div>
                </div>
                <div class="messageText" style="overflow-wrap:break-word;"></div>
              </div>
            </div>
          </div>
        `;
        let el = tmp.firstElementChild;
        el.querySelector(".messageText").innerHTML = DOMPurify.sanitize(marked.parse(messageObj.message), domPurifyOptions);
        // el.querySelector(".messageText").querySelectorAll("pre > code").forEach(el => el.outerHTML = el.innerHTML); // not sure why `marked` is adding <pre><code>...</code></pre> around code blocks, but this fixes it
        
        highlightCodeBlocks(el.querySelector(".messageText"));

        // add 'copy' button to code blocks
        el.querySelectorAll('.messageText pre').forEach(pre => {
          const wrapper = document.createElement('div');
          const button = document.createElement('button');
          button.innerText = 'copy';
          button.style.cssText = 'font-size:80%; position:absolute; top:0.25rem; right:0.25rem;';
          wrapper.style.position = 'relative';
          pre.parentNode.insertBefore(wrapper, pre);
          wrapper.appendChild(pre);
          wrapper.appendChild(button);

          button.addEventListener('click', async () => {
            let text = pre.innerText.trim(); // trim removes trailing newlines from bash commands which is a very good idea
            await navigator.clipboard.writeText(text);
            button.innerText = 'copied!';
            setTimeout(() => {
              button.innerText = 'copy';
            }, 2000);
          });
        });
        return el;
      }

      async function messageTextDoubleClickHandler(e) { // double-click the message text to edit it in place; Enter or clicking away saves, Shift+Enter adds a newline, Escape cancels
        if(e.target.closest("button, a, input, textarea, select, summary")) return;
        let messageEl = this.closest(".message");
        if(messageEl.dataset.canDelete === "false" || messageEl.querySelector(".inPlaceEditor")) return;
        const messageId = parseInt(messageEl.dataset.id);
        if(isNaN(messageId)) return;
        const originalMessage = await db.messages.get(messageId);
        if(!originalMessage) return;
        window.getSelection()?.removeAllRanges();

        const textEl = this;
        const editor = document.createElement("textarea");
        editor.className = "inPlaceEditor";
        editor.value = originalMessage.message;
        editor.style.cssText = "width:100%; box-sizing:border-box; font:inherit; color:inherit; background:var(--background); border:1px solid var(--border-color); border-radius:var(--border-radius); padding:0.25rem; resize:vertical; min-height:3rem;";
        textEl.style.display = "none";
        textEl.insertAdjacentElement("afterend", editor);
        const fitHeight = () => {
          editor.style.height = "auto";
          editor.style.height = Math.min(editor.scrollHeight + 4, window.innerHeight * 0.7) + "px";
        };
        editor.addEventListener("input", fitHeight);
        fitHeight();
        editor.focus();
        editor.setSelectionRange(editor.value.length, editor.value.length);

        let finished = false;
        async function finish(save) {
          if(finished) return;
          finished = true;
          const newText = editor.value;
          if(!save || newText === originalMessage.message) {
            editor.remove();
            textEl.style.display = "";
            return;
          }
          await db.messages.update(messageId, {message:newText});
          let newMessage = await db.messages.get(messageId);
          let shouldScrollDown = messageFeedIsNearBottom();
          await addMessageToFeed(newMessage, {inPlaceOf:messageEl});
          if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;
          await triggerMessageActionCustomCodeEvent({threadId:originalMessage.threadId, eventData:{messageId}, eventName:"MessageEdited"});
        }
        editor.addEventListener("keydown", (ev) => {
          if(ev.key === "Escape") {
            ev.preventDefault();
            finish(false);
          } else if(ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { // Shift+Enter keeps the default newline
            ev.preventDefault();
            finish(true);
          }
        });
        editor.addEventListener("blur", () => finish(true));
      }

      async function messageEditButtonClickHandler(e) {
        e.preventDefault();
        e.stopPropagation();
        let messageEl = this.closest(".message");
        const messageId = parseInt(messageEl.dataset.id);
        const originalMessage = await db.messages.get(messageId);
        let threadId = originalMessage.threadId;
        const thread = await db.threads.get(threadId);

        let insertNewMessageEl = document.createElement("div");
        insertNewMessageEl.style.cssText = "margin-top: 1rem;";
        insertNewMessageEl.innerHTML = `<span style="font-size:85%;">insert new message:</span> <button class="insertAbove">above</button> <button class="insertBelow">below</button>`;
        async function insertMessageHandler(aboveOrBelow) {
          const result = await prompt2({
            content: {label: "message:", type: "text", height:"fit-content", focus:true},
            author: {label: "author:", type: "select", options:[{value:"user"}, {value:"ai"}, {value:"system"}], defaultValue: "user"},
            hiddenFrom: {hidden:true, label: "hidden from:", type: "select", options:[{value:"user"}, {value:"ai"}, {content:"both", value:"user,ai"}, {content:"neither", value:""}], defaultValue: originalMessage.hiddenFrom.join(",")},
          });
          if(!result) return;
          let characterId = result.author === "user" ? -1 : result.author === "system" ? -2 : thread.characterId;
          let messageObj = createMessageObj({threadId, message:result.content, characterId, hiddenFrom:result.hiddenFrom.split(",")});
          
          let messages = await db.messages.where({threadId}).toArray();
          messages.sort((a,b) => a.order - b.order);
          let messageIndex = messages.findIndex(m => m.id === messageId);
          let prevOrder, nextOrder;
          if(aboveOrBelow === "above") {
            prevOrder = messageIndex > 0 ? messages[messageIndex-1].order : messages[messageIndex].order-1;
            nextOrder = originalMessage.order;
          } else {
            prevOrder = originalMessage.order;
            nextOrder = messageIndex < messages.length-1 ? messages[messageIndex+1].order : messages[messageIndex].order+1;
          }
          messageObj.order = (prevOrder + nextOrder) / 2;
          messageObj.id = await addMessageToDb(messageObj);
          
          let opts = {};
          if(aboveOrBelow === "above") opts.insertBefore = messageEl;
          else opts.insertAfter = messageEl;

          await addMessageToFeed(messageObj, opts);

          await triggerMessageActionCustomCodeEvent({threadId, eventData:{messageId:messageObj.id}, eventName:"MessageInserted"});
        }
        insertNewMessageEl.querySelector(".insertAbove").addEventListener("click", insertMessageHandler.bind(null, "above"));
        insertNewMessageEl.querySelector(".insertBelow").addEventListener("click", insertMessageHandler.bind(null, "below"));
        
        let promptOpts = {
          // CAUTION: All non-none types must have a defaultValue, since we use it for change detection, below
          message: {label: "message:", type: "text", height:"fit-content", defaultValue: originalMessage.message, focus:true},
          instruction: {label: "instruction:", type: "text", minHeight:"2rem", defaultValue: originalMessage.instruction || ""},
          hiddenFrom: {label: "hidden from:", type: "select", options:[{value:"user"}, {value:"ai"}, {content:"both", value:"user,ai"}, {content:"neither", value:""}], defaultValue: originalMessage.hiddenFrom.join(",")},
          insertMessage: {html: insertNewMessageEl, type: "none"},
        };
        const result = await prompt2(promptOpts, {submitButtonText:"save"});
        if(!result) return;

        let noChangesMade = true;
        for(let key of Object.keys(result)) {
          if(promptOpts[key].type === "none") continue;

          if(result[key] !== promptOpts[key].defaultValue) {
            noChangesMade = false;
            break;
          }
        }
        if(noChangesMade) return;

        result.hiddenFrom = result.hiddenFrom.split(",").filter(x => x);
        if(!result.instruction || !result.instruction.trim()) result.instruction = null;

        await db.messages.update(messageId, result);

        let newMessage = await db.messages.get(messageId);

        let shouldScrollDown = messageFeedIsNearBottom();
        await addMessageToFeed(newMessage, {inPlaceOf:messageEl});
        if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;

        await triggerMessageActionCustomCodeEvent({threadId, eventData:{messageId}, eventName:"MessageEdited"});
      }

      async function messageDeleteButtonClickHandler(e) {
        let messageEl = this.closest(".message");
        if(messageEl.dataset.canDelete === "false") return; // it doesn't exist (just a "typing indicator" place holder) - deletion during that time is handled within the doBotReplyIfNeeded function
        let threadId = activeThreadId;
        e.preventDefault();
        e.stopPropagation();
        const messageId = parseInt(messageEl.dataset.id);

        // deleting any message while something generates stops generation first; wait for it to unwind so it can't add a message after the deletion
        if(isGenerating()) {
          stopGeneration();
          for(let waited = 0; isGenerating() && waited < 3000; waited += 50) await new Promise(r => setTimeout(r, 50));
        }

        let prevMessageEl = messageEl.previousElementSibling;
        while(prevMessageEl && !prevMessageEl.classList.contains("message")) prevMessageEl = prevMessageEl.previousElementSibling;
        
        let messageObj = await db.messages.get(messageId);

        // remove any exsiting undo buttons
        for(let undoButton of $.messageFeed.querySelectorAll(".undoMessageDeleteButton")) {
          undoButton.remove();
        }

        let undoBtn = document.createElement("div");
        undoBtn.innerHTML = `<div class="undoMessageDeleteButton" style="text-align:center;"><button>undo deletion</button></div>`;
        undoBtn.querySelector("button").addEventListener("click", async function() {
          // add message back to db.
          // NOTE: the message will no longer be referenced in messageIdsUsed of other messages (due to safelyDeleteMessagesByIds tidying up those references), but that's not a big deal. Can improve this later if needed.
          await db.messages.add(messageObj);

          let opts = {};
          if(prevMessageEl) opts.insertAfter = prevMessageEl;
          await addMessageToFeed(messageObj, opts);
          
          undoBtn.remove();

          await updateInlineReminderMessage();
        });

        await safelyDeleteMessagesByIds([messageId]);
        messageEl.replaceWith(undoBtn);
        if(!$.messageFeed.querySelector(".message")) {
          showEl($.noMessagesNotice);
        }
        await updateInlineReminderMessage();
        await triggerMessageActionCustomCodeEvent({threadId, eventData:{messageId}, eventName:"MessageDeleted", triggerBotReply:false});
      }
