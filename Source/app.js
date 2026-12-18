// Main application code (moved out of index.html). Being split into feature modules step by step.
      import { $, $$, delay, showEl, hideEl, prompt2, createFloatingWindow, sanitizeHtml, textToSpeech, sha256Text, dedent, downloadTextOrBlob, cosineDistance, createLoadingModal, applyObjectOverrides, objectKeysAndTypesAreValid, importStylesheet, htmlToElement, jsonToBlob } from "./utils.js?v=35";
      import { db, upgradeCharacterFromOldVersion, upgradeMessageFromOldVersion, upgradeThreadFromOldVersion, upgradeMemoryFromOldVersion, upgradeLoreFromOldVersion, createMemoryIdToIndexMapForIncorrectlyIndexedOrUnindexedMemories } from "./db.js";
      import { defaultEndpointUrl, getEndpointUrl, getCompletionUrl } from "./server.js";
      import { countTokens, getMaxSequenceLength, countTokensInMessages, embedTexts, embeddingsAvailable } from "./tokens.js";
      import { activeThreadId, activeCharacterId, threadLoadingModal, currentBotReplySignals, lastBotReplyTime, botIsCurrentlyReplying, botIsCurrentlyReplyingPromise, alreadyRecomputingBotReply, setActiveThreadId, setActiveCharacterId, setThreadLoadingModal, setCurrentBotReplySignals, setLastBotReplyTime, setBotIsCurrentlyReplying, setBotIsCurrentlyReplyingPromise, setAlreadyRecomputingBotReply, liveReply, setLiveReply, clearLiveReply } from "./state.js";
      import { addCharacter, addThread, createMessageObj, defaultSystemName, defaultThreadName, defaultUserName, ensureLoreUrlsAreLoaded, generateTextFormatFromMessages, getCharacterHash, getSystemCharacterObj, getThreadJSONById, getUserCharacterObj, messageObjToCharacterName, parseMessagesFromTextFormat, safelyDeleteCharacterById, safelyDeleteMessagesByIds, threadHasMemoriesOrLore, ensureThreadEmbeddings } from "./store.js";
      import { availableModels, broadlyAvailableModels, compressText, getChatCompletion, openAiErrorTypeToReadableError, updateModelList } from "./llm.js";
import { createNewCustomCodeIframeForThread, customCodeIframes, messagesFromCustomCodeFormat, messagesToCustomCodeFormat, sendCustomCodeIframeMessage, triggerMessageActionCustomCodeEvent, triggerStreamingMessageChunkCustomCodeEvent, updateCustomCodeIframeVisibility } from "./custom-code.js";
import { characterDetailsPrompt, characterNameValidationPattern, editCharacterById, renderCharacterList } from "./characters.js";
import { checkForHashCommand } from "./import-export.js";
import { addMessageToDb, renderThreadList } from "./threads.js";
import { addMessageToFeed, createPaddedTypingIndicatorHtml, handleStreamingReplyChunk, messageFeedIsNearBottom, renderMessageFeed, updateInlineReminderMessage } from "./feed.js";
import { computeAndSaveThreadSummaryIfNeeded, getBotReply, prepareMessagesForBot } from "./prompt.js";
import { flashStatus, setStatus, describeProgress } from "./status.js";
import { doAutoReplies, doBotReplyIfNeeded, refuseIfBusy, stopGeneration, setOnStop, runStoppable } from "./reply.js";
import { defaultTemperature, getFitMessagesInContextMethod, embeddingModelName } from "./settings.js";

      export let JSON5;
      (async function() {
        JSON5 = await import('https://cdn.jsdelivr.net/npm/json5@2.2.2/dist/index.min.mjs').then(m => m.default);
      })();

      // TODO: allow <style> when you work out how to scope it to the current message only - maybe just use a CSS parser and add .messageText prefix to selectors - https://github.com/jotform/css.js
      // TODO: allow sandboxed iframes in messages? so devs can add dynamic/interactive message content? I think they may even be able to communicate with their custom code iframe?!
      export let domPurifyOptions = {
        FORBID_TAGS: ['style'],
        ADD_ATTR: ['onclick'], // WARNING: I'm using a hook (below) to make this safe. Be careful when editing this stuff.
      };
      DOMPurify.addHook('uponSanitizeAttribute', function (node, data) {
        if(data.attrName === "onclick") {
          node.dataset.onClickCode = data.attrValue;
          data.attrValue = "window.runCodeInCustomCodeIframe(this.dataset.onClickCode)";
        }
      });

      const markedRenderer = new marked.Renderer();
      markedRenderer.code = (source, lang) => {
        const escapedSource = sanitizeHtml(source);
        if(lang) {
          return `<pre data-markdown-codeblock="${sanitizeHtml(lang)}">${escapedSource}</pre>`;
        } else {
          return `<pre data-markdown-codeblock>${escapedSource}</pre>`;
        }
      };
      marked.setOptions({
        renderer: markedRenderer,
      });

      window.onerror = function(errorMsg, url, lineNumber, columnNumber, errorObj) {
        alert(`Please report this error on the Discord or Github:\n\n${errorMsg}\n\nstack: ${errorObj?.stack}\n\nline: ${lineNumber}`);
        if(errorObj?.stack.toLowerCase().includes("databaseclosederror")) {

        }
        return false;
      }

      if(!window.isSecureContext) {
        alert("Hey, looks like you're trying to host this locally, but you have hosted it in an insecure context - i.e. you're serving it on HTTP instead of HTTPS. Unfortunately there are a bunch of features that are disabled on HTTP connections for modern browsers. localhost is treated as a secure context for development purposes, but if you want to server it on the internet, then I recommend using Cloudflare - you just switch your domain's nameservers to them and then it's basically a button click and you've got HTTPS. Much easier than setting up your own certificate stuff.");
      }

      $.messageFeed.addEventListener("keydown", async function(e) {
        debugger;
      });

      // polyfill for navigator.userActivation
      if(!navigator.userActivation) {
        navigator.userActivation = {hasBeenActive:false};
        let pageActivationClickHandler = (e) => {
          if(e.isTrusted) {
            navigator.userActivation.hasBeenActive = true;
            window.removeEventListener("click", pageActivationClickHandler);
          }
        }
        window.addEventListener("click", pageActivationClickHandler);
      }


      // dragula([$.messageFeed], {
      //   moves: function (el, source, handle, sibling) {
      //     return el.classList.contains("message") && handle.classList.contains("avatar");
      //   },
      //   revertOnSpill: true,
      // });

      prompt2.defaults = {
        backgroundColor: "var(--background)",
        borderColor: "var(--border-color)",
      };
      createFloatingWindow.defaults = {
        backgroundColor: "var(--background)",
        borderColor: "var(--border-color)",
      };

      // TODO: improve this heuristic. this isn't just about screen width - it's also about touch screens (no pointer hover events).
      // ALSO: This is a bit of a misnomer. It's used for stuff like determining how to show the right column, which is really about screen width, not mobile/touchscreen stuff.
      export const isMobile = window.innerWidth < 700;

      if(isMobile) {
        document.body.classList.add("isMobile"); // to use in CSS selectors
      }
      
      function openLeftColumn() {
        showEl($.leftColumn);
        document.querySelectorAll(".openLeftColumnButton").forEach(el => hideEl(el));
        showEl($.closeLeftColumnButton);
        if(isMobile) {
          showEl($.middleColumnShadowOverlay);
        }
      }
      export function closeLeftColumn() {
        hideEl($.leftColumn);
        document.querySelectorAll(".openLeftColumnButton").forEach(el => showEl(el));
        hideEl($.closeLeftColumnButton);
        if(isMobile) {
          hideEl($.middleColumnShadowOverlay);
        }
      }
      $.closeLeftColumnButton.addEventListener("click", closeLeftColumn);
      document.querySelectorAll(".openLeftColumnButton").forEach(el => {
        el.addEventListener("click", (e) => {
          e.stopPropagation(); // <-- since this hovers over middle column, and on mobile we close left column when they tap middle column
          openLeftColumn();
        });
      });
      if(isMobile) {
        closeLeftColumn();
        // if they click anywhere in the middle column, close the menu
        $.middleColumnShadowOverlay.addEventListener("click", (e) => {
          e.stopPropagation();
          closeLeftColumn();
        });
      }


      {
        let messageFeedHeaderBarHideTimeout = null;
        let isMouseInTriggerArea = false;
        function showMessageFeedTopMenu() {
          clearTimeout(messageFeedHeaderBarHideTimeout);
          messageFeedHeaderBarHideTimeout = null;
          showEl($.messageFeedHeaderBar);
        }
        function hideMessageFeedTopMenu() {
          if(messageFeedHeaderBarHideTimeout !== null) return; // hiding settimeout already in progress
          clearTimeout(messageFeedHeaderBarHideTimeout);
          messageFeedHeaderBarHideTimeout = setTimeout(() => {
            hideEl($.messageFeedHeaderBar);
          }, 2000);
        }
        window.addEventListener("mousemove", (e) => {
          if (e.pageY < 80) { // show:
            isMouseInTriggerArea = true;
            showMessageFeedTopMenu();
          } else { // hide if visible:
            isMouseInTriggerArea = false;
            if ($.messageFeedHeaderBar.offsetHeight > 0 && !lastMessageFeedScrollWasUp) {
              hideMessageFeedTopMenu();
            }
          }
        });
        let messageFeedScrollTop = 0;
        let lastMessageFeedScrollWasUp = true;
        $.messageFeed.addEventListener("scroll", function (e) {
          let newScrollTop = e.target.scrollTop;
          if (newScrollTop < messageFeedScrollTop) { // they scrolled up, so show menu
            lastMessageFeedScrollWasUp = true;
            showMessageFeedTopMenu();
          }
          if (newScrollTop > messageFeedScrollTop) { // they scrolled down, so hide menu if their mouse isn't in trigger area
            lastMessageFeedScrollWasUp = false;
            if(!isMouseInTriggerArea || isMobile) {
              hideMessageFeedTopMenu();
            }
          }
          messageFeedScrollTop = newScrollTop;
        }, { passive: true });
      }

      if(isMobile) {
        $.customCodeIframeHorizontalResizeBar.style.display = "none";
        $.customCodeColumn.style.width = "100%";

        $.rightColumn.style.position = "fixed";
        $.rightColumn.style.top = "0";
        $.rightColumn.style.right = "0";
        $.rightColumn.style.bottom = "0";
        $.rightColumn.style.left = "0";
        $.rightColumn.style.zIndex = "100";
        $.rightColumn.style.width = "";

        $.rightColumn.style.pointerEvents = "none";
        $.rightColumn.style.opacity = "0";

        $.toggleRightColumnButton.addEventListener("click", function() {
          if($.rightColumn.dataset.visible === "yes") {
            $.rightColumn.style.pointerEvents = "none";
            $.rightColumn.style.opacity = "0";
            $.rightColumn.dataset.visible = "no";
            $.toggleRightColumnButton.textContent = "⚛️";
          } else {
            $.rightColumn.style.pointerEvents = "";
            $.rightColumn.style.opacity = "1";
            $.rightColumn.dataset.visible = "yes";
            $.toggleRightColumnButton.textContent = "💬";
          }
        });
      }


      

      
      // function createInlineSummaryEditor(summaryText) {
      //   let tmp = document.createElement("div");
      //   if(summaryText.length > 50) summaryText = summaryText.slice(0, 30) + "…";
      //   tmp.innerHTML = `
      //     <div class="inlineSummaryEditor" style="margin-bottom: 0.25rem;">
      //       <div style="opacity: 0.5;font-size: 0.7rem;text-align: center;"><b>Summary so far:</b> <span>${summaryText}</span> <span class="inlineSummaryEditButton" style="cursor: pointer;">✏️</span></div>
      //     </div>
      //   `;
      //   let el = tmp.firstElementChild;
      //   el.querySelector(".inlineSummaryEditButton").addEventListener("click", async function() {
      //     let threadSummariesArr = await db.summaries.where('threadId').equals(threadId).toArray();
      //     let latestSummary = threadSummariesArr.sort((a,b) => b.id-a.id)[0];
      //     let result = await prompt2({
      //       summaryText: {label: "Summary of preceding messages:", height:"fit-content", type: "text", defaultValue: reminderMessage, placeholder: "Write your summary here."}
      //     });
      //     if(result) {
      //       await db.summaries.update(characterId, {reminderMessage:result.reminderMessage});
      //       await updateInlineSummaryEditor();
      //     }
      //   });
      //   return el;
      // }

      // async function updateInlineSummaryEditor() {
      //   $.messageFeed.querySelectorAll(".inlineSummaryEditor").forEach(el => el.remove());
      //   let threadId = activeThreadId;
      //   let threadSummariesArr = await db.summaries.where('threadId').equals(threadId).toArray();
      //   let messagesArr = await db.messages.where('threadId').equals(threadId).toArray();
      //   let undeletedMessageIds = messagesArr.map(m => m.id);
      //   let latestSummaryObj = threadSummariesArr.sort((a,b) => b.id-a.id)[0];

      //   if(!latestSummaryObj) {
      //     return;
      //   }
      //   let latestMessage = botMessages.at(-1);
      //   let el = createInlineSummaryEditor(latestSummaryObj);
      //   lastBotMessageEl.before(el);
      // }

      
      // $.newFolderCharacterButton.addEventListener("click", async function() {
      //   let folderName = prompt("Folder name:");
      //   if(!folderName) return;
      // });


      

      // $.threadSettingsButton.addEventListener("click", async function() {
      //   let threadId = activeThreadId;
      //   let thread = await db.threads.get(threadId);

      //   const result = await prompt2({
      //     modelName: { label: "Model name:", type:"select", options:[availableModels.filter(m => m.type === "completion" || m.type === "chat-completion").map(m => ({value:m.name, content:m.shortLabel ?? m.name}))], defaultValue: thread.modelName },
      //     fitMessagesInContextMethod: { hidden:true, label: "Method for fitting messages within model's context limit.", type:"select", options:[{value:"dropOld", content:"drop oldest messages"}, {value:"summarizeOld", content:"summarize oldest messages"}], defaultValue: defaultValues.fitMessagesInContextMethod },
      //     autoGenerateMemories: { hidden:true, show:d=>d.fitMessagesInContextMethod==="summarizeOld", label: "Persistent, 'infinite' character memory:", infoTooltip:"This increases the cost by up to 2x and makes responses a bit slower, but gives the character the ability to 'save' memories, and 'recall' them when they're relevant. Currently this only works within individual threads - i.e. characters can't recall details from *other* threads.", type:"select", options:[{value:"none", content:"disabled"}, {value:"v1", content:"enabled"}], defaultValue: defaultValues.associativeMemoryMethod },
      //     textEmbeddingModelName: { hidden:true, label: "Memory embedding model:", infoTooltip:"Yep, there's currently only one option for this. Will add more in the future. It's what converts each memory (text) into a list of numbers that can be efficiently used for search/similarity/lookup.", type:"select", options:[...broadlyAvailableModels.filter(m => m.type === "text-embedding").map(m => ({value:m.name, content:m.name}))], defaultValue: defaultValues.textEmbeddingModelName },
      //   }, {submitButtonText: "save", showHiddenInputsText: "show advanced options"});
      //   if(!result) return;

      //   ## todo: update that code that re-computes all embeddings if they change the embedding model- that's not needed at the character-level anymore, but we need it here at the thread-level edits.

      // });


      

      // const systemName = "System"; // name for the role:system messages (needed for non-chat models like gpt-3.5-turbo-instruct e.g. "System: Sammy has joined the chat")


      export function updateFavicon(url) {
        let link = document.querySelector("link[rel~='icon']");
        if(!link) {
          link = document.createElement('link');
          link.rel = 'icon';
          document.head.appendChild(link);
        }
        link.href = url || "https://user-images.githubusercontent.com/1167575/236043589-96770b23-4378-4114-9807-7dfad8e72f71.png";
      }
      updateFavicon();


      // for debugging:
      window.embedTexts = embedTexts;
      window.cosineDistance = cosineDistance;
      window.getChatCompletion = getChatCompletion;


      // async function getCompletion({prompt, modelName, temperature, stopSequences, topP, frequencyPenalty, presencePenalty}) {

      //   // NOTE: This function is currently unused.
      //   // TODO: before using this function, you need to fix/add this stuff like in getChatCompletion:
      //   // - openAiErrorTypeToReadableError
      //   // - trackTokenUsage
      //   // - modelNameToModelType
      //   // - modelNameToMaxTokenLimit
      //   // ********You basically need to go through getChatCompletion line-by-line and copy over the relevant stuff.********

      //   // let tokenLimit = modelNameToMaxTokenLimit[modelName];
      //   // tokenLimit -= tokenLimit*0.15; // buffer due to token count being an estimate
      //   // let numTokensInContext = await countTokensInMessages(messages);

      //   let modelObj = availableModels[modelName];
      //   let apiKey = modelObj.apiKey;
      //   if(apiKey === "<OPENAI>") {
      //     apiKey = (await db.misc.get("openAiApiKey"))?.value;
      //   }

      //   let modelType = availableModels[modelName].type;
      //   if(!modelType) throw new Error(`getCompletion: modelType not found for modelName: ${modelName}`);

      //   let result;

      //   if(modelType === "completion") {

      //     let data = {
      //       model:modelName,
      //       prompt,
      //       temperature: temperature ?? 0.7,
      //     };
      //     if(stopSequences) data.stop = stopSequences;
      //     if(topP) data.top_p = topP;
      //     if(frequencyPenalty) data.frequency_penalty = frequencyPenalty;
      //     if(presencePenalty) data.presence_penalty = presencePenalty;

      //     let json = await fetch(modelObj.endpointUrl, {
      //       method: "POST",
      //       headers: apiKey ? { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" } : undefined,
      //       body: JSON.stringify(data),
      //     }).then(r => r.json()).catch(e => alert("getCompletion: "+e.stack));
          
      //     if(json?.error) {
      //       console.error(json.error);
      //       alert(`Error during getCompletion:\n` + (openAiErrorTypeToReadableError[json.error.type] ? openAiErrorTypeToReadableError[json.error.type] : JSON.stringify(json.error, null, 2)+"\n\nPlease screenshot this error and share on our Discord server or Github."));
      //     }

      //     result = json?.choices[0].text.trim();

      //   } else {

      //     let leadInTextLength = 20;

      //     let data = {
      //       model:modelName,
      //       messages: [
      //         {
      //           role: "system",
      //           content: "You are a text completion assistant. You respond with the most likely completion of the prompt that the user provides."
      //         },
      //         {
      //           role: "user",
      //           content: `${prompt}\n\n---\n\nPlease continue the above text. Your reply must start with "${prompt.slice(-leadInTextLength)}", and should ONLY include the completion of the prompt - nothing else. Reply with a plausible completion and start your message with: "${prompt.slice(-leadInTextLength)}"`,
      //         },
      //       ],
      //       temperature: temperature ?? 0.7,
      //     };
      //     if(stopSequences) data.stop = stopSequences;
      //     if(topP) data.top_p = topP;
      //     if(frequencyPenalty) data.frequency_penalty = frequencyPenalty;
      //     if(presencePenalty) data.presence_penalty = presencePenalty;

      //     let json = await fetch(modelObj.endpointUrl, {
      //       method: 'POST',
      //       headers: apiKey ? { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' } : undefined,
      //       body: JSON.stringify(data),
      //     }).then(r => r.json()).catch(e => alert("getCompletion: "+e.stack));
          
      //     if(json?.error) {
      //       console.error(json.error);
      //       alert(`Error during getCompletion:\n` + (openAiErrorTypeToReadableError[json.error.type] ? openAiErrorTypeToReadableError[json.error.type] : JSON.stringify(json.error, null, 2)+"\n\nPlease screenshot this error and share on our Discord server or Github."));
      //     }

      //     result = json.choices[0].message.content;
      //     result = result.slice(leadInTextLength); // remove the "lead in" text
      //   }
      //   return result;
      // }


      {
        let debounceTimeout = null;
        $.messageInput.addEventListener("input", async function(e) {
          // debounce, and after 500ms, save current $.messageInput.value to thread.unsentMessageText
          if(debounceTimeout) clearTimeout(debounceTimeout);
          debounceTimeout = setTimeout(async function() {
            let threadId = activeThreadId;
            await db.threads.update(threadId, {unsentMessageText: $.messageInput.value});
          }, 500);
        });
      }


      export async function sendButtonClickHandler() {
        if($.messageInput.value.trim() === "") return; // empty or whitespace-only messages are never sent
        if(refuseIfBusy()) return; // no queue: ignored while a reply is running
        $.sendButton.disabled = true;

        try {
          let threadId = activeThreadId;
          let thread = await db.threads.get(threadId);
          let characterId = thread.characterId;
          let threadCharacter = await db.characters.get(characterId);
          let message = $.messageInput.value;

          // This use used to detect if the browser is not allowing persistent storage, even if the user has been using the app for quite a while.
          // Can't just use e.g. message count because user could have just imported a bunch of messages.
          let datesApplicationWasUsedInThisBrowser = (await db.misc.get("datesApplicationWasUsedInThisBrowser"))?.value ?? [];
          datesApplicationWasUsedInThisBrowser.push(new Date().toISOString().slice(0,10));
          datesApplicationWasUsedInThisBrowser = [...new Set(datesApplicationWasUsedInThisBrowser)];
          await db.misc.put({key: "datesApplicationWasUsedInThisBrowser", value: datesApplicationWasUsedInThisBrowser});

          // if user sent message history contains message, move it to the end, otherwise add it to the end:
          let userMessageHistoryEntry = thread.userMessagesSentHistory.find(x => x.text === message);
          if(userMessageHistoryEntry) {
            thread.userMessagesSentHistory.splice(thread.userMessagesSentHistory.indexOf(userMessageHistoryEntry), 1);
          } else {
            userMessageHistoryEntry = {text:message, isPinned:false};
          }
          thread.userMessagesSentHistory.push(userMessageHistoryEntry);
          // ensure isPinned items are at the end of the array:
          thread.userMessagesSentHistory.sort((a,b) => a.isPinned === b.isPinned ? 0 : a.isPinned ? 1 : -1);
          // keep only the last 50 messages:
          thread.userMessagesSentHistory = thread.userMessagesSentHistory.slice(-30); 
          await db.threads.update(threadId, {userMessagesSentHistory:thread.userMessagesSentHistory});

          try {

            if(message.trim() === "/ai" || message.startsWith("/ai ")) {
              // $.messageInput.value = "";

              if(message.trim() === "/ai") {
                await doBotReplyIfNeeded({forceReply:true, expectsReply:false});
              } else {
                let replyInstruction = message.replace(/^\/ai /, "").trimStart();
                // extract char name and ID from start of message if it's present
                let charNameAndId = replyInstruction.match(/^@([^#]+)#([0-9]+)/);
                let characterOverride = null;
                if(charNameAndId) {
                  // let charName = charNameAndId[1];
                  let characterId = parseInt(charNameAndId[2]);
                  characterOverride = await db.characters.get(characterId);
                  if(!characterOverride) {
                    alert(`CharacterID not found: #${characterId}`);
                  }
                  replyInstruction = replyInstruction.replace(/^@([^#]+)#([0-9]+)/, "").trim() || null;
                }
                await doBotReplyIfNeeded({forceReply:true, replyInstruction, characterOverride, expectsReply:false});
              }

            } else if(message.trim() === "/user" || message.trim().startsWith("/user ")) {
              if(message.trim() === "/user") {
                let characterToReplyWith = await getUserCharacterObj(threadId);
                characterToReplyWith.modelName = thread.modelName; // use whatever model the thread character is using
                await doBotReplyInPlaceOfUser({characterToReplyWith, expectsReply:false});
                // await doBotReplyIfNeeded();
              } else {
                let replyInstruction = message.replace(/^\/user /, "").trimStart();
                // extract char name and ID from start of message if it's present
                let charNameAndId = replyInstruction.match(/^@([^#]+)#([0-9]+)/);
                let characterToReplyWith = null;
                if(charNameAndId) {
                  // let charName = charNameAndId[1];
                  let characterId = parseInt(charNameAndId[2]);
                  characterToReplyWith = await db.characters.get(characterId);
                  if(!characterToReplyWith) {
                    alert(`CharacterID not found: #${characterId}`);
                  }
                  replyInstruction = replyInstruction.replace(/^@([^#]+)#([0-9]+)/, "").trim() || null;
                }
                if(!characterToReplyWith) {
                  characterToReplyWith = await getUserCharacterObj(threadId);
                }
                await doBotReplyInPlaceOfUser({characterToReplyWith, replyInstruction, expectsReply:false});
              }
            } else if(message.trim() === "/sum") {
              // first ensure summary is up to date (status label + Stop generation cover this):
              const sumResult = await runStoppable("📝 Updating the summary", (signals, onProgressMessage) => computeAndSaveThreadSummaryIfNeeded({threadId, onProgressMessage, signals}));
              if(sumResult === undefined) return; // busy, or stopped
              let {summary, instructionHash} = sumResult;
              // now let them edit it (an empty box in a new thread, where no summary exists yet):
              let result = await prompt2({summary: {label: "Summary:", type: "text", height:"fit-content", defaultValue: summary ?? "", focus:true}});
              if(result) {
                if(instructionHash === undefined) {
                  flashStatus("No summary exists for this thread yet, so there is nothing to save. It is created once the thread gets longer.");
                } else {
                  await db.summaries.update(instructionHash, {summary:result.summary});
                }
              }
            } else if(message.trim() === "/import") {
              let defaultValue = "";
              while(1) {
                let result = await prompt2({
                  messagesText: {label: "Add messages in the same format as <a href='https://github.com/josephrocca/OpenCharacters/blob/main/docs/initial-messages.md' target='blank'>initial messages</a> to add them to this thread:", type: "text", height:"fit-content", defaultValue: "", placeholder:"[USER]: Here's a user message.\n[SYSTEM]: Here's a system message.\n[AI]: Here's an AI message.\n[USER]: Messages can be multi-line\nlike this.", focus:true},
                });
                if(!result) break;
                let messages = parseMessagesFromTextFormat(result.messagesText);
                if(!messages) {
                  defaultValue = result.messagesText;
                  alert("Invalid message formating. Should start with either '[SYSTEM]:' or '[USER]:' or '[AI]:' (without the quotes).");
                } else {
                  let loadingModal = createLoadingModal("Please wait...");
                  let i = 0;
                  for(let message of messages) {
                    let messageCharacterId;
                    if(message.author === "ai") messageCharacterId = characterId;
                    else if(message.author === "user") messageCharacterId = -1;
                    else if(message.author === "system") messageCharacterId = -2;
                    else {
                      alert("There's a problem with parseMessagesFromTextFormat - it's producing an invalid 'author' value. Please report this problem on Github or the Discord server.");
                      defaultValue = result.messagesText;
                      continue;
                    }
                    let messageObj = createMessageObj({threadId, message:message.content, characterId:messageCharacterId, hiddenFrom:message.hiddenFrom || []});
                    messageObj.id = await addMessageToDb(messageObj);
                    i++;
                    if(i % 10 === 0) loadingModal.updateContent(`Please wait... (${i}/${messages.length})`);
                  }
                  await renderMessageFeed(threadId);
                  loadingModal.delete();
                  break;
                }
              }
              $.messageInput.value = "";
            } else if(message.trim() === "/mem") {
              let thread = await db.threads.get(threadId);
              await ensureThreadEmbeddings(threadId); // old memories get vectors from the current embeddings model

              let originalGeneratedMemories = await db.memories.where({threadId, status:"current"}).toArray();
              originalGeneratedMemories.sort((a,b) => a.index - b.index);

              let textToMemoryObj = new Map();
              for(let entry of originalGeneratedMemories) {
                if(textToMemoryObj.has(entry.text)) {
                  // there's a duplicate, so for now we just hackily add a space to the end to avoid problems with mapping entries back to their object:
                  while(textToMemoryObj.has(entry.text)) {
                    entry.text += " ";
                  }
                  await db.memories.update(entry.id, {text:entry.text});
                }
                textToMemoryObj.set(entry.text, entry);
              }

              let textToEmbeddingCache = new Map();
              for(let entry of originalGeneratedMemories) {
                if(entry.embeddings[embeddingModelName] === undefined) { // <-- entry may not have an embedding if the embedding model was changed (or if there's a bug)
                  console.warn("Memory entry has no embedding for the current embedding model:", entry);
                } else {
                  textToEmbeddingCache.set(entry.text, entry.embeddings[embeddingModelName]);
                }
              }


              let originalGeneratedMemoriesText = originalGeneratedMemories.map(m => `${m.text}`).join("\n\n");

              let generatedDefaultValue = originalGeneratedMemoriesText;

              let loadingModal;

              let controls;

              async function regenerateMemoriesHandler() {
                if(!confirm("This DELETE all SUMMARIES and MEMORIES. Fresh summaries and memories will be regenerated during your character's next reply. Are you sure you want to delete all summaries and memories?")) return;
                let { instructionHashChain } = await computeAndSaveThreadSummaryIfNeeded({threadId, exitOnFirstHashMissAndReturnHashChain:true});
                await db.transaction('rw', [db.summaries, db.memories], async tx => {
                  await tx.table("summaries").where("hash").anyOf(instructionHashChain).delete();
                  await tx.table("memories").where({threadId}).delete();
                });
                controls.cancel();
              }

              while(1) {

                controls = {};

                let result = await prompt2({
                  generatedMemoriesText: {label: "Edit character 'memories'. Entries should be separated with a blank line. Edits should not significantly change the overall chronology. Use the <b>/lore</b> command to store non-chronological facts/things.", type: "text", height:"fit-content", defaultValue:generatedDefaultValue, placeholder:"If this box is empty, your character hasn't stored any memories yet because the chat thread isn't long enough to warrant it."},
                  reloadLoreUrlsButton: {type:"buttons", label:null, buttons:[{text:"delete &amp; regenerate all memories", onClick:regenerateMemoriesHandler}]},
                }, {submitButtonText:"save", controls});
                if(!result) break;
                
                // we set these so that if there's an error (e.g. while embedding, or with database) the while loop continues and they don't lose their edits
                generatedDefaultValue = result.generatedMemoriesText;

                // note: bit hacky, but we only trim newlines from start and end - NOT spaces, since we are using spaces to distinguish between different memories with the same text
                let newGeneratedMemoryTextEntries = result.generatedMemoriesText.replace(/\r/g, "").split(/\n{2,}/).map(m => m.replace(/^\n+|\n+$/g, "")).filter(m => m);

                loadingModal = createLoadingModal("Computing memory embeddings. Please wait...", $.middleColumn);

                let newTexts = [];
                for(let text of newGeneratedMemoryTextEntries) {
                  if(!textToEmbeddingCache.has(text)) {
                    newTexts.push(text);
                  }
                }

                try {

                  let newEmbeddings = await embedTexts({textArr:newTexts, modelName:embeddingModelName, shouldCache:true});
                  for(let i = 0; i < newTexts.length; i++) {
                    textToEmbeddingCache.set(newTexts[i], newEmbeddings[i]);
                  }

                  if(originalGeneratedMemoriesText !== result.generatedMemoriesText || newEmbeddings.length > 0) { // we need the `newEmbeddings.length > 0` bit because of stuff related to duplicate memories (possibly only due to since-fixed database upgrade bug)
                    let newMemoryObjs = [];
                    let index = 0;
                    let prevSummaryHash = originalGeneratedMemories[0]?.summaryHash ?? ""; // empty string as a summary hash indicates that the memory doesn't "belong" to any summary
                    for(let text of newGeneratedMemoryTextEntries) {
                      let embedding = textToEmbeddingCache.get(text);
                      let obj;
                      let existingObj = textToMemoryObj.get(text);
                      if(existingObj && !newMemoryObjs.includes(existingObj)) { // need to check if it's already in newMemoryObjs (and create a new one if so) otherwise we get a duplicate key error because the object has an id property
                        obj = textToMemoryObj.get(text);
                        prevSummaryHash = obj.summaryHash;
                        obj.index = index;
                        if(obj.embeddings[embeddingModelName] === undefined) obj.embeddings[embeddingModelName] = textToEmbeddingCache.get(text); // needed due to since-fixed bug
                      } else {
                        let embedding = textToEmbeddingCache.get(text);
                        // we group new memories under the previous memory hash. a valid summary hash is necessary because it's what we use to 'validate' that memories are 'current' during the summarization process.
                        obj = {summaryHash:prevSummaryHash, threadId, text, characterId:thread.characterId, embeddings:{[embeddingModelName]:embedding}, status:"current", index, triggers:[]};
                      }
                      newMemoryObjs.push(obj);
                      index++;
                    }

                    await db.transaction('rw', db.memories, async tx => {
                      // note: entries lose their original id if they are edited, which means references from message.memoryIdBatchesUsed are lost - that's okay, since it's just used for 'debugging' anyway - we just indicate to the user (in the 'brain icon modal') that the memory no longer exists.
                      await tx.table("memories").where({threadId, status:"current"}).delete();
                      await tx.table("memories").bulkAdd(newMemoryObjs);
                    });
                  }

                } catch(e) {
                  alert("There was an error while saving the memories:\n"+e.stack);
                  loadingModal.delete();
                  continue;
                }
                
                loadingModal.delete();
                break;
              }
              $.messageInput.value = "";
            } else if(message.trim().startsWith("/lore ")) {
              // text following /lore is a lore entry to add to db.lore
              let loadingModal = createLoadingModal("Computing lore embedding. Please wait...", $.middleColumn);
              let text = message.trim().slice("/lore ".length);
              let thread = await db.threads.get(threadId);
              let bookId = thread.loreBookId;
              let modelName = embeddingModelName;
              let embedding = await embedTexts({textArr:[text], modelName});
              let obj = {bookId, bookUrl:null, text, embeddings:{[modelName]:embedding[0]}, triggers:[]};
              await db.lore.add(obj);
              loadingModal.delete();
              $.messageInput.value = "";
            } else if(message.trim() === "/lore") {
              let thread = await db.threads.get(threadId);
              let character = await db.characters.get(thread.characterId);
              let loreBookId = thread.loreBookId;
              if(loreBookId === undefined) debugger;
              await ensureThreadEmbeddings(threadId); // old lore gets vectors from the current embeddings model
              let originalLoreEntries = await db.lore.where({bookId:loreBookId}).toArray();

              let textToEmbeddingCache = new Map();
              for(let entry of originalLoreEntries) {
                textToEmbeddingCache.set(entry.text, entry.embedding);
              }

              let textToLoreObj = new Map();
              for(let entry of originalLoreEntries) {
                textToLoreObj.set(entry.text, entry);
              }

              let originalLoreEntriesText = originalLoreEntries.map(m => `${m.text}`).join("\n\n");

              let loreDefaultValue = originalLoreEntriesText;

              let loreBookUrlEntries = await db.lore.where("bookUrl").anyOf(character.loreBookUrls).toArray();

              while(1) {
                let controls = {}; // this will get populated with `data` object that is proxied such that we can update the values of the inputs in reloadButtonClickHandler.

                async function reloadButtonClickHandler() {
                  await ensureLoreUrlsAreLoaded({loreBookUrls:character.loreBookUrls, modelName:embeddingModelName}).catch(e => {
                    console.error("Error loading lore urls:", e);
                    alert("Error loading lore urls: "+e);
                  });
                  loreBookUrlEntries = await db.lore.where("bookUrl").anyOf(character.loreBookUrls).toArray();
                  controls.data.loreBookUrlEntriesText = loreBookUrlEntries.map(m => `${m.text}`).join("\n\n");
                }

                let result = await prompt2({
                  loreEntriesText: {label: "Add/edit lore entries for this thread. Entries should be separated with a blank line.", type: "text", height:"fit-content", defaultValue:loreDefaultValue, placeholder:"Here's an example lore entry.\n\nAnd here's another.\n\nAnd here's yet another. As you can see, lore entries should be separated with a blank line.", focus:true, infoTooltip:"Lorebook entries can be used to describe facts about your world, characters, towns, demographics, relationships, etc. The AI 'searches' the lorebook for relevant entries when it's trying to work out the most appropriate thing to say/write next. Use relevant words, phrases, character names, etc. in each entry to help it trigger it at the appropriate moments. Don't make lore entries too big - probably aim for a few sentences per entry, at most. You can add thousands of entries - it will NOT increase the price or slow down replies any more than if you only had e.g. 10 entries. You should think of lore entries like \"dynamic reminder messages\" which get read by the AI only when they're deemed relevant to the current situation in your story/chat."},
                  loreBookUrlEntriesText: {label: "Here are the entries loaded from this character's lorebook URLs. You can't edit these directly. Click the reload button below to pull in any changes that have been made to the character's lorebook URLs or the content at those URLs.", type: "text", disabled:true, height:"fit-content", defaultValue:loreBookUrlEntries.map(e => e.text).join("\n\n")},
                  reloadLoreUrlsButton: {type:"buttons", label:null, buttons:[{text:"Reload Lore URLs", onClick:reloadButtonClickHandler}]},
                }, {submitButtonText:"save", controls});
                if(!result) break;
                
                // we set these so that if there's an error (e.g. while embedding, or with database) the while loop continues and they don't lose their edits
                loreDefaultValue = result.loreEntriesText;

                let newLoreEntries = result.loreEntriesText.replace(/\r/g, "").split(/\n{2,}/).map(e => e.trim()).filter(e => e);

                // remove duplicates from newLoreEntries to prevent problems with our textToLoreObj mappings.
                // doesn't make sense to have duplicate memories anyway.
                newLoreEntries = [...new Set(newLoreEntries)];

                let loadingModal = createLoadingModal("Computing lore embeddings. Please wait...", $.middleColumn);

                let newTexts = [];
                for(let text of newLoreEntries) {
                  if(!textToEmbeddingCache.has(text)) {
                    newTexts.push(text);
                  }
                }

                try {

                  let newEmbeddings = await embedTexts({textArr:newTexts, modelName:embeddingModelName});
                  for(let i = 0; i < newTexts.length; i++) {
                    textToEmbeddingCache.set(newTexts[i], newEmbeddings[i]);
                  }

                  if(originalLoreEntriesText !== result.loreEntriesText) {
                    let newLoreEntryObjs = [];
                    for(let text of newLoreEntries) {
                      let obj;
                      if(textToLoreObj.has(text)) {
                        obj = textToLoreObj.get(text);
                      } else {
                        let embedding = textToEmbeddingCache.get(text);
                        obj = {bookId:loreBookId, bookUrl:null, text, embeddings:{[embeddingModelName]:embedding}, triggers:[]};
                      }
                      newLoreEntryObjs.push(obj);
                    }

                    await db.transaction('rw', db.lore, async tx => {
                      // note: entries lose their original id if they are edited, which means references from message.loreIdsUsed are lost - that's okay, since it's just used for 'debugging' anyway - we just indicate to the user (in the 'brain icon modal') that the lore entry no longer exists.
                      await tx.table("lore").where({bookId:loreBookId}).delete();
                      await tx.table("lore").bulkAdd(newLoreEntryObjs);
                    });
                  }

                } catch(e) {
                  alert("There was an error while saving the lore entries:\n"+e.stack);
                  continue;
                }
                
                loadingModal.delete();
                break;
              }
              $.messageInput.value = "";
            } else if(message.startsWith("/") && !message.startsWith("/sys ") && !message.startsWith("/system ")) {
              // anything after a leading "/" is a command: an unknown or malformed one is consumed and nothing is sent
              $.messageInput.value = "";
            } else {

              let senderCharacterId = -1;
              if(message.startsWith("/sys ")) {
                message = message.replace(/^\/sys /, "");
                senderCharacterId = -2;
              }
              if(message.startsWith("/system ")) {
                message = message.replace(/^\/system /, "");
                senderCharacterId = -2;
              }
              if(message.trim() === "") { $.messageInput.value = ""; return; } // nothing left after the /sys prefix: send nothing

              let lastLineCommand = null;
              if(senderCharacterId === -1) {
                // user can end message with /ai <instruction> to give instruction to the AI for their reply:
                let messageLines = message.trim().split("\n");
                let lastLine = messageLines.pop();
                if(lastLine?.startsWith("/ai ") || lastLine?.startsWith("/user ")) {
                  message = messageLines.join("\n");
                  lastLineCommand = lastLine;
                }
              }

              let messageObj = createMessageObj({threadId, message, characterId:senderCharacterId});
              if(senderCharacterId === -1) {
                // stamp the active persona's name/avatar on the message so old messages keep it when the persona is switched later
                let userCharacterObj = await getUserCharacterObj(threadId);
                if(userCharacterObj.personaId !== undefined) {
                  messageObj.name = userCharacterObj.name;
                  messageObj.avatar = structuredClone(userCharacterObj.avatar);
                }
              }
              
              let id = await addMessageToDb(messageObj);
              messageObj.id = id;
              
              let character;
              if(messageObj.characterId === -1) character = await getUserCharacterObj(threadId);
              if(messageObj.characterId === -2) character = await getSystemCharacterObj(threadId);

              await addMessageToFeed(messageObj, {character});
              
              $.messageInput.value = "";
              $.messageInput.style.height = "";
              await triggerMessageActionCustomCodeEvent({threadId, eventData:{}, eventName:"MessageAdded", triggerBotReply:false});

              if(lastLineCommand) {
                $.messageInput.value = lastLineCommand;
                await sendButtonClickHandler();
              } else {
                await doAutoReplies(); // note that we can't just pass the replyInstruction here because doBotReplyIfNeeded can get called in the process of executing triggerMessageActionCustomCodeEvent, so we use the global instructionForNextBotReply instead
              }
            }
          } catch(e) {
            console.error(e);
            alert("sendButtonClickHandler error: "+e.stack);
            $.messageInput.value = message;
          }

          await db.threads.update(threadId, {unsentMessageText:$.messageInput.value});

          let messageCount = await db.messages.count();
          if(await db.threads.count() === 1 && (messageCount === 4 || messageCount === 5)) {
            await prompt2({message:{type:"none", html:dedent(`
              <div style="white-space: pre-wrap;"><b>Looks like this is your first thread on OpenCharacters, so here are some quick tips:</b>

              <b>1.</b> It's very important that you edit the AI's responses (with the pencil icon) if it says something you don't like - especially for the first few messages of a conversation. This is the most powerful way to control the AI's behavior. Much more powerful than the reminder note or the instruction because the AI will mostly tend to behave as it has previously behaved.

              <b>2.</b> Experiment with the reminder note. E.g. if your character's messages are a bit dull, remind it with something like "your writing should be imaginative and engaging", or "be the best roleplayer in the world", or if it's getting repetitive/cliche with its expressions, tell it to avoid doing that. Also try putting your reminders in the instruction and leaving the reminder blank - some users have reported that this works better for them.

              <b>3.</b> It can be helpful to "lock" the AI into a specific reply style by adding something like this to the instruction or reminder:

              <div style="opacity:0.5;">Messages should follow this pattern:
              "Hello!" - dialogue
              [Is she watching me?] - inner thoughts
              *He jumps out of the bushes.* - action</div>
              <b>4.</b> Look at the instructions and reminders of 'character templates' for ideas, and visit the <a href="https://discord.com/channels/1085784427495432262/1098562307300278433" target="_blank">#share-guides</a> channel in our Discord server for guides/tips on achieving specific behavior and/or avoiding annoying issues.</div>`)}
            }, {cancelButtonText:null, submitButtonText:"Okay, got it"});
          }

        } finally {
          $.sendButton.disabled = false;
        }

      } 

      export function getDateTimeString(utcMs) {
        let now = new Date();
        if(now-utcMs > 1000*60*60*24) return new Date(utcMs).toISOString().split('T')[0].replace(/-/g, "/")+" "+new Date(utcMs).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}).replace(/^0([0-9]):/, "$1:");
        else return new Date(utcMs).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}).replace(/^0([0-9]):/, "$1:");
      }

      


      

      $.sendButton.addEventListener("click", sendButtonClickHandler);

      // Impersonation runs under `runStoppable` like the other one-off generations: busy lock, status ribbon and Stop generation all apply.
      // (`signals` passed in by a caller is replaced by the stoppable run's own.) Returns true/false when it ran, undefined if busy or stopped.
      async function doBotReplyInPlaceOfUser({characterToReplyWith, replyInstruction=null, signals=null, expectsReply=undefined, result={}}={}) {
        return await runStoppable(`✍️ ${characterToReplyWith.name} is writing as the user`, (runSignals) => doBotReplyInPlaceOfUserInner({characterToReplyWith, replyInstruction, signals:runSignals, expectsReply, result}));
      }

      async function doBotReplyInPlaceOfUserInner({characterToReplyWith, replyInstruction=null, signals=null, expectsReply=undefined, result={}}={}) {
        let threadCharacter = await db.characters.get(activeCharacterId);
        let threadId = activeThreadId;

        let messageObj = createMessageObj({threadId, message:"...", characterId:-1, instruction:replyInstruction});
        messageObj.name = characterToReplyWith.name;
        messageObj.avatar = structuredClone(characterToReplyWith.avatar);
        
        let messageEl = await addMessageToFeed(messageObj, {character:characterToReplyWith, skipReaderRendering:true});
        messageEl.querySelector(".messageText").innerHTML = createPaddedTypingIndicatorHtml();
        setLiveReply(threadId, messageEl); // so the thread's feed can show this reply if the user leaves and comes back
        
        if(!signals) signals = {stop:false, wasDeleted:false};
        messageEl.querySelector(".info .deleteButton").addEventListener("click", async e => {
          e.preventDefault(); e.stopPropagation();
          signals.stop = true;
          signals.wasDeleted = true;
          messageEl.remove();
          stopGeneration(); // deleting the message being written also stops generation
        });

        let messages = await db.messages.where("threadId").equals(threadId).toArray();
        messages.sort((a,b) => a.order - b.order);

        setOnStop(() => {
          signals.stop = true;
          if(!characterToReplyWith.streamingResponse || streamingChunkCount === 0) {
            messageEl.remove();
            signals.wasDeleted = true;
          }
        });

        let streamingChunkCount = 0;
        function onStreamingReplyChunk(c) {
          handleStreamingReplyChunk(c, messageEl);
          streamingChunkCount++;
        }
        
        const onProgressMessage = (e) => { if(e.message) setStatus(describeProgress(e.message, characterToReplyWith.name)); };
        let {message, memoryIdBatchesUsed, loreIdsUsed, summaryHashUsed, memoryQueriesUsed, messageIdsUsed} = await getBotReply({messages, replyingCharacter:characterToReplyWith, replyInstruction, threadId, onProgressMessage, onStreamingReplyChunk, signals}).catch(e => {
          if(e.name !== "AbortError") {
            alert("There was an error during doBotReplyInPlaceOfUser:\n\n"+e.stack);
          }
          messageEl.remove();
          return {};
        });
        if(liveReply?.el === messageEl) clearLiveReply();

        hideEl($.statusNotifier);
        $.statusNotifier.innerHTML = "";

        if(signals.wasDeleted || message === undefined) {
          return;
        }

        messageObj.memoryIdBatchesUsed = memoryIdBatchesUsed;
        messageObj.loreIdsUsed = loreIdsUsed;
        messageObj.summaryHashUsed = summaryHashUsed;
        messageObj.memoryQueriesUsed = memoryQueriesUsed;
        messageObj.messageIdsUsed = messageIdsUsed;

        messageObj.expectsReply = expectsReply;

        // if `message` is falsy, it means the bot failed to reply, so delete the message
        if(typeof message !== "string") {
          messageEl.remove();
          return false;
        } else {
          messageObj.message = message;
          result.message = message;

          messageObj.id = await addMessageToDb(messageObj);

          let shouldScrollDown = activeThreadId === threadId && messageFeedIsNearBottom();
          await addMessageToFeed(messageObj, {character:characterToReplyWith, inPlaceOf:messageEl});
          if(shouldScrollDown) $.messageFeed.scrollTop = $.messageFeed.scrollHeight;

          if(activeThreadId === threadId) await triggerMessageActionCustomCodeEvent({threadId, eventData:{}, eventName:"MessageAdded"}); // custom code belongs to the viewed thread
        }
        return true;
      }

      // $.replyLoopButton.addEventListener("click", async function() {
        
      // });

      // let alreadyAutoReplying = false;
      // $.replyWithButton.addEventListener("click", async function() {
      //   if(alreadyAutoReplying) {
      //     return;
      //   }
      //   alreadyAutoReplying = true;
      //   $.sendButton.disabled = true;
      //   $.replyWithButton.disabled = true;

      //   let threadId = activeThreadId;

      //   let availableVoiceNames = speechSynthesis.getVoices().map(v => v.name).sort((a,b) => a.toLowerCase().includes("english") ? -1 : 1);

      //   // get list of characters, sorting by lastMessageTime
      //   const characters = await db.characters.orderBy("lastMessageTime").reverse().toArray();
      //   const promptResult = await prompt2({
      //     characterId: {label: "Choose a character to reply with:", type: "select", options:characters.map(c => ({content:`${c.name} #${c.id}`, value:c.id}))},
      //     repeat: {label: "How many replies?", type: "textLine", defaultValue: "10"},
      //     textToSpeechVoicesEnabled: {label: "Text-to-Speech Voices?", type: "select", options: [{content: "Disabled", value: "disabled"}, {content: "Enabled", value: "enabled"}]},
      //     threadCharVoiceName: {show:d=>d.textToSpeechVoicesEnabled==="enabled", label: "Existing chatacter voice:", type: "select", options:availableVoiceNames.map(v => ({content: v, value: v})) },
      //     otherCharVoiceName: {show:d=>d.textToSpeechVoicesEnabled==="enabled", label: "Reply-with character voice:", type: "select", options:availableVoiceNames.map(v => ({content: v, value: v})) },
      //   });
      //   if(!promptResult) {
      //     alreadyAutoReplying = false;
      //     $.replyWithButton.disabled = false;
      //     $.sendButton.disabled = false;
      //     return;
      //   }
      
      //   let ttsEnabled = promptResult.textToSpeechVoicesEnabled === "enabled";
      //   let threadCharVoiceName = promptResult.threadCharVoiceName;
      //   let otherCharVoiceName = promptResult.otherCharVoiceName;

      //   let characterToReplyWith = await db.characters.get(parseInt(promptResult.characterId));
      //   let repeat = parseInt(promptResult.repeat);
      //   let i = 0;
      //   let signals, result;
      //   while(i < repeat) {
      //     signals = {stop:false, wasDeleted:false};
      //     result = {};
      //     let success = await doBotReplyInPlaceOfUser({characterToReplyWith, signals, result});
      //     if(!success) break;

      //     if(signals.stop) {
      //       break;
      //     }

      //     if(threadId !== activeThreadId) {
      //       break; // if the user clicked into a different thread, stop replying
      //     }

      //     if(ttsEnabled) {
      //       // chrome has a bug that occurs if you try to speak text that's too long
      //       // so we split message up into sentences and speak each one
      //       let sentences = result.message.match(/[^\.!\?]+[\.!\?]+/g)?.map(s => s.trim()) ?? [result.message];
      //       for(let sentence of sentences) {
      //         let result = await textToSpeech({text: sentence, voiceName: otherCharVoiceName}).catch(e => {
      //           console.error(e);
      //           alert("There was an error with speech synthesis. You may need to close this tab and re-open it (not just refresh) if you're using Chrome due to a weird bug that sometimes causes this.\n\n"+e.toString());
      //           return false;
      //         });
      //         if(result === false) break;
      //       }
      //     }

      //     await delay(100);

      //     signals = {stop:false, wasDeleted:false};
      //     result = {};
      //     await doBotReplyIfNeeded({signals, result});

      //     if(signals.stop) {
      //       break;
      //     }

      //     if(ttsEnabled) {
      //       let sentences = result.message.match(/[^\.!\?]+[\.!\?]+/g)?.map(s => s.trim()) ?? [result.message];
      //       for(let sentence of sentences) {
      //         let result = await textToSpeech({text: sentence, voiceName: threadCharVoiceName}).catch(e => {
      //           console.error(e);
      //           alert("There was an error with speech synthesis. You may need to close this tab and re-open it (not just refresh) if you're using Chrome due to a weird bug that sometimes causes this.\n\n"+e.toString());
      //           return false;
      //         });
      //         if(result === false) break;
      //       }
      //     }

      //     // // wait for the other bot to respond
      //     // while(1) {
      //     //   await delay(100);
      //     //   let messages = await db.messages.where("threadId").equals(threadId).toArray();
      //     //   messages.sort((a,b) => a.order - b.order);
      //     //   // get characterId of this thread
      //     //   let thread = await db.threads.get(threadId);
      //     //   let thisThreadCharacterId = thread.characterId;
      //     //   let lastMessage = messages[messages.length-1];
      //     //   if(lastMessage.characterId === thisThreadCharacterId) {
      //     //     if(ttsEnabled) {
      //     //       let sentences = lastMessage.message.match(/[^\.!\?]+[\.!\?]+/g);
      //     //       for(let sentence of sentences) {
      //     //         let result = await textToSpeech({text: sentence, voiceName: threadCharVoiceName}).catch(e => {
      //     //           console.error(e);
      //     //           alert("There was an error with speech synthesis. You may need to close this tab and re-open it (not just refresh) if you're using Chrome due to a weird bug that sometimes causes this.\n\n"+e.toString());
      //     //           return false;
      //     //         });
      //     //         if(result === false) break;
      //     //       }
      //     //     }
      //     //     break;
      //     //   }
      //     // }

      //     i++;
      //   }
      //   alreadyAutoReplying = false;
      //   $.replyWithButton.disabled = false;
      //   $.sendButton.disabled = false;
      // });


      function resizeMessageInputTextAreaToFitContent() {
        $.messageInput.style.height = "";
        let height = Math.min(window.innerHeight*0.75, $.messageInput.scrollHeight);
        $.messageInput.style.height = height + "px";
      }

      // this executes on page load, so it should give us the full height.
      // note that if the user zooms on the page, it will change, so it's not full-proof for detecting e.g. on-screen keyboard, as we do below
      window.fullVisualViewportHeight = window.visualViewport.height;

      function isTouchDevice() {
        return ('ontouchstart' in window) || (navigator.maxTouchPoints > 0) || (navigator.msMaxTouchPoints > 0);
      }

      $.messageInput.addEventListener("keydown", async e => {
        if(isMobile) return; // on mobile, if enter/returns triggers send, then people can't add linebreaks
        if(isTouchDevice() && window.visualViewport.height < window.fullVisualViewportHeight*0.9) return; // likely indicates that onscreen keyboard is open, so we want to allow them to create a new line with 'enter' (shift+enter on a touch-screen keyboard is not ergonomic/possible)

        if(e.key === "Enter") {
          if(e.shiftKey) {
            // if shift is held, wait a moment (so the text area can have the new line added), then increase the height of the text area to match the full height of the content
            await delay(10);
            resizeMessageInputTextAreaToFitContent();
          } else {
            e.preventDefault();
            $.sendButton.click();
          }
        }
      });
      // if user pastes text into the message input, increase the height of the text area to match the full height of the content
      $.messageInput.addEventListener("paste", async e => {
        await delay(10);
        resizeMessageInputTextAreaToFitContent();
      });

      $.messageInput.addEventListener("input", async e => {
        if($.messageInput.value.length % 10 === 0) {
          await delay(10);
          resizeMessageInputTextAreaToFitContent();
        }
      });

      $.clearDataButton.addEventListener("click", async function() {
        if(!confirm("🚨 Are you sure you want to DELETE ALL DATA? This cannot be undone. 🚨")) {
          return;
        }
        await delay(1000);
        if(!confirm("🚨 Click OK again to confirm FULL DELETION of all your data. 🚨")) {
          return;
        }
        await db.delete();
        window.location.reload();
      });

      // User messages sent history:
      {
        let lastTapTime = 0;
        let lastClickTime = 0;

        $.messageInput.addEventListener('touchstart', handleDoubleTap);
        $.messageInput.addEventListener('click', handleDoubleClick);

        function handleDoubleTap(e) {
          let currentTime = new Date().getTime();
          let tapInterval = currentTime - lastTapTime;
          
          if (tapInterval < 300 && tapInterval > 0) {
            onDoubleTapOrClick();
          }
          lastTapTime = currentTime;
        }

        function handleDoubleClick(e) {
          e.preventDefault();
          let currentTime = new Date().getTime();
          let clickInterval = currentTime - lastClickTime;
          
          if (clickInterval < 300 && clickInterval > 0) {
            onDoubleTapOrClick();
          }
          lastClickTime = currentTime;
        }

        async function onDoubleTapOrClick() {
          console.log('Double-tap/double-click on message input textarea detected');
          let threadId = activeThreadId;
          let thread = await db.threads.get(threadId);
          if(thread.userMessagesSentHistory.length === 0) return;
          // sort so isPinned items are at the end:
          thread.userMessagesSentHistory.sort((a, b) => {
            if(a.isPinned && !b.isPinned) return 1;
            if(!a.isPinned && b.isPinned) return -1;
            return 0;
          });
          // create the history messages element:
          let ctn = document.createElement("div");
          ctn.innerHTML = thread.userMessagesSentHistory.map(m => `<div class="historyItem" data-is-pinned="${m.isPinned}" data-message-text="${encodeURIComponent(m.text)}"><span class="pinButton">📌</span><span class="text">${m.text.slice(0, 500).replaceAll("\n", " ")}</span><span class="deleteButton">🗑️</span></div>`).join("");
          // position it above the message input text area, with same width:
          ctn.style.cssText = `
            max-height: min(40vh, 200px);
            overflow: auto;
            background: var(--textarea-bg);
            border: 1px solid var(--button-border-color);
            border-radius: var(--border-radius);
            padding: 5px;
            position: absolute;
            bottom: 0;
            width: 100%;
          `;

          // if user clicks the pin button, toggle the fav status of the message and save the userMessagesSentHistory
          ctn.querySelectorAll(".historyItem .pinButton").forEach(el => {
            el.addEventListener("click", async function(e) {
              e.stopPropagation();
              let messageText = decodeURIComponent(el.parentElement.dataset.messageText);
              let message = thread.userMessagesSentHistory.find(m => m.text === messageText);
              message.isPinned = !message.isPinned;
              await db.threads.update(threadId, {userMessagesSentHistory:thread.userMessagesSentHistory});
              el.closest(".historyItem").dataset.isPinned = message.isPinned;
            });
          });

          ctn.querySelectorAll(".historyItem .deleteButton").forEach(el => {
            el.addEventListener("click", async function(e) {
              e.stopPropagation();
              let messageText = decodeURIComponent(el.parentElement.dataset.messageText);
              let message = thread.userMessagesSentHistory.find(m => m.text === messageText);
              thread.userMessagesSentHistory.splice(thread.userMessagesSentHistory.indexOf(message), 1);
              await db.threads.update(threadId, {userMessagesSentHistory:thread.userMessagesSentHistory});
              el.closest(".historyItem").remove();
            });
          });

          // add it to the DOM:
          $.userMessagesSentHistoryCtn.appendChild(ctn);
          // when the user clicks anywhere else, remove it from the DOM:
          function clickAnywhereElseHandler(e) {
            if(e.target === ctn || ctn.contains(e.target)) return;
            window.removeEventListener("click", clickAnywhereElseHandler);
            ctn.remove();
          }
          window.addEventListener("click", clickAnywhereElseHandler);
          // when user clicks a message, add it to the message input text area:
          ctn.querySelectorAll(".historyItem").forEach(el => {
            el.addEventListener("click", function() {
              $.messageInput.value = decodeURIComponent(el.dataset.messageText);
              $.messageInput.focus();
              window.removeEventListener("click", clickAnywhereElseHandler);
              ctn.remove();
            });
          });

          // scroll to bottom of ctn:
          ctn.scrollTop = ctn.scrollHeight;
        }
      }


      $.settingsButton.addEventListener("click", async function() {
        // use prompt2 to collect user's name and avatar, using defaults from db.misc
        let systemNameOriginal = (await db.misc.get("systemName"))?.value || defaultSystemName;
        let systemAvatarUrlOriginal = (await db.misc.get("systemAvatarUrl"))?.value || "";
        let endpointUrlOriginal = (await db.misc.get("endpointUrl"))?.value || "";
        let showInlineReminderOriginal = (await db.misc.get("showInlineReminder"))?.value || "yes";
        let fitMessagesInContextMethodOriginal = await getFitMessagesInContextMethod();
        let maxTokensPerMessageOriginal = (await db.misc.get("maxTokensPerMessage"))?.value ?? "";
        let temperatureOriginal = (await db.misc.get("temperature"))?.value ?? defaultTemperature;
        let customPostPageLoadMainThreadCodeOriginal = (await db.misc.get("customPostPageLoadMainThreadCode"))?.value || "";
        const result = await prompt2({
          systemName: {label: "System's name (for system messages):", type: "textLine", defaultValue: systemNameOriginal},
          systemAvatarUrl: {label: "System's avatar URL:", type: "textLine", placeholder: "(optional)", defaultValue: systemAvatarUrlOriginal},
          endpointUrl: {label: "Server address (koboldcpp):", type: "textLine", placeholder: defaultEndpointUrl, defaultValue: endpointUrlOriginal},
          fitMessagesInContextMethod: {label: "Method for fitting messages within the model's context limit:", type:"select", options:[{value:"dropOld", content:"drop oldest messages"}, {value:"summarizeOld", content:"summarize oldest messages"}], defaultValue: fitMessagesInContextMethodOriginal},
          maxTokensPerMessage: {label: "📏 Max tokens per message:", infoTooltip:"Limits the length of the AI's replies. A 'token' is roughly three quarters of a word. Leave blank for no limit (the reply can then use the whole remaining context).", type:"textLine", placeholder:"(no limit)", defaultValue: String(maxTokensPerMessageOriginal)},
          temperature: {label: "🌡️ Creativity ('temperature'), 0 to 2:", infoTooltip:"Higher values make replies more random, lower values more focused. Around 0.7 to 1.2 usually works well.", type:"textLine", defaultValue: String(temperatureOriginal)},
          showInlineReminder: {label: "Show 'inline' reminder edit button:", type: "select", options:[{value:"yes"}, {value:"no"}], defaultValue: showInlineReminderOriginal},
          customPostPageLoadMainThreadCode: {height:"fit-content", cssText:"white-space:pre; font-family:monospace;", label: "This code will be run on this page after page load. You can use it to mod the OpenCharacters UI, or to e.g. <a href='https://gist.github.com/josephrocca/a82216e2f2fdf54ad8dd79dbd4cfd625' target='_blank'>proxy all `fetch` requests</a>, or whatever. Note that there are no backwards-compatibility guarantees on the main thread UI, so your code may break eventually. <b>This code can access all your data</b> - make sure it's from a trustworthy source if you didn't write it yourself (maybe ask GPT-4 what it does if you don't know how to code and are weary). Refresh the page after saving for your code to take effect.", placeholder:"// add code here", type: "text", defaultValue: customPostPageLoadMainThreadCodeOriginal},
        }, {multiColumn: true});
        if(!result) return;
        let { systemName, systemAvatarUrl, endpointUrl, customPostPageLoadMainThreadCode } = result;

        let showInlineReminder = result.showInlineReminder;

        let maxTokensPerMessage = Number(result.maxTokensPerMessage);
        if(result.maxTokensPerMessage.trim() === "" || !Number.isFinite(maxTokensPerMessage) || maxTokensPerMessage <= 0) maxTokensPerMessage = null;
        else maxTokensPerMessage = Math.round(maxTokensPerMessage);
        let temperature = Number(result.temperature);
        if(result.temperature.trim() === "" || !Number.isFinite(temperature)) temperature = defaultTemperature;
        temperature = Math.min(2, Math.max(0, temperature));

        // save to db
        await db.misc.put({key: "systemName", value: systemName.trim()});
        await db.misc.put({key: "systemAvatarUrl", value: systemAvatarUrl.trim()});
        await db.misc.put({key: "endpointUrl", value: endpointUrl.trim().replace(/\/+$/, "")});
        await db.misc.put({key: "showInlineReminder", value: showInlineReminder});
        await db.misc.put({key: "fitMessagesInContextMethod", value: result.fitMessagesInContextMethod});
        await db.misc.put({key: "maxTokensPerMessage", value: maxTokensPerMessage});
        await db.misc.put({key: "temperature", value: temperature});
        await db.misc.put({key: "customPostPageLoadMainThreadCode", value: customPostPageLoadMainThreadCode});
        
        // update the user's name and avatar in the message feed:
        if($.messageFeed.offsetHeight > 0) {
          let threadId = activeThreadId;
          await renderMessageFeed(threadId, {forceFullRender:true}); // full render so old messages get the new name/avatar too
        }
      });

      await renderThreadList();

      let customPostPageLoadMainThreadCode = (await db.misc.get("customPostPageLoadMainThreadCode"))?.value || "";
      if(customPostPageLoadMainThreadCode.trim()) {
        eval(customPostPageLoadMainThreadCode);
      }

      if(await checkForHashCommand() === null) {
        // if there are no threads, show the character selection screen
        if(!$("#chatThreads .thread")) {
          $.newThreadButton.click();
        } else {
          // otherwise click the most recently-interacted-with thread
          let allThreads = await db.threads.orderBy("lastViewTime").reverse().toArray();
          let thread = allThreads[0];
          if($.chatThreads.dataset.currentFolderPath !== thread.folderPath) {
            $.chatThreads.dataset.currentFolderPath = thread.folderPath;
            await renderThreadList();
          }
          let el = $.chatThreads.querySelector(`.thread[data-thread-id="${thread.id}"]`);
          if(!el) el = $.chatThreads.querySelector(`.thread`); // in case the 'last viewed' thread is in a different folder to the 'last messaged' thread (renderThreadList shows last messaged thread)
          el.click();
        }
      }

      try {
        await navigator.storage.persist().then(async (persistent) => {
          if(persistent) {
            console.log("Storage will not be cleared except by explicit user action.");
          } else {
            console.warn("Storage may be cleared by the browser under storage pressure.");
            // Can't just use e.g. message count because they could have just imported a bunch of messages.
            let datesApplicationWasUsedInThisBrowser = (await db.misc.get("datesApplicationWasUsedInThisBrowser"))?.value ?? [];
            if(datesApplicationWasUsedInThisBrowser.length > 10) {
              alert("Your browser is not allowing OpenCharacters to store data in a way that is 100% permanent. Your browser may clear your OpenCharacters data if your hard drive is nearly full. The browser will eventually grant permission once it recognises that you are a regular user of this site (i.e. once you demonstrate that you trust this site), but until then, please be sure to backup/export your data often. If you're a regular user of OpenCharacters and you're still seeing this message after a week or so of use, please submit a bug report on our Discord server."); 
            }
          }
        });
      } catch(e) {
        console.error(e);
      }

      console.log("Finished initialization.");

   

// The shared status ribbon / stop button floats above the input on the chat screen and near the bottom on other screens.
new ResizeObserver(() => $.middleColumn.style.setProperty("--inputH", ($.inputWrapper?.offsetHeight ? $.inputWrapper.offsetHeight+8 : 0)+"px")).observe(document.getElementById("inputWrapper"));
