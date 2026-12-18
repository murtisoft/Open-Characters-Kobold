// Token counting, context length and text embeddings, all served by koboldcpp.
import { db } from './db.js';
import { sha256Text } from './text.js';
import { getEndpointUrl } from './server.js';

// Token counts and context length come from the koboldcpp server. If it cannot be reached we fall back to rough estimates.
let tokenCountCache = new Map(); // text -> exact token count
let tokenCountUnavailableUntil = 0;
async function countTokensDetailed(str) {
  if(!str) return {count:0, estimated:false};
  if(tokenCountCache.has(str)) return {count:tokenCountCache.get(str), estimated:false};
  if(Date.now() >= tokenCountUnavailableUntil) {
    try {
      let json = await fetch((await getEndpointUrl())+"/api/extra/tokencount", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({prompt: str}),
      }).then(r => r.json());
      if(typeof json.value !== "number") throw new Error("unexpected response: "+JSON.stringify(json).slice(0, 200));
      if(tokenCountCache.size > 5000) tokenCountCache.clear();
      tokenCountCache.set(str, json.value);
      return {count:json.value, estimated:false};
    } catch(e) {
      console.warn("Token count request failed; using estimates for 30 seconds:", e);
      tokenCountUnavailableUntil = Date.now() + 30*1000;
    }
  }
  return {count:Math.ceil(str.length/3.5), estimated:true}; // errs on the high side
}

export async function countTokens(str, modelName) { // modelName is unused now (one server, one model); kept so existing calls still work
  return (await countTokensDetailed(str)).count;
}

let maxSequenceLengthCache = {url:null, value:null, fetchedAt:0};
export async function getMaxSequenceLength() { // the context size the koboldcpp server was started with
  let url = await getEndpointUrl();
  if(maxSequenceLengthCache.url === url && Date.now() - maxSequenceLengthCache.fetchedAt < 30*1000) return maxSequenceLengthCache.value;
  let value = 4096;
  try {
    let json = await fetch(url+"/api/extra/true_max_context_length").then(r => r.json());
    if(Number.isFinite(json.value) && json.value > 0) value = json.value;
    else throw new Error("unexpected response: "+JSON.stringify(json).slice(0, 200));
  } catch(e) {
    console.warn("Could not read the context length from the server; assuming 4096:", e);
  }
  maxSequenceLengthCache = {url, value, fetchedAt:Date.now()};
  return value;
}

let messageHashToTokenCountCache = {};
export async function countTokensInMessages(messages, modelName) {
  let sum = 0;
  for(let messageText of messages.map(m => `\n\n[${m.name || m.role}]: ${m.content || m.message}`)) {
    let hash = await sha256Text(messageText);
    if(messageHashToTokenCountCache[hash] === undefined) {
      let {count, estimated} = await countTokensDetailed(messageText);
      if(estimated) { sum += count; continue; } // don't cache estimates
      messageHashToTokenCountCache[hash] = count;
    }
    sum += messageHashToTokenCountCache[hash];
  }
  return sum;
}

let embeddingsAvailableCache = {url:null, value:false, checkedAt:0};
export async function embeddingsAvailable() { // false if the server was not started with an embeddings model; result is cached for 5 minutes
  let url = await getEndpointUrl();
  if(embeddingsAvailableCache.url === url && Date.now() - embeddingsAvailableCache.checkedAt < 5*60*1000) return embeddingsAvailableCache.value;
  let ok = false;
  try {
    let json = await fetch(url+"/v1/embeddings", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({input: ["test"], encoding_format: "float"}),
    }).then(r => r.json());
    ok = Array.isArray(json.data) && json.data.length > 0;
  } catch(e) {}
  if(!ok) console.warn("The server has no embeddings model (start koboldcpp with --embeddingsmodel). Memories and lorebooks are skipped.");
  embeddingsAvailableCache = {url, value:ok, checkedAt:Date.now()};
  return ok;
}

export async function embedTexts({textArr, modelName, onProgressMessage, shouldCache=false}={}) {
  // we need to return the embeddings in the same order despite our caching-retrieval process:
  let textsRemaining = textArr.slice(0).map((t, i) => ({text:t, order:i}));

  // try to get embeddings from cache.
  // first add text hashes:
  let textHashes = await Promise.all(textsRemaining.map(e => sha256Text(e.text)));
  textsRemaining.forEach((e, i) => e.textHash = textHashes[i]);
  // then get cached embeddings:
  let cachedEmbeddings = await db.textEmbeddingCache.where("textHash").anyOf(textHashes).toArray();
  cachedEmbeddings = cachedEmbeddings.filter(e => e.modelName === modelName);
  // then add cached embeddings to textsRemaining:
  let textHashToCachedEmbedding = {};
  cachedEmbeddings.forEach(e => textHashToCachedEmbedding[e.textHash] = e.embedding);
  textsRemaining.forEach(e => {
    if(textHashToCachedEmbedding[e.textHash]) {
      e.embedding = textHashToCachedEmbedding[e.textHash];
    }
  });
  
  let embeddings = textsRemaining.filter(e => e.embedding);
  textsRemaining = textsRemaining.filter(e => !e.embedding);

  let endpointUrl = (await getEndpointUrl()) + "/v1/embeddings";
  let headers = {
    "Content-Type": "application/json",
  };

  // batch textArr into chunks of 100
  while(textsRemaining.length > 0) {
    let textsToEmbed = textsRemaining.splice(0, 100);
    let result;
    try {
      result = await fetch(endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          input: textsToEmbed.map(e => e.text),
          model: modelName, // koboldcpp ignores this; it uses the embeddings model it was started with
          encoding_format: "float",
        })
      }).then(response => response.json());
    } catch(e) {
      if(e?.name !== "AbortError") alert("Could not get text embeddings from the server (needed for memories and lorebooks).\n\nMake sure koboldcpp is running at the server address in settings.");
      throw e;
    }
    if(!result.data) {
      alert("The server did not return text embeddings (needed for memories and lorebooks).\n\nkoboldcpp only provides them when it is started with an embeddings model, e.g. --embeddingsmodel path/to/model.gguf\n\nServer response:\n" + JSON.stringify(result, null, 2));
      throw new Error("Error getting text embeddings from the server");
    }
    let embeddingsForThisBatch = result.data.map((o, i) => {
      return {
        text: textsToEmbed[i].text,
        textHash: textsToEmbed[i].textHash,
        embedding: o.embedding,
        order: textsToEmbed[i].order,
        modelName,
        notFromCache: true,
      };
    });
    embeddings.push(...embeddingsForThisBatch);
    if(onProgressMessage) onProgressMessage({progress:1-textsRemaining.length/textArr.length});
  }
  embeddings.sort((a,b) => a.order-b.order)
  let embeddingVectorsToReturn = embeddings.map(e => e.embedding);

  // add to cache:
  let alreadyGotTexts = new Set(); // just in case textArr contains duplicates
  let entriesToAddToCache = [];
  for(let entry of embeddings) {
    if(entry.notFromCache && !alreadyGotTexts.has(entry.text)) {
      delete entry.order;
      delete entry.notFromCache;
      entriesToAddToCache.push(entry);
      alreadyGotTexts.add(entry.text);
    }
  }
  if(shouldCache) {
    await db.textEmbeddingCache.bulkAdd(entriesToAddToCache);
  }

  if(onProgressMessage) onProgressMessage({progress:1});
  return embeddingVectorsToReturn;
}
