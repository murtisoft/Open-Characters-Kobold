// Database-level operations on characters, threads and messages (no UI).
import { applyObjectOverrides } from './data.js';
import { db, upgradeCharacterFromOldVersion } from './db.js';
import { createLoadingModal } from './dialogs.js';
import { sha256Text } from './text.js';
import { embedTexts, embeddingsAvailable } from './tokens.js';
import { embeddingModelName } from './settings.js';

export async function getThreadJSONById(threadId, opts={}) {
  const thread = await db.threads.get(threadId);
  let threadCharacterIds = (await db.messages.where("threadId").equals(threadId).toArray()).map(m => m.characterId);
  threadCharacterIds = [...new Set(threadCharacterIds)];
  let threadCharacters = await db.characters.where("id").anyOf(threadCharacterIds).toArray();
  let threadCharacterLoreBookUrls = [...new Set(threadCharacters.map(c => c.loreBookUrls).flat())];

  const blob = await db.export({prettyJson: true, numRowsPerChunk:100});
  const json = await new Response(blob).json(); // use Response hack instead of JSON.parse(await blob.text()) to avoid maximum string length errors

  // in case I add a new table and forget to update this function, tables must be explicitely allowed here:
  let tableNamesAllowList = ["characters", "threads", "messages", "summaries", "memories", "usageStats", "lore"];
  for(let table of json.data.data) {
    if(!tableNamesAllowList.includes(table.tableName)) {
      table.rows = [];
    }
  }

  // only keep the data for the current thread:
  let characters = json.data.data.find(d => d.tableName === "characters");
  characters.rows = characters.rows.filter(c => threadCharacterIds.includes(c.id));
  
  let threads = json.data.data.find(d => d.tableName === "threads");
  threads.rows = threads.rows.filter(t => t.id === threadId);
  if(threads.rows.length > 1) alert("Something went wrong. There should only be one thread in the export, but several were exported.");
  
  // privacy stuff:
  if(opts.excludeUserMessagesSentHistory) {
    threads.rows[0].userMessagesSentHistory = [];
  }
  threads.rows[0].unsentMessageText = "";
  
  let messages = json.data.data.find(d => d.tableName === "messages");
  messages.rows = messages.rows.filter(m => m.threadId === threadId);

  let summaries = json.data.data.find(d => d.tableName === "summaries");
  if(summaries) {
    let hashes = new Set(thread.currentSummaryHashChain || []);
    // note: summaries shouldn't really have a threadId because they have hash as a unique key, which means if someone duplicates a thread, there is a single summary, but it's used for multiple threads.
    // that's why we use hashes instead of threadId here. I've yet to adjust the db to remove threadId from summaries.
    summaries.rows = summaries.rows.filter(s => hashes.has(s.hash));
  }

  let memories = json.data.data.find(d => d.tableName === "memories");
  if(memories) {
    memories.rows = memories.rows.filter(s => s.threadId === threadId);
  }

  let lore = json.data.data.find(d => d.tableName === "lore");
  if(lore) {
    lore.rows = lore.rows.filter(l => l.bookId === thread.bookId || (l.bookUrl && threadCharacterLoreBookUrls.includes(l.bookUrl)));
  }

  let usageStats = json.data.data.find(d => d.tableName === "usageStats");
  if(usageStats) {
    usageStats.rows = usageStats.rows.filter(m => m.threadId === threadId);
  }

  return json;
}

export const narratorUuid = "4e415252-4154-4f52-8000-000000000001";
export const anonUuid = "416e6f6e-0000-4000-8000-000000000001";
export const deletedCharacterUuid = "44656c65-7465-4400-8000-000000000001"; // hidden stand-in for characters the user deleted (see DECISIONS.md)
export const isBuiltInCharacter = c => c?.uuid === narratorUuid || c?.uuid === anonUuid || c?.uuid === deletedCharacterUuid;

// Built-in Narrator (character and persona) and Anon (empty persona): editable, never deletable, recreated if missing.
// The hidden "Deleted character" is built in too, but never listed, picked or shown on thread cards.
export async function ensureBuiltInCharacters() {
  if(!(await db.characters.get({uuid:narratorUuid}))) {
    await addCharacter(upgradeCharacterFromOldVersion({
      name: "Narrator",
      roleInstruction: "You are the narrator. Describe scenes, events and other characters, and continue the story.",
      reminderMessage: "",
      initialMessages: [],
      avatar: {url:""},
      customCode: "",
      uuid: narratorUuid,
      roles: "both",
    }));
  }
  if(!(await db.characters.get({uuid:anonUuid}))) {
    await addCharacter(upgradeCharacterFromOldVersion({
      name: "Anon",
      roleInstruction: "",
      reminderMessage: "",
      initialMessages: [],
      avatar: {url:""},
      customCode: "",
      uuid: anonUuid,
      roles: "persona",
    }));
  }
  if(!(await db.characters.get({uuid:deletedCharacterUuid}))) {
    await addCharacter(upgradeCharacterFromOldVersion({
      name: "Deleted character",
      roleInstruction: "",
      reminderMessage: "",
      initialMessages: [],
      avatar: {url:""},
      customCode: "",
      uuid: deletedCharacterUuid,
      roles: "character",
    }));
  }
  // One-time: the old global user name/avatar (settings popup, /name, /avatar) now live in the Anon persona.
  if(!(await db.misc.get("userNameAvatarMovedToAnon"))) {
    let anon = await db.characters.get({uuid:anonUuid});
    let name = (await db.misc.get("userName"))?.value?.trim();
    let url = (await db.misc.get("userAvatarUrl"))?.value?.trim();
    let changes = {};
    if(name) changes.name = name;
    if(url) changes.avatar = {...anon.avatar, url};
    if(anon && Object.keys(changes).length > 0) await db.characters.update(anon.id, changes);
    await db.misc.put({key:"userNameAvatarMovedToAnon", value:true});
  }
}

// Deleting only removes the character row, so it is instant. Threads, messages and participant entries are kept; when a thread loads, they are
// moved to the hidden "Deleted character" (lazily, per thread, so deleting never hangs).
export async function safelyDeleteCharacterById(characterId) {
  let character = await db.characters.get(characterId);
  if(!character || isBuiltInCharacter(character)) return; // built-in characters cannot be deleted
  await db.characters.delete(characterId);
}

// Called when a thread loads: anything in this thread that points to a deleted character (the thread's character, message authors, participant entries)
// moves to the hidden "Deleted character". Only this thread is touched, so deleting a character never has to scan everything.
export async function repairDeletedCharacterReferences(threadId) {
  let thread = await db.threads.get(threadId);
  if(!thread) return;
  const messageCharacterIds = new Set();
  await db.messages.where("threadId").equals(threadId).each(m => { if(m.characterId > 0) messageCharacterIds.add(m.characterId); });
  const idsToCheck = new Set([...messageCharacterIds, thread.characterId, ...(thread.participants ? [...thread.participants.characters, ...thread.participants.personas].map(e => e.characterId) : [])]);
  const idList = [...idsToCheck].filter(id => id > 0);
  const found = await db.characters.bulkGet(idList);
  const missing = new Set(idList.filter((id, i) => !found[i]));
  if(missing.size === 0) return; // the usual case: nothing was deleted
  await ensureBuiltInCharacters();
  const deletedId = (await db.characters.get({uuid:deletedCharacterUuid})).id;
  const anonId = (await db.characters.get({uuid:anonUuid})).id;
  const changes = {};
  if(missing.has(thread.characterId)) changes.characterId = deletedId;
  if(thread.participants) {
    const p = thread.participants;
    const characters = [];
    for(const e of p.characters) {
      const entry = missing.has(e.characterId) ? {...e, characterId:deletedId} : e;
      if(!characters.some(x => x.characterId === entry.characterId)) characters.push(entry);
    }
    let personas = p.personas.filter(e => !missing.has(e.characterId)); // a deleted persona just disappears (its messages keep the name and avatar stamped on them)
    if(personas.length === 0) personas = [{characterId:anonId}];
    const activePersonaId = missing.has(p.activePersonaId) ? personas[0].characterId : p.activePersonaId;
    changes.participants = {...p, characters, personas, activePersonaId};
  }
  if(Object.keys(changes).length > 0) await db.threads.update(threadId, changes);
  await db.messages.where("threadId").equals(threadId).modify(m => { if(missing.has(m.characterId)) m.characterId = deletedId; });
}

// this function deletes and "cleans up references" to messages - e.g. ids in `message.messageIdsUsed`
export async function safelyDeleteMessagesByIds(idsToDelete, opts={}) {
  // IMPORTANT: If you make changes here, ensure it it doesn't break the 'undo deletion' feature for messages.
  // It's okay (for now, at least) if diagnostic information (like messageIdsUsed), but 'critical' info that is deleted should be undone.

  let messagesTable;
  if(opts.tx) messagesTable = opts.tx.table("messages");
  else messagesTable = db.messages;

  if(idsToDelete.length === 0) return;
  // get thread id:
  let threadId = await messagesTable.get(idsToDelete[0]).then(m => m.threadId);
  // delete messages:
  const deletedOrders = (await messagesTable.where("id").anyOf(idsToDelete).toArray()).map(m => m.order);
  await messagesTable.where("id").anyOf(idsToDelete).delete();
  // clean up references to the deleted messages:
  let remainingMessages = await messagesTable.where("threadId").equals(threadId).toArray();
  
  for(let m of remainingMessages) {
    let changed = false;
    
    // if the deleted messages were reference by other messages via messageIdsUsed, we need to change those references to -1
    let originalNumMessageIdsUsed = m.messageIdsUsed.length;
    m.messageIdsUsed = m.messageIdsUsed.map(id => idsToDelete.includes(id) ? -1 : id);
    if(m.messageIdsUsed.length !== originalNumMessageIdsUsed) {
      changed = true;
    }

    if(changed) {
      await messagesTable.put(m);
    }
  }
}

export const defaultThreadName = "Unnamed Thread";

export const defaultSystemName = "System";

export function generateTextFormatFromMessages(messages) {
  let text = '';

  messages.forEach(message => {
    const author = message.author.toUpperCase();
    let paramsObj = {};
    if(message.hiddenFrom && message.hiddenFrom.length > 0) paramsObj.hiddenFrom = message.hiddenFrom;
    // note: currently expectsReply is not supported in initial messages
    const parameters = Object.entries(paramsObj)
      .map(([key, value]) => `${key}=${value}`)
      .join('; ');

    const paramString = parameters ? `; ${parameters}` : '';
    const content = message.content.replace(/\n/g, '\n');

    text += `[${author}${paramString}]: ${content}\n`;
  });

  return text.trim();
}

export function parseMessagesFromTextFormat(text) {
  if(!/^\[(SYSTEM|USER|AI)(?:;[\s]*[\w]+=[\w]+)*\]:/.test(text)) {
    return null;
  }
  const lines = text.split('\n');
  const messages = [];
  let currentMessage = null;

  lines.forEach(line => {
    const match = line.match(/^\[(SYSTEM|USER|AI);?(.*?)\]:\s*(.*)/);

    if(match) {
      if(currentMessage) {
        messages.push(currentMessage);
      }

      currentMessage = {
        author: match[1].toLowerCase(),
        content: match[3],
        parameters: {}
      };

      if(match[2]) {
        const params = match[2].trim().split(';');
        params.forEach(param => {
          const [key, value] = param.split('=');
          currentMessage.parameters[key.trim()] = value.trim();
        });
      }
    } else if(currentMessage) {
      currentMessage.content += '\n' + line;
    }
  });

  if (currentMessage) {
    messages.push(currentMessage);
  }

  // parse out valid parameters:
  for(let m of messages) {
    if(m.parameters.hiddenFrom) {
      if(m.parameters.hiddenFrom === "ai") m.hiddenFrom = ["ai"];
      if(m.parameters.hiddenFrom === "user") m.hiddenFrom = ["user"];
      if(m.parameters.hiddenFrom === "both") m.hiddenFrom = ["ai", "user"];
    }
    if(!m.hiddenFrom) m.hiddenFrom = [];
    // note: currently expectsReply is not supported in initial messages
    delete m.parameters;
  }

  for(let m of messages) {
    m.content = m.content.trim(); // to allow messages to be separated by multiple newlines, and to allow a space after [AI]:/[USER]:/[SYSTEM]:
  }

  return messages;
}

export async function addCharacter(inputs) {
  const characterObj = {
    ...inputs,
    creationTime: Date.now(),
    lastMessageTime: Date.now(),
  };
  await db.characters.add(characterObj);
  return characterObj;
}

export function createMessageObj({threadId, message, characterId, hiddenFrom, creationTime, expectsReply, memoryIdBatchesUsed, loreIdsUsed, summaryHashUsed, memoryQueriesUsed, messageIdsUsed, scene, avatar, name, customData, wrapperStyle, order, instruction}) {
  if(threadId === undefined || message === undefined || characterId === undefined) throw new Error(`createMessageObj: threadId, message, and characterId are required: ${threadId}, ${message}, ${characterId}`);
  return {
    threadId,
    message,
    characterId,
    hiddenFrom: Array.isArray(hiddenFrom) ? hiddenFrom : [],
    expectsReply: expectsReply ?? undefined,
    creationTime: creationTime ?? Date.now(),
    variants: [null], // null is the placeholder for the currently-selected variant (i.e. the one in the `message` property)
    memoryIdBatchesUsed: memoryIdBatchesUsed ?? [],
    loreIdsUsed: loreIdsUsed ?? [],
    summaryHashUsed: summaryHashUsed ?? null,
    memoryQueriesUsed: memoryQueriesUsed ?? [],
    messageIdsUsed: messageIdsUsed ?? [],
    name: name ?? null,
    scene: scene ?? null,
    avatar: avatar ?? {},
    customData: customData ?? {},
    wrapperStyle: wrapperStyle ?? "",
    order: order ?? undefined,
    instruction: instruction ?? null,
    // RE `order` being undefined - this can happen if it's just being created (but not when e.g. being called from messagesFromCustomCodeFormat)
  };
}

// Thread participants: characters are played by the LLM (autoReply = replies after a user message), personas by the user (one active).
// Shape: {characters:[{characterId, autoReply}], personas:[{characterId}], shortcuts:[{id, name, message, insertionType, autoSend, autoReply}], activePersonaId}
export function newShortcutId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
// old thread.shortcutButtons entries -> participants.shortcuts entries (autoReply is a new field and starts off)
export function migrateShortcuts(oldShortcuts) {
  return (oldShortcuts ?? []).map(s => ({id:newShortcutId(), name:s.name, message:s.message ?? "", insertionType:s.insertionType ?? "replace", autoSend:!!s.autoSend, autoReply:false}));
}

export async function buildDefaultParticipants(threadCharacterId, oldShortcuts=[]) {
  await ensureBuiltInCharacters();
  let narrator = await db.characters.get({uuid:narratorUuid});
  let anon = await db.characters.get({uuid:anonUuid});
  let characters = [];
  if(narrator && narrator.id !== threadCharacterId) characters.push({characterId:narrator.id, autoReply:false});
  characters.push({characterId:threadCharacterId, autoReply:true});
  let personas = [];
  if(narrator) personas.push({characterId:narrator.id});
  if(anon) personas.push({characterId:anon.id});
  return {characters, personas, shortcuts:migrateShortcuts(oldShortcuts), activePersonaId: anon ? anon.id : null};
}

// Old and imported threads have `participants` = null; fill it in on first use.
export async function ensureThreadParticipants(thread) {
  if(!thread.participants) {
    thread.participants = await buildDefaultParticipants(thread.characterId, thread.shortcutButtons);
    thread.shortcutButtons = []; // moved into participants.shortcuts
    await db.threads.update(thread.id, {participants: thread.participants, shortcutButtons: []});
  } else if(!Array.isArray(thread.participants.shortcuts)) { // thread from before shortcuts became participants
    thread.participants.shortcuts = migrateShortcuts(thread.shortcutButtons);
    thread.shortcutButtons = [];
    await db.threads.update(thread.id, {participants: thread.participants, shortcutButtons: []});
  }
  return thread.participants;
}

export async function addThread({name, characterId, folderPath}) {
  let aiCharacter = await db.characters.get(characterId);

  let modelName = aiCharacter.modelName;
  if(!modelName || modelName === "good" || modelName === "great") modelName = "gpt-3.5-turbo"; // temporary until step 3 drops per-thread models

  // get highest bookId value:
  let loreBookId = (await db.lore.orderBy("bookId").last() ?? {bookId:-1}).bookId;
  loreBookId++;
  
  const threadObj = {
    name,
    characterId,
    creationTime: Date.now(),
    lastMessageTime: Date.now(),
    lastViewTime: Date.now(),
    isFav: false,
    userCharacter: { // note: we don't use await getUserCharacterObj because that is for *existing* threads (requires threadId as input param)
      name: defaultUserName,
      avatar: {
        url: "",
        // we leave `shape` and `size` as thread default
      },
    },
    systemCharacter: {name:defaultSystemName, avatar:{}},
    character: {avatar:{}}, // thread-specific ai character overrides
    modelName,
    customCodeWindow: {visible:false, width:null},
    customData: {},
    folderPath: folderPath || "",
    loreBookId,
    textEmbeddingModelName: embeddingModelName,
    userMessagesSentHistory: [],
    unsentMessageText: "",
    shortcutButtons: [],
    currentSummaryHashChain: [],
    participants: await buildDefaultParticipants(characterId),
  };

  await ensureLoreUrlsAreLoaded({loreBookUrls:aiCharacter.loreBookUrls, modelName:embeddingModelName}).catch(e => {
    console.error("Error loading lore urls:", e);
    alert("Error loading lore urls: "+e);
  });

  await db.threads.add(threadObj);
  return threadObj;
}

export async function ensureLoreUrlsAreLoaded({loreBookUrls, modelName}) {
  let loadingModal = createLoadingModal("Downloading lore...");
  let urlI = 0;
  for(let url of loreBookUrls) {
    let downloadUrl;
    let origin = new URL(url).origin;
    if(origin.endsWith("jsdelivr.net")
      || (origin.endsWith("huggingface.co") && url.includes("/resolve/"))
      || origin === "https://raw.githubusercontent.com"
    ) {
      // the server has correct CORS headers, so we don't need the proxy:
      downloadUrl = url;
    } else {
      // code for this CORS proxy server is here: https://replit.com/@joe64/opencharacters-cors-proxy
      // EDIT: Moved to Glitch since Replit raised prices to an absurd $6/month for a 0.25 vCPU machine in Jan 2024 (no more "Always On" machines - only "Deployments" now).
      downloadUrl = "https://opencharacters-cors-proxy.glitch.me/?url=" + encodeURIComponent(url);
    }
    let text = await fetch(downloadUrl).then(r => r.text());
    let entryTextArr = text.replace(/\r/g, "").split(/\n{2,}/).map(entry => entry.trim()).filter(entry => entry);
    
    let textHashes = await Promise.all(entryTextArr.map(e => sha256Text(e)));
    let entries = entryTextArr.map((e, i) => ({
      text: e,
      textHash: textHashes[i],
      bookUrl: url,
      bookId: null,
      triggers: [],
    }));
    
    // Add embeddings to entries:
    let onProgressMessage = (data) => loadingModal.updateContent(`Adding lore entries (URL #${urlI})... ` + Math.round(data.progress * 100) + "%");
    // Note that `embedTexts` will try to get embeddings from textEmbeddingCache first
    let embeddings = await embedTexts({textArr:entries.map(e => e.text), modelName, onProgressMessage, shouldCache:true});
    entries.forEach((e, i) => {
      e.embeddings = {[modelName]:embeddings[i]};
    });
    let textToEntry = new Map(entries.map(e => [e.text, e]));

    let entryTextsThatAreAlreadyInDb = new Set();
    await db.lore.where({bookUrl:url}).modify((entry, ref) => {
      if(!textToEntry.has(entry.text)) {
        delete ref.value; // delete this entry because it no longer exists as an entry in the text at this url
        return;
      }
      entryTextsThatAreAlreadyInDb.add(entry.text);
      if(!entry.embeddings[modelName]) { // <-- it's possible that the entry exists, but doesn't have an embedding for this model
        entry.embeddings[modelName] = textToEntry.get(entry.text).embeddings[modelName];
      }
    });

    let entriesToAdd = entries.filter(e => !entryTextsThatAreAlreadyInDb.has(e.text));
    for(let entry of entriesToAdd) {
      delete entry.textHash;
    }
    if(entriesToAdd.length > 0) {
      await db.lore.bulkAdd(entriesToAdd);
      console.log(`Added lore entries for ${url}:`, entriesToAdd);
    }
    urlI++;
  }
  loadingModal.delete();
}

export function messageObjToCharacterName(m, {thread, character}) {
  // CAUTION: If you edit this, you may need to edit the equivalent code in createMessageElement (which I haven't bothered to refactor to use this function yet)
  let name;
  if(m.characterId === -1 || m.characterId === -2) name = m.name ?? character.name; // user and system names are global; `character` here is the user/system character object
  // note that we check m.characterId===thread.characterId because thread character is special since custom code can overwrite its name with `thread.character.name`
  else name = m.name ?? (m.characterId === thread.characterId ? (thread.character.name ?? character.name) : character.name);

  return name;
}

export async function threadHasMemoriesOrLore(threadId) {
  let thread = await db.threads.get(threadId);
  let character = await db.characters.get(thread.characterId);

  let loreBookIdEntries = await db.lore.where({bookId:thread.loreBookId}).count();
  let loreBookUrlEntries = await db.lore.where("bookUrl").anyOf(character.loreBookUrls).count();
  let memories = await db.memories.where({threadId, status:"current"}).count();

  return loreBookIdEntries > 0 || loreBookUrlEntries > 0 || memories > 0;
}

export const defaultUserName = "Anon";

export async function getUserCharacterObj(threadId) {
  // set defaults:
  let characterObj = {
    id: -1,
    name: defaultUserName, // replaced below by the active persona's name
    roleInstruction: "",
    reminderMessage: "",
    initialMessage: [],
    customCode: "",
    fitMessagesInContextMethod: "dropOld",
    avatar: {
      url: "", // replaced below by the active persona's avatar
      // we leave `shape` and `size` as thread default
    },
    streamingResponse: true,
    maxTokensPerMessage: null,
  };
  // override with thread-specific settings, except the name and avatar url which come from the active persona:
  let thread = await db.threads.get(threadId);
  let overrides = structuredClone(thread.userCharacter ?? {});
  delete overrides.name;
  if(overrides.avatar) delete overrides.avatar.url;
  applyObjectOverrides({object:characterObj, overrides});

  // the thread's active persona (see thread.participants) is who the user writes as
  let persona = thread.participants?.activePersonaId != null ? await db.characters.get(thread.participants.activePersonaId) : null;
  if(persona) {
    characterObj.name = persona.name;
    characterObj.avatar = {...characterObj.avatar, ...structuredClone(persona.avatar ?? {})};
    characterObj.personaId = persona.id;
    characterObj.uuid = persona.uuid; // so its default avatar color matches the character list
  }

  return characterObj;
}

export async function getSystemCharacterObj(threadId) {
  let characterObj = {
    id: -2,
    name: (await db.misc.get("systemName"))?.value || defaultSystemName,
    avatar: {
      url: (await db.misc.get("systemAvatarUrl"))?.value || null,
      shape: null, // null => default to character setting
      size: null,
    },
    maxTokensPerMessage: null,
  };
  // override with thread-specific settings, except the name and avatar url which are global (settings popup):
  let thread = await db.threads.get(threadId);
  let overrides = structuredClone(thread.systemCharacter ?? {});
  delete overrides.name;
  if(overrides.avatar) delete overrides.avatar.url;
  applyObjectOverrides({object:characterObj, overrides});

  return characterObj;
}

export async function getCharacterHash(characterObj) {
  let char = structuredClone(characterObj);
  delete char.id;
  delete char.creationTime;
  delete char.lastMessageTime;
  delete char.uuid;
  delete char.folderPath;
  for(let key in char) {
    if(key.startsWith("$")) { // special `dexie-export-import` properties start with `$` (only exists in exported json data)
      delete char[key];
    }
  } 
  let entries = Object.entries(char);
  entries.sort((a,b) => a[0].localeCompare(b[0]));
  let hash = await sha256Text(JSON.stringify(entries));
  return hash;
}

export async function ensureThreadEmbeddings(threadId) {
  // Memories and lore need a vector from the current embeddings model. Older ones (e.g. made with OpenAI) have none under this key, so compute them now.
  if(!(await embeddingsAvailable())) return;
  let thread = await db.threads.get(threadId);
  let character = await db.characters.get(thread.characterId);
  let entries = [];
  for(let m of await db.memories.where({threadId, status:"current"}).toArray()) entries.push({entry:m, table:db.memories});
  for(let l of await db.lore.where({bookId:thread.loreBookId}).toArray()) entries.push({entry:l, table:db.lore});
  for(let l of await db.lore.where("bookUrl").anyOf(character.loreBookUrls).toArray()) entries.push({entry:l, table:db.lore});
  let missing = entries.filter(x => !x.entry.embeddings?.[embeddingModelName]);
  if(missing.length === 0) return;
  let vectors = await embedTexts({textArr:missing.map(x => x.entry.text), modelName:embeddingModelName, shouldCache:true});
  for(let i = 0; i < missing.length; i++) {
    missing[i].entry.embeddings = {...(missing[i].entry.embeddings ?? {}), [embeddingModelName]:vectors[i]};
    await missing[i].table.update(missing[i].entry.id, {embeddings:missing[i].entry.embeddings});
  }
}
