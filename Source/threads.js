// Threads: the chat list, creating and showing a thread, shortcut buttons, thread search and options.
import { editCharacterById, renderCharacterList } from './characters.js';
import { createNewCustomCodeIframeForThread, customCodeIframes, updateCustomCodeIframeVisibility } from './custom-code.js';
import { downloadTextOrBlob } from './data.js';
import { db } from './db.js';
import { createLoadingModal, prompt2 } from './dialogs.js';
import { $, hideEl, htmlToElement, showEl } from './dom.js';
import { activeThreadId, alreadyRecomputingBotReply, botIsCurrentlyReplying, setActiveCharacterId, setActiveThreadId, setThreadLoadingModal, threadLoadingModal } from './state.js';
import { addThread, createMessageObj, defaultThreadName, ensureThreadParticipants, getThreadJSONById, narratorUuid, newShortcutId, getUserCharacterObj, safelyDeleteMessagesByIds, deletedCharacterUuid } from './store.js';
import { getDefaultAvatar, sanitizeHtml } from './text.js';
import { closeLeftColumn, isMobile, sendButtonClickHandler, updateFavicon } from './app.js';
import { computeAndSaveThreadSummaryIfNeeded } from './prompt.js';
import { dataUrlToCachedBlobUrl, renderMessageFeed } from './feed.js';

      // This renders the list of threads in the left column.
      export async function renderThreadList(opts={}) {
        if(!opts.maxShownThreads) opts.maxShownThreads = 50;

        let threads = await db.threads.orderBy("lastMessageTime").reverse().toArray();

        if(threads.length >= 3) {
          showEl($.threadSearchCtn);
        } else {
          hideEl($.threadSearchCtn);
        }

        let currentFolderPath = $.chatThreads.dataset.currentFolderPath;
        let allFolderPaths = [...new Set(threads.map(t => t.folderPath))];
        let currentSubfolderNames = [...new Set(allFolderPaths.filter(p => p.startsWith(currentFolderPath) && p !== currentFolderPath).map(p => p.split("/").slice(currentFolderPath.split("/").length-(currentFolderPath === "" ? 1 : 0)).filter(s => s)[0]))];

        if(!opts.filterWithQuery) { // don't do folder stuff if they're searching
          threads = threads.filter(t => t.folderPath === currentFolderPath);
        }

        let characters = await db.characters.toArray();
        for(let thread of threads) {
          thread.character = characters.find(c => c.id === thread.characterId) || null;
        }

        let threadsWithoutCharacter = threads.filter(t => !t.character);
        if(threadsWithoutCharacter.length > 0) {
          let r = prompt(`You have one or more threads (with ids=${threadsWithoutCharacter.map(t => t.id).join(",")}) that are referencing character(s) that don't exist. This is a bug. Please report it on Github or Discord. You can type "yes" below to delete these threads if a OpenCharacters dev has recommended it, otherwise just click OK.`);
          if(r?.toLowerCase().trim() === "yes") {
            for(let thread of threadsWithoutCharacter) {
              await safelyDeleteThreadById(thread.id);
            }
          }
        }

        threads = threads.filter(t => t.character);

        if(opts.filterWithQuery) {
          let q = opts.filterWithQuery.toLowerCase();
          // iterate over all threads, and all messages in each thread, and tally query "hits" for the threads
          for(let thread of threads) {
            thread.queryHits = 0;
            const messages = await db.messages.where("threadId").equals(thread.id).toArray();
            for(let message of messages) {
              if(message.message.toLowerCase().includes(q)) {
                thread.queryHits++;
              }
            }
          }
          // sort and filter
          threads.sort((a,b) => b.queryHits - a.queryHits);
          threads = threads.filter(t => t.queryHits > 0);
          for(let thread of threads) {
            delete thread.queryHits;
          }
        }

        // move isFav threads to top without affecting order of the others:
        threads.sort((a,b) => {
          if(a.isFav && !b.isFav) return -1;
          if(!a.isFav && b.isFav) return 1;
          return 0;
        });

        let threadFolderData = (await db.misc.get("threadFolderData"))?.value || {};

        let foldersHtml = "";
        if(!opts.filterWithQuery) { // don't do folder stuff if they're searching
          if(currentFolderPath !== "") {
            foldersHtml += `<div class="threadFolder" data-folder-path="${sanitizeHtml(currentFolderPath.split("/").slice(0, -1).join("/"))}">🔙 up one level</div>`;
          }
          foldersHtml += currentSubfolderNames.map(name => {
            let folderPath = currentFolderPath ? currentFolderPath+"/"+name : name;
            let icon = threadFolderData[folderPath]?.emoji;
            if(icon && icon.startsWith("http")) {
              icon = `<img src="${sanitizeHtml(icon)}" style="height:1.2rem; width:1.2rem; object-fit:cover; border-radius:2px;"/>`;
            }
            return `<div class="threadFolder" data-folder-path="${sanitizeHtml(folderPath)}">${icon ?? "📁"}<span style="flex-grow:1; margin-left:0.5rem;">${sanitizeHtml(name)}</span><span class="editFolderName emojiButton" style="font-size:0.7rem; display:flex; align-items:center;">✏️</span></div>`;
          }).join("");
        }
        // $.chatThreadFolders.innerHTML = foldersHtml;

        let dataUrlToCachedBlobUrlMap = {};
        for(let thread of threads) {
          let avatarUrl = thread.character.avatar.url;
          if(avatarUrl && avatarUrl.startsWith("data:")) {
            dataUrlToCachedBlobUrlMap[avatarUrl] = await dataUrlToCachedBlobUrl(avatarUrl);
          }
        }

        // participating characters (not personas), in order, for the thread cards
        let allCharacterNames = {};
        let allCharacterObjs = {};
        for(let c of await db.characters.toArray()) { allCharacterNames[c.id] = c.name; allCharacterObjs[c.id] = c; }
        let participantNamesByThreadId = {};
        let participantAvatarHtmlByThreadId = {};
        for(let thread of threads) {
          let participants = await ensureThreadParticipants(thread);
          let shownCharacters = participants.characters.filter(e => ![narratorUuid, deletedCharacterUuid].includes(allCharacterObjs[e.characterId]?.uuid)); // Narrator is in every thread, so it is left out here, and so is the hidden Deleted character
          participantNamesByThreadId[thread.id] = shownCharacters.map(e => allCharacterNames[e.characterId]).filter(Boolean).join(", ");
          let tiles = [];
          for(let e of shownCharacters.slice(0, 4)) {
            let c = allCharacterObjs[e.characterId];
            if(!c) continue;
            let url = c.avatar?.url;
            if(url && url.startsWith("data:")) url = await dataUrlToCachedBlobUrl(url);
            let tileStyle = url ? `background-image:url(${sanitizeHtml(url)}); background-size:cover; background-position:center;` : getDefaultAvatar(c).style.replace("font-size:1.2rem;", `font-size:${tiles.length || shownCharacters.length > 1 ? "0.6rem" : "1.2rem"};`);
            tiles.push(`<div style="${tileStyle} min-width:0; min-height:0; overflow:hidden;">${url ? "" : sanitizeHtml(getDefaultAvatar(c).initials)}</div>`);
          }
          // 1 = whole image, 2 = two halves, 3 = two on top and one wide below, 4 = quadrants
          if(tiles.length === 3) tiles[2] = tiles[2].replace('<div style="', '<div style="grid-column:1 / span 2; ');
          participantAvatarHtmlByThreadId[thread.id] = tiles.length === 0 ? null : `<div class="avatar" style="display:grid; grid-template-columns:${tiles.length === 1 ? "1fr" : "1fr 1fr"}; grid-auto-rows:1fr; gap:1px; overflow:hidden; border:1px solid var(--border-color);">${tiles.join("")}</div>`;
        }

        let showAllButtonHtml = "";
        if(threads.length > opts.maxShownThreads) {
          showAllButtonHtml = `<div style="text-align:center; margin-top:0.5rem;"><button class="showAllThreadsButton">show all threads</button></div>`;
          threads = threads.slice(0, opts.maxShownThreads);
        }

        let threadsHtml = threads.map(thread => {
          let avatarUrl = thread.character.avatar.url;
          if(avatarUrl && avatarUrl.startsWith("data:")) {
            avatarUrl = dataUrlToCachedBlobUrlMap[avatarUrl];
          }
          let defaultAvatar = avatarUrl ? null : getDefaultAvatar(thread.character); // initials on a colored background
          return `
            <div class="thread" data-thread-id="${sanitizeHtml(thread.id)}">
              <span class="favStar" data-is-fav="${thread.isFav}">⭐</span>
              <span class="changeFolderPath">📁</span>
              ${participantAvatarHtmlByThreadId[thread.id] ?? `<div class="avatar" style="${defaultAvatar ? sanitizeHtml(defaultAvatar.style) : `background-image:url(${sanitizeHtml(avatarUrl)})`}; border:1px solid var(--border-color);">${defaultAvatar ? sanitizeHtml(defaultAvatar.initials) : ""}</div>`}
              <div class="info" style="flex-grow:1; padding-left:0.5rem;">
                <div class="nameWrapper" style="font-weight:bold; font-size:0.8rem;"><span class="name" title="${sanitizeHtml(thread.name)}">${sanitizeHtml(thread.name)}</span></div>
                <div class="characterName" style="font-size:0.75rem; opacity:0.5; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%;" title="${sanitizeHtml(participantNamesByThreadId[thread.id])}">${sanitizeHtml(participantNamesByThreadId[thread.id])}</div>
                <div style="font-size:0.8rem; opacity:0.5; padding-right:0.5rem; display:flex; justify-content:space-between;"><span style="font-size:0.65rem; display:flex; align-items:center; filter:grayscale(1);" title="Thread ID">🧵#${sanitizeHtml(thread.id)}</span></div>
              </div>
              <div style="display:flex; flex-direction:column; justify-content:space-between; font-size:0.65rem;">
                <span class="button nameEditButton">✏️</span>
                <span class="button exportButton">💾</span>
                <span class="button deleteButton">🗑️</span>
              </div>
            </div>`;
        }).join("");

        $.chatThreads.innerHTML = foldersHtml + threadsHtml + showAllButtonHtml;


        $.chatThreads.querySelector(".showAllThreadsButton")?.addEventListener("click", function() {
          opts.maxShownThreads = Infinity;
          renderThreadList(opts);
        });

        // if message feed is visible, set selected thread to the currently-visible chat thread
        if($.messageFeed.offsetWidth > 0 && activeThreadId !== null) {
          let threadCardForActiveThread = $.chatThreads.querySelector(`.thread[data-thread-id="${activeThreadId}"]`);
          if(threadCardForActiveThread) threadCardForActiveThread.classList.add("selected");
        }

        $.chatThreads.querySelectorAll(".editFolderName").forEach(btn => {
          btn.addEventListener("click", async function(e) {
            e.stopPropagation();
            const folderPath = btn.closest(".threadFolder").dataset.folderPath;
            
            let label;
            if(folderPath.split("/").length === 1) {
              label = `Edit the name of this folder:`;
            } else {
              label = `Edit the name of this folder by changing '${folderPath.split("/").at(-1)}' to something else, or move all items inside the '${folderPath.split("/").at(-1)}' folder to a new location by editing the whole folder path:`;
            }
            let threadFolderData = (await db.misc.get("threadFolderData"))?.value || {};

            let result = await prompt2({
              newFolderPath: {type:"textLine", label, defaultValue:folderPath},
              emoji: {type:"textLine", label:"Folder emoji or image URL:", defaultValue:threadFolderData[folderPath]?.emoji || ""},
            });
            if(!result) return;

            if(result.emoji) {
              if(!threadFolderData[folderPath]) threadFolderData[folderPath] = {};
              threadFolderData[folderPath].emoji = result.emoji;
            }

            await db.misc.put({key:"threadFolderData", value:threadFolderData});

            let newFolderPath = result.newFolderPath.trim().replace(/^\//, "").replace(/\/$/, "").trim();
            // each thread has a folderPath property, which is a string like "folder1/folder2/folder3" or just "" (empty string) if it's in the root folder
            await db.threads.toCollection().modify(function(thread) {
              // we need to move all threads that start with folderPath to newFolderPath
              if(thread.folderPath === folderPath) {
                thread.folderPath = newFolderPath;
              } else if(thread.folderPath.startsWith(folderPath+"/")) {
                thread.folderPath = newFolderPath + thread.folderPath.slice(folderPath.length);
              }
            });
            await renderThreadList();
          });
        });

        $.chatThreads.querySelectorAll(".thread").forEach(thread => {
          thread.addEventListener("click", async function() {
            const threadId = parseInt(thread.dataset.threadId);
            let loadingModal = createLoadingModal("Loading...");
            await showThread(threadId);
            loadingModal.delete();
          });
        });
        $.chatThreads.querySelectorAll(".thread .favStar").forEach(favStarEl => {
          favStarEl.addEventListener("click", async function(e) {
            e.stopPropagation();
            const threadId = parseInt(favStarEl.closest(".thread").dataset.threadId);
            let thread = await db.threads.get(threadId);
            let isFav = !thread.isFav;
            await db.threads.update(threadId, { isFav });
            favStarEl.dataset.isFav = isFav;
          });
        });
        $.chatThreads.querySelectorAll(".thread .changeFolderPath").forEach(changeFolderPathEl => {
          changeFolderPathEl.addEventListener("click", async function(e) {
            e.stopPropagation();
            const threadId = parseInt(changeFolderPathEl.closest(".thread").dataset.threadId);
            let thread = await db.threads.get(threadId);
            let newFolderPath = prompt(`Enter new folder path for this thread. You can add subfolders with forward-slashes like 'folder/subfolder/...'`, thread.folderPath);
            if(newFolderPath !== null) {
              newFolderPath = newFolderPath.trim().replace(/^\//, "").replace(/\/$/, "").trim();
              await db.threads.update(threadId, { folderPath: newFolderPath });
              await renderThreadList();
            }
          });
        });
        $.chatThreads.querySelectorAll(".threadFolder").forEach(threadFolderEl => {
          threadFolderEl.addEventListener("click", async function(e) {
            e.stopPropagation();
            $.chatThreads.dataset.currentFolderPath = threadFolderEl.dataset.folderPath;
            await renderThreadList();
          });
        });
        $.chatThreads.querySelectorAll(".nameEditButton").forEach(btn => {
          btn.addEventListener("click", async function(e) {
            e.stopPropagation();
            // edit the thread name and re-render thread list.
            let newName = prompt("Enter new name for this thread.");
            if(newName) {
              const threadId = parseInt(btn.closest(".thread").dataset.threadId);
              await db.threads.update(threadId, { name: newName });
              await renderThreadList();
            }
          });
        });
        $.chatThreads.querySelectorAll(".exportButton").forEach(btn => {
          btn.addEventListener("click", async function(e) {
            e.stopPropagation();

            const result = await prompt2({
              exportType: {label: "export type:", type: "select", options:[{value:"json", content:"whole thread, including character (recommended)"}, {value:"text", content:"message text only (in [AI]/[USER] format - use '/import' command to import)"}]},
              // includeUserMessagesSentHistory: {hidden:true, label: "include user messages sent history:", type: "select", options:[{value:"no"}, {value:"yes"}]},
            }, {submitButtonText:"export"});
            if(!result) return;

            let loadingModal = createLoadingModal("Exporting thread...");
            
            let opts = {};
            opts.excludeUserMessagesSentHistory = true;

            const threadId = parseInt(btn.closest(".thread").dataset.threadId);
            let json = await getThreadJSONById(threadId, opts);

            let thread = await db.threads.get(threadId);
            let character = await db.characters.get(thread.characterId);

            if(result.exportType === "text") {
              let filename = encodeURIComponent(`${thread.name} - ${character.name}`.replaceAll(" ", "_")) + ".txt";
              let text = json.data.data.find(t => t.tableName === "messages").rows.sort((a,b) => a.order-b.order).map(m => {
                return (m.characterId === -1 ? "[USER]: " : m.characterId === -2 ? "[SYSTEM]: " : "[AI]: ") + m.message;
              }).join("\n\n");
              downloadTextOrBlob(text, filename);
            } else {
              let filename = encodeURIComponent(`${thread.name} - ${character.name}`.replaceAll(" ", "_")) + ".json";
              downloadTextOrBlob(JSON.stringify(json), filename);
            }

            loadingModal.delete();
          });
        });

        
        $.chatThreads.querySelectorAll(".deleteButton").forEach(btn => {
          btn.addEventListener("click", async function(e) {
            e.stopPropagation();
            if(confirm("Are you sure you want to delete this thread?")) {
              const threadId = parseInt(btn.closest(".thread").dataset.threadId);
              await safelyDeleteThreadById(threadId);
              await renderThreadList();
              // switch to character selection area
              await renderCharacterList();
              document.querySelectorAll("#middleColumn > .middleColumnScreen").forEach(el => hideEl(el));
              showEl($.characterSelection);
            }
          });
        });


      }

      window.safelyDeleteThreadById = async function safelyDeleteThreadById(threadId) {
        // let thread = await db.threads.get(threadId);
        await db.threads.delete(threadId);
        let messageIds = await db.messages.where("threadId").equals(threadId).toArray().then(arr => arr.map(m => m.id));
        await safelyDeleteMessagesByIds(messageIds);
        // delete messages, summaries, memories, and usagestats for this thread:
        await db.summaries.where("threadId").equals(threadId).delete();
        await db.memories.where("threadId").equals(threadId).delete();
        await db.usageStats.where("threadId").equals(threadId).delete();
      }

      export async function createNewThreadWithCharacterId(characterId) {
        let folderPath = $.chatThreads.dataset.currentFolderPath;
        const thread = await addThread({name:defaultThreadName, characterId, folderPath});

        await renderThreadList();
        
        const character = await db.characters.get(characterId);
        let userCharacter = await getUserCharacterObj(thread.id);

        let userName = userCharacter.name;
        let characterName = thread.character.name ?? character.name;

        // add initial messages
        for(let m of character.initialMessages) {
          let characterId;
          if(m.author === "user") characterId = -1;
          if(m.author === "system") characterId = -2;
          if(m.author === "ai") characterId = character.id;
          if(characterId === undefined) alert("Error in createNewThreadWithCharacterId - invalid message author?");

          let data = {threadId:thread.id, message:m.content, characterId};
          
          data.expectsReply = m.expectsReply;

          if(m.hiddenFrom) data.hiddenFrom = m.hiddenFrom;
          
          data.message = data.message.replaceAll("{{user}}", userName);
          data.message = data.message.replaceAll("{{char}}", characterName);

          let messageObj = createMessageObj(data);
          await addMessageToDb(messageObj)
        }

        await renderThreadList();
        await showThread(thread.id);
      }

      export async function showThread(threadId) {
        let thread = await db.threads.get(threadId);

        if(thread.currentSummaryHashChain === undefined) {
          let { instructionHashChain } = await computeAndSaveThreadSummaryIfNeeded({threadId, exitOnFirstHashMissAndReturnHashChain:true});
          thread.currentSummaryHashChain = instructionHashChain;
          await db.threads.update(threadId, {currentSummaryHashChain:instructionHashChain});
        }

        setActiveThreadId(threadId);
        setActiveCharacterId(thread.characterId);

        let characterObj = await db.characters.get(thread.characterId);

        updateFavicon(characterObj.avatar.url);
        document.title = `${characterObj.name} - ${thread.name} - OpenCharacters`;

        $.chatThreads.dataset.currentFolderPath = thread.folderPath;
        await renderThreadList();

        // thread could be past the "show more threads" button, so we render all threads if so:
        let threadEl = $.chatThreads.querySelector(`.thread[data-thread-id="${threadId}"]`);
        if(!threadEl) {
          await renderThreadList({maxShownThreads:Infinity});
        }
        threadEl = $.chatThreads.querySelector(`.thread[data-thread-id="${threadId}"]`);

        $.messageFeed.innerHTML = "";

        if(threadLoadingModal) {
          threadLoadingModal.delete();
        }
        
        // to prevent flash for fast-loading threads:
        let loadingModalCreationTimeout = setTimeout(() => {
          setThreadLoadingModal(createLoadingModal("Loading...", $.middleColumn));
        }, 200);
        
        document.querySelectorAll("#chatThreads .thread").forEach(el => el.classList.remove("selected"));
        threadEl.classList.add("selected");
        
        document.querySelectorAll("#middleColumn > .middleColumnScreen").forEach(el => hideEl(el));
        showEl($.chatInterface);

        if(isMobile) {
          closeLeftColumn();
        }

        // thus must come before rendering the message feed because we may need to render the messages with `oc.messageRenderingPipeline`
        if(!customCodeIframes[threadId] && characterObj.customCode.trim()) {
          await createNewCustomCodeIframeForThread(threadId); // this adds iframe as here: customCodeIframes[threadId]
        }

        await renderMessageFeed(threadId);

        await db.threads.where({id:threadId}).modify({lastViewTime:Date.now()});

        await updateCustomCodeIframeVisibility();

        await ensureThreadParticipants(thread);
        await renderShortcutButtons(thread);

        $.messageInput.value = thread.unsentMessageText;

        clearTimeout(loadingModalCreationTimeout);
        if(threadLoadingModal) threadLoadingModal.delete();

      }

      export async function runShortcut(shortcut) {
        if(shortcut.type !== "message") return;
        if(shortcut.insertionType === "replace") {
          $.messageInput.value = shortcut.message;
        } else if(shortcut.insertionType === "append") {
          $.messageInput.value += shortcut.message;
        } else if(shortcut.insertionType === "prepend") {
          $.messageInput.value = shortcut.message + $.messageInput.value;
        }
        if(shortcut.autoSend) {
          const busy = botIsCurrentlyReplying || alreadyRecomputingBotReply; // a refused send keeps the text, so nothing is lost
          const commandText = $.messageInput.value;
          await sendButtonClickHandler();
          // commands like /ai leave their text behind, so clear the box once the command was sent (unless the user typed something meanwhile)
          if(!busy && $.messageInput.value === commandText) {
            $.messageInput.value = "";
            $.messageInput.style.height = "";
          }
        }
      }

      // What clicking a character/persona button does. `entry.shortcut` (optional) overrides these defaults.
      function defaultParticipantShortcut(role, character) {
        return {message: `${role === "character" ? "/ai" : "/user"} @${character.name.replace(/#/g, "")}#${character.id}`, insertionType:"replace", autoSend:true};
      }
      function resolveParticipantShortcut(entry, role, character) {
        return {...defaultParticipantShortcut(role, character), ...(entry.shortcut ?? {})};
      }

      // Bulk-edit text format, one block per participant:
      //   @character=Name#12   (or @persona=Name#12)
      //   @message=...  @insertionType=replace|append|prepend  @autoSend=yes|no
      //   @autoReply=yes|no (characters)  or  @active=yes|no (personas)
      function participantsToText(participants, records) {
        let characterBlocks = [], shortcutBlocks = [], personaBlocks = [];
        for(let [role, entries] of [["character", participants.characters], ["persona", participants.personas]]) {
          for(let entry of entries) {
            let character = records.get(entry.characterId);
            if(!character) continue;
            let sc = resolveParticipantShortcut(entry, role, character);
            (role === "character" ? characterBlocks : personaBlocks).push([
              `@${role}=${character.name.replace(/#/g, "")}#${character.id}`,
              `@message=${sc.message}`,
              `@insertionType=${sc.insertionType}`,
              `@autoSend=${sc.autoSend ? "yes" : "no"}`,
              role === "character" ? `@autoReply=${entry.autoReply ? "yes" : "no"}` : `@active=${entry.characterId === participants.activePersonaId ? "yes" : "no"}`,
            ].join("\n"));
          }
        }
        for(let s of participants.shortcuts) {
          shortcutBlocks.push([
            `@shortcut=${s.name}`,
            `@message=${s.message}`,
            `@insertionType=${s.insertionType}`,
            `@autoSend=${s.autoSend ? "yes" : "no"}`,
            `@autoReply=${s.autoReply ? "yes" : "no"}`,
          ].join("\n"));
        }
        return [...characterBlocks, ...shortcutBlocks, ...personaBlocks].join("\n\n");
      }

      // returns an array of {role, id, fields} (role "shortcut": `name` instead of `id`) or null if the text is malformed
      let parseParticipantsTextError = "";
      function parseParticipantsText(text) {
        parseParticipantsTextError = "";
        let keys = ["character", "persona", "shortcut", "name", "message", "insertionType", "autoSend", "autoReply", "active"];
        let blocks = [];
        let cur = null, curKey = null;
        let lineNumber = 0;
        for(let line of text.replace(/\r/g, "").split("\n")) {
          lineNumber++;
          let m = /^@(\w+)=(.*)$/.exec(line);
          if(m && keys.includes(m[1])) {
            curKey = m[1];
            if(curKey === "shortcut" || curKey === "name") { // "name" is the old spelling, still accepted
              cur = {role:"shortcut", name:m[2], fields:{}};
              blocks.push(cur);
            } else if(curKey === "character" || curKey === "persona") {
              let idMatch = /#(\d+)\s*$/.exec(m[2]);
              if(!idMatch) { parseParticipantsTextError = `Line ${lineNumber}: @${curKey}= needs a name ending in #id, like Alice#3`; return null; }
              cur = {role:curKey, id:Number(idMatch[1]), fields:{}};
              blocks.push(cur);
            } else {
              if(!cur) { parseParticipantsTextError = `Line ${lineNumber}: @${curKey}= must come after an @character=, @persona= or @shortcut= line`; return null; }
              cur.fields[curKey] = m[2];
            }
          } else if(cur && curKey === "message") {
            cur.fields.message += "\n" + line; // multi-line message
          } else if(line.trim() !== "") {
            parseParticipantsTextError = `Line ${lineNumber}: lines must start with @key=`;
            return null;
          }
        }
        for(let b of blocks) if(b.fields.message !== undefined) b.fields.message = b.fields.message.replace(/\n+$/, "");
        return blocks;
      }

      // small round avatar for participant buttons; dim until hovered, click opens the character editor
      function makeParticipantAvatar(character) {
        let el = document.createElement("span");
        el.className = "participantAvatar";
        el.title = "Edit " + character.name;
        let url = character.avatar?.url;
        if(url) {
          el.style.backgroundImage = `url("${String(url).replace(/"/g, "%22")}")`;
        } else {
          let d = getDefaultAvatar(character);
          el.style.cssText = d.style.replace(/font-size:[^;]+;/, "");
          el.classList.add("participantAvatarInitials");
          el.textContent = d.initials;
        }
        el.addEventListener("click", async function(e) {
          e.stopPropagation(); // don't trigger the button itself
          await editCharacterById(character.id);
        });
        return el;
      }

      // Popup for editing which characters/personas are in the chat. Edits are saved to the thread immediately.
      async function openParticipantsEditor(thread) {
        let participants = await ensureThreadParticipants(thread);
        let listsCtn = document.createElement("div");
        let characterRecords = new Map();
        let bulkTextarea, bulkErrorEl;

        async function save() {
          await db.threads.update(thread.id, {participants});
        }

        function makeRow(entry, role) {
          let character = characterRecords.get(entry.characterId);
          let list = role === "character" ? participants.characters : participants.personas;
          let isNarrator = character.uuid === narratorUuid;
          let canRemove = !isNarrator && !(role === "character" && list.length <= 1);
          let isOn = role === "character" ? entry.autoReply : entry.characterId === participants.activePersonaId;

          let row = htmlToElement(`<div style="display:flex; align-items:center; margin-bottom:0.25rem;"></div>`);
          let removeBtn = document.createElement("button");
          removeBtn.textContent = "➖";
          removeBtn.style.cssText = "width:2rem; margin-right:0.25rem;" + (canRemove ? "" : "visibility:hidden;");
          removeBtn.disabled = !canRemove;
          removeBtn.addEventListener("click", async function() {
            list.splice(list.indexOf(entry), 1);
            if(role === "persona" && participants.activePersonaId === entry.characterId) {
              participants.activePersonaId = list[0]?.characterId ?? null;
            }
            await save();
            renderForm();
          });
          row.appendChild(removeBtn);

          let nameBtn = document.createElement("button");
          nameBtn.className = "participantButton";
          nameBtn.style.cssText = "display:inline-flex; align-items:center; justify-content:space-between; width:14rem; cursor:default;"; // same width for every name
          let nameSpan = document.createElement("span");
          nameSpan.style.cssText = "overflow:hidden; text-overflow:ellipsis; white-space:nowrap;";
          nameSpan.textContent = character.name;
          nameSpan.prepend(makeParticipantAvatar(character));
          nameBtn.appendChild(nameSpan);
          let marker = document.createElement("span");
          marker.className = "participantMarker emojiButton";
          marker.style.cssText = "margin-left:0.4rem; cursor:pointer; flex-shrink:0;";
          marker.textContent = role === "character" ? (isOn ? "🟩" : "🟥") : (isOn ? "🟩" : "⬜");
          marker.title = role === "character" ? "Auto-reply after your messages" : "Persona the user writes as (only one)";
          marker.addEventListener("click", async function() {
            if(role === "character") {
              entry.autoReply = !entry.autoReply;
            } else {
              participants.activePersonaId = entry.characterId;
            }
            await save();
            renderForm();
          });
          nameBtn.appendChild(marker);
          row.appendChild(nameBtn);
          return row;
        }

        // let the user pick one more character/persona (from the records with a matching role) to add to the chat
        async function addParticipant(role) {
          let list = role === "character" ? participants.characters : participants.personas;
          let taken = new Set(list.map(e => e.characterId));
          let candidates = (await db.characters.toArray()).filter(c => c.uuid !== deletedCharacterUuid && !taken.has(c.id) && [role, "both"].includes(c.roles ?? "character"));
          if(candidates.length === 0) {
            alert(`There are no more ${role === "character" ? "characters" : "personas"} to add. Create one in the characters tab first.`);
            return;
          }
          let result = await prompt2({
            characterId: {label: role === "character" ? "Character to add:" : "Persona to add:", type:"select", options:candidates.map(c => ({value:String(c.id), content:c.name})), defaultValue:String(candidates[0].id)},
          }, {submitButtonText:"add"});
          if(!result) return;
          let character = candidates.find(c => String(c.id) === result.characterId);
          if(!character) return;
          characterRecords.set(character.id, character);
          if(role === "character") {
            list.push({characterId:character.id, autoReply:false});
          } else {
            list.push({characterId:character.id});
            if(participants.activePersonaId == null) participants.activePersonaId = character.id;
          }
          await save();
          renderForm();
        }

        // shortcuts can only be removed here; they are created by typing an @shortcut= block in the bulk text
        function makeShortcutRow(entry) {
          let row = htmlToElement(`<div style="display:flex; align-items:center; margin-bottom:0.25rem;"></div>`);
          let removeBtn = document.createElement("button");
          removeBtn.textContent = "➖";
          removeBtn.style.cssText = "width:2rem; margin-right:0.25rem;";
          removeBtn.addEventListener("click", async function() {
            participants.shortcuts.splice(participants.shortcuts.indexOf(entry), 1);
            await save();
            renderForm();
          });
          row.appendChild(removeBtn);
          let nameBtn = document.createElement("button");
          nameBtn.className = "participantButton";
          nameBtn.style.cssText = "display:inline-flex; align-items:center; justify-content:space-between; width:14rem; cursor:default;";
          let nameSpan = document.createElement("span");
          nameSpan.style.cssText = "overflow:hidden; text-overflow:ellipsis; white-space:nowrap;";
          nameSpan.textContent = `✨${entry.name}`;
          nameBtn.appendChild(nameSpan);
          let marker = document.createElement("span");
          marker.className = "participantMarker emojiButton";
          marker.style.cssText = "margin-left:0.4rem; cursor:pointer; flex-shrink:0;";
          marker.textContent = entry.autoReply ? "🟩" : "🟥";
          marker.title = "Run automatically after your messages";
          marker.addEventListener("click", async function() {
            entry.autoReply = !entry.autoReply;
            await save();
            renderForm();
          });
          nameBtn.appendChild(marker);
          row.appendChild(nameBtn);
          return row;
        }

        function renderForm(updateText=true) {
          listsCtn.innerHTML = "";
          let appendShortcutsSection = () => {
            if(participants.shortcuts.length === 0) return;
            let section = htmlToElement(`<div style="margin-bottom:1rem;"><div style="text-align:center; font-weight:bold; margin-bottom:0.5rem;">Shortcuts</div></div>`);
            let rows = htmlToElement(`<div style="display:flex; flex-direction:column; align-items:center;"></div>`);
            for(let entry of participants.shortcuts) rows.appendChild(makeShortcutRow(entry));
            section.appendChild(rows);
            listsCtn.appendChild(section);
          };
          for(let [title, entries, role] of [["Characters", participants.characters, "character"], ["Personas", participants.personas, "persona"]]) {
            if(role === "persona") appendShortcutsSection(); // order: characters, shortcuts, personas
            let section = htmlToElement(`<div style="margin-bottom:1rem;"><div style="text-align:center; font-weight:bold; margin-bottom:0.5rem;"></div></div>`);
            section.firstChild.textContent = title;
            let rows = htmlToElement(`<div style="display:flex; flex-direction:column; align-items:center;"></div>`);
            for(let entry of entries) {
              if(!characterRecords.has(entry.characterId)) continue; // deleted character
              rows.appendChild(makeRow(entry, role));
            }
            section.appendChild(rows);
            let addBtn = document.createElement("button");
            addBtn.textContent = role === "character" ? "➕Add Character" : "➕Add Persona";
            addBtn.style.cssText = "display:block; margin:0.25rem auto 0 auto;";
            addBtn.addEventListener("click", () => addParticipant(role));
            section.appendChild(addBtn);
            listsCtn.appendChild(section);
          }
          if(updateText && bulkTextarea) {
            bulkTextarea.value = participantsToText(participants, characterRecords);
            bulkTextarea.style.outline = "";
            bulkErrorEl.textContent = "";
          }
        }

        // bulk-edit textbox: typing updates the lists above (when the text is valid), clicking in the lists rewrites the text
        // returns null when the text was applied, otherwise a message saying what is wrong
        async function applyBulkText(text) {
          let blocks = parseParticipantsText(text);
          if(!blocks) return parseParticipantsTextError || "Can't read this text";
          if(blocks.length === 0) return "Nothing here; at least one character is needed";
          let missingIds = blocks.filter(b => b.role !== "shortcut").map(b => b.id).filter(id => !characterRecords.has(id));
          for(let c of (await db.characters.bulkGet(missingIds))) if(c) characterRecords.set(c.id, c);
          let newCharacters = [], newPersonas = [], newShortcuts = [], activeId = null, seen = new Set();
          for(let b of blocks) {
            if(b.role === "shortcut") {
              // flexible: any name (duplicates fine), any message, matched to the existing shortcut at the same position; a block beyond those is a new shortcut
              let name = b.name.trim();
              if(!name) return "A shortcut needs a name after @shortcut=";
              let old = participants.shortcuts[newShortcuts.length];
              let insertionType = b.fields.insertionType?.trim() ?? old?.insertionType ?? "replace";
              if(!["replace", "append", "prepend"].includes(insertionType)) return `${name}: @insertionType must be replace, append or prepend`;
              newShortcuts.push({
                id: old?.id ?? newShortcutId(),
                name,
                message: b.fields.message ?? old?.message ?? "",
                insertionType,
                autoSend: b.fields.autoSend !== undefined ? b.fields.autoSend.trim() !== "no" : (old ? old.autoSend : true),
                autoReply: b.fields.autoReply !== undefined ? b.fields.autoReply.trim() === "yes" : !!old?.autoReply,
              });
              continue;
            }
            let character = characterRecords.get(b.id);
            if(!character) return `No ${b.role} with id #${b.id}`;
            if(![b.role, "both"].includes(character.roles ?? "character")) return `${character.name} can't be used as a ${b.role}`;
            if(seen.has(b.role + b.id)) return `${character.name} is listed twice as a ${b.role} (use a shortcut for duplicates)`;
            seen.add(b.role + b.id);
            let list = b.role === "character" ? participants.characters : participants.personas;
            let entry = {...(list.find(e => e.characterId === b.id) ?? {characterId:b.id})};
            let insertionType = b.fields.insertionType?.trim() ?? "replace";
            if(!["replace", "append", "prepend"].includes(insertionType)) return `${character.name}: @insertionType must be replace, append or prepend`;
            let sc = {
              message: b.fields.message ?? defaultParticipantShortcut(b.role, character).message,
              insertionType,
              autoSend: (b.fields.autoSend?.trim() ?? "yes") !== "no",
            };
            let def = defaultParticipantShortcut(b.role, character);
            if(sc.message === def.message && sc.insertionType === def.insertionType && sc.autoSend === def.autoSend) delete entry.shortcut;
            else entry.shortcut = sc;
            if(b.role === "character") {
              entry.autoReply = b.fields.autoReply !== undefined ? b.fields.autoReply.trim() === "yes" : !!entry.autoReply;
              newCharacters.push(entry);
            } else {
              if(b.fields.active?.trim() === "yes" && activeId === null) activeId = b.id;
              newPersonas.push(entry);
            }
          }
          if(newCharacters.length === 0) return "At least one character is needed";
          // Narrator can't be removed
          let narrator = [...characterRecords.values()].find(c => c.uuid === narratorUuid);
          if(narrator && participants.personas.some(e => e.characterId === narrator.id) && !newPersonas.some(e => e.characterId === narrator.id)) return "Narrator can't be removed";
          if(narrator && participants.characters.some(e => e.characterId === narrator.id) && !newCharacters.some(e => e.characterId === narrator.id)) return "Narrator can't be removed";
          if(activeId === null) {
            activeId = newPersonas.some(e => e.characterId === participants.activePersonaId) ? participants.activePersonaId : (newPersonas[0]?.characterId ?? null);
          }
          participants.characters = newCharacters;
          participants.personas = newPersonas;
          participants.shortcuts = newShortcuts;
          participants.activePersonaId = activeId;
          await save();
          return null; // no error
        }

        let bulkSection = htmlToElement(`<div style="margin-top:0.5rem;">
          <div style="display:flex; align-items:baseline; font-size:85%; margin-bottom:0.125rem;">
            <div style="flex:1;"></div>
            <div>Bulk edit shortcuts</div>
            <div class="bulkError" style="flex:1; color:#d33; padding-left:0.75rem; font-size:0.75rem;"></div>
          </div>
          <textarea spellcheck="false" style="width:100%; height:180px; font-family:monospace; font-size:0.75rem; padding:0.25rem;"></textarea>
          <div style="font-size:0.7rem; margin-top:0.5rem; text-align:center; font-weight:bold;">Example block:</div>
          <div class="bulkExample" style="font-size:0.7rem; font-family:monospace; margin-top:0.25rem; white-space:pre-wrap; word-break:break-word;"></div>
          <div class="bulkHelp" style="opacity:0.6; font-size:0.7rem; margin-top:0.5rem; white-space:pre-wrap;"></div>
        </div>`);
        bulkTextarea = bulkSection.querySelector("textarea");
        bulkErrorEl = bulkSection.querySelector(".bulkError");
        // each example line in the regular color, with its description under it in grey (so nothing is wide enough to need a horizontal scrollbar)
        for(let [example, description] of [
          ["[@character=|@persona=|@shortcut=]", "Character, persona or shortcut name. Use shortcuts if you want duplicates."],
          ["@message=/ai @Alice#3 instruction", "Optional instruction to dictate how you want the AI to reply."],
          ["@insertionType=replace", "[replace|append|prepend] Picks what will happen to message box text after shortcut is used."],
          ["@autoSend=yes", "[yes|no] Dictates if the message will be sent right after inserting it or not."],
          ["@autoReply=yes", "[yes|no] Ignored for personas, dictates which characters will reply to a user message."],
          ["@active=yes", "[yes|no] Ignored for characters and shortcuts, dictates which persona the user will write as."],
        ]) {
          let exampleLine = document.createElement("div");
          exampleLine.textContent = example;
          let descriptionLine = document.createElement("div");
          descriptionLine.textContent = description;
          descriptionLine.style.cssText = "opacity:0.6; margin-bottom:0.25rem;";
          bulkSection.querySelector(".bulkExample").append(exampleLine, descriptionLine);
        }
        bulkSection.querySelector(".bulkHelp").textContent = "One block per character, persona or shortcut. Delete a block to remove it. To add a shortcut, type a new block that starts with @shortcut=.";
        bulkTextarea.addEventListener("input", async function() {
          let error = await applyBulkText(bulkTextarea.value);
          bulkTextarea.style.outline = error ? "2px solid #d33" : "";
          bulkErrorEl.textContent = error ?? "";
          if(!error) renderForm(false);
        });

        let ids = [...participants.characters, ...participants.personas].map(e => e.characterId);
        for(let c of (await db.characters.bulkGet(ids))) if(c) characterRecords.set(c.id, c);
        renderForm();

        await prompt2({
          lists: {type:"none", html:listsCtn},
          bulk: {type:"none", html:bulkSection},
        }, {multiColumn:true, cancelButtonText:null, submitButtonText:"close"});
        await renderShortcutButtons(thread);
      }

      const messageInputCommandsHelp = [
        "commands:",
        "/ai - prompt a reply from ai",
        "/ai <instruction> - prompt reply with instruction",
        "/ai @CharName#123 <instruction> - prompt reply with another character (ID=123)",
        "/user <instruction> - generate a user reply",
        "/sys <message> - reply as system",
        "/sum - open summary editor",
        "/mem - open memory editor",
        "/lore - open lore editor",
        "/lore <text> - add a lore entry",
        "/import - add chat messages in bulk",
        "",
        "• You can add '/ai <instruction>' as the final line in your normal messages to instruct AI for its reply.",
        "• Double-click the message box to show input history",
      ].join("\n");

      // Commands help for the message box: a popup that appears above the message box after hovering it for a second, so it never covers
      // the text being typed (a native `title` tooltip can't be positioned). Same look as the input history popup.
      let commandsHelpTimer = null;
      function hideCommandsHelp() {
        clearTimeout(commandsHelpTimer);
        document.getElementById("commandsHelpPopover")?.remove();
      }
      function showCommandsHelp() {
        hideCommandsHelp();
        let rect = $.messageInput.getBoundingClientRect();
        // sit above the shortcut bar (not just above the message box) so the buttons stay visible; 4px gap like the input history popup
        let barRect = $.shortcutButtonsCtn.getBoundingClientRect();
        let bottomEdge = barRect.height > 0 ? barRect.top : rect.top;
        let popover = document.createElement("div");
        popover.id = "commandsHelpPopover";
        popover.textContent = messageInputCommandsHelp;
        popover.style.cssText = `position:fixed; z-index:1000; pointer-events:none; left:${rect.left}px; bottom:${window.innerHeight - bottomEdge + 4}px; max-width:min(${rect.width}px, calc(100vw - 1rem)); padding:5px; white-space:pre-wrap; font-size:0.75rem; background:var(--textarea-bg); color:var(--text-color); border:1px solid var(--button-border-color); border-radius:var(--border-radius);`;
        document.body.appendChild(popover);
      }
      $.messageInput.addEventListener("mouseenter", () => {
        clearTimeout(commandsHelpTimer);
        commandsHelpTimer = setTimeout(showCommandsHelp, 1000);
      });
      for(let eventName of ["mouseleave", "mousedown", "keydown", "dblclick"]) {
        $.messageInput.addEventListener(eventName, hideCommandsHelp);
      }
      // typing a leading "/" shows the commands help right away; it stays while the text starts with "/"
      $.messageInput.addEventListener("input", () => {
        if($.messageInput.value.startsWith("/")) showCommandsHelp();
        else hideCommandsHelp();
      });

      async function renderShortcutButtons(thread=null) {
        if(!thread) {
          thread = await db.threads.get(activeThreadId);
        }
        let participants = await ensureThreadParticipants(thread);
        shortcutButtonsCtn.innerHTML = "";

        // one row: characters (played by the LLM), gap, personas (played by the user), gap, the user's own shortcuts
        function makeGroup(entries, role) {
          let group = htmlToElement(`<div class="participantGroup"></div>`);
          let editButton = htmlToElement(`<button title="Edit Shortcuts">✏️</button>`);
          editButton.addEventListener("click", () => openParticipantsEditor(thread));
          group.appendChild(editButton);
          for(let entry of entries) {
            let character = charactersById.get(entry.characterId);
            if(!character) continue; // deleted character
            let isOn = role === "character" ? entry.autoReply : entry.characterId === participants.activePersonaId;
            let btn = document.createElement("button");
            btn.className = "participantButton";
            const resolved = resolveParticipantShortcut(entry, role, character);
            btn.title = resolved.message + (resolved.insertionType !== "replace" ? ` (${resolved.insertionType})` : ""); // the command this button will use
            btn.appendChild(makeParticipantAvatar(character));
            btn.appendChild(document.createTextNode(character.name));
            btn.addEventListener("click", () => runShortcut({type:"message", ...resolved}));
            // marker lives inside the button, like the edit/delete/regenerate buttons on a message
            let marker = document.createElement("span");
            marker.className = "participantMarker emojiButton";
            marker.textContent = role === "character" ? (isOn ? "🟩" : "🟥") : (isOn ? "🟩" : "⬜");
            marker.title = role === "character" ? "Auto-reply after your messages: "+(isOn ? "on" : "off") : (isOn ? "You write as this persona" : "Write as this persona");
            marker.addEventListener("click", async function(e) {
              e.stopPropagation(); // don't trigger the name button
              if(role === "character") {
                entry.autoReply = !entry.autoReply;
              } else {
                participants.activePersonaId = entry.characterId; // only one persona is active at a time
              }
              await db.threads.update(thread.id, {participants});
              await renderShortcutButtons(thread);
            });
            btn.appendChild(marker);
            group.appendChild(btn);
          }
          return group;
        }
        let ids = [...participants.characters, ...participants.personas].map(e => e.characterId);
        let charactersById = new Map((await db.characters.bulkGet(ids)).filter(Boolean).map(c => [c.id, c]));
        let participantBar = htmlToElement(`<div class="participantBar"></div>`);
        participantBar.appendChild(makeGroup(participants.characters, "character"));
        let personasGroup = makeGroup(participants.personas, "persona"); // goes after the shortcuts
        shortcutButtonsCtn.appendChild(participantBar);

        // the user's own shortcuts, in the same row
        let buttonWrapper = htmlToElement(`<div class="participantGroup"></div>`);
        if(participants.shortcuts.length > 0) {
          participantBar.appendChild(buttonWrapper);
          for(let shortcut of participants.shortcuts) {
            let shortcutBtn = document.createElement("button");
            shortcutBtn.className = "participantButton";
            shortcutBtn.title = shortcut.message + (shortcut.insertionType !== "replace" ? ` (${shortcut.insertionType})` : ""); // the command this button will use
            shortcutBtn.appendChild(document.createTextNode(`✨${shortcut.name}`));
            let marker = document.createElement("span");
            marker.className = "participantMarker emojiButton";
            marker.textContent = shortcut.autoReply ? "🟩" : "🟥";
            marker.title = "Run automatically after your messages: " + (shortcut.autoReply ? "on" : "off");
            marker.addEventListener("click", async function(e) {
              e.stopPropagation(); // don't run the shortcut
              shortcut.autoReply = !shortcut.autoReply;
              await db.threads.update(thread.id, {participants});
              await renderShortcutButtons(thread);
            });
            shortcutBtn.appendChild(marker);
            buttonWrapper.appendChild(shortcutBtn);
            shortcutBtn.addEventListener("click", () => runShortcut({type:"message", ...shortcut}));
          }
        }
        participantBar.appendChild(personasGroup);
      }

      export async function addMessageToDb(messageObj, opts={}) {

        messageObj = structuredClone(messageObj);
        delete messageObj.character; // just in case I'm sloppy somewhere

        if(messageObj.order === undefined) {
          let messages = await db.messages.where({threadId:messageObj.threadId}).toArray();
          messages.sort((a,b) => a.order - b.order);
          messageObj.order = messages.length > 0 ? messages.at(-1).order + 1 : 0;
        }

        let id = await db.messages.add(messageObj);
        // update the thread's lastMessageTime.
        await db.threads.update(messageObj.threadId, { lastMessageTime: messageObj.creationTime });
        
        // if this isn't at the top of the thread list, re-render the thread list
        let threadId = messageObj.threadId;
        let thread = await db.threads.get(threadId);
        let threadElements = [...$.chatThreads.querySelectorAll(".thread")];
        if(!thread.isFav) threadElements = threadElements.filter(el => el.querySelector(".favStar").dataset.isFav==="false");
        if(threadElements[0].dataset.threadId !== threadId.toString()) {
          await renderThreadList();
        }

        return id;
      }

      $.newThreadButton.addEventListener("click", async function() {
        document.querySelectorAll("#middleColumn > .middleColumnScreen").forEach(el => hideEl(el));
        showEl($.characterSelection);
        
        setActiveThreadId(null);
        if(threadLoadingModal) {
          threadLoadingModal.delete();
        }

        await updateCustomCodeIframeVisibility();
        // deselect selected thread
        document.querySelectorAll("#chatThreads .thread").forEach(el => el.classList.remove("selected"));
        await renderCharacterList();
        
        if(isMobile) {
          closeLeftColumn();
        } else {
          hideEl($.characterSelectionOpenLeftColumnButton);
        }
      });

      $.threadSearchButton.addEventListener("click", async function() {
        let query = $.threadSearchInput.value.trim();
        if(query) {
          await renderThreadList({filterWithQuery: query});
        } else {
          // show all threads
          await renderThreadList();
        }
      });

      $.threadSearchInput.addEventListener("keydown", async e => {
        if(e.key === "Enter") {
          $.threadSearchButton.click();
        }
      });

      // if user deletes all text from the search input, show all threads
      $.threadSearchInput.addEventListener("input", async e => {
        if(!$.threadSearchInput.value.trim()) {
          await renderThreadList();
        }
      });
