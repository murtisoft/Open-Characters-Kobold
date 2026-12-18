// Exporting data, importing data (Dexie file, character files, TavernAI threads), and #hash commands.
import { characterDetailsPrompt, renderCharacterList } from './characters.js';
import { downloadTextOrBlob, jsonToBlob } from './data.js';
import { createMemoryIdToIndexMapForIncorrectlyIndexedOrUnindexedMemories, db, upgradeCharacterFromOldVersion, upgradeLoreFromOldVersion, upgradeMemoryFromOldVersion, upgradeMessageFromOldVersion, upgradeThreadFromOldVersion } from './db.js';
import { createLoadingModal, prompt2 } from './dialogs.js';
import { $, delay } from './dom.js';
import { updateModelList } from './llm.js';
import { addCharacter, addThread, createMessageObj, defaultThreadName, getCharacterHash, deletedCharacterUuid } from './store.js';
import { sha256Text } from './text.js';
import { JSON5 } from './app.js';
import { addMessageToDb, createNewThreadWithCharacterId, renderThreadList, showThread } from './threads.js';

      // export data if they click export button
      $.exportDataButton.addEventListener("click", async function() {
        // choose export options
        let result = await prompt2({
          exportUserData: {label: "Export user settings? (API key, avatar, name)", type: "select", options:[{value: "yes", content: "Yes"}, {value: "no", content: "No"}]},
          exportType: {label: "Export type", type: "select", options:[{content: "All characters and chats", value:"allCharactersAndThreads"}, {content: "All characters, no chats", value:"allCharactersNoThreads"}, {content: "Specific characters", value:"specificCharacters"}, {content: "Specific chats", value:"specificThreads"}]},
          exportThreadIds: {show:(data) => data.exportType==="specificThreads", label: "Chat IDs to export (comma-separated numbers). Chat IDs are shown in bottom-right of each chat card in the side bar. The characters associated with these chats will be exported too.", type: "textLine", defaultValue: "", placeholder:"23,45,67"},
          exportCharacterIds: {show:(data) => data.exportType==="specificCharacters", label: "Character IDs to export (comma-separated numbers). Character IDs are shown next to the character name.", type: "textLine", defaultValue: "", placeholder:"3,12,7,14"},
          includeThreadsOfCharacters: {show:(data) => data.exportType==="specificCharacters", label: "Include all chats with these characters?", type: "select", options:[{value: "yes", content: "Yes"}, {value: "no", content: "No"}], defaultValue: "no"},
        });
        if(!result) return;

        let loadingModal = createLoadingModal(`Please wait...<br><span style="font-size:80%; opacity:0.6;">This could take a while if you have a lot of data.</span>`);

        const blob = await db.export({prettyJson:true, numRowsPerChunk:100});
        const json = await new Response(blob).json(); // use Response hack instead of JSON.parse(await blob.text()) to avoid maximum string length errors

        let keepThreadCheck;
        let keepCharacterCheck;
        let keepLoreBookCheck;
        let keepLoreBookUrlCheck;
        if(result.exportType === "allCharactersAndThreads") {
          keepThreadCheck = (id) => true;
          keepLoreBookCheck = (id) => true;
          keepLoreBookUrlCheck = (url) => true;
          keepCharacterCheck = (id) => true;
        } else if (result.exportType === "allCharactersNoThreads") {
          keepThreadCheck = (id) => false;
          keepLoreBookCheck = (id) => false;
          keepLoreBookUrlCheck = (url) => false;
          keepCharacterCheck = (id) => true;
        } else if (result.exportType === "specificCharacters") {
          if(!result.exportCharacterIds.trim()) return alert("You must specify at least one character ID to export.")
          
          const keepCharacterIds = result.exportCharacterIds.split(",").map(s => parseInt(s)).filter(id => !isNaN(id));
          keepCharacterCheck = (id) => keepCharacterIds.includes(id);

          if(result.includeThreadsOfCharacters === "yes") {
            const keepCharacters = await db.characters.where("id").anyOf(keepCharacterIds).toArray();
            const keepThreads = await db.threads.where("characterId").anyOf(keepCharacterIds).toArray();
            const keepThreadIds = keepThreads.map(t => t.id);
            const keepLoreBookIds = keepThreads.map(t => t.loreBookId);
            const keepLoreBookUrls = keepCharacters.map(c => c.loreBookUrls).flat();
            keepThreadCheck = (id) => keepThreadIds.includes(id);
            keepLoreBookCheck = (id) => keepLoreBookIds.includes(id);
            keepLoreBookUrlCheck = (url) => keepLoreBookUrls.includes(url);
          } else {
            keepThreadCheck = (id) => false;
            keepLoreBookCheck = (id) => false;
            keepLoreBookUrlCheck = (url) => false;
          }
        } else if (result.exportType === "specificThreads") {
          if(!result.exportThreadIds.trim()) return alert("You must specify at least one thread ID to export.")
          const keepThreadIds = result.exportThreadIds.split(",").map(s => parseInt(s)).filter(id => !isNaN(id));
          const keepThreads = await db.threads.where("id").anyOf(keepThreadIds).toArray();
          const keepCharacterIds = [...new Set(keepThreads.map(t => t.characterId))];
          const keepCharacters = await db.characters.where("id").anyOf(keepCharacterIds).toArray();
          const keepLoreBookUrls = keepCharacters.map(c => c.loreBookUrls).flat();
          const keepLoreBookIds = keepThreads.map(t => t.loreBookId);
          keepThreadCheck = (id) => keepThreadIds.includes(id);
          keepLoreBookCheck = (id) => keepLoreBookIds.includes(id);
          keepLoreBookUrlCheck = (url) => keepLoreBookUrls.includes(url);
          keepCharacterCheck = (id) => keepCharacterIds.includes(id);
        }

        
        if(result.exportUserData === "no") {
          json.data.data.find(d => d.tableName === "misc").rows = [];
        }
        // remove datesApplicationWasUsedInThisBrowser because it's browser-specific 
        json.data.data.find(d => d.tableName === "misc").rows = json.data.data.find(d => d.tableName === "misc").rows.filter(r => r.key !== "datesApplicationWasUsedInThisBrowser");

        let threads = json.data.data.find(d => d.tableName === "threads");
        threads.rows = threads.rows.filter(t => keepThreadCheck(t.id));

        let characters = json.data.data.find(d => d.tableName === "characters");
        characters.rows = characters.rows.filter(c => keepCharacterCheck(c.id));

        let messages = json.data.data.find(d => d.tableName === "messages");
        messages.rows = messages.rows.filter(m => keepThreadCheck(m.threadId));

        let summaries = json.data.data.find(d => d.tableName === "summaries");
        if(summaries) {
          let summaryHashesToKeep = new Set(threads.rows.map(t => t.currentSummaryHashChain ?? []).flat());
          // Note: s.threadId only exists for 'legacy' reasons (we don't rely on it because a summary can be used by multiple threads), but it's useful here because currentSummaryHashChain is a new property and may not exist for old threads, so we can use the threadId as a backup check
          summaries.rows = summaries.rows.filter(s => summaryHashesToKeep.has(s.hash) || keepThreadCheck(s.threadId));
        }

        let memories = json.data.data.find(d => d.tableName === "memories");
        if(memories) {
          memories.rows = memories.rows.filter(m => keepThreadCheck(m.threadId));
        }

        let lore = json.data.data.find(d => d.tableName === "lore");
        if(lore) {
          lore.rows = lore.rows.filter(l => keepLoreBookCheck(l.bookId) || keepLoreBookUrlCheck(l.bookUrl));
        }

        let textEmbeddingCache = json.data.data.find(d => d.tableName === "textEmbeddingCache");
        if(textEmbeddingCache) {
          let memoryAndLoreTextHashes = new Set(await Promise.all([...lore.rows, ...memories.rows].map(entry => sha256Text(entry.text))));
          textEmbeddingCache.rows = textEmbeddingCache.rows.filter(c => memoryAndLoreTextHashes.has(c.textHash));
        }

        if(result.exportUserData === "no") {
          json.data.data.find(d => d.tableName === "usageStats").rows = [];
        } else {
          let usageStats = json.data.data.find(d => d.tableName === "usageStats");
          usageStats.rows = usageStats.rows.filter(entry => keepThreadCheck(entry.threadId) && keepCharacterCheck(entry.characterId));
        }

        let yyyymmdd = new Date().toISOString().split("T")[0];
        downloadTextOrBlob(JSON.stringify(json), `opencharacters-export-${yyyymmdd}.json`);

        loadingModal.delete();
      });

      // import data if they click import button
      $.importDataFileInput.addEventListener("change", async function() {

        let options = await prompt2({
          keepExistingData: {label: "Keep existing data?", type: "select", options:[{value:"yes", content:"Yes, keep."}, {value:"no", content:"No, DELETE existing data."}], defaultValue: "yes"},
        }, {submitButtonText:"import data"});

        if(!options) {
          $.importDataFileInput.value = "";
          return;
        }

        // warn about overwrite:
        if(options.keepExistingData === "no" && !confirm("Are you sure you want to DELETE all of your existing data? You should create an export of your data first! This cannot be undone.")) {
          $.importDataFileInput.value = "";
          return;
        }

        let file = $.importDataFileInput.files[0];

        $.importDataFileInput.value = "";

        let loadingModal = createLoadingModal(`Importing data...<br><span style="font-size:80%; opacity:0.6;">This could take a while if the file is large.</span>`);
        await delay(50); // give the loading modal a chance to render

        let success = false;
        try {
          if(await tryImportingDexieFile(file, options).catch(e => "fail") === "finished") {
            success = true;
          } else if(await tryImportingTavernAIThreadFile(file, options).catch(e => "fail") === "finished") {
            success = true;
          } else if(await tryImportingExternalCharacterFileFormat(file, options).catch(e => "fail") === "finished") {
            success = true;
          }
        } catch(e) {}

        loadingModal.delete();

        if(!success) {
          alert("The file that you're importing doesn't seem to be a valid format, or something went wrong during import. If you think your file is valid, please report this as a bug on Github or Discord.");
        }

        await updateModelList();

      });

      async function tryImportingDexieFile(file, options) {
        // backup existing data just in cast this wrecks the db for some reason (used in catch block below):
        const originalDbJsonBlob = await db.export({prettyJson:true, numRowsPerChunk:100});

        let singleThreadImportId = null;

        try {

          try {
            let json = JSON.parse(await new Blob([file]).text());
            if(!json.formatName && json.type === "application/json" && json.uri?.startsWith("file:///")) {
              alert("The file you provided is invalid. It's likely you tried to upload it to Discord, or something like that, and instead of actually uploading the file itself, Discord uploaded a *reference* to the file. I'm not sure why Discord does this, but you might want to try a different method of transferring the file. To check if your file is valid, you can open it up with a text editor and check that it starts with: {\"formatName\":\"dexie\", ...");
              return "finished";
            }
          } catch(e) {
            return "fail";
          }

          if(options.keepExistingData === "no") {
            await db.delete();
            await db.open();
            // db = await Dexie.import(file); // this wasn't doing a version upgrade, and I'm not sure how to trigger it, so I'm just using the code below which was written for partial imports (but also works for full imports), and does the version upgrade manually
          }

          let json = await new Response(new Blob([file])).json(); // a hack to go straight from blob to json to avoid maximum string length errors
          // let json = JSON.parse(await new Blob([file]).text());

          if(!json.data || !json.data.data) return "fail";

          // TODO: I should probably convert IDs to UUIDs so I don't need to do this sort of thing, but this is fine for now. Note: If you do this, you need to update the export modal because it currently uses comma-separated IDs
          
          // we need to re-number all ids in the imported data to be higher than the current max ids.

          // get current maximum id for each table
          let maxThreadId = (await db.threads.orderBy("id").last())?.id ?? -1;
          let maxMessageId = (await db.messages.orderBy("id").last())?.id ?? -1;
          let maxCharacterId = (await db.characters.orderBy("id").last())?.id ?? -1;
          let maxMemoryId = (await db.memories.orderBy("id").last())?.id ?? -1;
          let maxLoreId = (await db.lore.orderBy("id").last())?.id ?? -1;
          let maxLoreBookId = (await db.lore.orderBy("bookId").last())?.bookId ?? -1;
          // note: summaries don't have an id (we index by hash), so we don't need to re-number their ids (but note that we do need to renumber their thread ids to match the new thread ids)

          let importedCharacters = json.data.data.find(d => d.tableName === "characters").rows;
          let importedThreads = json.data.data.find(d => d.tableName === "threads").rows;
          let importedMessages = json.data.data.find(d => d.tableName === "messages").rows;
          let importedSummaries = json.data.data.find(d => d.tableName === "summaries")?.rows;
          let importedUsageStats = json.data.data.find(d => d.tableName === "usageStats")?.rows;
          let importedMemories = json.data.data.find(d => d.tableName === "memories")?.rows;
          let importedLore = json.data.data.find(d => d.tableName === "lore")?.rows;
          let importedTextCompressionCacheEntries = json.data.data.find(d => d.tableName === "textCompressionCache")?.rows;
          
          const existingCharacters = await db.characters.toArray();

          // hash existing characters, and new characters, so we can map ids of new characters to ones that may already exist
          let existingCharacterHashToId = {};
          let newCharacterIdToHash = {};
          for(let character of existingCharacters) {
            let hash = await getCharacterHash(character);
            existingCharacterHashToId[hash] = character.id;
          }
          for(let character of importedCharacters) {
            let hash = await getCharacterHash(character);
            newCharacterIdToHash[character.id] = hash;
          }

          // old id -> new id maps
          let characterIdMap = {};
          let threadIdMap = {};
          let messageIdMap = {};
          let summaryIdMap = {};
          let memoryIdMap = {};
          let loreIdMap = {};
          let loreBookIdMap = {};

          let charactersThatWeAlreadyHave = [];

          // re-number character ids
          for(let character of importedCharacters) {
            let existingCharacterId = existingCharacterHashToId[newCharacterIdToHash[character.id]];
            if(existingCharacterId !== undefined) {
              characterIdMap[character.id] = existingCharacterId;
              charactersThatWeAlreadyHave.push(character);
              continue;
            }
            // no existing character with this hash, so we need to create a new entry:
            maxCharacterId++;
            characterIdMap[character.id] = maxCharacterId;
            character.id = maxCharacterId;
          }

          // remove all the `charactersThatWeAlreadyHave` characters from the `importedCharacters`, since we don't need to import them:
          importedCharacters = importedCharacters.filter(c => !charactersThatWeAlreadyHave.includes(c));

          // re-number thread ids
          for(let thread of importedThreads) {
            maxThreadId++;
            threadIdMap[thread.id] = maxThreadId;
            thread.id = maxThreadId;
            // re-number character id of each thread
            thread.characterId = characterIdMap[thread.characterId];
          }

          if(importedLore) {
            // re-number lore ids
            for(let entry of importedLore) {
              maxLoreId++;
              loreIdMap[entry.id] = maxLoreId;
              entry.id = maxLoreId;
            }
            for(let message of importedMessages) {
              message.loreIdsUsed = message.loreIdsUsed.map(id => loreIdMap[id]);
            }

            // re-number lore bookIds
            for(let thread of importedThreads) {
              if(loreBookIdMap[thread.loreBookId] === undefined) {
                maxLoreBookId++;
                loreBookIdMap[thread.loreBookId] = maxLoreBookId;
              }
              thread.loreBookId = loreBookIdMap[thread.loreBookId];
            }
            for(let entry of importedLore) {
              if(typeof entry.bookId == "number") { // <-- bookId is null for bookUrl-based entries
                entry.bookId = loreBookIdMap[entry.bookId];
              }
            }
          }

          let importedThreadIdToCharacterId = {};
          for(let thread of importedThreads) {
            importedThreadIdToCharacterId[thread.id] = thread.characterId;
          }

          // re-number message ids
          for(let message of importedMessages) {
            maxMessageId++;
            messageIdMap[message.id] = maxMessageId;
            message.id = maxMessageId;
            // re-number thread id of each message
            message.threadId = threadIdMap[message.threadId];
            // re-number author/character id of each message
            if(message.characterId >= 0) { // remember, user messages have characterId = -1, and system messages have characterId = -2
              message.characterId = characterIdMap[message.characterId];
              if(message.characterId === undefined) { // this is possible due to an old bug in safelyDeleteCharacterById where I wasn't updating the characterId of messages in threads where the deleted character was included in a thread via `/ai @CharName#123` rather than actually being the main character of the thread.
                message.characterId = importedThreadIdToCharacterId[message.threadId]; // just set the ID to the characterId of the thread's main character
              }
            }
          }

          // re-number memory ids
          if(importedMemories) {
            for(let memory of importedMemories) {
              maxMemoryId++;
              memoryIdMap[memory.id] = maxMemoryId;
              memory.id = maxMemoryId;
            }
          }

          // re-number message.memoryIdBatchesUsed
          for(let message of importedMessages) {
            if(message.memoryIdBatchesUsed) { // <-- old exports won't have this
              message.memoryIdBatchesUsed = message.memoryIdBatchesUsed.map(b => b.map(id => memoryIdMap[id]));
            }
          }
          // (note: we don't need to do the same as above for summaryHashUsed since it obviously uses a hash instead of an id)

          // re-number message.messageIdsUsed
          for(let message of importedMessages) {
            if(message.messageIdsUsed) { // <-- old exports won't have this
              message.messageIdsUsed = message.messageIdsUsed.map(id => id === -1 ? -1 : messageIdMap[id]);
            }
          }

          if(importedSummaries) {
            // delete summaries that don't have messageIds (from an old version of the app)
            importedSummaries = importedSummaries.filter(s => s.messageIds !== undefined);

            // convert old summary thread/message ids to new ones
            for(let summary of importedSummaries) {
              summary.threadId = threadIdMap[summary.threadId];
              summary.messageIds = summary.messageIds.map(id => messageIdMap[id]);
            }

            // get existing summary hashes from db
            let existingSummaryHashes = new Set((await db.summaries.toArray()).map(s => s.hash));
            // remove summaries we already have
            importedSummaries = importedSummaries.filter(s => !existingSummaryHashes.has(s.hash));
          }

          if(importedUsageStats) {
            // convert old usageStats thread and character ids to new ones
            for(let entry of importedUsageStats) {
              entry.threadId = threadIdMap[entry.threadId];
              entry.characterId = characterIdMap[entry.characterId];
            }
          }

          if(importedMemories) {
            for(let memory of importedMemories) {
              memory.threadId = threadIdMap[memory.threadId];
              memory.characterId = characterIdMap[memory.characterId];
            }
          }

          if(importedTextCompressionCacheEntries) {
            
            let existingEntries = await db.textCompressionCache.toArray();
            let alreadyGotEntryKeys = new Set(existingEntries.map(entry => entry.uncompressedTextHash + "-<<-|->>-" + entry.modelName + "-<<-|->>-" + entry.tokenLimit));

            for(let entry of importedTextCompressionCacheEntries) {
              entry.threadId = threadIdMap[entry.threadId];
              let uniqueKey = entry.uncompressedTextHash + "-<<-|->>-" + entry.modelName + "-<<-|->>-" + entry.tokenLimit;
              if(alreadyGotEntryKeys.has(uniqueKey)) {
                entry.__shouldRemove = true;
              } else {
                alreadyGotEntryKeys.add(uniqueKey);
              }
            }
            importedTextCompressionCacheEntries = importedTextCompressionCacheEntries.filter(entry => !entry.__shouldRemove);
          }

          // if there's just one thread, then we assume it was from a single-thread export
          // and in that case we probably don't want isFav to persist, and we also probably
          // want that thread to be at the top - i.e. lastMessageTime = now
          if(importedThreads.length === 1) {
            importedThreads[0].isFav = false;
            importedThreads[0].lastViewTime = Date.now();
            importedThreads[0].lastMessageTime = Date.now();
            singleThreadImportId = importedThreads[0].id;
          }


          // UPGRADES:
          // TODO: shouldn't dexie's .upgrade function handle this? doesn't seem to be doing it. check again - I could be wrong.
          for(let character of importedCharacters) {
            upgradeCharacterFromOldVersion(character);
          }
          let allCharacters = [...existingCharacters, ...importedCharacters];
          for(let thread of importedThreads) {
            await upgradeThreadFromOldVersion(thread, {characters:allCharacters});
          }
          for(let message of importedMessages) {
            upgradeMessageFromOldVersion(message);
          }
          if(importedUsageStats) {
            importedUsageStats = importedUsageStats.filter(entry => entry.threadId !== undefined);
          }
          if(importedSummaries) {
            importedSummaries = importedSummaries.filter(entry => entry.messageIds !== undefined);
          }
          let loreEntriesToAddAfterImport = [];
          if(importedMemories) {
            let userWrittenMemories = importedMemories.filter(m => m.type === "user-written");
            if(userWrittenMemories.length > 0) {
              for(let m of userWrittenMemories) {
                if(importedLore) {
                  maxLoreId++;
                  importedLore.push({ id:maxLoreId, bookId:m.threadId, text:m.text, embedding:m.embedding, triggers:[] });
                } else {
                  loreEntriesToAddAfterImport.push({ bookId:m.threadId, text:m.text, embedding:m.embedding, triggers:[] });
                }
              }
              importedMemories = importedMemories.filter(m => m.type !== "user-written");
            }

            let memoryIdToIndexMap = createMemoryIdToIndexMapForIncorrectlyIndexedOrUnindexedMemories(importedMemories);
            for(let memory of importedMemories) {
              let opts = {};
              if(memoryIdToIndexMap[memory.id] !== undefined) opts.index = memoryIdToIndexMap[memory.id];
              upgradeMemoryFromOldVersion(memory, opts);
            }
          }
          if(importedLore) {
            for(let entry of importedLore) {
              upgradeLoreFromOldVersion(entry);
            }
          }
          for(let entry of loreEntriesToAddAfterImport) {
            upgradeLoreFromOldVersion(entry);
          }

          if(json.data.data.find(d => d.tableName === "textEmbeddingCache")) {
            let existingEntries = await db.textEmbeddingCache.toArray();
            let entries = json.data.data.find(d => d.tableName === "textEmbeddingCache").rows;
            for(let e of entries) {
              delete e.id;
            }
            // remove duplicate embeddings (duplicates were possible in older versions of the app, but are now disallowed)
            let seen = new Set(existingEntries.map(entry => entry.textHash + "-<<-|->>-" + entry.modelName));
            entries = entries.filter(entry => {
              let key = entry.textHash + "-<<-|->>-" + entry.modelName;
              if(seen.has(key)) return false;
              seen.add(key);
              return true;
            });
            json.data.data.find(d => d.tableName === "textEmbeddingCache").rows = entries;
          }
          

          json.data.data.find(d => d.tableName === "characters").rows = importedCharacters;
          json.data.data.find(d => d.tableName === "threads").rows = importedThreads;
          json.data.data.find(d => d.tableName === "messages").rows = importedMessages;
          if(importedSummaries) {
            json.data.data.find(d => d.tableName === "summaries").rows = importedSummaries;
          }
          if(importedUsageStats) {
            json.data.data.find(d => d.tableName === "usageStats").rows = importedUsageStats;
          }
          if(importedMemories) {
            json.data.data.find(d => d.tableName === "memories").rows = importedMemories;
          }
          if(importedLore) {
            json.data.data.find(d => d.tableName === "lore").rows = importedLore;
          }
          if(importedTextCompressionCacheEntries) {
            json.data.data.find(d => d.tableName === "textCompressionCache").rows = importedTextCompressionCacheEntries;
          }

          // delete old apiUsage table/data
          json.data.data = json.data.data.filter(d => d.tableName !== "apiUsage");
          json.data.tables = json.data.tables.filter(d => d.name !== "apiUsage");

          // check which misc keys user already has, and remove them from the misc table that we're importing:
          let existingMiscKeys = (await db.misc.toArray()).map(m => m.key);
          let miscData = json.data.data.find(d => d.tableName === "misc");
          miscData.rows = miscData.rows.filter(m => !existingMiscKeys.includes(m.key));

          // convert json back to blob and import
          // let blob = new Blob([JSON.stringify(json)], {type: "application/json"});
          let blob = jsonToBlob(json);
          
          await db.import(blob, {acceptVersionDiff:true, acceptMissingTables:true});

          if(loreEntriesToAddAfterImport.length > 0) {
            await db.lore.bulkAdd(loreEntriesToAddAfterImport); // we add these after import because there was no 'lore' table in the original JSON
          }

          // instead of importing the whole textEmbeddingCache, we just import the ones that are currently attached to memories/lore, which helpfully cleans out any unused entries in the cache
          {
            let importedMemoriesAndLore = [...(importedLore || []), ...(importedMemories || [])];
            let importedMemoryAndLoreTextHashes = await Promise.all(importedMemoriesAndLore.map(entry => sha256Text(entry.text)));
            let textEmbeddingsToAddToCache = [];
            for(let i = 0; i < importedMemoriesAndLore.length; i++) {
              for(let modelName of Object.keys(importedMemoriesAndLore[i].embeddings)) {
                textEmbeddingsToAddToCache.push({
                  text: importedMemoriesAndLore[i].text,
                  textHash: importedMemoryAndLoreTextHashes[i],
                  modelName: modelName,
                  embedding: importedMemoriesAndLore[i].embeddings[modelName],
                });
              }
            }
            let alreadyGotEmbeddings = await db.textEmbeddingCache.toArray();
            let alreadyGotTextHashModelNamePairs = new Set(alreadyGotEmbeddings.map(e => `${e.textHash}-<<-|->>-${e.modelName}`));
            
            textEmbeddingsToAddToCache = textEmbeddingsToAddToCache.filter(e => {
              let keep = !alreadyGotTextHashModelNamePairs.has(`${e.textHash}-<<-|->>-${e.modelName}`);
              alreadyGotTextHashModelNamePairs.add(`${e.textHash}-<<-|->>-${e.modelName}`);
              return keep;
            });
            await db.textEmbeddingCache.bulkAdd(textEmbeddingsToAddToCache).catch(e => {
              console.error("Something went wrong while adding text embeddings to cache. Not a critical error, but does indicate a bug in above code:", e);
            });
          }


          // TODO: should probably update the lastMessageTime of each charactersThatWeAlreadyHave to be the time of their last message, since this could be wrong now 

        } catch(e) {
          console.error(e);
          let yyyymmdd = new Date().toISOString().split("T")[0];
          downloadTextOrBlob(originalDbJsonBlob, `opencharacters-export-${yyyymmdd}.json`);
          await delay(1000);
          alert(`There was an error importing your data. Your data has been downloaded as a backup. Please share this error message on Github:\n\n${e.message}\n\n${e.stack}`);
          return "fail";
        }
        
        await renderCharacterList(); // <-- in case they're currently on the character screen
        await renderThreadList();
        if(singleThreadImportId !== null) {
          await showThread(singleThreadImportId);
        }
        return "finished";
      }

      async function tryImportingExternalCharacterFileFormat(file, options) {
        let text;
        let json;
        try {
          text = await new Blob([file]).text();
          json = JSON.parse(text);
        } catch(e) {}

        if(!json && file.name.endsWith(".json")) return "fail";

        // wasn't a json file - try parsing as webp/png
        if(!json) {
          try {
            let loadingModal = createLoadingModal("Loading parser...");
            let ExifReader = await import('https://cdn.jsdelivr.net/npm/exifreader@4.12.0/+esm');
            loadingModal.delete();

            let tags = await ExifReader.load(file);
            if(tags.chara) {
              json = JSON5.parse(atob(tags.chara.value));
            } else if(tags.UserComment) {
              json = JSON5.parse(tags.UserComment.value[0]);
            }
            // the image file itself is the avatar image, so:
            if(!json.avatar || json.avatar === "none") {
              // convert `file` to a data URL:
              let reader = new FileReader();
              let dataUrl = await new Promise((resolve, reject) => {
                reader.onload = () => resolve(reader.result);
                reader.onerror = reject;
                reader.readAsDataURL(file);
              });
              json.avatar = dataUrl;
            }
          } catch(e) {
            return "fail";
          }
        }

        if(!json) return "fail";

        if(options.keepExistingData === "no") {
          if(!confirm("You're importing an external character format, but you've requested that all existing data be deleted. This is not currently supported when importing external formats. Existing data will NOT be deleted.")) {
            return "finished";
          }
        }

        let character = {avatar:{}};

        // tavern/pyg/text-gen:
        if(json.name || json.char_name) {
          let name = json.name ?? json.char_name;
          let personality = json.personality ?? json.char_persona ?? null;
          let description = json.description ?? null;
          let firstAIMessage = json.char_greeting ?? json.first_mes ?? null;
          let exampleDialogue = json.example_dialogue ?? json.mes_example ?? ""
          let scenario = json.scenario ?? json.world_scenario ?? "";
          let avatarUrl = json.avatar === undefined || json.avatar === "none" || json.avatar === "" ? "" : json.avatar;
        

          let exampleDialogueChunks = [];
          if(exampleDialogue) {
            if(exampleDialogue.includes("<START>")) {
              exampleDialogueChunks = exampleDialogue.split("<START>").map(c => c.trim()).filter(c => c);
            } else {
              exampleDialogueChunks = [exampleDialogue];
            }
          }

          let roleInstructionChunks = [];
          if(description) roleInstructionChunks.push(`# Description of {{char}}:\n${description}`);
          if(personality) roleInstructionChunks.push(`# {{char}}'s Personality:\n${personality}`);

          character.name = name;
          character.avatar.url = avatarUrl;
          character.roleInstruction = roleInstructionChunks.join("\n\n");
          character.initialMessages = [];
          if(exampleDialogueChunks.length > 0) character.initialMessages.push({author:"system", content:`### Example Dialogue:\n${exampleDialogueChunks.map(c => `---start example---\n${c}\n---end example---`).join("\n\n")}`, hiddenFrom:["user"]});
          if(scenario) character.initialMessages.push({author:"system", content:"Scenario: "+scenario});
          if(firstAIMessage) character.initialMessages.push({author:"ai", content:firstAIMessage});
        } else if(json.character?.name) {
          character.name = json.character.name;
          let roleInstructionChunks = [];
          if(json.character.title) roleInstructionChunks.push(`# Title:\n${json.character.title}`);
          if(json.character.description) roleInstructionChunks.push(`# Description of ${character.name}:\n${json.character.description}`);
          if(json.character.definition) roleInstructionChunks.push(`# Character Definition:\n${json.character.definition}`);
          character.roleInstruction = roleInstructionChunks.join("\n\n");
          character.initialMessages = [{author:"ai", content:json.character.greeting}];
          character.avatar.url = "https://characterai.io/i/400/static/avatars/"+json.character.avatar_file_name;
        } else {
          return "fail";
        }

        let result = await characterDetailsPrompt(character);
        if(result) {
          const character = await addCharacter(result);
          await createNewThreadWithCharacterId(character.id);
        }
        
        return "finished";
      }

      async function tryImportingTavernAIThreadFile(file, options) {
        let text = await new Blob([file]).text();
        // parse text as jsonl format (lines are json objects):
        let jsonl = text.trim().split("\n").map(line => JSON.parse(line));
        // check if it's jsonl format:
        if(!jsonl.every(obj => typeof obj === "object" && obj !== null)) {
          return "fail";
        }
        // check if it's TavernAI thread format (first line is header/meta):
        let seemsValid = jsonl[0].user_name!==undefined && jsonl[0].character_name!==undefined && jsonl[0].create_date!==undefined && jsonl.slice(1).every(m => m.name!==undefined && m.is_user!==undefined && m.mes!==undefined && m.send_date!==undefined);
        if(!seemsValid) {
          return "fail";
        }

        if(options.keepExistingData === "no") {
          if(!confirm("You're importing a TavernAI thread, but you've requested that all existing data be deleted. This is not supported when importing TavernAI threads. Existing data will NOT be deleted.")) {
            return "finished";
          }
        }

        // if so, ask user which character it corresponds to, and then add it as a thread
        const characters = (await db.characters.orderBy("lastMessageTime").reverse().toArray()).filter(c => c.uuid !== deletedCharacterUuid);
        let tavernOptions = await prompt2({
          characterId: {label: "You're importing a TavernAI thread. Choose the character for this thread. If you haven't created/imported it yet, you should click cancel and do that first.", type: "select", options:characters.map(c => ({content:`${c.name} #${c.id}`, value:c.id}))},
        }, {submitButtonText:"submit"});
        if(!tavernOptions) {
          return "finished";
        }
        tavernOptions.characterId = parseInt(tavernOptions.characterId);
        let character = await db.characters.get(tavernOptions.characterId);
        let thread = await addThread({name:defaultThreadName, characterId:character.id});
        for(let m of jsonl.slice(1)) {
          let characterId;
          if(m.is_user) characterId = -1;
          else characterId = character.id;
          let data = {threadId:thread.id, message:m.mes, characterId, creationTime:m.send_date};
          let messageObj = createMessageObj(data);
          await addMessageToDb(messageObj)
        }
        await renderThreadList();
        await showThread(thread.id);
        return "finished";
      }

      // parse url hash as json
      let ignoreHashChange = false;

      export async function checkForHashCommand() {
        const urlHash = window.location.hash.slice(1);
        const urlHashJson = urlHash ? JSON.parse(decodeURIComponent(urlHash)) : {};
        if(urlHashJson.addCharacter) {
          $.newThreadButton.click();
          let character = urlHashJson.addCharacter;
          
          // UPGRADES (should be the same as the dexie db.upgrade code):
          upgradeCharacterFromOldVersion(character);

          let uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
          if(character.uuid && !uuidRegex.test(character.uuid)) {
            alert("The character you're trying to load has an invalid UUID. It will be imported without a UUID. Please see correct UUID format here:\n\nhttps://en.wikipedia.org/wiki/Universally_unique_identifier");
            delete character.uuid;
          }

          let editingExistingCharacter = false;
          if(character.uuid && await db.characters.get({uuid:character.uuid})) {
            editingExistingCharacter = true;
          }

          let submitButtonText = "add character";
          if(editingExistingCharacter) {
            submitButtonText = "save edits";
          }

          delete character.folderPath;

          let result = await characterDetailsPrompt(character, {editingExistingCharacter, submitButtonText});
          if(result) {
            if(editingExistingCharacter) {
              await db.characters.where({uuid:character.uuid}).modify(result);
              const editedCharacter = await db.characters.get({uuid:character.uuid});
              await createNewThreadWithCharacterId(editedCharacter.id);
            } else {
              const newCharacter = await addCharacter(result);
              await createNewThreadWithCharacterId(newCharacter.id);
            }
          }
          ignoreHashChange = true;
          window.location.hash = "";
          ignoreHashChange = false;
          return "addCharacter";
        } else {
          return null;
        }
      }

      window.addEventListener('hashchange', (event) => {
        if(!ignoreHashChange) {
          checkForHashCommand();
        }
      });
