// Building the prompt for the bot: thread summaries and memories, message selection to fit the context, and getBotReply.
import { createNewCustomCodeIframeForThread, customCodeIframes, messagesFromCustomCodeFormat, messagesToCustomCodeFormat, sendCustomCodeIframeMessage, triggerStreamingMessageChunkCustomCodeEvent } from './custom-code.js';
import { cosineDistance } from './data.js';
import { db } from './db.js';
import { $, delay } from './dom.js';
import { availableModels, compressTextFast, getChatCompletion, getModelObj, openAiErrorTypeToReadableError } from './llm.js';
import { getCompletionUrl } from './server.js';
import { setCurrentBotReplySignals } from './state.js';
import { defaultSystemName, ensureThreadParticipants, getSystemCharacterObj, getUserCharacterObj, messageObjToCharacterName, parseMessagesFromTextFormat, threadHasMemoriesOrLore, ensureThreadEmbeddings } from './store.js';
import { sha256Text } from './text.js';
import { buildSummaryInstruction, cleanSummaryText, countWords, stripSummaryPunctuation, summaryWordLimit } from './summary.js';
import { countTokens, countTokensInMessages, embedTexts, embeddingsAvailable, getMaxSequenceLength } from './tokens.js';
import { flashStatus } from './status.js';
import { getTemperature, getMaxTokensPerMessage, getFitMessagesInContextMethod, embeddingModelName } from './settings.js';
import { cleanReplyText } from './reply-clean.js';

// Character replies never contain quotes, newlines or em dashes (see "Reply cleanup" in TODO.md). koboldcpp bans every token containing one of these strings;
// it keeps at most 16 entries, and other servers ignore the field. Only used for character replies, never for narrator or summary calls.
const replyBannedTokens = ["\"", "\u201C", "\u201D", "\n", "\u2014"];

      async function getThreadSummaryHashChain(threadOrThreadId) {
        let thread = typeof threadOrThreadId === "number" ? await db.threads.get(threadOrThreadId) : threadOrThreadId;

        if(thread.currentSummaryHashChain === undefined) {
          let { instructionHashChain } = await computeAndSaveThreadSummaryIfNeeded({threadId:thread.id, exitOnFirstHashMissAndReturnHashChain:true});
          thread.currentSummaryHashChain = instructionHashChain;
          await db.threads.update(thread.id, {currentSummaryHashChain:instructionHashChain});
        }

        return thread.currentSummaryHashChain;
      }

      const summaryMaxTries = 3;
      const summaryCallTimeoutMs = 180000; // per summary call

      let alreadyComputingSummaryForThreadPromises = {};

      let alreadyComputingSummaryForThreadResolvers = {};

      export async function computeAndSaveThreadSummaryIfNeeded({threadId, upToMessageId, onProgressMessage, signals, exitOnFirstHashMissAndReturnHashChain, continuePastCurrentSummary}) {

        // Note:
        //  - continuePastCurrentSummary is so that we can load summaries "ahead of time" (it just computes - causes this function to not return anything)
        //  - exitOnFirstHashMissAndReturnHashChain is so that we can allow people to delete summaries for a thread (the current threadId on each summary is erroneous, since there could be a second thread using it)

        let lockAcquired = false; // finalize() must not release a lock that another call holds (we may give up waiting for it)
        function finalize() {
          // this function is called in the finally clause of the below try/finally block, so it gets called right before any `return` statement in the `try` clause
          if(!lockAcquired) return;
          let resolver = alreadyComputingSummaryForThreadResolvers[threadId];
          delete alreadyComputingSummaryForThreadPromises[threadId];
          delete alreadyComputingSummaryForThreadResolvers[threadId];
          resolver();
        }
        
        try {
          // no waiting line: if another summary of this thread is running, skip this round (the reply uses only the newest messages that fit)
          if(alreadyComputingSummaryForThreadPromises[threadId]) {
            flashStatus("⚠️ Another summary is still running, so the summary was skipped this round. The reply uses only the newest messages that fit.", 8000);
            return {skipped:true};
          }
          alreadyComputingSummaryForThreadPromises[threadId] = new Promise((resolve) => {
            alreadyComputingSummaryForThreadResolvers[threadId] = resolve;
          });
          lockAcquired = true;

          if(!signals) signals = {};
          // here's the overall idea: "consume" old messages (remove them from the start of the messages array) until you get to `messageTokensToConsumePerSummary` tokens, and then summarize them (use an existing summary if we already have it - it's kinda treated like the first message), and then keep repeating until the total number of tokens in the messages array falls below `tokenLimit` minus some tokens for the bot's response.
          // note: upToMessageId is inclusive. it's needed for things like regenerateMessage, where it may be that not all messages in the thread are visible to the bot.

          let thread = await db.threads.get(threadId);
          let aiCharacter = await db.characters.get(thread.characterId);
          let memoriesEnabled = aiCharacter.autoGenerateMemories === "v1" && await embeddingsAvailable(); // memories need an embeddings model on the server
          let userCharacter = await getUserCharacterObj(threadId);

          // WARNING: If you change this, you'll probably have to change the summarization prompts.
          let modelName = thread.modelName;

          const characterId = aiCharacter.id;

          let originalMessages = await db.messages.where({threadId}).toArray();
          originalMessages.sort((a,b) => a.order - b.order);

          if(upToMessageId === undefined) upToMessageId = originalMessages.at(-1).id;
          originalMessages = originalMessages.slice(0, originalMessages.findIndex(m => m.id === upToMessageId)+1);

          let originalMessagesPreparedForBot = await prepareMessagesForBot({messages:originalMessages, onProgressMessage});
          let remainingMessages = originalMessagesPreparedForBot.slice(0);

          const tokenLimitForSummaryAndMessages = await getTokenLimitForSummaryAndMessages(aiCharacter, thread);

          if(tokenLimitForSummaryAndMessages < 500) {
            alert("Heads up: It looks like you may have an instruction or reminder that is really long - this means that there's only a very small amount of room for the messages and the summary. If your character's instruction/reminder isn't very long, then this could be a bug - in which case, please report this on Github or the Discord server.");
          }

          // these two can't really be any bigger, because we need to leave the final ~third for the *new* summary (although I think, practically, the summary will tend to be a lot smaller than 0.3*token limit, since the model naturally prevents summaries from getting too long)
          // CAUTION: if you change these, users will have to recompute all their summaries (since hashes will change) but you can fix this by checking for an instruction hash match every time we add a message to the batch (TODO)
          const maxTokenCountOfSummary = Math.round(tokenLimitForSummaryAndMessages/3); // <-- probably don't want summary to be any longer than the first third of our token budget
          const messageTokensToConsumePerSummary = Math.round((await getMaxSequenceLength())*0.3);

          if(maxTokenCountOfSummary + messageTokensToConsumePerSummary > (await getMaxSequenceLength())-500) { // -500 due to token estimation and to make room for summarization prompt
            throw new Error("The specified values of `maxTokenCountOfSummary` and `messageTokensToConsumePerSummary` are such that the summarization process could go over this model's token limit.");
          }

          let memoryIdsToSetToCurrent = [];
          let highestMemoryIndexInCurrentMemories = -1;
          // let memories = await db.memories.where({threadId});
          // memories.sort((a,b) => a.index - b.index);
          // if(aiCharacter.autoGenerateMemories === "v1") {
          //   // set isCurrent to false on all memories of this character so we can re-validate them along with the summaries - in case the thread has been edited
          //   await db.memories.where({threadId, status:"current"}).modify({status:"noncurrent"});
          //   await db.memories.where({summaryHash:"", threadId}).modify({status:"current"}); // <-- bit hacky, but this is needed for user-added memories before any summaries were done (so they don't belong to a summaryHash). could maybe make *all* user-added memories use "" (empty string) as summaryHash, but for now I just add them to the summary that they were closest to, or if there is no summary yet, then ""
          // }
          
          // get total tokens in all messages
          let initialTokenCount = await countTokensInMessages(remainingMessages, modelName);
          let currentTokenCount = initialTokenCount;
          let numTokensToSummarize; // we don't know this until we've looped through and found the first hash with no matching summary in our database
          let prevSummary;
          let prevSummaryObj;
          let prevInstructionHash;
          let instructionHashChain = [];
          let i = 0;
          let numSummariesGenerated = 0; // <-- i.e. where we didn't have an existing matching summary
          let alreadyWarnedAboutLoop = false;

          let condition = () => currentTokenCount > tokenLimitForSummaryAndMessages; // while the total token count is too high, grab batches of old messages, and summarize them
          if(continuePastCurrentSummary) condition = () => true; // we break out of the while loop when we run out of messages to summarize (or, to be more accurate, when we don't have a 'full' batch of messages to summarize)
          
          while(condition()) {
            if(signals.stop) {
              return {};
            }
            let progess = 1 - ((currentTokenCount-tokenLimitForSummaryAndMessages) / (initialTokenCount-tokenLimitForSummaryAndMessages));
            if(onProgressMessage) onProgressMessage({message:`summarizing (step ${i}, ${Math.round(progess*100)}% done)`});
            
            // grab old messages until we have at least `messageTokensToConsumePerSummary` tokens worth of text
            let messageBatchTokenCount = 0;
            let messageBatchArr = [];
            while(messageBatchTokenCount < messageTokensToConsumePerSummary) {
              if(signals.stop) {
                return {};
              }
              if(remainingMessages.length === 0) {
                if(continuePastCurrentSummary) {
                  // there isn't a full batch of messages to summarize, so we're done with the "computing ahead of current summary"
                  // it's important that we return here because there are other operations done below that we don't want to do if this is a 'continuePastCurrentSummary' type call, rather than actually getting the summary (e.g. setting the thread's currentSummaryHashChain)
                  return;
                }
                break; // no more messages
              }
              
              let m = remainingMessages[0];
              let tokens = await countTokensInMessages([m], modelName);
              if(messageBatchTokenCount > 0 && messageBatchTokenCount+tokens >= messageTokensToConsumePerSummary) {
                break; // don't add this message to the batch, because it would put us over the limit
              }

              if(messageBatchTokenCount+tokens >= messageTokensToConsumePerSummary) {
                // we were forced to add a message to the batch that puts us over the limit (since the batch would otherwise be empty), so we need to compress it:
                let newText;
                let uncompressedTextHash = await sha256Text(m.content);
                let cacheEntry = await db.textCompressionCache.where({uncompressedTextHash, modelName, tokenLimit:messageTokensToConsumePerSummary}).first();
                if(cacheEntry) {
                  newText = cacheEntry.compressedText;
                } else {
                  newText = await compressTextFast({text:m.content, modelName, tokenLimit:messageTokensToConsumePerSummary, onProgressMessage, threadId});
                  await db.textCompressionCache.put({uncompressedTextHash, modelName, tokenLimit:messageTokensToConsumePerSummary, compressedText:newText, threadId});
                }
                m.content = newText;
                tokens = await countTokensInMessages([m], modelName);
                if(onProgressMessage) onProgressMessage({message:`summarizing (step ${i}, ${Math.round(progess*100)}% done)`});
              }

              messageBatchArr.push(m);
              messageBatchTokenCount += tokens;
              remainingMessages.shift();
            }

            if(messageBatchTokenCount > (await getMaxSequenceLength())*0.8) {
              console.error("The messageBatchTokenCount is nearly the full size of the model's token limit.");
              console.error("messageBatchTokenCount:", messageBatchTokenCount);  
            }

            let messageBatchSummarizationInstruction;
            if(memoriesEnabled) {
              if(i > 0) { // if i>0, then we have prevSummary 
                let messageBatchText = messageBatchArr.map(m => `[${m.name}]: ${m.content}`).join("\n\n");
                // NOTE: Dedent doesn't work here because messageBatchText is multi-line, so the second line is not indented and thus prevents the dedenting
                messageBatchSummarizationInstruction = `
  Here's an overall summary of what has happened previously:

  ------
  ${prevSummary}
  ------  

  And here are some recent happenings/messages:

  ------
  ${messageBatchText}
  ------

  I have two tasks for you:

  1. Given that we already knew about the stuff in the summary, write a list of new things that we learned by reading the recent happenings/messages. Include all important details. Every learning should start with the text "We learned that".
  2. Write a new version of the above *overall* summary that integrates what has recently happened. DO NOT MISS ANY IMPORTANT DETAILS. The summary can be LONG. Retain ALL important details from the previous summary.

  Your reply should start with "NEW LEARNINGS:" and follow this exact template (nothing more, nothing less):

  NEW LEARNINGS:
  * We learned that <something we learned about the story/characters from the messages. include relevant context & info - e.g. "X happened due to Y, right after Z happened" instead of just "X happened">
  * We learned that <add another thing here. you should always reference with names instead of pronouns>
  * We learned that <write as many points as needed - don't miss any info! we want to record ALL useful information)

  NEW OVERALL SUMMARY:
  <write a new summary here - it should start with "${prevSummary.split(" ").slice(0, 5).join(" ")}..." and should include ALL the important details that were in the previous summary - it's okay for the summary to be LONG if needed>`.trim();
              } else {
                let messageBatchText = messageBatchArr.map(m => `[${m.name}]: ${m.content}`).join("\n\n");
                // NOTE: Dedent doesn't work here because messageBatchText is multi-line, so the second line is not indented and thus prevents the dedenting
                messageBatchSummarizationInstruction = `
  Here are some messages:

  ------
  ${messageBatchText}
  ------

  I have two tasks for you:

  1. Write a list of things that a reader would learn by reading the messages. Include all important details. Every learning should start with the text "We learned that".
  2. Write a summary of the messages. DO NOT MISS ANY IMPORTANT DETAILS. The summary can be LONG.

  Your reply should start with "LEARNINGS:" and follow this exact template (nothing more, nothing less):

  LEARNINGS:
  * We learned that <something we learned about the story/characters from the messages. include relevant context & info - e.g. "X happened due to Y, right after Z happened" instead of just "X happened">
  * We learned that <add another thing here. you should always reference with names instead of pronouns>
  * We learned that <write as many points as needed - don't miss any info! we want to record ALL useful information)

  OVERALL SUMMARY:
  <write a summary here - it should include ALL the important details - it's okay for the summary to be LONG if needed>`.trim();
              }
            } else {
              // strict summary (see summary.js): stripped input, plain text, word limit = previous summary + 10% of the new messages
              const batchText = messageBatchArr.map(m => `${stripSummaryPunctuation(m.name)}: ${stripSummaryPunctuation(m.content)}`).join("\n\n");
              messageBatchSummarizationInstruction = buildSummaryInstruction({prevSummary: i > 0 ? prevSummary : "", batchText, wordLimit: summaryWordLimit({prevSummaryWords: i > 0 ? countWords(prevSummary) : 0, newTextWords: countWords(batchText)})});
            }


            // Note: Hash corresponds to only the inputs (i.e. prevSummary and messageBatchArr).
            // User can edit summaries and that doesn't mess with our hashing stuff (if they edited a *non-latest* summary, then summaries would need to be recomputed [which wouldn't be a big deal], but they can only edit latest one anyway).
            
            // I was originally using the whole messageBatchSummarizationInstruction as the hash, but that's not ideal because then everytime I update the instruction prompt, every thread will need to have all its summaries recomputed.
            // With this approach they'll only ever need to recompute summaries and memories if the actual messages change.
            // If I ever want to force everyone to recompute summaries and memories (e.g. because I introduced a really bad bug that makes it worth it) then I can increment the summarizationVersion.
            
            // CAUTION: incrementing summarizationVersion or editing textToHash will cause everyone to need to recompute all summaries - can cost multiple dollars for very long threads.
            const summarizationVersion = 1;
            let textToHash = summarizationVersion + " " + (prevSummary || "") + messageBatchArr.map(m => m.content).join("\n\n\n");
            let hash = await sha256Text(textToHash);

            instructionHashChain.push(hash);

            if(signals.stop) {
              return {};
            }

            // check if we have a summary for this text yet
            let summaryObj = await db.summaries.get(hash);
            let summary = summaryObj?.summary;
            if(!summary) {
              if(exitOnFirstHashMissAndReturnHashChain) {
                return {instructionHashChain};
              }
              if(numTokensToSummarize === null) {
                numTokensToSummarize = currentTokenCount;
              }
              // At most 3 tries, each with a timeout. If all fail, the summary is skipped for this round (the reply then uses only the newest messages that fit).
              // The call's `stop` flag turns on when the user presses stop or the timeout passes, which aborts the request in `getChatCompletion`.
              let result;
              for(let attempt = 1; attempt <= summaryMaxTries && !result; attempt++) {
                if(signals.stop) {
                  return {};
                }
                const callStartedAt = Date.now();
                const callSignals = {get stop() { return !!signals.stop || Date.now()-callStartedAt > summaryCallTimeoutMs; }};
                result = await getChatCompletion({
                  messages: [
                    {role: "system", content: "You are an expert text summarization assistant. You respond only with what the user requests - nothing more, nothing less."},
                    {role: "user", content: messageBatchSummarizationInstruction},
                  ],
                  modelName,
                  temperature: 0.7,
                  threadId, // just used to track token usage
                  signals: callSignals,
                });
                if(result) break;
                if(signals.stop) return {};
                if(attempt < summaryMaxTries) {
                  if(onProgressMessage) onProgressMessage({message:`error, retrying summary...`});
                  await delay(3000);
                }
              }
              if(!result) {
                flashStatus("⚠️ The summary failed 3 times, so it was skipped this round. The reply uses only the newest messages that fit.", 8000);
                return {skipped:true};
              }
              numSummariesGenerated++;
              if(!alreadyWarnedAboutLoop && numSummariesGenerated > 5*(numTokensToSummarize/messageTokensToConsumePerSummary)) { // the 5* is because it's very unlikely that each summary only consumed 1/5 of messageTokensToConsumePerSummary
                alert("The summary system might be caught in a loop? This could be a bug. If you click OK, it will continue, but please watch it to ensure it doesn't infinitely loop and spend lots of API credits.");
                alreadyWarnedAboutLoop = true;
              }
              if(memoriesEnabled) {
                let [ memoriesText, summaryText ] = result.split(/OVERALL SUMMARY:|NEW OVERALL SUMMARY:/);
                let memories = memoriesText.trim().replace(/^LEARNINGS:|NEW LEARNINGS:/, "").trim().split("\n").map(m => m.trim().replace(/^\* (We learned that )?/, "").trim()).filter(m => m);
                memories = memories.map(m => m.replace(/\n+/g, "\n")); // not ideal, but: memories cannot have two consecutive newlines, since in the memory editing UI two newlines indicate a gap between entries
                memories = memories.map(m => m[0].toUpperCase() + m.slice(1)); // capitalize first letter of each memory

                let embeddings = await embedTexts({textArr:memories, modelName:embeddingModelName, shouldCache:true});

                // let existingThreadMemories = await db.memories.where({threadId, status:"current"}).toArray();
                // existingThreadMemories.sort((a,b) => a.index - b.index);
                // let previousMemory = existingThreadMemories.at(-1);
                // let previousMemoryIndex = previousMemory ? previousMemory.index : -1;
                let i = 0;
                let memoryObjsToAdd = [];
                let previousMemoryIndex = highestMemoryIndexInCurrentMemories;
                for(let memory of memories) {
                  let embedding = embeddings[i];
                  memoryObjsToAdd.push({summaryHash:hash, threadId, text:memory, characterId, embeddings:{[embeddingModelName]:embedding}, status:"current", index:previousMemoryIndex+1, triggers:[]});
                  previousMemoryIndex++;
                  highestMemoryIndexInCurrentMemories = previousMemoryIndex;
                  console.log("added memory:", memory);
                  i++;
                }

                if(signals.stop) {
                  return {};
                }

                await db.transaction('rw', db.memories, async tx => {
                  // counter-intuitively, in rare cases it's possible for us to already have memories for this batch of messages (i.e. for this summary hash).
                  // e.g. if the user closed the tab right as the memories were being added to the db, but the summary didn't get a chance to be added.
                  // so we delete any existing memories that we have for these messages by checking for matches on the summaryHash.
                  await tx.table("memories").where({summaryHash:hash, threadId}).delete();

                  let ids = await tx.table("memories").bulkAdd(memoryObjsToAdd, undefined, {allKeys: true});
                  memoryIdsToSetToCurrent.push(...ids);
                });

                summary = summaryText.trim();
              } else {
                summary = cleanSummaryText(result);
              }
              console.log("computed summary:", summary);
              let messageIds = messageBatchArr.map(m => m.id);
              let prevSummaryHash = prevSummaryObj ? prevSummaryObj.hash : null;
              await db.summaries.put({hash, summary, threadId, messageIds, prevSummaryHash});
            } else {
              // There's already an existing summary that matches this instruction hash.
              // mark the existing memories that match this summary has as current/valid:
              let memories = await db.memories.where({summaryHash:hash, threadId}).toArray();
              for(let m of memories) {
                if(m.index > highestMemoryIndexInCurrentMemories) {
                   highestMemoryIndexInCurrentMemories = m.index;
                }
              }
              memoryIdsToSetToCurrent.push(...memories.map(m => m.id));
            }

            if(signals.stop) {
              return {};
            }

            // Compress summary if needed.
            // Note this is *outside* of the above `if` block because user will be able to adjust maxTokenCountOfSummary, and we want to re-compute/compress summaries if they change that value.
            // (this also helps with backwards-compat since maxTokenCountOfSummary previously didn't exist, we so we may need to compress some old summaries)
            if(await countTokens(summary, modelName) > maxTokenCountOfSummary) {
              summary = await compressTextFast({text:summary, tokenLimit:maxTokenCountOfSummary, modelName, onProgressMessage, threadId});
              await db.summaries.where({hash}).modify({summary});
            }

            if(signals.stop) {
              return {};
            }
            
            summaryObj = await db.summaries.get(hash);

            // get size difference between summary and original messages
            // let summaryTokenChange = countTokens(prevSummary || "") - countTokens(summary);
            // let messageArrTokenChange = -messageBatchTokenCount; // since all these messages were "removed" (squashed into the summary)
            // let overallTokenChange = summaryTokenChange + messageArrTokenChange;
            // currentTokenCount += overallTokenChange; // overallTokenChange is almost certainly negative but we can't assume that for sure, since it's not technically *impossible* for the LLM to return a summary that's longer than message batch

            currentTokenCount = await countTokens(summary||"", modelName) + await countTokensInMessages(remainingMessages, modelName);
            prevSummary = summary;
            prevSummaryObj = summaryObj;
            prevInstructionHash = hash;
            i++;
          }

          // it's possible that there are no remainingMessages due to the summarization happening to consume them all in the final batch.
          // in this case we add some messages back until we reach the token limit.
          // it means that there will be overlap between the summary and the messages, but that's fine.
          if(remainingMessages.length === 0) {
            let messagesToMaybeAdd = originalMessagesPreparedForBot.slice(0);
            while(1) {
              let currentTokenCount = await countTokens(prevSummary||"", modelName) + await countTokensInMessages(remainingMessages, modelName);
              if(currentTokenCount >= tokenLimitForSummaryAndMessages) break;
              if(remainingMessages.length > 3) break;
              if(messagesToMaybeAdd.length === 0) break;
              remainingMessages.unshift(messagesToMaybeAdd.pop());
            }
          }

          if(signals.stop) {
            return {};
          }

          await db.transaction('rw', db.memories, async tx => {
            await tx.table("memories").where({threadId, status:"current"}).modify({status:"noncurrent"});
            await tx.table("memories").where("id").anyOf(memoryIdsToSetToCurrent).modify({status:"current"});
            await tx.table("memories").where({summaryHash:"", threadId}).modify({status:"current"}); // <-- bit hacky, but this is needed for user-added memories before any summaries were done (so they don't belong to a summaryHash). could maybe make *all* user-added memories use "" (empty string) as summaryHash, but for now I just add them to the summary that they were closest to, or if there is no summary yet, then ""
          });
          
          if(signals.stop) {
            return {};
          }

          await db.threads.where({id:threadId}).modify({currentSummaryHashChain:instructionHashChain});

          // NOTE: prevSummary can be undefined - i.e. no summaries were needed to get messages under the tokenLimitForSummaryAndMessages limit
          return {summary:prevSummary, instructionHash:prevInstructionHash, instructionHashChain, remainingMessages}; // remainingMessages = unsummarized messages (the ones that follow the summary)

        } finally {
          finalize();
        }
      }

      export async function prepareMessagesForBot({messages, onProgressMessage}) {
        // note that we don't need to handle {{user}}/{{char}} stuff in this function because that's just for instruction, reminder, and initial messages. Initial messages have already had {{char}} stuff "rendered" when they were added to the thread.

        if(messages.length === 0) return [];

        let threadId = messages[0].threadId;

        let thread = await db.threads.get(threadId);

        let messageCharacters = await db.characters.where("id").anyOf([...new Set(messages.map(m => m.characterId))]).toArray();
        let characterIdToCharacter = {};
        for(let c of messageCharacters) {
          characterIdToCharacter[c.id] = c;
        }
        characterIdToCharacter[-1] = await getUserCharacterObj(thread.id);
        characterIdToCharacter[-2] = await getSystemCharacterObj(thread.id);

        for(let m of messages) {
          m.message = m.message.replace(/<!--hidden-from-ai-start-->.+?<!--hidden-from-ai-end-->/gs, "");
        }
        
        messages = await renderMessagesForReader({messages, reader:"ai", threadId, onProgressMessage});

        // TODO: not sure that this will work as expected for the "reply with..." function, since the in-place-of-user bot will see the hidden-from-ai messages (like the user would - do we want that?)
        messages = structuredClone(messages).filter(m => {
          if(m.hiddenFrom && m.hiddenFrom.includes("ai")) return false;
          return true;
        });

        messages = messages.map(m => {
          let role;
          if(m.characterId === -1) role = "user";
          else if(m.characterId === -2) role = "system";
          else role = "assistant";

          let name = messageObjToCharacterName(m, {thread, character:characterIdToCharacter[m.characterId]});
     
          if(name === undefined) throw new Error("message name is undefined in prepareMessagesForBot");

          name = name.replaceAll(" ", "_");
          name = name.replace(/[^A-Za-z0-9_\-]/g, ""); // <-- we need to replace invalid characters here since the name could have been set with custom code, and in that case it wouldn't have been validated as happens when name is set in the character editor UI

          return { role, content: m.message+"", name, id: m.id }; // id is used for summary upToMessageId stuff, and tracking the messages that were used in each summary and memory (brain button popup)
        });

        return messages;
      }

      export async function renderMessagesForReader({messages, reader, threadId, onProgressMessage}) {
        // `reader` can be "ai" or "user"

        if(messages.length === 0) return [];

        let thread = await db.threads.get(threadId);
        let aiCharacter = await db.characters.get(thread.characterId);
        let userCharacter = await getUserCharacterObj(threadId);

        if(!aiCharacter.customCode.trim()) return messages;

        // sometimes we need to render messages for a thread that isn't active (e.g. if user clicks thread export, and then we need to compute thread.currentSummaryHashChain because it hasn't been 'lazily' upgraded yet)
        if(!customCodeIframes[threadId] && aiCharacter.customCode.trim()) {
          await createNewCustomCodeIframeForThread(threadId); // this adds iframe as here: customCodeIframes[threadId]
        }

        if(onProgressMessage) onProgressMessage({message:"waiting for custom code iframe..."});
        while(!customCodeIframes[threadId]) {
          await delay(100);
        }
        if(onProgressMessage) onProgressMessage({message:"rendering messages..."});
        let functionText = `async function({messages}) {
          let messagePromises = [];
          // we process messages in parallel, but process handlers for each message in series
          for(let message of messages) {
            messagePromises.push((async function() {
              for(let fn of oc.messageRenderingPipeline) {
                await fn({message, reader:"${reader}"});
              }
            })());
          }
          await Promise.all(messagePromises);
          return messages;
        }`;

        let originalCustomCodeFormatMessages = await messagesToCustomCodeFormat({messages});
        let functionArg = {messages:originalCustomCodeFormatMessages};
        let renderedMessagesInCustomCodeFormat = await sendCustomCodeIframeMessage(threadId, {type:"function", functionText, functionArg});

        let renderedMessages = await messagesFromCustomCodeFormat({messages:renderedMessagesInCustomCodeFormat, originalMessages:messages, threadId});

        if(!renderedMessages[0].variants) {
          throw new Error("reader message rendering shouldn't be stripping properties from messages");
        }

        return renderedMessages;
      }

      const retrievedMemoriesTokenLimitFraction = 0.075;

      async function getTokenLimitForSummaryAndMessages(character, thread) {

        let reminderMessage = character.reminderMessage || "";
        if(typeof thread.character.reminderMessage === "string") {
          reminderMessage = thread.character.reminderMessage;
        }

        let roleInstruction = character.roleInstruction || "";
        if(typeof thread.character.roleInstruction === "string") {
          roleInstruction = thread.character.roleInstruction;
        }

        let maxTokenLimit = (await getMaxSequenceLength());
        let tokenLimit = maxTokenLimit;
        // TODO: let user set aiCharacter.tokenLimit (via oc.character.tokenLimit) here to override this if it's smaller than the model's max token limit
        
        // buffer due to token count being an estimate
        tokenLimit -= Math.round(maxTokenLimit*0.05);

        tokenLimit -= await countTokens(roleInstruction, thread.modelName); // allow for system message tokens
        tokenLimit -= await countTokens( "("+(reminderMessage||"")+")" , thread.modelName); // allow for reminder message tokens
        tokenLimit -= Math.round(maxTokenLimit*0.15); // allow for bot response
        if(await threadHasMemoriesOrLore(thread.id)) {
          tokenLimit -= Math.round(maxTokenLimit*retrievedMemoriesTokenLimitFraction); // allow for retrieved memories
        }
        return tokenLimit;
      }

      // Note: the reason this doesn't just take threadId as a param is because we use it for regenerateMessage() which doesn't necessarily use all messages in a thread, and we also use it for "reply with..." which can use a different AI character

      export async function getBotReply({messages, threadId, replyingCharacter=null, replyInstruction=null, onStreamingReplyChunk, onProgressMessage, signals={}}={}) {
        setCurrentBotReplySignals(signals);

        // NOTE: Currently, if replyingCharacter only overrides the reminder and instruction.
        // This function doesn't currently use the lorebooks of the replyingCharacter, or the modelName, or other stuff.
        // It just swaps the reminder and instruction. But could change this in the future.

        let originalSendButtonDisabledState = $.sendButton.disabled;
        $.sendButton.disabled = true;

        let thread = await db.threads.get(threadId);

        if(replyingCharacter === null) { // replyingCharacter can be passed in to this function and its reminder/instruction/etc. will be used instead of the thread character's 
          replyingCharacter = await db.characters.get(thread.characterId);
        }
        let threadCharacter = await db.characters.get(thread.characterId);
        const userCharacter = await getUserCharacterObj(thread.id);

        let fullMessagesArr = await prepareMessagesForBot({messages, onProgressMessage});

        onProgressMessage({message:"starting..."});
        
        let modelName = thread.modelName;
        
        let tokenLimitForSummaryAndMessages = await getTokenLimitForSummaryAndMessages(replyingCharacter, thread);
        
        console.log("getBotReply - fullMessagesArr:", fullMessagesArr);
        
        let messagesArr = [];
        let numTokensInContext = await countTokensInMessages(fullMessagesArr, modelName);

        let summaryUsed = null;
        let summaryHashUsed = null;
        
        if(numTokensInContext > tokenLimitForSummaryAndMessages) {
          let fitMessagesInContextMethod = await getFitMessagesInContextMethod();
          
          if(fitMessagesInContextMethod === "dropOld") {
            // push messages into messagesArrToSend until total content reaches token limit
            numTokensInContext = 0;
            for(let i = fullMessagesArr.length-1; i >= 0; i--) {
              if(numTokensInContext + fullMessagesArr[i].content.length > tokenLimitForSummaryAndMessages) break;
              messagesArr.unshift(fullMessagesArr[i]);
              numTokensInContext += await countTokensInMessages([fullMessagesArr[i]], modelName);
            }
          } else if(fitMessagesInContextMethod === "summarizeOld") {
            
            // note: we need upToMessageId because this could be a call from regenerateMessage() which doesn't necessarily use all messages in a thread
            // upToMessageId is inclusive.
            let {summary, instructionHash, remainingMessages, skipped} = await computeAndSaveThreadSummaryIfNeeded({threadId, upToMessageId: fullMessagesArr.at(-1).id, onProgressMessage, signals});
            if(signals.stop) return {};
            if(skipped) {
              // the summary failed: no summary this round, so keep only the newest messages that fit (like "dropOld")
              numTokensInContext = 0;
              for(let i = fullMessagesArr.length-1; i >= 0; i--) {
                const t = await countTokensInMessages([fullMessagesArr[i]], modelName);
                if(numTokensInContext + t > tokenLimitForSummaryAndMessages) break;
                messagesArr.unshift(fullMessagesArr[i]);
                numTokensInContext += t;
              }
            } else {
              if(summary === undefined) throw new Error("There should be a summary, since numTokensInContext > tokenLimitForSummaryAndMessages");

              summaryUsed = summary;
              summaryHashUsed = instructionHash;

              messagesArr = remainingMessages;
              messagesArr.unshift({
                role: "system",
                content: "Here's a summary of what happened previously:\n\n"+summary,
                _isSummary: true, // this is used for correct placement of memories (it's deleted before sending to API)
              });
            }
            
          } else {
            throw new Error("Invalid fitIntoContextMethod");
          }
        } else {
          messagesArr = fullMessagesArr.slice(0);
        }

        let messageIdsUsed = [];
        for(let m of messagesArr) {
          if(m._isSummary) continue;
          if(m.id === undefined) throw new Error("Message ID is undefined.");
          messageIdsUsed.push(m.id);
        }

        if(signals.stop === true) {
          return {};
        }

        const authorToRoleMap = {
          ai: "assistant",
          user: "user",
          system: "system",
        };

        let userName = userCharacter.name;
        let replyingCharacterName = replyingCharacter.name;
        let threadCharacterName = thread.character.name ?? threadCharacter.name;
        let systemName = (await getSystemCharacterObj(thread.id)).name;

        let roleInstruction = replyingCharacter.roleInstruction?.trim();
        if(replyingCharacterName === threadCharacterName && thread.character.roleInstruction?.trim()) roleInstruction = thread.character.roleInstruction?.trim();

        if(roleInstruction) {
          let messages = parseMessagesFromTextFormat(roleInstruction);
          if(messages === null) {
            let content = roleInstruction;
            content = content.replaceAll("{{user}}", userName);
            content = content.replaceAll("{{char}}", replyingCharacterName);
            messagesArr.unshift({role:"system", content});
          } else {
            let messagesToAdd = [];
            for(let message of messages) {
              if(message.hiddenFrom?.includes("ai")) continue; // doesn't really make sense to hide from ai in reminder message - this is just to be consistent
              let content = message.content;
              content = content.replaceAll("{{user}}", userName);
              content = content.replaceAll("{{char}}", replyingCharacterName);
              messagesToAdd.push({role:authorToRoleMap[message.author], content});
              // can't just unshift on to messagesArr here because messages would be in wrong order
            }
            messagesArr = [...messagesToAdd, ...messagesArr];
          }          
        }

        let reminderMessage = replyingCharacter.reminderMessage?.trim();
        if(replyingCharacterName === threadCharacterName && thread.character.reminderMessage?.trim()) reminderMessage = thread.character.reminderMessage?.trim();

        if(reminderMessage) {
          let messages = parseMessagesFromTextFormat(reminderMessage);
          if(messages === null) {
            let content = reminderMessage;
            content = content.replaceAll("{{user}}", userName);
            content = content.replaceAll("{{char}}", replyingCharacterName);
            messagesArr.push({role:"system", content, _isReminder:true});
          } else {
            for(let message of messages) {
              if(message.hiddenFrom?.includes("ai")) continue; // doesn't really make sense to hide from ai in reminder message - this is just to be consistent
              let content = message.content;
              content = content.replaceAll("{{user}}", userName);
              content = content.replaceAll("{{char}}", replyingCharacterName);
              messagesArr.push({role:authorToRoleMap[message.author], content, _isReminder:true});
            }
          }          
        }

        for(let m of messagesArr) {
          delete m.id; // id is added by prepareMessagesForBot() because it's needed for some functions (e.g. summarization), but we don't want to send it to the API
        }

        // this is already done in prepareMessagesForBot() but we do it again here to ensure we've removed hidden stuff from reminder message, instruction message, etc.
        for(let m of messagesArr) {
          m.content = m.content.replace(/<!--hidden-from-ai-start-->.+?<!--hidden-from-ai-end-->/gs, "");
        }


        let postReminderMessageContent;
        if(replyingCharacterName !== threadCharacterName || new Set(messagesArr.map(m => m.name)).size > 2) {
          postReminderMessageContent = `The next message will be written by ${replyingCharacterName}.`;
        }
        if(replyInstruction) {
          postReminderMessageContent += ` The next message should be written according to this instruction: ${replyInstruction}.`;
        }
        if(postReminderMessageContent) {
          messagesArr.push({role:"system", content:"("+postReminderMessageContent+")"});
        }


        let memoryIdBatchesUsed = [];
        let loreIdsUsed = [];
        let memoryQueriesUsed = [];

        await ensureThreadEmbeddings(threadId); // old memories/lore get vectors from the current embeddings model
        let loreBookIdEntries = await db.lore.where({bookId:thread.loreBookId}).toArray();
        let loreBookUrlEntries = await db.lore.where("bookUrl").anyOf(threadCharacter.loreBookUrls).toArray();
        let loreEntries = [...loreBookIdEntries, ...loreBookUrlEntries];
        let memories = await db.memories.where({threadId, status:"current"}).toArray();
        memories.sort((a,b) => a.index - b.index);
        if((memories.length > 0 || loreEntries.length > 0) && await embeddingsAvailable()) {
          onProgressMessage({message:"get mem/lore queries"});

          memories.forEach(m => m._type="memory");
          loreEntries.forEach(m => m._type="lore");
          let memoriesAndLore = [...memories, ...loreEntries];

          // NOTE: I replace newlines in messages with spaces because I *think* the AI was getting confused about the structure of the messages
          const messagesToTextFormat = (messages) => messages.filter(m => !m._isReminder).slice(-10).map(m => `[[${m.name || "System"}]]: ${m.content.replace(/\n/g, " ")}`).join("\n\n");
          
          let mostRecentMessage = messagesArr.filter(m => m.role === "user" && !m._isReminder).at(-1);
          if(!mostRecentMessage) mostRecentMessage = messagesArr.at(-1);

          let searchQueries = [];
          
          // get memory search queries:
          let rawResult = await getChatCompletion({
            messages: [
              {role:"user", content: `Here's the list of messages:\n\n${messagesToTextFormat(messagesArr)}\n\n(this is the end of the messages)`},
              // {role:"user", content: `${replyingCharacterName} will reply next. ${replyingCharacterName} is actually an AI/bot who has a database of memories. Please write a list of suggested keyphrases to help ${replyingCharacterName} search their memory database for facts that may be relevant to their reply. Try to surface facts that are relevant to their *very next* message - rephrase/reword keyphrases multiple times if needed. Look for specific entities/things/claims/topics/people/places/questions/etc. in the previous message (the one ending with "...${mostRecentMessage.content.slice(-100)}" and the ones before that) that may be important. Write several rephrasings of important queries. No need to query for stuff that you already know the answer to. Reply with this template:\n\nMEMORY SEARCH KEYPHRASES:\n- <keyphrase 1>\n- <keyphrase 2>\n- ...`},
              // {role:"user", content: `The next message will come from ${replyingCharacterName}. If you were tasked with writing that message as ${replyingCharacterName}, and you had access to a database of ${replyingCharacterName}'s memories, what search queries would you use on that database? Respond with a list of keyphrases that you would use to search the memory database for things that would be useful if you were trying to write an accurate/in-character/correct message as ${replyingCharacterName}. Try to surface facts that are relevant to their *very next* message - rephrase/reword keyphrases multiple times if needed. Look for specific entities/things/claims/topics/people/places/questions/etc. in the previous message (the one ending with "...${mostRecentMessage.content.slice(-100)}" and the ones before that) that may be important. Write several rephrasings of important queries. Try to search the database for things you don't know, but which might be important for writing a reply that makes sense. Reply with this template:\n\nMEMORY SEARCH KEYPHRASES:\n- <keyphrase 1>\n- <keyphrase 2>\n- ...`},
              {role:"user", content: `You are tasked with writing the next message on behalf of ${replyingCharacterName}. However, there is a large database of memories/lore/facts/etc. which you'll need to use to make sure your reply makes sense, and doesn't contradict established facts/lore/memories. Respond with a list of keyphrases that you would like to use to search the database for useful information. Try to surface facts that are relevant to ${replyingCharacterName}'s *very next* message - rephrase/reword keyphrases multiple times if needed. Look for specific entities/things/claims/topics/people/places/questions/etc. in the previous message (the one ending with "...${mostRecentMessage.content.slice(-100)}" and the ones before that) that may be important. Write several rephrasings of important queries. Try to search the database for things you don't know, but which might be important for writing a reply that doesn't contradict established world lore/facts/etc. Reply with this template:\n\nMEMORY SEARCH KEYPHRASES:\n- <keyphrase 1>\n- <keyphrase 2>\n- ...`},
            ],
            modelName,
            temperature: 0.7,
            threadId, // just used to track token usage
            signals,
          });
          if(!rawResult) {
            if(!signals.stop) alert("There was an error getting the memory search queries. Please try again.");
            return {};
          }

          if(signals.stop === true) return {};

          onProgressMessage({message:"got queries"});

          searchQueries.push(...rawResult.trim().split("\n").filter(l => l.startsWith("- ") || l.startsWith(" - ")).map(l => l.trim().replace(/^ ?- /, "").trim()).slice(0, 10));

          searchQueries = searchQueries.map(q => q.replace(/^"(.+)"$/, "$1"));

          console.log(`MEMORY/LORE SEARCH QUERIES:\n${searchQueries.join("\n")}`);

          memoryQueriesUsed.push(...searchQueries);

          onProgressMessage({message:"embed queries"});

          let searchEmbeddings = await embedTexts({textArr:searchQueries, modelName:embeddingModelName});

          if(signals.stop === true) return {};

          const scoreThreshold = 0; // this is zero now because we subtract the average inverseDistance from the score when computing the score
          console.log("memory/lore score threshold:", scoreThreshold);

          onProgressMessage({message:"calc mem/lore scores"});

          for(let entry of memoriesAndLore) {
            if(!entry.embeddings[embeddingModelName]) {
              // embeddings should have been computed during addThread
              if(entry._type === "memory") {
                throw new Error(`memory doesn't have embedding for model ${embeddingModelName}:\ntext:${entry.text}`);
              } else {
                throw new Error(`lore doesn't have embedding for model ${embeddingModelName}:\ntext:${entry.text}\nbookUrl:${entry.bookUrl}\nbookId:${entry.bookId}`);
              }
            }
          }

          for(let entry of memoriesAndLore) {
            if(entry._relevanceScore === undefined) entry._relevanceScore = 0;
            let i = 0;
            for(let searchEmbedding of searchEmbeddings) {
              let multiplier = 1;
              if(i === 0) multiplier = 3; // first search query is likely to be much more relevant (later ones tend to be grasping at straws)
              let inverseDistance = (1 / cosineDistance(searchEmbedding, entry.embeddings[embeddingModelName]));
              let score = (inverseDistance-4) * multiplier; // subtract 4 because that seems to be roughly the average distance between two random embeddings
              entry._relevanceScore += score;
              i++;
            }

            // for debugging:
            if(memoriesAndLore.length < 100) console.log(`score of ${entry._relevanceScore.toFixed(1)} for this ${entry._type} entry: ${entry.text}`);
          }
          
          let relevantMemoriesAndLore = memoriesAndLore.filter(m => m._relevanceScore > scoreThreshold).sort((a, b) => b._relevanceScore - a._relevanceScore);
          console.log("relevant memories/lore:", relevantMemoriesAndLore.slice(0, 1000));

          onProgressMessage({message:"get top mem/lore"});

          let relevantMemories = relevantMemoriesAndLore.filter(m => m._type === "memory");
          let relevantLore = relevantMemoriesAndLore.filter(m => m._type === "lore");
          
          // we create "batches" of memories - i.e. chronologically ordered groups of memories that are relevant and adjacent
          // use top memories as "seeds" for each batch:
          // CAUTION: We need to `slice(0, 20)` not to stay under token limit (we drop them later if there are too many), but because we extend batches based on adjacent memories that occur in `memoryBatches`, and that can result in a looonng loop if we include every memory as a batch.
          let memoryBatches = relevantMemories.slice(0, 20).sort((a,b) => a.index-b.index).map(m => ({memories:[m], seedMemory:m}));
          memoryBatches.sort((a,b) => b.seedMemory._relevanceScore - a.seedMemory._relevanceScore);

          let maxMemoryIndex = memories.at(-1)?.index ?? 0;
          let minMemoryIndex = memories[0]?.index ?? 0; // note: the term `index` is actually a misnomer here - should be `order` or something, since the `status:"noncurrent"` memories can create gaps in the `status:"current"` memories.

          for(let i = 0; i < memoryBatches.length; i++) {
            let batch = memoryBatches[i];
            let numPreviousAdded = 0;
            let numNextAdded = 0;
            let numPreviousToAdd = 1;
            let numNextToAdd = 1;
            let addedNext;
            let addedPrevious;
            while(true) {
              if(batch.memories.length >= 1+numPreviousToAdd+numNextToAdd) break;
              addedNext = false;
              addedPrevious = false;

              if(numNextAdded < numNextToAdd) {
                let lastMemory = batch.memories.at(-1);
                if(lastMemory === undefined) debugger;
                let mI = memories.findIndex(m => m === lastMemory);
                if(memories[mI+1]) {
                  batch.memories.push(memories[mI+1]);
                  addedNext = true;
                  numNextAdded++;
                }
              }

              if(numPreviousAdded < numPreviousToAdd) {
                let firstMemory = batch.memories[0];
                if(firstMemory === undefined) debugger;
                let mI = memories.findIndex(m => m === firstMemory);
                if(memories[mI-1]) {
                  batch.memories.unshift(memories[mI-1]);
                  addedPrevious = true;
                  numPreviousAdded++;
                }
              }

              // if we added a nextMemory or previousMemory that's the same as one of the seeds in the batches that
              // we haven't processed yet, then we should remove that batch and widen the limits on this batch
              if(addedNext) {
                let lastMemory = batch.memories.at(-1);
                let batchToRemove = memoryBatches.slice(i+1).find(b => b.seedMemory.id === lastMemory.id);
                if(batchToRemove) {
                  memoryBatches.splice(memoryBatches.indexOf(batchToRemove), 1);
                  numNextToAdd++;
                }
              }
              if(addedPrevious) {
                let firstMemory = batch.memories[0];
                let batchToRemove = memoryBatches.slice(i+1).find(b => b.seedMemory.id === firstMemory.id);
                if(batchToRemove) {
                  memoryBatches.splice(memoryBatches.indexOf(batchToRemove), 1);
                  numPreviousToAdd++;
                }
              }

              if(!addedNext && !addedPrevious) break;
            }
          }

          for(let batch of memoryBatches) {
            // use the max rather than the mean, because the memories around a SUPER-relevant memory could be irrelevant (at least, score-wise) and thus drag it down
            batch._relevanceScore = batch.memories.reduce((max, m) => Math.max(max, m._relevanceScore), -99999999);
          }
          memoryBatches.sort((a,b) => b._relevanceScore - a._relevanceScore);
          relevantLore.sort((a,b) => b._relevanceScore - a._relevanceScore);

          console.log("memoryBatches:", memoryBatches.slice(0));
          console.log("relevantLore:", relevantLore.slice(0));
          if(memoryBatches.length > 0 || relevantLore.length > 0) {
            
            let retrievalPrefixText = `Some potentially helpful things/facts/happenings that may or may not be relevant:`;
            let memoryPrefixText = `# Some stuff that happened previously:\n`;
            let lorePrefixText = `# A fact or piece of world 'lore':\n`;
            let memoryJoinerText = ` → `;

            const createMemoriesAndLoreMessageContent = () => {
              if(memoryBatches.length === 0 && relevantLore.length === 0) return "";

              let chunks = [retrievalPrefixText];
              if(memoryBatches.length > 0) {
                for(let batch of memoryBatches) {
                  chunks.push(`${memoryPrefixText}${batch.memories.map(m => m.text).join(memoryJoinerText)}`);
                }
              }
              if(relevantLore.length > 0) {
                for(let entry of relevantLore) {
                  chunks.push(`${lorePrefixText}${entry.text}`);
                }
              }
              return chunks.join("\n\n");
            };

            onProgressMessage({message:"dropping mem/lore"});
            await delay(10); // to ensure progress message is rendered in case of infinite loop below - helpful for bug reports

            for(let batch of memoryBatches) {
              for(let memory of batch.memories) {
                memory._tokenCount = await countTokens(memory.text, modelName);
              }
            }
            for(let entry of relevantLore) {
              entry._tokenCount = await countTokens(entry.text, modelName);
            }
            let retrievalPrefixTextTokenCount = await countTokens(retrievalPrefixText, modelName);
            let memoryPrefixTextTokenCount = await countTokens(memoryPrefixText, modelName);
            let lorePrefixTextTokenCount = await countTokens(lorePrefixText, modelName);
            let memoryJoinerTokenCount = await countTokens(memoryJoinerText, modelName);

            function countTokensInRetrievalText() {
              let tokensInPrefixes = retrievalPrefixTextTokenCount + memoryPrefixTextTokenCount*memoryBatches.length + lorePrefixTextTokenCount*relevantLore.length;
              let tokensInMemories = memoryBatches.reduce((count, b) => count + b.memories.reduce((count, m) => count+m._tokenCount, 0), 0);
              let tokensInLore = relevantLore.reduce((count, e) => count + e._tokenCount, 0);
              let tokensInJoiners = memoryJoinerTokenCount*(memoryBatches.length-1);
              return tokensInPrefixes + tokensInMemories + tokensInLore + tokensInJoiners;
            }

            let retrievalTextTokenCount;

            function dropBatchOrMemoryFromBatch() {
              let b = memoryBatches.pop();
              let tokensInDroppedBatch = b.memories.reduce((count, m) => count+m._tokenCount, 0);
              if(tokensInDroppedBatch > 0.3*retrievalTextTokenCount) {
                // if the dropped batch is a significant fraction of the total, then we should just drop one memory from it instead - the one from either end that has lowest score
                if(b.memories.at(0)._relevanceScore < b.memories.at(-1)._relevanceScore) {
                  b.memories.shift();
                } else {
                  b.memories.pop();
                }
                if(b.memories.length > 0) {
                  memoryBatches.push(b);
                }
              }
            }
            
            // drop worst entries/batches until we're under token limit allocated to memories:
            while(1) {
              retrievalTextTokenCount = await countTokensInRetrievalText();
              if(retrievalTextTokenCount < retrievedMemoriesTokenLimitFraction * (await getMaxSequenceLength())) {
                break;
              }

              if(relevantLore.length === 0) {
                dropBatchOrMemoryFromBatch();
              } else if(memoryBatches.length === 0) {
                relevantLore.pop();
              } else {
                if(memoryBatches.at(-1)._relevanceScore < relevantLore.at(-1)._relevanceScore) dropBatchOrMemoryFromBatch();
                else if(memoryBatches.at(-1)._relevanceScore >= relevantLore.at(-1)._relevanceScore) relevantLore.pop();
                else throw new Error("This shouldn't happen - weird relevance score bug while dropping memories/lore.");
              }
            }
            // put memoryBatches in chronological order:
            memoryBatches.sort((a,b) => a.seedMemory.id - b.seedMemory.id);
            if(memoryBatches.length > 0 || relevantLore.length > 0) {

              // batch merging:
              for(let i = 0; i < memoryBatches.length; i++) {
                let batch = memoryBatches[i];
                // if any of the memories in this batch are in the next batch, then we should remove the overlapping memories from the next batch and then add the remaining memories to this batch:
                let nextBatch = memoryBatches[i+1];
                if(nextBatch) {
                  let memoryIdsInThisBatch = batch.memories.map(m => m.id);
                  let memoryIdsInNextBatch = nextBatch.memories.map(m => m.id);
                  let thereAreOverlappingMemories = memoryIdsInThisBatch.some(id => memoryIdsInNextBatch.includes(id));
                  if(thereAreOverlappingMemories) {
                    // add the non-overlapping memories to this batch:
                    batch.memories.push(...nextBatch.memories.filter(m => !memoryIdsInThisBatch.includes(m.id)));
                    // as a quick sanity check, ensure that all memory.index values are larger than the previous one:
                    for(let j = 1; j < batch.memories.length; j++) {
                      if(batch.memories[j].index <= batch.memories[j-1].index) {
                        console.error("memory.index values are not in chronological order - during memory batch merging");
                        debugger; // this shouldn't happen
                      }
                    }
                    // remove next batch:
                    memoryBatches.splice(i+1, 1);
                    // we need to re-check this batch against the next batch, so decrement i:
                    i--;
                  }
                }
              }

              memoryIdBatchesUsed = memoryBatches.map(b => b.memories.map(m => m.id));
              loreIdsUsed = relevantLore.map(l => l.id);

              if(memoryIdBatchesUsed.flat().filter(id => id === undefined).length > 0) {
                debugger; // this shouldn't happen
              }

              let summaryMessageIndex = messagesArr.findIndex(m => m._isSummary);
              let content = createMemoriesAndLoreMessageContent();
              if(content) {
                let memoriesMessage = {role:"system", content};
                if(summaryMessageIndex === -1) {
                  // this can happen if the user has manually added memories before the summarization stuff has started
                  messagesArr.unshift(memoriesMessage);
                } else {
                  // insert memories message after summary message:
                  messagesArr.splice(summaryMessageIndex+1, 0, memoriesMessage);
                }
              }
            }
          }
        }

        if(signals.stop === true) {
          return {};
        }

        for(let message of messagesArr) {
          // prefix speaker name so the model can tell characters apart (chat templates usually ignore the `name` field)
          if(!message._isReminder && !message._isSummary && message.name && (message.role === "assistant" || message.role === "user") && typeof message.content === "string" && !message.content.startsWith(message.name + ": ")) {
            message.content = message.name + ": " + message.content;
          }
          // _isSummary and _isReminder are used above for memory stuff
          if(message._isSummary !== undefined) delete message._isSummary;
          if(message._isReminder !== undefined) delete message._isReminder;
        }

        onProgressMessage({message:"querying api..."});

        console.log("getBotReply - messagesArr:", messagesArr);

        let modelObj = getModelObj(modelName);
        let completionUrl = await getCompletionUrl(modelObj);

        async function handleStreamingResponse(reader) {
          result = ""; // `result` comes from parent scope
          let chunkI = 0;
          let prevText = null;
          let textBuffer = "";
          let rawSample = ""; // first part of the raw stream, logged if nothing could be parsed
          const streamId = (await sha256Text(Math.random().toString()+Math.random().toString())).slice(0, 16);

          function processLine(line) {
            if(!line.trim()) return;
            if(line.startsWith("data: ")) line = line.slice(6);
            if(line === "[DONE]") return;

            let json;
            try {
              json = JSON.parse(line);
            } catch(e) {
              alert(`The streaming API response had some invalid JSON:\n\n${line}\n\n---\n\n${textBuffer}`);
              console.error(e, line, textBuffer);
              return;
            }
            let text;

            if(json.choices[0].text !== undefined) { // this indicates that we're streaming from a 'completion' (non-chat) model
              text = json.choices[0].text;
              if(chunkI===0) text = text.trimStart(); // trimStart due to the way we prompt 'completion' models (we show messages with a space after `[name]:`)
            } else {
              if(!json.choices[0].delta?.content) return; // role-only first chunk and empty final chunk have no content (some servers, e.g. koboldcpp, may send role and content together, so do not skip on role)
              text = json.choices[0].delta.content;
            }
            
            result += text;
            onStreamingReplyChunk({text, isFirst:chunkI===0});

            // we keep the StreamingMessageChunk events "one step behind" so that we can set last:true on the last chunk
            if(prevText === null) {
              prevText = text;
            } else {
              triggerStreamingMessageChunkCustomCodeEvent(threadId, {text:prevText, index:chunkI-1, last:false, streamId});
              prevText = text;
            }

            chunkI++;
          }

          while(true) {
            const res = await reader?.read();
            if(res?.done) {
              // process all remaining lines:
              for(let line of textBuffer.split("\n")) {
                processLine(line);
              }
              break;
            }
            if(chunkI === 0 && res?.value.trim().startsWith("{")) { // errors don't start with 'data'
              let json = JSON.parse(res.value);
              if(!signals.stop) alert("Error streaming message:\n\n"+JSON.stringify(json.error ?? json, null, 2));
              break;
            } else {
              textBuffer += res.value;
              if(rawSample.length < 2000) rawSample += res.value;

              // keep consuming up to first new line while a newline exists:
              while(textBuffer.indexOf("\n") !== -1) {
                let newLineIndex = textBuffer.indexOf("\n");
                let line = textBuffer.slice(0, newLineIndex);
                textBuffer = textBuffer.slice(newLineIndex+1);
                processLine(line);
              }
            }
            if(signals.stop === true) {
              break;
            }
          }
          if(chunkI === 0 && !signals.stop) console.warn("[streaming] no text could be read from the response. Start of raw stream:", rawSample);
          triggerStreamingMessageChunkCustomCodeEvent(threadId, {text:prevText, index:chunkI-1, last:true, streamId});
        }


        let modelType = modelObj.type;
        if(!modelType) throw new Error("modelType is undefined for model "+modelName);
        let getStreamingResponse = threadCharacter.streamingResponse;

        let result = undefined;
        let apiTokenUsage;

        let headers = {"Content-Type": "application/json"};

        let abortController = new AbortController();
        let abortSignal = abortController.signal;
        let abortCheckInterval = setInterval(() => {
          if(signals.stop) {
            abortController.abort();
            clearInterval(abortCheckInterval);
          }
        }, 100);
        setTimeout(() => {
          clearInterval(abortCheckInterval); // hacky, but just in case this code below throws an error before it reaches the clearInterval
        }, 1000*60*10) // <-- must be longer than the longest possible response time

        if(modelType === "chat-completion") {

          let tokensInPrompt = await countTokensInMessages(messagesArr, modelName);

          let data = {
            model: modelName,
            messages: messagesArr,
            temperature: await getTemperature(),
            banned_tokens: replyBannedTokens,
          };
          if(replyingCharacter.topP) data.top_p = replyingCharacter.topP;
          if(replyingCharacter.frequencyPenalty) data.frequency_penalty = replyingCharacter.frequencyPenalty;
          if(replyingCharacter.presencePenalty) data.presence_penalty = replyingCharacter.presencePenalty;
          if(replyingCharacter.stopSequences && replyingCharacter.stopSequences.length > 0) data.stop = replyingCharacter.stopSequences;

          let maxTokensPerMessage = await getMaxTokensPerMessage();
          if(maxTokensPerMessage) {
            // note that the chat completion endpoint defaults to unlimited max_tokens (i.e. uses [up to] the full context size), so we only need to mess with it if the user has set a limit
            let max_tokens = Math.round(((await getMaxSequenceLength()) - tokensInPrompt) * 0.95); // *0.95 just to add a bit of a buffer in case of a few off-by-one errors, or whatever
            if(max_tokens > maxTokensPerMessage) {
              max_tokens = maxTokensPerMessage;
            }
            data.max_tokens = max_tokens;
          }

          if(getStreamingResponse) {
            data.stream = true;
            apiTokenUsage = {prompt:tokensInPrompt, completion:0, total:tokensInPrompt};
            
            let response = await fetch(completionUrl, {
              headers,
              body: JSON.stringify(data),
              method: "POST",
              signal: abortSignal,
            }).catch(e => {
              if(!signals.stop) {
                if(e.stack.toString().toLowerCase().includes("failed to fetch")) alert("Could not reach the server. Make sure koboldcpp is running and that the server address in settings is correct.\n\ngetChatCompletion: "+e.stack);
                else alert("getBotReply > modelType:chat:streaming > fetch: \n\n"+e.stack);
              }
            });
            
            if(response) { // <-- e.g. request was aborted by user
              const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
              await handleStreamingResponse(reader).catch(e => {  // this appends chunks to the `result` variable
                if(!signals.stop) alert("getBotReply > modelType:chat > handleStreamingResponse:\n\n"+e.stack);
              });
              apiTokenUsage.completion += await countTokens(result, modelName);
              apiTokenUsage.total += await countTokens(result, modelName);
            }
            
          } else {
            let json = await fetch(completionUrl, {
              method: 'POST',
              headers,
              body: JSON.stringify(data),
              signal: abortSignal,
            }).then(r => r.json()).catch(e => {
              if(!signals.stop) {
                if(e.stack.toString().toLowerCase().includes("failed to fetch")) alert("Could not reach the server. Make sure koboldcpp is running and that the server address in settings is correct.\n\ngetChatCompletion: "+e.stack);
                else alert("getBotReply > modelType:chat:non-streaming > fetch: \n\n"+e.stack);
              }
            });

            if(json?.error) {
              console.error(json.error);
              if(!signals.stop) alert(`Error during getBotReply:\n` + (openAiErrorTypeToReadableError[json.error.type] ? openAiErrorTypeToReadableError[json.error.type] : JSON.stringify(json.error, null, 2)+"\n\nPlease screenshot this error and share on our Discord server or Github."));
            }
            if(json?.usage) {
              apiTokenUsage = {prompt:json?.usage.prompt_tokens, completion:json?.usage.completion_tokens, total:json?.usage.total_tokens};
            }
            result = json?.choices?.[0].message.content;
          }

        } else {

          let promptIntro = `Below are some message logs between ${replyingCharacterName} and other characters. Some messages are "System" messages which do not originate from any character.\n\nThe chat begins now:\n\n\n\n`;
          let prompt = promptIntro + messagesArr.map(m => (m.role=="user"?`[[${m.name ?? userName}]]: `:m.role=="system"?`[[SYSTEM]]: `:`[[${m.name}]]: `)+m.content).join("\n\n") + `\n\n[[${replyingCharacterName}]]:`;
          
          // davinci *requires* max_tokens else it defaults to 16 (unlike turbo which defaults to infinity)
          let max_tokens = Math.round(((await getMaxSequenceLength()) - await countTokens(prompt, modelName)) * 0.95); // *0.95 just to add a bit of a buffer in case of a few off-by-one errors, or whatever
          
          let maxTokensPerMessage = await getMaxTokensPerMessage();
          if(maxTokensPerMessage && max_tokens > maxTokensPerMessage) {
            max_tokens = maxTokensPerMessage;
          }

          let data = {
            model: modelName,
            prompt,
            temperature: await getTemperature(),
            stop: [`\n\n[[`],
            max_tokens,  // see note above
            banned_tokens: replyBannedTokens,
          };
          if(replyingCharacter.topP) data.top_p = replyingCharacter.topP;
          if(replyingCharacter.frequencyPenalty) data.frequency_penalty = replyingCharacter.frequencyPenalty;
          if(replyingCharacter.presencePenalty) data.presence_penalty = replyingCharacter.presencePenalty;
          if(replyingCharacter.stopSequences && replyingCharacter.stopSequences.length > 0) data.stop.push(...replyingCharacter.stopSequences);

          if(getStreamingResponse) {
            data.stream = true;
            let tokensInPrompt = await countTokensInMessages(messagesArr, modelName);
            apiTokenUsage = {prompt:tokensInPrompt, completion:0, total:tokensInPrompt};

            let response = await fetch(completionUrl, {
              headers,
              body: JSON.stringify(data),
              method: "POST",
              signal: abortSignal,
            }).catch(e => {
              if(!signals.stop) {
                if(e.stack.toString().toLowerCase().includes("failed to fetch")) alert("Could not reach the server. Make sure koboldcpp is running and that the server address in settings is correct.\n\ngetChatCompletion: "+e.stack);
                else alert("getBotReply > modelType:general:streaming > fetch: \n\n"+e.stack);
              }
            });
            
            if(response) { // <-- e.g. request was aborted by user
              const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
              await handleStreamingResponse(reader).catch(e => {  // this appends chunks to the `result` variable
                if(!signals.stop) alert("getBotReply > modelType:chat > handleStreamingResponse:\n\n"+e.stack);
              });
              apiTokenUsage.completion += await countTokens(result, modelName);
              apiTokenUsage.total += await countTokens(result, modelName);
            }

          } else {
            let json = await fetch(completionUrl, {
              method: "POST",
              headers,
              body: JSON.stringify(data),
              signal: abortSignal,
            }).then(r => r.json()).catch(e => {
              if(!signals.stop) {
                if(e.stack.toString().toLowerCase().includes("failed to fetch")) alert("Could not reach the server. Make sure koboldcpp is running and that the server address in settings is correct.\n\ngetChatCompletion: "+e.stack);
                else alert("getBotReply > modelType:general:non-streaming > fetch: \n\n"+e.stack);
              }
            });
            
            if(json?.error) {
              console.error(json.error);
              if(!signals.stop) alert(`Error during getBotReply:\n` + (openAiErrorTypeToReadableError[json.error.type] ? openAiErrorTypeToReadableError[json.error.type] : JSON.stringify(json.error, null, 2)+"\n\nPlease screenshot this error and share on our Discord server or Github."));
            }

            if(json?.usage) {
              apiTokenUsage = {prompt:json?.usage.prompt_tokens, completion:json?.usage.completion_tokens, total:json?.usage.total_tokens};
            }
            result = json?.choices?.[0].text.trim();
          }
        }

        onProgressMessage({message:"finished"});

        // sometimes the gpt-turbo / chat models prefix messages with "characterName:"
        if(result && result.startsWith(`${replyingCharacterName}:`)) {
          result = result.slice(replyingCharacterName.length+1).trim();
        }

        clearInterval(abortCheckInterval);

        $.sendButton.disabled = originalSendButtonDisabledState;

        if(typeof result === "string") result = cleanReplyText(result, {final:true}); // quotes, newlines, dashes (see reply-clean.js)
        return {message:result, memoryIdBatchesUsed, loreIdsUsed, summaryHashUsed, memoryQueriesUsed, messageIdsUsed};
      }
