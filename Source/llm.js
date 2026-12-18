// Talking to the koboldcpp server: model table, chat completion requests, text compression.
import { prompt2 } from './dialogs.js';
import { delay } from './dom.js';
import { getCompletionUrl } from './server.js';
import { defaultSystemName } from './store.js';
import { countTokens, getMaxSequenceLength } from './tokens.js';
import { cleanSummaryText, stripSummaryPunctuation } from './summary.js';

export let availableModels = {};

// for openai and webgpu/webnn models (i.e. you don't need to setup your own inference server, and most people already have an openai account):
export let broadlyAvailableModels = [
  {name:"gpt-3.5-turbo", shortLabel:"gpt-3.5-turbo - good/fast/cheap", modelUrl:null, maxSequenceLength:4096, type:"chat-completion", tokenPricing:{prompt: 0.001, completion: 0.002}},
  {name:"gpt-3.5-turbo-16k", shortLabel:"gpt-3.5-turbo-16k - 4x longer memory", modelUrl:null, maxSequenceLength:16384, type:"chat-completion", tokenPricing:{prompt: 0.001, completion: 0.002}},
  {name:"gpt-3.5-turbo-instruct", shortLabel:"gpt-3.5-turbo-instruct - good/fast/cheap", modelUrl:null, maxSequenceLength:4096, type:"completion", tokenPricing:{prompt: 0.0015, completion: 0.002}},
  // {name:"gpt-3.5-turbo-instruct", shortLabel:"gpt-3.5-turbo-instruct - more controllable", endpointUrl:"https://api.openai.com/v1/completions", modelUrl:null, apiKey:"<OPENAI>", maxSequenceLength:4096, type:"completion", tokenPricing:{prompt: 0.0015, completion: 0.002}},
  {name:"gpt-4-turbo-32k", shortLabel:"gpt-4-turbo - excellent, 4x longer memory", modelUrl:null, maxSequenceLength:32768, type:"chat-completion", tokenPricing:{prompt: 0.01, completion: 0.03}},
  {name:"gpt-4", shortLabel:"gpt-4 - excellent, 2x longer memory, expensive", modelUrl:null, maxSequenceLength:8192, type:"chat-completion", tokenPricing:{prompt: 0.03, completion: 0.06}},
  {name:"gpt-3.5-turbo-0301", shortLabel:"gpt-3.5-turbo-0301, old/DEPRECATED June 2024", modelUrl:null, maxSequenceLength:4096, type:"chat-completion", tokenPricing:{prompt: 0.0015, completion: 0.002}},
  {name:"text-embedding-ada-002", shortLabel:"text-embedding-ada-002", modelUrl:null, maxSequenceLength:8192, type:"text-embedding", tokenPricing:{prompt:0.0004, completion: 0.0004}},
];

export function getModelObj(modelName) { // threads saved with a model that no longer exists (removed, deprecated or custom) use the default model
  let modelObj = availableModels[modelName];
  if(!modelObj) {
    console.warn("Unknown model '"+modelName+"', using gpt-3.5-turbo settings instead.");
    modelObj = availableModels["gpt-3.5-turbo"];
  }
  return modelObj;
}

export async function updateModelList() {
  // console.log("updateModelList");
  let modelsArr = broadlyAvailableModels.slice(0);
  availableModels = {};
  for(let m of modelsArr) {
    availableModels[m.name] = m;
  }
  // console.log("updateModelList", availableModels);
}

updateModelList();

// One-call version of compressText for summaries and long single messages: asks for a plain-text rewrite within a word limit (see summary.js).
// Falls back to the slow multi-pass compressText when the answer is empty or still over the token limit.
export async function compressTextFast({text, tokenLimit, modelName, onProgressMessage, threadId}) {
  if(await countTokens(text, modelName) <= tokenLimit) return text;
  const wordLimit = Math.max(20, Math.floor(tokenLimit * 0.6)); // about 0.75 words per token, with some room
  if(onProgressMessage) onProgressMessage({message:"shortening text"});
  const instruction = `Text:\n------\n${stripSummaryPunctuation(text)}\n------\n\nRewrite the text as a shorter summary. Write plain text only: no lists, no markdown, no quotes. Use only these punctuation marks: . : , ; Keep all key facts and names. At most ${wordLimit} words. Reply with the summary only.`;
  const result = cleanSummaryText(await getChatCompletion({messages:[{role:"system", content:"You are an expert text summarization assistant. You respond only with what the user requests - nothing more, nothing less."}, {role:"user", content:instruction}], modelName, temperature:0.5, threadId}));
  if(result && await countTokens(result, modelName) <= tokenLimit) return result;
  return await compressText({text, tokenLimit, modelName, onProgressMessage, threadId});
}

export async function compressText({text, tokenLimit, modelName, onProgressMessage, threadId}) {
  // note: the threadId is just used to track token usage

  let originalText = text;
  let currentText = text;

  let modelTokenLimit = (await getMaxSequenceLength());

  let compressionStep = 0;
  let textArr = [currentText]; // just for debugging
  while(await countTokens(currentText, modelName) > tokenLimit) {
    if(onProgressMessage) onProgressMessage({message:`compressing text (${compressionStep})`});

    // split text into chunks no longer than modelTokenLimit/2, with some overlap between chunks
    let textChunks = [];
    let chunkOverlap = 0.15;
    {
      let textChunksRemaining = [currentText];
      while(textChunksRemaining.length > 0) {
        let textChunk = textChunksRemaining.shift();
        if(await countTokens(textChunk, modelName) > modelTokenLimit/2) {
          // split the chunk into two
          let splitIndex = Math.floor(textChunk.length / 2);
          let overlap = Math.floor(chunkOverlap * splitIndex);

          textChunksRemaining.unshift(textChunk.slice(splitIndex));
          textChunksRemaining.unshift(textChunk.slice(0, splitIndex + overlap));
        } else {
          textChunks.push(textChunk);
        }
      }
    }

    // compress all the chunks of currentText into a newText by iteratively adding each chunk to the running summary
    // note: we do it this way so that GPT has the summary-so-far as context, versus trying to summarize a random-looking chunk of text with no context
    let chunkI = 0;
    let newText;
    for(let chunk of textChunks) {
      let messages = [{role: "system", content: "You are a helpful writing assistant. You respond with exactly the text that the user requests - nothing more, nothing less."}];
      let resultText;
      if(chunkI === 0) {
        if(compressionStep < 2) { 
          messages.push({role: "user", content: `Please respond with the following text, almost verbatim, but slightly shorter:\n\n------\n\n${chunk}${textChunks.length > 1 ? "..." : ""}\n\n------\n\nYour response should start with "NEW TEXT:" and should repeat the above text verbatim, but **SLIGHTLY** shorter. Don't cut out ANY details at all. It should be a VERY LONG, HIGHLY-DETAILED summary, capturing every single detail of the original text. Start your response with "NEW TEXT:". A concise version of *EVERY* individual sentence/paragraph should be included in the summary.`});
        } else {
          messages.push({role: "user", content: `Please respond with a summary of the following text:\n\n------\n\n${chunk}${textChunks.length > 1 ? "..." : ""}\n\n------\n\nYour response should start with "NEW TEXT:" and should be a bit shorter. Make sure to include ALL important details in the summary. The summary MUST NOT be short. It must be a LONG, HIGHLY-DETAILED summary.`});
        }
        resultText = await getChatCompletion({messages, modelName, temperature:0.7, threadId});
        resultText = resultText.trim().replace(/^NEW TEXT: ?/, "").trim();
      } else {
        if(compressionStep < 2) { 
          messages.push({role: "user", content: `I'm rewriting/summarizing a document to make it slightly shorter. Below is my work so far.\n\nSO FAR: ${newText}\n\n-----\n\nHere's what I need to add to the "SO FAR" next:\n\nNEXT PART: [...] ${chunk}${textChunks.length > chunkI+1 ? "..." : ""}\n\n-----\n\nPlease continue the "SO FAR" text by adding a more concise version of the "NEXT PART" section to the end of it. Add every single sentence/paragraph/etc. from "NEXT PART" to the "SO FAR" text, almost verbatim, except with slighly shorter (e.g. drop superfluous words and shorten/drop uninformative sentences where possible). Just respond with the newly-extended "SO FAR" section - nothing else. Your response should start with "SO FAR: ${newText.slice(0, 70)}..." and integrate a more concise version of the "NEXT PART" text to produce a new, LONGER summary.`});
        } else {
          messages.push({role: "user", content: `I'm rewriting/summarizing a document to make it a bit shorter. Below is my work so far.\n\nSO FAR: ${newText}\n\n-----\n\nHere's what I need to add to the "SO FAR" next:\n\nNEXT PART: [...] ${chunk}${textChunks.length > chunkI+1 ? "..." : ""}\n\n-----\n\nPlease continue the "SO FAR" text by adding a summarized version of the "NEXT PART" section to the end of it. Just respond with the newly-extended "SO FAR" section - nothing else. Your response should start with "SO FAR:" and add a summarized version of the "NEXT PART" text to the end of it. Make sure to include ALL important details in the new "SO FAR:" section - it should be LONGER than the existing one.`});
        }
        resultText = await getChatCompletion({messages, modelName, temperature:0.7, threadId});
        resultText = resultText.trim().replace(/^SO FAR: ?/, "").trim();
      }
      newText = resultText;
      chunkI++;
    }
    
    
    if(!newText) {
      if(onProgressMessage) onProgressMessage({message:`error, retrying compression...`});
      await delay(3000);
    } else {
      currentText = newText;
      textArr.push(text);
      console.log(`compressed text (${await countTokens(currentText, modelName)} tokens): ${currentText}`);
    }
    compressionStep++;
    if(compressionStep >= 10 && compressionStep%10 === 0) {
      await prompt2({
        display:{html:`<div style="white-space:pre-wrap;">For some reason the summarizer is struggling to summarize your text. If you close this message it will continue trying to compress the summary, but be aware that it may use a lot of API credits if it's caught in a loop. Refresh the page if you'd like to stop, or click close to continue. This could be a bug in OpenCharacters, so please report it on Github or Discord if this happens regularly. It should happen very rarely if at all. You can manually edit the summary by typing <b>/sum</b> in the chat. Here's the sequence of compression steps it has taken so far:\n\n${textArr.map((t, i) => `<b>Summary ${i}:</b>\n${t}`).join("\n\n")}</div>`, type:"none"},
      }, { submitButtonText: "close", cancelButtonText: null });
    }
  }
  return currentText;
}

export const openAiErrorTypeToReadableError = {
  "insufficient_quota": "Looks like you've used up all your OpenAI credits. You can buy more here:\nhttps://platform.openai.com/account\n\nNote that OpenCharacters does not receive any money from this. OpenAI is the company that provides the 'brain' for your AI. OpenCharacters itself is completely free.",
};

export async function getChatCompletion(opts) {
  if(!opts.signals) opts.signals = {};
  if(opts.attemptsSoFar === undefined) opts.attemptsSoFar = 0;
  if(opts.maxAttempts === undefined) opts.maxAttempts = 2;
  let {messages, modelName, temperature, stopSequences, topP, frequencyPenalty, presencePenalty, threadId, retries, triesAttempted, signals} = opts;
  // note: threadId is just for tracking token usage

  messages = structuredClone(messages);

  messages = messages.filter(m => !m.hiddenFrom || !m.hiddenFrom.includes("ai"));

  for(let m of messages) {
    m.content = m.content.replace(/<!--hidden-from-ai-start-->.+?<!--hidden-from-ai-end-->/gs, "");
  }

  let modelObj = getModelObj(modelName);
  let completionUrl = await getCompletionUrl(modelObj);

  let modelType = modelObj.type;
  if(!modelType) throw new Error("modelType not found for model: "+modelName);

  let result;
  let apiTokenUsage;

  let headers = {"content-type": "application/json"};

  let abortController = new AbortController();
  let abortSignal = abortController.signal;
  let wasAborted = false; // set when the request was aborted (Stop generation or timeout): no alert, no retry
  let abortCheckInterval = setInterval(() => {
    if(signals.stop) {
      abortController.abort();
      clearInterval(abortCheckInterval);
    }
  }, 100);
  setTimeout(() => {
    clearInterval(abortCheckInterval); // hacky, but just in case this code below throws an error before it reaches the clearInterval
  }, 1000*60);

  if(modelType === "chat-completion") {

    let data = {
      model:modelName,
      messages,
      temperature: temperature ?? 0.7,
    };
    if(stopSequences) data.stop = stopSequences;
    if(topP) data.top_p = topP;
    if(frequencyPenalty) data.frequency_penalty = frequencyPenalty;
    if(presencePenalty) data.presence_penalty = presencePenalty;

    let json = await fetch(completionUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
      signal: abortSignal,
    }).then(r => r.json()).catch(e => {
      if(e?.name === "AbortError") { wasAborted = true; return; }
      if(!signals.stop) {
        if(e.stack.toString().toLowerCase().includes("failed to fetch")) alert("Could not reach the server. Make sure koboldcpp is running and that the server address in settings is correct.\n\ngetChatCompletion: "+e.stack);
        else alert("getChatCompletion: "+e.stack);
      }
    });
    
    if(json?.error) {
      console.error(json.error);
      alert(`Error during getChatCompletion:\n` + (openAiErrorTypeToReadableError[json.error.type] ? openAiErrorTypeToReadableError[json.error.type] : JSON.stringify(json.error, null, 2)+"\n\nPlease screenshot this error and share on our Discord server or Github."));
    }

    apiTokenUsage = json?.usage;

    result = json?.choices?.[0].message.content;

  } else {

    let aiName = messages.find(m => m.role === "ai")?.name ?? "Assistant";
    let userName = messages.find(m => m.role === "user")?.name ?? "User";
    let systemName = messages.find(m => m.role === "system")?.name ?? defaultSystemName;
    let messagesFinal = structuredClone(messages);
    for(let m of messagesFinal) {
      if(m.role === "ai" && !m.name) m.name = aiName;
      if(m.role === "user" && !m.name) m.name = userName;
      if(m.role === "system" && !m.name) m.name = systemName;
    }

    let data = {
      model:modelName,
      prompt: messagesFinal.map(m => `[[${m.name}]]: ${m.content}`).join("\n\n") + `\n\n[[${aiName}]]: `,
      temperature: temperature ?? 0.7,
      stop: [`\n\n[[`],
    };
    if(stopSequences) data.stop.push(...stopSequences);
    if(topP) data.top_p = topP;
    if(frequencyPenalty) data.frequency_penalty = frequencyPenalty;
    if(presencePenalty) data.presence_penalty = presencePenalty;

    let json = await fetch(completionUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(data),
      signal: abortSignal,
    }).then(r => r.json()).catch(e => {
      if(e?.name === "AbortError") { wasAborted = true; return; }
      if(!signals.stop) {
        if(e.stack.toString().toLowerCase().includes("failed to fetch")) alert("Could not reach the server. Make sure koboldcpp is running and that the server address in settings is correct.\n\ngetChatCompletion: "+e.stack);
        else alert("getChatCompletion > modelType:general > fetch: \n\n"+e.stack);
      }
    });
    
    if(json?.error) {
      console.error(json.error);
      alert(`Error during getChatCompletion:\n` + (openAiErrorTypeToReadableError[json.error.type] ? openAiErrorTypeToReadableError[json.error.type] : JSON.stringify(json.error, null, 2)+"\n\nPlease screenshot this error and share on our Discord server or Github."));
    }

    apiTokenUsage = json?.usage;

    result = json?.choices?.[0].text.trim();
  }

  opts.attemptsSoFar++;

  if(!result) {
    if(wasAborted || signals.stop || opts.attemptsSoFar >= opts.maxAttempts) {
      return null;
    } else {
      return await getChatCompletion(opts);
    }
  }

  clearInterval(abortCheckInterval);

  return result;
}
