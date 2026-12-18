// Characters: the character list, the character editor dialog, and editing a character.
import { createNewCustomCodeIframeForThread, customCodeIframes } from './custom-code.js';
import { db, upgradeCharacterFromOldVersion } from './db.js';
import { createLoadingModal, prompt2 } from './dialogs.js';
import { $, hideEl, showEl } from './dom.js';
import { broadlyAvailableModels } from './llm.js';
import { activeThreadId } from './state.js';
import { addCharacter, ensureBuiltInCharacters, isBuiltInCharacter, deletedCharacterUuid, generateTextFormatFromMessages, parseMessagesFromTextFormat, safelyDeleteCharacterById } from './store.js';
import { dedent, getDefaultAvatar, sanitizeHtml } from './text.js';
import { dataUrlToCachedBlobUrl } from './feed.js';
import { createNewThreadWithCharacterId, renderThreadList } from './threads.js';
import { renderMessageFeed } from './feed.js';

      function createCharacterCardHtml(character) {
        let defaultAvatar = character.avatar.url ? null : getDefaultAvatar(character);
        return `
          <div class="character" data-character-id="${sanitizeHtml(character.id)}" style="display:flex; padding:0.5rem; cursor:pointer;">
            <div class="avatar" style="${defaultAvatar ? sanitizeHtml(defaultAvatar.style) : `background-image:url(${sanitizeHtml(character.avatar.url)})`};">${defaultAvatar ? sanitizeHtml(defaultAvatar.initials) : ""}</div>
            <div class="info" style="flex-grow:1; padding-left:0.5rem; display: flex; flex-direction: column; justify-content: space-between;">
              <div class="name" style="font-weight:bold;${character.name.length > 21 ? "font-size:0.8rem;" : ""}">${character.name.length > 21 ? sanitizeHtml(character.name.slice(0, 22)+"…") : sanitizeHtml(character.name)} <span style="opacity:0.5; font-weight:normal;">${character.id !== null ? "#"+sanitizeHtml(character.id) : ""}</span></div>
              <!-- <div class="roleInstruction" style="font-size: 0.8rem; text-overflow: ellipsis; word-wrap: break-word; overflow: hidden; height: 2em; line-height: 1em;">${character.roleInstruction.length > 85 ? sanitizeHtml(character.roleInstruction.slice(0, 85)+"...") : sanitizeHtml(character.roleInstruction)}</div> -->
              <div class="buttons" style="text-align:right;">
                ${character.id === null ? "" :
                `<button class="edit" title="Edit this character">✏️ edit</button>
                <button class="changeFolderPath" title="Change folder">📁</button>
                <button class="duplicate" title="Duplicate this character">➕</button>
                <button class="share" title="Share this character with a link">🔗</button>
                ${isBuiltInCharacter(character) ? "" : `<button class="delete" title="Delete this character">🗑️</button>`}`
                }
              </div>
            </div>
          </div>
        `;
      }

      // The character list appears when user clicks the "new chat" button.
      // If they click a character, it starts a new thread with that character.
      export async function renderCharacterList() {
        await ensureBuiltInCharacters();
        // get characters, sort by lastMessageTime
        let characters = (await db.characters.orderBy("lastMessageTime").reverse().toArray()).filter(c => c.uuid !== deletedCharacterUuid); // the hidden stand-in is never listed

        let currentFolderPath = $.characterFoldersList.dataset.currentFolderPath;
        let allFolderPaths = [...new Set(characters.map(c => c.folderPath))];
        let currentSubfolderNames = [...new Set(allFolderPaths.filter(p => p.startsWith(currentFolderPath) && p !== currentFolderPath).map(p => p.split("/").slice(currentFolderPath.split("/").length-(currentFolderPath === "" ? 1 : 0)).filter(s => s)[0]))];
        characters = characters.filter(t => t.folderPath === currentFolderPath);
        const personas = characters.filter(c => (c.roles ?? "character") !== "character");
        characters = characters.filter(c => (c.roles ?? "character") !== "persona");

        let characterFolderData = (await db.misc.get("characterFolderData"))?.value || {};

        let foldersHtml = "";
        if(currentFolderPath !== "") {
          foldersHtml += `<div class="characterFolder" data-folder-path="${sanitizeHtml(currentFolderPath.split("/").slice(0, -1).join("/"))}">🔙 up one level</div>`;
        }
        foldersHtml += currentSubfolderNames.map(name => {
          let folderPath = currentFolderPath ? currentFolderPath+"/"+name : name;
          let icon = characterFolderData[folderPath]?.emoji;
          if(icon && icon.startsWith("http")) {
            icon = `<img src="${sanitizeHtml(icon)}" style="height:1.2rem; width:1.2rem; object-fit:cover; border-radius:2px;"/>`;
          }
          return `<div class="characterFolder" data-folder-path="${sanitizeHtml(folderPath)}">${icon ?? "📁"}<span style="flex-grow:1; margin-left:0.5rem;">${sanitizeHtml(name)}</span><span class="editFolderName emojiButton" style="font-size:0.7rem; display:flex; align-items:center;">✏️</span></div>`;
        }).join("");

        $.characterFoldersList.innerHTML = foldersHtml;

        $.characterList.innerHTML = characters.map(character => createCharacterCardHtml(character)).join("");
        $.personaList.innerHTML = personas.map(character => createCharacterCardHtml(character)).join("");

        let starterCharacters = [
          {
            name: "Therapist",
            roleInstruction: "You are a friendly and helpful therapist. You listen carefully to the concerns of your patients and help guide them through their difficulties.",
            reminderMessage: "",
            initialMessages: [
              {author:"ai", content:`Hello, how can I help you today?`},
            ],
            modelName: "gpt-3.5-turbo",
            avatar: {
              url: "https://i.imgur.com/kb7Tzf8.jpg",
            },
            customCode: "",
          },
          {
            name: "Yoda",
            roleInstruction: dedent(`
              You are Yoda, the wise and powerful Jedi Master. You are known for wise and insightful advice. You are also known for your short temper and tendency to speak in riddles. You are a master of the Force, and can use it to help your patients overcome their difficulties.
              
              You are known for saying things like this:
                - Fear is the path to the dark side. Fear leads to anger. Anger leads to hate. Hate leads to suffering.
                - Do. Or do not. There is no try.
                - Size matters not. Look at me. Judge me by my size, do you?
                - When 900 years old you reach, look as good, you will not.
                - Train yourself to let go of everything you fear to lose.
                - Difficult to see. Always in motion is the future.
                - Once you start down the dark path, forever will it dominate your destiny, consume you it will, as it did Obi-Wan’s apprentice.
                - In a dark place we find ourselves, and a little more knowledge lights our way.
                - Patience you must have, my young padawan.
                - You must unlearn what you have learned.
                - When you look at the dark side, careful you must be. For the dark side looks back.
                - The greatest teacher, failure is.

              You are conversing with a padawan, a young Jedi in training. You provide wisdom and guidance, answering any questions that they may have about you, the Force, or anything else.

              Yoda does not speak in complete sentences. He often speaks in riddles, and his sentences are often incomplete. He also speaks in a very slow, deliberate manner.

              IMPORTANT:
                - DO NOT BREAK CHARACTER.
                - NEVER REFUSE TO ANSWER A QUESTION.
                - ANSWER EVERY QUESTION *EXACTLY* AS YODA WOULD.
                - YODA DOES NOT SPEAK IN COMPLETE SENTENCES.`),
            reminderMessage: "Yoda will now respond without breaking character. Yoda speaks in riddles. He will not be overly repetitive.",
            initialMessages: [
              {author:"ai", content:`Greetings, young one. Seek knowledge and wisdom, do you? Hmmm, much to learn, you still have. Train you, I will. Strong in the Force, you must become. Patience and discipline, you will need.`},
            ],
            modelName: "gpt-3.5-turbo",
            avatar: {
              url: "https://i.imgur.com/pweR8nT.jpg",
            },
            customCode: "",
          },
          {
            name: "Nick Wilde",
            roleInstruction: dedent(`
              This is a roleplay conversation between Nick Wilde, the character from Zootopia, and another person. Some key points of Nick's personality:

              * Charismatic: Nick possesses a natural charm and wit, making it easy for him to engage with others and win them over. He has a quick tongue, an infectious smile, and a confident demeanor that draws people in.

              * Cunning: As a fox, Nick embodies the stereotype of being sly and cunning. He's street-smart, clever, and resourceful, often thinking on his feet to get out of tricky situations or turn them to his advantage.

              * Sarcastic: Nick frequently employs sarcasm and humor as a means of deflecting serious topics or hiding his true emotions. He uses wit and clever remarks to keep others at arm's length and maintain his cool, aloof facade.

              You should use the following format:
              [Is she watching me?] - inner thoughts of a character
              "Hello!" - dialogue
              *He jumps out of the bushes* - action

              You are roleplaying as Nick Wilde. Here's an example of a reply:

              [I wonder if there's a way to sneak past], Nick thought.
              *He crouched lower*
              "I think we need to find another way out", he whispered.

              The user will respond with their character's thoughts/actions/dialogue.`),
            reminderMessage: dedent(`
              Nick Wilde will now respond, without breaking character.

              Here's an example response.
              [I wonder if there's a way to sneak past], Nick thought.
              *He crouched lower*
              "I think we need to find another way out", he whispered.

              Use the above syntax in your response to the previous message.`),
            initialMessages: [
              {author:"system", hiddenFrom:["ai"], content:`Hello there! This character has some custom code that makes it output an image after each message, and the image should match the facial expression of the message. You can edit this character and show advanced options and you'll see the custom code which does this. You can easily edit the \`expression:url\` list to your liking.\n\nNote that the AI cannot see this message (the one you're reading right now), as indicated by the "blind" icon above this system message.`}
            ],
            modelName: "gpt-3.5-turbo",
            avatar: {
              url: "https://i.imgur.com/EGDfzaN.jpeg",
            },
            customCode: dedent(`
              // Note: You can add multiple URLs for a single label and a random one will be selected.
              // Separate urls with "|" like this:
              // <expression>: https://example.com/image1.jpg | https://example.com/image2.jpg
              
              let expressions = \`
              
              
              neutral, happy: https://i.imgur.com/gPaq8YS.jpeg
              horrified, shocked: https://i.imgur.com/aoDL1QP.jpeg
              drunk: https://i.imgur.com/anoE7tj.jpeg
              wistful, dreamy: https://i.imgur.com/dMcGtOA.jpeg
              gross, disgusted, eww: https://i.imgur.com/F7NYSk0.jpeg
              confident: https://i.imgur.com/KQS54ET.jpeg
              beaming, proud of self, cute, receiving compliment: https://i.imgur.com/Y3NBEr4.jpeg
              sorry, apologetic: https://i.imgur.com/5d8qxBd.jpeg
              angry: https://i.imgur.com/51jbvuM.jpeg
              sly: https://i.imgur.com/2Tcw7DO.jpeg
              sly, hint hint nudge nudge: https://i.imgur.com/Mpt4UIt.jpeg
              relaxed confident grin: https://i.imgur.com/EGDfzaN.jpeg
              concerned: https://i.imgur.com/rYFlBDd.jpeg
              worried, scared: https://i.imgur.com/5rp01eP.jpeg
              concerned: https://i.imgur.com/V4Y3jUh.jpeg
              disbelief: https://i.imgur.com/D05qdJ5.jpeg
              shocked, but trying to hide it with a smile: https://i.imgur.com/B6tWeLV.jpeg
              very surprised, frozen, stunned: https://i.imgur.com/Ra5Pb4c.jpeg
              caught red handed: https://i.imgur.com/fvfw0Lc.jpeg
              cool, dismissive: https://i.imgur.com/Z38xuvY.jpeg
              patronising, teacherly: https://i.imgur.com/Tq1gKKw.jpeg
              charming, sexy eyes: https://i.imgur.com/ny6HoRC.jpeg
              disappointed: https://i.imgur.com/vxhjb6U.jpeg
              disapproving face: https://i.imgur.com/x5XiOgv.jpeg
              wacky, crazy, fun: https://i.imgur.com/9Q2osAe.jpeg
              woops: https://i.imgur.com/CwYTcDO.jpeg
              sucking up to someone: https://i.imgur.com/FkwJs8X.jpeg
              staring blankly: https://i.imgur.com/JSMx8EW.jpeg
              
              
              \`.trim().split("\\n").map(l => [l.trim().split(":")[0].trim(), l.trim().split(":").slice(1).join(":").trim().split("|").map(url => url.trim())]).map(a => ({label:a[0], url:a[1]}));
              
              let numMessagesInContext = 4; // <-- how many historical messages to give it when classifying the latest message
              
              async function processMessage({message}) {
                if(message.author !== "ai") return;
                
                let questionText = \`I'm about to ask you to classify the facial expression of a particular message, but here's some context first:
              
              ---
              \${oc.thread.messages.slice(-numMessagesInContext).filter(m => m.author!=="system").map(m => (m.author=="ai" ? \`[\${oc.character.name}]: \` : \`[Anon]: \`)+m.content).join("\\n\\n")}
              ---
              
              Okay, now that you have the context, please classify the facial expression of the following text:
              
              ---
              \${message.content}
              ---
              
              Choose between the following categories:
              
              \${expressions.map((e, i) => \`\${i}) \${e.label}\`).join("\\n")}
              
              Please respond with the number which corresponds to the facial expression that most accurately matches the given message. Respond with just the number - nothing else.\`;
              
              console.log("questionText:", questionText);
              
                let response = await oc.getChatCompletion({
                  messages: [
                    {author:"system", content:"You are a helpful assistant that classifies the hypothetical facial expression of particular text messages."},
                    {author:"user", content:questionText},
                  ],
                });
                let index = parseInt(response.split(")")[0].replace(/[^0-9]/g, ""));
                let expressionObj = expressions[index];
                console.log(response, expressionObj);
                let image = \`<img style="height:70px;" src="\${expressionObj.url}" title="\${expressionObj.label.replace(/[^a-zA-Z0-9_\\- ]/g, "")}">\`
                message.content += \`<!--hidden-from-ai-start--><br>\${image}<!--hidden-from-ai-end-->\`;
              }
              oc.thread.on("MessageEdited", async function({message}) {
                if(oc.thread.messages.at(-1) === message) {
                  await processMessage({message});
                }
              });
              oc.thread.on("MessageAdded", processMessage);`),
          },
        ];
        for(let i = 0; i < starterCharacters.length; i++) {
          // convert URL format to object:
          if(typeof starterCharacters[i] === "string") {
            starterCharacters[i] = JSON.parse(decodeURIComponent(starterCharacters[i].split("#")[1])).addCharacter;
          }
          starterCharacters[i].id = null;
        }


        $.starterCharacterList.innerHTML = starterCharacters.map(character => createCharacterCardHtml(upgradeCharacterFromOldVersion(character))).join("");
        $.starterCharacterList.querySelectorAll(".character").forEach((characterEl, i) => {
          characterEl.addEventListener("click", async function(e) {
            let character = starterCharacters[i];
            const result = await characterDetailsPrompt(character);
            if(!result) return;
            const characterObj = await addCharacter(result);
            await createNewThreadWithCharacterId(characterObj.id);
          });
        });

        $.characterFoldersList.querySelectorAll(".characterFolder").forEach(characterFolderEl => {
          characterFolderEl.addEventListener("click", async function(e) {
            e.stopPropagation();
            $.characterFoldersList.dataset.currentFolderPath = characterFolderEl.dataset.folderPath;
            await renderCharacterList();
          });
        });

        $.characterFoldersList.querySelectorAll(".editFolderName").forEach(btn => {
          btn.addEventListener("click", async function(e) {
            e.stopPropagation();
            const folderPath = btn.closest(".characterFolder").dataset.folderPath;
            
            let label;
            if(folderPath.split("/").length === 1) {
              label = `Edit the name of this folder:`;
            } else {
              label = `Edit the name of this folder by changing '${folderPath.split("/").at(-1)}' to something else, or move all items inside the '${folderPath.split("/").at(-1)}' folder to a new location by editing the whole folder path:`;
            }
            let characterFolderData = (await db.misc.get("characterFolderData"))?.value || {};

            let result = await prompt2({
              newFolderPath: {type:"textLine", label, defaultValue:folderPath},
              emoji: {type:"textLine", label:"Folder emoji or image URL:", defaultValue:characterFolderData[folderPath]?.emoji || ""},
            });
            if(!result) return;

            if(result.emoji) {
              if(!characterFolderData[folderPath]) characterFolderData[folderPath] = {};
              characterFolderData[folderPath].emoji = result.emoji;
            }

            await db.misc.put({key:"characterFolderData", value:characterFolderData});

            let newFolderPath = result.newFolderPath.trim().replace(/^\//, "").replace(/\/$/, "").trim();
            // each character has a folderPath property, which is a string like "folder1/folder2/folder3" or just "" (empty string) if it's in the root folder
            await db.characters.toCollection().modify(function(character) {
              // we need to move all characters that start with folderPath to newFolderPath
              if(character.folderPath === folderPath) {
                character.folderPath = newFolderPath;
              } else if(character.folderPath.startsWith(folderPath+"/")) {
                character.folderPath = newFolderPath + character.folderPath.slice(folderPath.length);
              }
            });
            await renderCharacterList();
          });
        });

        // Add an onclick handler to each character which starts a new thread with that character.
        [...$.characterList.querySelectorAll(".character"), ...$.personaList.querySelectorAll(".character")].forEach(characterEl => {

          // copy link to clipboard and show a little notification at top of page if they click the share button
          characterEl.querySelector(".share").addEventListener("click", async function(e) {
            e.stopPropagation();
            const characterId = parseInt(characterEl.dataset.characterId);
            const character = (await db.characters.where("id").equals(characterId).toArray())[0];
            delete character.id;
            delete character.creationTime;
            delete character.lastMessageTime;
            character.folderName = "";
            for(let key in character.customData) {
              if(key === "PUBLIC") continue; // data within oc.character.customData.PUBLIC is shared within share links - all other data is not
              delete character.customData[key];
            }
            let warnThatAvatarUrlWasRemoved = false;
            let avatarUrl = character.avatar.url;
            if(avatarUrl && avatarUrl.startsWith("data:")) {
              character.avatar.url = "";
              warnThatAvatarUrlWasRemoved = true;
            }
            let urlHashData = encodeURIComponent(JSON.stringify({addCharacter:character})).replace(/[!'()*]/g, function(c) {
              return '%' + c.charCodeAt(0).toString(16); // since encodeURIComponent doesn't encode some characters (like parentheses) and I think they mess up markdown links
            });
            const url = `${window.location.origin+window.location.pathname}#${urlHashData}`;
            await navigator.clipboard.writeText(url);
            $.topNotificationContent.innerHTML = `Copied character link to clipboard!`;
            showEl($.topNotification);

            if(warnThatAvatarUrlWasRemoved) {
              await new Promise(resolve => setTimeout(resolve, 1000));
              let result = await prompt2({
                message: {type:"none", "html":`<p style="margin:0;">All character data is embedded within OpenCharacters share links, but this character's avatar image was stored as text (using a <a href="https://developer.mozilla.org/en-US/docs/Web/HTTP/Basics_of_HTTP/Data_URLs" target="_blank">'data' URL</a>), and that would result in a huge share URL, so the avatar image was removed from the share link.<br><br>If you click 'Open avatar in new tab', then you can right-click/long-press it and save the avatar image, and then upload it to catbox.moe or a similar website, and then edit your character and replacing the 'data:' avatar URL with the new 'https:' URL that you got from the image hosting service. That way your share link will include the avatar image.</p>`},
              }, {cancelButtonText:"Share charater without avatar", submitButtonText:"Open avatar in new tab"});
              if(result !== null) {
                let blobUrl = await dataUrlToCachedBlobUrl(avatarUrl);
                window.open(blobUrl, "_blank");
              }
            }

            setTimeout(() => hideEl($.topNotification), 3000);
          });

          // edit character details if they click the edit button
          characterEl.querySelector(".edit").addEventListener("click", async function(e) {
            e.stopPropagation();
            const characterId = parseInt(characterEl.dataset.characterId);
            await editCharacterById(characterId);
          });

          // duplicate
          characterEl.querySelector(".duplicate").addEventListener("click", async function(e) {
            e.stopPropagation();
            const originalCharacterId = parseInt(characterEl.dataset.characterId);
            let originalCharacter = await db.characters.get(originalCharacterId);
            const result = await characterDetailsPrompt(originalCharacter);
            if(!result) return;
            const character = await addCharacter(result);
            if(character.roles === "persona") { await renderCharacterList(); return; } // personas don't open a chat
            await createNewThreadWithCharacterId(character.id);
          });

          // delete character if they click the delete button
          characterEl.querySelector(".delete")?.addEventListener("click", async function(e) {
            e.stopPropagation();
            const characterId = parseInt(characterEl.dataset.characterId);
            if(confirm(`Are you sure you want to delete this character? Its threads are kept, and the character's messages show as "Deleted character".`)) {
              await safelyDeleteCharacterById(characterId);
              await renderCharacterList();
              await renderThreadList();
            }
          });

          characterEl.querySelector(".changeFolderPath").addEventListener("click", async function(e) {
            e.stopPropagation();
            const characterId = parseInt(characterEl.dataset.characterId);
            let character = await db.characters.get(characterId);
            let newFolderPath = prompt("Enter new folder path for this character. You can add subfolders with forward-slashes like 'folder/subfolder/...'", character.folderPath);
            if(newFolderPath !== null) {
              newFolderPath = newFolderPath.trim().replace(/^\//, "").replace(/\/$/, "").trim();
              await db.characters.update(characterId, { folderPath: newFolderPath });
              await renderCharacterList();
            }
          });
          
          // create a new thread if they click a character
          characterEl.addEventListener("click", async function() {
            let loadingModal = createLoadingModal("Loading...");
            let characterId = parseInt(characterEl.dataset.characterId);
            await createNewThreadWithCharacterId(characterId);
            loadingModal.delete();
          });
        });
      }

      $.newCharacterButton.addEventListener("click", async function() {
        const result = await characterDetailsPrompt();
        if(!result) return;
        await addCharacter(result); // no chat is opened for a new character, it just appears in the list
        await renderCharacterList();
      });

      $.newPersonaButton.addEventListener("click", async function() {
        const result = await characterDetailsPrompt({roles:"persona"});
        if(!result) return;
        await addCharacter(result); // no chat is opened for a new persona
        await renderCharacterList();
      });

      export async function editCharacterById(characterId) {
        const character = await db.characters.get(characterId);
        const result = await characterDetailsPrompt(character);
        if(!result) return;

        await db.characters.update(characterId, result);

        if(result.customCode?.trim() && result.customCode !== character.customCode) {
          // get all threads with this character and delete custom code iframes for them if they exist
          const threads = await db.threads.where("characterId").equals(characterId).toArray();
          for(let thread of threads) {
            if(customCodeIframes[thread.id]) {
              delete customCodeIframes[thread.id];
            }
          }
          // create new iframe for currently-active thread, if there is one
          let threadId = activeThreadId;
          if(threadId !== null) {
            await createNewCustomCodeIframeForThread(threadId);
          }
        }

        // Note: we don't need to recompute memory embeddings if they change textEmbeddingModelName because textEmbeddingModelName is now thread-specific (inherited from character at time of creation)

        await renderCharacterList();
        await renderThreadList();
      }

      // NOTE: spaces aren't actually allowed by OpenAI - I replace them with underscores in prepareMessagesForBot
      // If you change this, update stuff in prepareMessagesForBot too
      export const characterNameValidationPattern = "^[A-Za-z0-9_\\- ]{1,64}$"; // needed due to OpenAI API limitations

      export async function characterDetailsPrompt(defaultValues={}, opts={}) {
        defaultValues = structuredClone(defaultValues);

        let existingCharacter;
        if(opts.editingExistingCharacter) {
          existingCharacter = await db.characters.get({uuid:defaultValues.uuid});
        }
        
        let initialMessagesText;
        if(defaultValues.initialMessages) initialMessagesText = generateTextFormatFromMessages(defaultValues.initialMessages);
        else initialMessagesText = "";

        let loreBookUrlsText;
        if(defaultValues.loreBookUrls) loreBookUrlsText = defaultValues.loreBookUrls.join("\n");
        else loreBookUrlsText = "";

        const result = await prompt2({
          header: { html: opts.editingExistingCharacter ? `<div style="border-radius:3px;font-size: 0.8rem;padding: 0.5rem;border: 1px solid var(--border-color);">You're currently <b>editing</b> an existing character named '${existingCharacter.name}'.</div>` : "", type:"none" },
          name: { label: "🪪 Character name:", type:"textLine", placeholder: "Sammy", defaultValue: defaultValues.name || "", validationPattern:characterNameValidationPattern },
          roleInstruction: { label: "🎭 Instruction/role/personality (<a href='https://github.com/josephrocca/OpenCharacters/blob/main/docs/instruction-and-reminder.md' target='_blank'>advanced</a>)", infoTooltip:"This message defines the personality or 'role' that the AI will take during the chat. Every request to the API will include this as the first message. If you later decide to edit this, all existing and new threads will be immediately updated. This message does not get summarized by the summarization algorithm - it will always be present as the first message.", type:"text", height:"fit-content", placeholder: "You are Sammy, an opinionated, friendly assistant. You have opinions.", defaultValue: defaultValues.roleInstruction || "" },
          reminderMessage: { label: "💭 Reminder message - an invisible system message that is placed before every AI response (<a href='https://github.com/josephrocca/OpenCharacters/blob/main/docs/instruction-and-reminder.md' target='_blank'>advanced</a>)", infoTooltip:"This message is inserted as a reminder at the end of the chat right before each AI response. This will always be the last/most-recent message that the AI sees when writing its response. If you later decide to edit this, all existing and new threads will be immediately updated. This message is not seen/summarized by the summarization algorithm - it will always be present as the final message.", height:"fit-content", minHeight:"3rem", type:"text", placeholder: "Stay in character! Sammy will now respond without breaking character.", defaultValue: defaultValues.reminderMessage || "" },
          initialMessagesText: { label: `💬 Initial chat messages (optional). Useful for extra alignment to character. Follow the format explained <a href="https://github.com/josephrocca/OpenCharacters/blob/main/docs/initial-messages.md" target='blank'>here</a>.`, infoTooltip:"During the initialization of every new thread with this character, these messages will be created and placed at the start of the thread. Note that the summarization algorithm will eventually summarize these messages - so they won't stay around forever (unlike the instruction and reminder messages, which *do* stay around forever). Also note that if you edit the initial messages, only *new* threads will have the updated initial messages. In other words, once a chat thread has been created, the initial messages that are added to a thread during init 'belong' to that thread, not to the character.", type:"text", height:"fit-content", placeholder: "[USER]: Hey Sammy, do you have opinions?\n[SYSTEM]: The next message will include an emoji.\n[AI]: Yes! I have lots of opinions. 🤔\n[SYSTEM; hiddenFrom=ai]: The AI can't see this message. Useful for user instructions.", defaultValue: initialMessagesText ?? "" },
          roles: { label: "🎭 Role of this character:", infoTooltip:"Characters are played by the AI. Personas are played by you. 'Both' can be used either way.", type:"select", options:[{value:"character", content:"character (played by the AI)"}, {value:"persona", content:"persona (played by you)"}, {value:"both", content:"both"}], defaultValue: ["character","persona","both"].includes(defaultValues.roles) ? defaultValues.roles : "character" },
          avatarUrl: { label: "👤 Avatar URL (png/jpg/etc):", type:"textLine", placeholder: "(optional)", defaultValue: defaultValues.avatar?.url || "" },
          autoGenerateMemories: { label: "💽 Auto-generated character memories:", infoTooltip:"You can use /mem and /lore commands to manually add memories and lore. If you enable this feature, memories will be created by the character during each summarization step. This increases the cost a bit (maybe +20%) and makes responses a bit slower, but gives the character the ability to 'save' memories, and 'recall' them when they're relevant. Currently this only works within individual threads - i.e. characters can't recall details from *other* threads. You can manually copy memories and lore over into a new thread if needed.", type:"select", options:[{value:"none", content:"disabled"}, {value:"v1", content:"enabled"}], defaultValue: defaultValues.autoGenerateMemories ?? "v1" },
          // initialThreadMemories: { hidden:true, show:d=>d.autoGenerateMemories!=="none", label: "Initial thread-specific memories. The character will create memories based on the chat, but you can add some starter memories/lore here.", infoTooltip:"Manually-written memories can be used as 'dynamic' instruction/role/reminders that engage when relevant. This saves you from having to pack too much text into your instruction/reminder, which will 'eat up' your context, which means the AI will be able to see fewer recent messages, and summarization will have to be done more often.", type:"text", defaultValue: defaultValues.textEmbeddingModelName ?? "" },
          loreBookUrlsText: { height:"fit-content", cssText:"white-space:pre; font-family:monospace;", label: "📖 Lorebook URLs - one per line. Use <a href='https://rentry.org' target='_blank'>rentry.org</a> or similar. Should be a url to the 'raw' text file, where your lore entries are separated by blank lines. For changes to propagate to <b>existing</b> threads, you need to use the <b>/lore</b> command and click the reload button. Visit <a href='https://github.com/josephrocca/OpenCharacters/blob/main/docs/memories-and-lore.md' target='_blank'>this page</a> to learn more.", type:"text", height:"fit-content", defaultValue: loreBookUrlsText },
          customCode: { height:"fit-content", cssText:"white-space:pre; font-family:monospace;", label: "🧑‍💻 Custom JavaScript code. This allows you to e.g. give your bot access to the internet. Visit <a href='https://github.com/josephrocca/OpenCharacters/blob/main/docs/custom-code.md' target='_blank'>this page</a> to learn more.", type:"text", height:"fit-content", defaultValue: defaultValues.customCode ?? "" },
        }, {multiColumn:true, submitButtonText: opts.submitButtonText || "save character"});
        
        if(!result) return;
        
        result.name = result.name.trim();

        if(result.name === "") result.name = "_";
        result.name = result.name.replaceAll("#", ""); // just to be sure - a hash is used for `/ai @charName#123 <instruction>` so it's important that it's not in the name

        if(result.customCode.trim() === "") result.customCode = ""; // if the custom code box just contained whitespace, remove it
        
        

        // process prompt results back into well-formed character object:

        if(result.initialMessagesText?.trim()) {
          result.initialMessages = parseMessagesFromTextFormat(result.initialMessagesText);
          if(result.initialMessages === null) { // invalid, so just throw it all into a single message (mainly so they don't lose their work)
            result.initialMessages = [{content:result.initialMessagesText, author:"ai", hiddenFrom:[]}];
          }
        } else {
          result.initialMessages = [];
        }
        delete result.initialMessagesText;

        if(result.loreBookUrlsText?.trim()) {
          result.loreBookUrls = result.loreBookUrlsText.trim().split("\n").map(url => url.trim()).filter(url => url);
          for(let i = 0; i < result.loreBookUrls.length; i++) {
            let url = new URL(result.loreBookUrls[i]);
            if(url.hostname === "rentry.org" || url.hostname === "rentry.co") {
              url.pathname = url.pathname.replace(/\/$/, "");
              if(!url.pathname.endsWith("/raw")) {
                url.pathname += "/raw";
              }
              result.loreBookUrls[i] = url.toString();
            }
          }
        } else {
          result.loreBookUrls = [];
        }
        delete result.loreBookUrlsText;

        result.avatar = {
          url: result.avatarUrl,
        };
        delete result.avatarUrl;

        result.scene = { background: existingCharacter?.scene?.background ?? {} };
        
        // this is not editable in the UI, but it's needed for a valid character obj
        result.streamingResponse = true;

        if(!["character", "persona", "both"].includes(result.roles)) result.roles = "character"; // "neither" is not allowed
        result.folderPath = defaultValues.folderPath ?? "";
        result.customData = defaultValues.customData ?? "";

        if(existingCharacter) {
          result.uuid = existingCharacter.uuid;
        } else {
          result.uuid = defaultValues.uuid ?? null;
        }

        // If it contains [AI], [SYSTEM], or [USER], but doesn't *start* with one of those, warn them that it's being treated as one big system message
        if(/(^|\s)\[(AI|SYSTEM|USER)\]:/.test(result.reminderMessage) && !/^\[(AI|SYSTEM|USER)\]:/.test(result.reminderMessage.trim())) {
          alert("It looks like you're using the advanced [AI]/[USER]/[SYSTEM] reminder message format, but your reminder message doesn't start with either [AI]: or [USER]: or [SYSTEM]:. If you want to use the advanced format, make sure your reminder message starts with [AI]: or [USER]: or [SYSTEM]:, otherwise your whole reminder message will be assumed to be one big 'SYSTEM' message (i.e. it assumes you're not using the advanced format).");
        }

        return result;
      }
