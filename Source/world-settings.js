// The 🌍 popup: edit every character's state in this thread.
import { db } from './db.js';
import { prompt2 } from './dialogs.js';
import { charStateAllNames, charStateNeedNames, charStateTextNames, ensureThreadCharState, ensureThreadParticipants, narratorUuid, deletedCharacterUuid, normalizeCharState, saveStateAfter } from './store.js';

const fields = charStateAllNames;

function charStateToText(st) {
  return fields.map(k => `${k}: ${st[k]}`).join("\n");
}

function textToCharState(text, oldState) {
  const parsed = {...oldState};
  for(const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-z]+)\s*:\s*(.*)$/i);
    if(m && fields.includes(m[1].toLowerCase())) parsed[m[1].toLowerCase()] = m[2];
  }
  return normalizeCharState(parsed); // cuts text to 20 words, clamps needs to 0-9, bad numbers fall back to defaults
}

export async function openWorldSettings(threadId) {
  const thread = await db.threads.get(threadId);
  if(!thread) return;
  const charState = await ensureThreadCharState(thread);
  const participants = await ensureThreadParticipants(thread);

  const entries = [];
  for(const e of [...participants.characters, ...participants.personas]) {
    const c = await db.characters.get(e.characterId);
    if(!c || c.uuid === narratorUuid || c.uuid === deletedCharacterUuid || entries.some(x => x.id === c.id)) continue;
    entries.push({id:c.id, name:c.name});
  }

  const specs = {
    charactersHeader: {type:"none", html:`<div style="font-weight:bold;">🧍 Characters</div><div style="font-size:0.8rem;opacity:0.8;">Text: 20 words max. Needs 0-9: arousal (9 = intense), bladder, hunger, thirst (9 = urgent), energy (9 = full), fun (9 = great), hygiene (9 = clean).</div>`},
  };
  for(const e of entries) {
    specs["char_"+e.id] = {label:e.name+":", type:"text", height:"fit-content", defaultValue:charStateToText(charState[e.id])};
  }

  const result = await prompt2(specs, {multiColumn:true, submitButtonText:"save"});
  if(!result) return;

  const fresh = await db.threads.get(threadId);
  const newCharState = {...fresh.charState};
  for(const e of entries) {
    newCharState[e.id] = textToCharState(result["char_"+e.id], charState[e.id]);
  }
  await db.threads.update(threadId, {charState:newCharState});
  // a manual edit becomes part of the newest message's saved state, so deleting later messages cannot undo it
  const newest = (await db.messages.where("threadId").equals(threadId).toArray()).sort((a, b) => b.order-a.order)[0];
  if(newest) await saveStateAfter(newest.id, threadId);

}
