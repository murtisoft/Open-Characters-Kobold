// Global settings stored in db.misc (apply to every character and thread).
import { db } from './db.js';

export const defaultTemperature = 0.7;

export async function getTemperature() { // creativity; 0 to 2
  let value = (await db.misc.get("temperature"))?.value;
  return Number.isFinite(value) ? value : defaultTemperature;
}

export async function getMaxTokensPerMessage() { // null means no limit
  let value = (await db.misc.get("maxTokensPerMessage"))?.value;
  return Number.isFinite(value) && value > 0 ? value : null;
}

export const defaultFitMessagesInContextMethod = "summarizeOld";

export async function getFitMessagesInContextMethod() { // what to do when the chat no longer fits in the context: "dropOld" or "summarizeOld"
  let value = (await db.misc.get("fitMessagesInContextMethod"))?.value;
  return value === "dropOld" || value === "summarizeOld" ? value : defaultFitMessagesInContextMethod;
}

// Memories and lore are embedded by the one embeddings model koboldcpp was started with. This is the key their vectors are stored under;
// vectors saved under any other key (e.g. old OpenAI ones) are recomputed by ensureThreadEmbeddings in store.js.
export const embeddingModelName = "koboldcpp";
