// Where the koboldcpp server is, and which of its URLs we call.
import { db } from './db.js';

export const defaultEndpointUrl = "http://localhost:5001"; // koboldcpp (OpenAI-compatible API under /v1/, Kobold API under /api/)
export async function getEndpointUrl() {
  let url = ((await db.misc.get("endpointUrl"))?.value || "").trim().replace(/\/+$/, "");
  return url || defaultEndpointUrl;
}

export async function getCompletionUrl(modelObj) { // chat vs plain completion, on the configured server
  return (await getEndpointUrl()) + (modelObj.type === "completion" ? "/v1/completions" : "/v1/chat/completions");
}
