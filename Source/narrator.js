// Narrator update: one short LLM call that reads the latest message plus the current world and every character's state (as a block),
// and answers with the same block again, every value written out, changed or not. The code compares it with the old values and applies only real,
// valid changes, so the world cannot swing wildly. No yes/no change flags.
// Called from reply.js: before a reply (when the user spoke last) and after a reply. Never throws.
import { db } from './db.js';
import { getChatCompletion } from './llm.js';
import { charStateAllNames, charStateNeedNames, charStateTextNames, clampNeed, ensureThreadCharState, ensureThreadParticipants, getThreadWorldState, getUserCharacterObj, messageObjToCharacterName, narratorUuid, deletedCharacterUuid, trimWords } from './store.js';
import { formatWorldClock, formatWorldDate, setWorldTime, weatherKinds, fillWorldDefaults } from './world.js';

const recentMessageCount = 1; // automatic narrator calls (update and next-speaker pick) only see the latest message, to keep them fast
const overrideWeatherHours = 3; // a weather set by the narrator holds this long (world time), then the computed weather takes over again

function pad(n) { return String(n).padStart(2, "0"); }

// The state block is both what the narrator is shown and the format it must answer in.
function stateBlock({worldState, characters}) {
  const w = worldState, ambient = w.ambient;
  const dash = v => v || "-";
  return [
    `DATE: ${w.date.getFullYear()}-${pad(w.date.getMonth()+1)}-${pad(w.date.getDate())}`,
    `CLOCK: ${pad(w.date.getHours())}:${pad(w.date.getMinutes())}`,
    `WEATHER: ${w.weather}`,
    `SOUND: ${dash(ambient.sound)}`,
    `LIGHT: ${dash(ambient.light)}`,
    `SMELL: ${dash(ambient.smell)}`,
    `TEMPERATURE: ${dash(ambient.temp)}`,
    ...characters.map(c => `CHARACTER: ${c.name}\n${charStateAllNames.map(k => `${k}: ${charStateTextNames.includes(k) ? dash(c.state[k]) : c.state[k]}`).join("\n")}`),
  ].join("\n");
}

export function buildNarratorMessages({worldState, recentText, characters=[]}) {
  const w = worldState;
  const system = "You are the narrator of a roleplay. You track the date, clock, weather, ambient and every character's state. Change a value only when the chat clearly says so (e.g. \"the next morning\", \"it starts to rain\", \"she sits down\"). Normal conversation changes nothing, so copy every unchanged value exactly. Needs are single digits 0-9 (0 = worst, 9 = best) and move at most 1 point at a time. Answer with the complete updated state block in exactly the same format as the current one, every line written out, and nothing else.";
  const user = `Context: ${formatWorldDate(w.date)}, ${w.season}, ${w.tempC}°C (the temperature is computed, you do not change it)

Current state:
${stateBlock({worldState, characters})}

Latest message:
${recentText}

Updated state (same format; DATE is YYYY-MM-DD, CLOCK is HH:MM 24h, WEATHER is one of ${weatherKinds.join(", ")}; SOUND, LIGHT, SMELL, TEMPERATURE max 8 words, "-" if none; text fields max 20 words):`;
  return [{role:"system", content:system}, {role:"user", content:user}];
}

// `characterNames`: names of the characters in the prompt.
// returns {newDate:[y,m,d]|null, newClock:[h,min]|null, newWeather|null, ambient:{sound,light,smell,temp} (only written values), characters:{name:{field:value}} (every listed field with a value)}
// Missing or invalid parts are null or left out; the caller compares with the old values.
export function parseNarratorReply(text, characterNames=[]) {
  const get = key => text.match(new RegExp(`^\\W*${key}\\s*:\\s*(.+)$`, "im"))?.[1]?.trim() ?? null;
  const out = {newDate:null, newClock:null, newWeather:null, ambient:{}, characters:{}};
  const d = (get("DATE") ?? "").match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if(d) out.newDate = [Number(d[1]), Number(d[2]), Number(d[3])];
  const c = (get("CLOCK") ?? "").match(/(\d{1,2}):(\d{2})/);
  if(c && Number(c[1]) < 24 && Number(c[2]) < 60) out.newClock = [Number(c[1]), Number(c[2])];
  const wk = (get("WEATHER") ?? "").toLowerCase().match(/[a-z]+/)?.[0];
  if(weatherKinds.includes(wk)) out.newWeather = wk;
  for(const [key, field] of [["SOUND","sound"], ["LIGHT","light"], ["SMELL","smell"], ["TEMPERATURE","temp"]]) {
    const v = get(key);
    if(v && v !== "-") out.ambient[field] = v.split(/\s+/).slice(0, 10).join(" ").slice(0, 80);
  }
  const norm = t => t.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
  let current = null;
  for(const line of text.split(/\r?\n/)) {
    const m = line.match(/^\W*([A-Za-z_ ]+?)\s*:\s*(.*)$/);
    if(!m) continue;
    const key = m[1].toLowerCase().trim(), value = m[2].trim();
    if(key === "character") {
      current = characterNames.find(n => norm(n) === norm(value)) ?? null;
    } else if(current && charStateAllNames.includes(key) && value && value !== "-") {
      (out.characters[current] ??= {})[key] = value;
    }
  }
  return out;
}

async function getRecentChatText(thread, visible) {
  const userChar = await getUserCharacterObj(thread.id);
  const aiChar = await db.characters.get(thread.characterId);
  const recent = visible.slice(-recentMessageCount);
  const ids = [...new Set(recent.map(m => m.characterId).filter(id => id > 0))];
  const charsById = new Map((await db.characters.bulkGet(ids)).filter(Boolean).map(c => [c.id, c]));
  return recent.map(m => {
    const character = m.characterId === -1 ? userChar : (charsById.get(m.characterId) ?? aiChar);
    const name = messageObjToCharacterName(m, {thread, character});
    const text = m.message.replace(/<[^>]*>/g, "");
    return `${name}: ${text.length > 400 ? text.slice(0, 400)+"..." : text}`;
  }).join("\n");
}

// Automatic narrator calls (world/state update, next-speaker pick) always run at the lowest randomness; the global/character temperature never applies to them.
const narratorTemperature = 0;

// Group chats: asks the narrator who speaks next. `candidates` = [{id, name}] (id -1 = the user); the caller leaves out the last speaker and unticked characters.
// Returns the chosen candidate's id, or null if the answer could not be understood (the caller decides what to do then).
export async function doNarratorUpdate({threadId, signals=null}) {
  try {
    const thread = await db.threads.get(threadId);
    if(!thread) return;
    const messages = (await db.messages.where("threadId").equals(threadId).toArray()).sort((a,b) => a.order - b.order);
    const visible = messages.filter(m => !(m.hiddenFrom && m.hiddenFrom.includes("ai")));
    if(visible.length === 0) return;
    const recentText = await getRecentChatText(thread, visible);

    const worldState = await getThreadWorldState(threadId);
    const charState = await ensureThreadCharState(thread);
    const participants = await ensureThreadParticipants(thread);
    const entries = []; // {id, name, state} for every character and persona except the narrator
    for(const e of [...participants.characters, ...participants.personas]) {
      const c = await db.characters.get(e.characterId);
      if(!c || c.uuid === narratorUuid || c.uuid === deletedCharacterUuid || entries.some(x => x.id === c.id || x.name === c.name)) continue;
      entries.push({id:c.id, name:c.name, state:charState[c.id]});
    }
    const narratorMessages = buildNarratorMessages({worldState, recentText, characters:entries});
    const lastVisible = visible.at(-1);
    const reply = await getChatCompletion({messages:narratorMessages, modelName:thread.modelName, temperature:narratorTemperature, threadId, signals:signals ?? {}});
    if(typeof reply !== "string") return;
    const r = parseNarratorReply(reply, entries.map(e => e.name));

    // apply: the answer lists every value, so only real differences count. Time only moves forward, weather must be a known kind
    let world = fillWorldDefaults((await db.threads.get(threadId)).world);
    let target = new Date(worldState.date);
    if(r.newDate) target.setFullYear(r.newDate[0], r.newDate[1]-1, r.newDate[2]);
    if(r.newClock) target.setHours(r.newClock[0], r.newClock[1], 0, 0);
    let anyChange = false;
    if((r.newDate || r.newClock) && target > worldState.date) {
      world = setWorldTime(world, target, messages.length);
      anyChange = true;
    }
    if(r.newWeather && r.newWeather !== worldState.weather) {
      world.weather = r.newWeather;
      world.weatherUntil = target.getTime() + overrideWeatherHours*3600000;
      anyChange = true;
    }
    if(Object.keys(r.ambient).length > 0 && (anyChange || !Object.values(world.ambient).some(Boolean))) {
      world.ambient = {...world.ambient, ...r.ambient};
      anyChange = true;
    }
    if(anyChange) await db.threads.update(threadId, {world});

    // characters: text fields are cut to 20 words; a need moves at most 1 point per update, and invalid numbers are ignored
    let charChanged = false;
    for(const e of entries) {
      for(const [field, value] of Object.entries(r.characters[e.name] ?? {})) {
        const old = e.state[field];
        if(charStateTextNames.includes(field)) {
          const v = trimWords(value);
          if(v && v !== old) { e.state[field] = v; charChanged = true; }
        } else {
          const n = clampNeed(value.match(/\d/)?.[0], old);
          const v = Math.min(old+1, Math.max(old-1, n));
          if(v !== old) { e.state[field] = v; charChanged = true; }
        }
      }
    }
    if(charChanged) await db.threads.update(threadId, {charState});
  } catch(e) {
    if(e.name !== "AbortError") console.error("Narrator update failed:", e);
  }
}
