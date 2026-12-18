// Character custom code: sandboxed iframes, the message bridge, and conversion of messages to/from the custom code format.
import { applyObjectOverrides, objectKeysAndTypesAreValid } from './data.js';
import { db } from './db.js';
import { $, hideEl, showEl } from './dom.js';
import { getChatCompletion } from './llm.js';
import { activeThreadId, botIsCurrentlyReplyingPromise } from './state.js';
import { createMessageObj, getSystemCharacterObj, getUserCharacterObj, messageObjToCharacterName, safelyDeleteMessagesByIds } from './store.js';
import { dedent } from './text.js';
import { countTokens, countTokensInMessages } from './tokens.js';
import { isMobile } from './app.js';
import { createTypingIndicatorHtml, renderMessageFeed } from './feed.js';
import { renderThreadList } from './threads.js';

      export async function messagesToCustomCodeFormat({messages, thread}) {
        if(messages.length === 0) return [];
        if(!thread) {
          thread = await db.threads.get(messages[0].threadId);
        }

        let characters = await db.characters.where("id").anyOf([...new Set(messages.map(m => m.characterId))]).toArray();
        let characterIdToCharacter = {};
        for(let c of characters) {
          characterIdToCharacter[c.id] = c;
        }
        characterIdToCharacter[-1] = await getUserCharacterObj(thread.id);
        characterIdToCharacter[-2] = await getSystemCharacterObj(thread.id);

        messages = structuredClone(messages);
        messages = messages.map((m, i) => {
          let author;
          if(m.characterId == -1) author = "user";
          else if(m.characterId == -2) author = "system";
          else author = "ai";

          let name = messageObjToCharacterName(m, {thread, character:characterIdToCharacter[m.characterId]});
          
          let hiddenFrom = m.hiddenFrom || [];

          // note: we need to pass `id` to custom code because it's used in stuff like renderMessagesForReader - we could map the ids to "public" ones, but it's probably not necessary
          return {id:m.id, author, content:m.message, hiddenFrom, expectsReply:m.expectsReply, name, scene:m.scene, avatar:m.avatar, customData:m.customData, wrapperStyle:m.wrapperStyle, wrapperStyle:m.wrapperStyle, instruction:m.instruction};
        });
        return messages;
      }

      export async function messagesFromCustomCodeFormat({messages, originalMessages, threadId}) {
        messages = structuredClone(messages);

        let thread = await db.threads.get(threadId);
        let threadCharacter = await db.characters.get(thread.characterId);
        let userCharacter = await getUserCharacterObj(thread.id);
        
        let messageCharacters = await db.characters.where("id").anyOf([...new Set(originalMessages.map(m => m.characterId))]).toArray();
        let characterIdToCharacter = {};
        for(let c of messageCharacters) {
          characterIdToCharacter[c.id] = c;
        }
        characterIdToCharacter[-1] = await getUserCharacterObj(thread.id);
        characterIdToCharacter[-2] = await getSystemCharacterObj(thread.id);

        let messageIdToCharacterName = {};
        for(let m of originalMessages) {
          messageIdToCharacterName[m.id] = messageObjToCharacterName(m, {thread, character:characterIdToCharacter[m.characterId]});
        }
        
        // NOTE: originalMessages is needed to "hydrate" the messages with any missing data, assuming that `messages` have `id`s (which they might not, since custom code can completely overwrite messages)
        let allOriginalMessageKeys = [...new Set(originalMessages.map(m => Object.keys(m)).flat())];
        let idToOriginalMessage = {};
        for(let m of originalMessages) {
          idToOriginalMessage[m.id] = m;
        }

        let doneSceneWarning = false;
        let doneAvatarWarning = false;

        messages = messages.map(m => {
          let originalMessage = idToOriginalMessage[m.id];

          m.characterId = -2; // default to 'system'
          if(m.author == "ai") m.characterId = originalMessage?.characterId ?? threadCharacter.id;
          if(m.author == "user") m.characterId = -1;
          delete m.author;

          if(originalMessage) {
            // if they didn't change the name, and the original name was 'null' (which is the case for 'normal' messages - i.e. messages which don't overwrite the name of the character), then we delete the name
            let nameThatWasSentToCustomCode = messageIdToCharacterName[m.id];
            if(!originalMessage.name && m.name === nameThatWasSentToCustomCode) {
              delete m.name;
            }
          }

          if(!Array.isArray(m.hiddenFrom)) {
            m.hiddenFrom = [];
          }
          m.hiddenFrom = m.hiddenFrom.filter(h => h==="ai" || h==="user");
          
          if(![true, false, undefined].includes(m.expectsReply)) {
            m.expectsReply = undefined;
          }
          
          if(m.scene) {
            let exampleStructure = {background:{url:"", filter:""}};
            let matches = objectKeysAndTypesAreValid(m.scene, exampleStructure);
            if(!matches) {
              if(!doneSceneWarning) alert(`Invalid scene object produced by custom code. Please ensure structure and types are valid. Here's your object:\n\n${JSON.stringify(m.scene, null, 2)}\n\nAnd here's an example structure with valid types:\n\n${JSON.stringify(exampleStructure, null, 2)}\n\nYou don't need to include all properties - you just need to make sure that you don't include invalid ones, and that the types of the ones you include are valid.`);
              doneSceneWarning = true;
              m.scene = null;
            }
          } else {
            m.scene = null;
          }

          if(m.avatar) {
            let exampleStructure = {url:"", shape:"", size:0};
            let matches = objectKeysAndTypesAreValid(m.avatar, exampleStructure);
            if(!matches) {
              debugger;
              if(!doneAvatarWarning) alert(`Invalid avatar object produced by custom code. Please ensure structure and types are valid. Here's your object:\n\n${JSON.stringify(m.avatar, null, 2)}\n\nAnd here's an example structure with valid types:\n\n${JSON.stringify(exampleStructure, null, 2)}\n\nYou don't need to include all properties - you just need to make sure that you don't include invalid ones, and that the types of the ones you include are valid.`);
              doneAvatarWarning = true;
              m.avatar = {};
            }
          } else {
            m.avatar = {};
          }

          // note: it's possible for m.id to be undefined, since custom code can completely replace messages
          // but if it does exist, then we 'rehydrate' it with private data based on the `id`
          if(m.id) {
            let originalMessage = idToOriginalMessage[m.id];
            if(originalMessage) {
              for(let key of allOriginalMessageKeys) {
                // if original message had it, and new one doesn't, then we add it to the new one
                if(originalMessage.hasOwnProperty(key) && !m.hasOwnProperty(key)) {
                  m[key] = originalMessage[key];
                }
              }
            } else {
              // It's possible for the custom code to produce a message with an id that doesn't exist in the original messages because it could have "held on" to a message that existed earlier, but which not longer exists, and then pushed that on to the oc.thread.messages array layer.
              // In this case we just delete the id so that a new one message object will be generated.
              // The new message object will not inherit any of the properties of the old one, which is fine.
              delete m.id;
            }
          }

          m.threadId = threadId;
          m.message = m.content+"";
          delete m.content;
          m.wrapperStyle = (m.wrapperStyle ?? "")+"";
          m.instruction = (!m.instruction || !(m.instruction+"").trim()) ? null : m.instruction+"";

          let obj = createMessageObj(m);
          obj.id = m.id; // see messagesToCustomCodeFormat for why we need ids
          return obj;
        });

        return messages;
      }

      // db naming --> public custom code API naming
      const characterPropertiesVisibleToCustomCode = {
        name: "name",
        avatar: "avatar",
        roleInstruction: "roleInstruction",
        reminderMessage: "reminderMessage",
        initialMessages: "initialMessages",
        customCode: "customCode",
        temperature: "temperature",
        topP: "topP",
        frequencyPenalty: "frequencyPenalty",
        presencePenalty: "presencePenalty",
        // bestOf: "bestOf",
        // maxTokens: "maxTokens",
        stopSequences: "stopSequences",
        modelName: "modelName",
        // note: we DO NOT expose `character.userCharacter` (and same for character.systemCharacter) - custom code instead edits thread.userCharacter, which is a copy of character.userCharacter that's created at the start of a new thread
        // scene: "scene", // not exposing `scene` yet because I think it should probably be like userCharacter - i.e. instantiated as a thread property. but devs can edit scene by adding to messages anyway so no rush here.
        streamingResponse: "streamingResponse",
        customData: "customData",
        maxTokensPerMessage: "maxTokensPerMessage",
      };

      export const customCodeIframes = {}; // threadId -> iframe

      export async function createNewCustomCodeIframeForThread(threadId) {

        let thread = await db.threads.get(threadId);
        let character = await db.characters.get(thread.characterId);
        let customCode = (await db.characters.get(thread.characterId)).customCode || "";

        if(customCodeIframes[threadId]) {
          delete customCodeIframes[threadId];
        }

        let iframe = document.createElement("iframe");

        let pageLoadId = Math.random().toString();
        let iframeLoadPromise = new Promise((resolve, reject) => {
          function handler(e) {
            if(e.data._id === pageLoadId) {
              resolve();
              window.removeEventListener("message", handler);
            }
          }
          window.addEventListener("message", handler);
        });

        iframe.setAttribute("sandbox", "allow-scripts");
        // we MUST NOT set display:none here, because otherwise window.innerWidth/innerHeight are zero on init, which can confuse plugin devs.
        // instead we set opacity:0 and pointer-events:none, and then switch to display:none after load.
        iframe.style.cssText = "border:0; width:100%; height:100%; pointer-events:none; opacity:0; display:absolute; background:var(--background);";
        iframe.dataset.threadId = threadId;
        
        // let floatingWindow = createFloatingWindow({header:character.name, closeButtonAction:"hide"});
        // floatingWindow.bodyEl.appendChild(iframe);
        // floatingWindow.hide();

        $.customCodeIframeCtn.appendChild(iframe);
        customCodeIframes[threadId] = iframe;

        let srcDoc = dedent(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width">
          <base target="_blank">
        </head>
        <body>
        <script type="module">
          window.___dataInitializationFINISHED_836283628 = false;

          // Proxy fetch to remove CORS restrictions
          const proxyHandler = {
            apply: async function (target, thisArg, argumentsList) {
              let url;
              if(typeof argumentsList[0] === "object") url = argumentsList[0].url;
              else url = argumentsList[0];

              if(url.startsWith("blob:") || url.startsWith("data:")) return target.call(thisArg, ...argumentsList);

              let origin = new URL(url).origin;

              // for performance, exclude some CDNs that don't need CORS proxying
              if(
                origin.endsWith("jsdelivr.net")
                || origin.endsWith("catbox.moe")
                || (origin.endsWith("huggingface.co") && url.includes("/resolve/"))
                || origin === "https://raw.githubusercontent.com"
              ) {
                return target.call(thisArg, ...argumentsList);
              }

              // Note: This proxy server's code is public - you can see the code here: https://replit.com/@joe64/opencharacters-cors-proxy
              // It's what allows characters to make arbitrary requests to resources on the internet.
              // DO NOT use this URL directly in your code. The URL may change in future and your code will break.
              // Just use 'fetch' as normal and this proxy will be used automatically.
              // Note: I was originally trying a normal fetch and then only falling back to this CORS proxy if it failed, but the problem with that is that this would hit the endpoint twice, which may have side effects, and the user might not want that.
              // I may eventually have to add manual "exemptions" to skip proxying certain URLs that don't need it - like huggingface models, for example, since we could start to become bandwidth limited.
              // EDIT: Moved to Glitch since Replit raised prices to an absurd $6/month for a 0.25 vCPU machine in Jan 2024 (no more "Always On" machines - only "Deployments" now).
              const proxiedUrl = "https://opencharacters-cors-proxy.glitch.me?url=" + encodeURIComponent(url);
              try {
                if(typeof argumentsList[0] === "object") {
                  argumentsList[0] = new Request(proxiedUrl, argumentsList[0]);
                  return target.call(thisArg, ...argumentsList);
                } else {
                  return target.call(thisArg, proxiedUrl, ...argumentsList.slice(1));
                }
              } catch(e) {
                console.error(e);
                return target.call(thisArg, ...argumentsList); // try unproxied if proxied fails
              }
            },
          };
          const originalFetch = window.fetch;
          window.fetch = new Proxy(fetch, proxyHandler);

          (function() {
            let userHandlers = {
              messageadded: [],
              messageedited: [],
              messagedeleted: [],
              messageinserted: [],
              streamingmessagechunk: [],
              streamingmessage: [],
            };
            let dataChangedByCustomCode = false;
            let dataSnapshotWhenLastSentToMainThread = null;
            
            window.oc = {
              thread: Object.seal({
                name: undefined,
                messages: [],
                userCharacter: Object.seal({
                  name: undefined,
                  avatar: Object.seal({
                    url: undefined,
                    size: undefined,
                    shape: undefined,
                  }),
                }),
                systemCharacter: Object.seal({
                  name: undefined,
                  avatar: Object.seal({
                    url: undefined,
                    size: undefined,
                    shape: undefined,
                  }),
                }),
                character: Object.seal({
                  name: undefined,
                  avatar: Object.seal({
                    url: undefined,
                    size: undefined,
                    shape: undefined,
                  }),
                  reminderMessage: undefined,
                  roleInstruction: undefined,
                }),
                customData: null,
                messageWrapperStyle: null,
                on: function(eventName, callback) {
                  userHandlers[eventName.toLowerCase()].push(callback);
                },
                off: function(eventName, callback) {
                  let i = userHandlers[eventName.toLowerCase()].indexOf(callback);
                  if(i !== -1) userHandlers[eventName.toLowerCase()].splice(i, 1);
                },
                once: function(eventName, callback) {
                  let handler = function() {
                    callback.apply(this, arguments);
                    this.off(eventName, handler);
                  }.bind(this);
                  this.on(eventName, handler);
                },
              }),
              character: Object.seal({
              ${Object.values(characterPropertiesVisibleToCustomCode).map(prop => `
                ${prop}: null,
              `).join("\n")}
                avatarUrl: null, // for backwards-compat
              }),
              window: Object.seal({
                show: function(args={}) {
                  window.parent.postMessage({type:"showWindow", threadId:${threadId}, args}, "*");
                },
                hide: function(args={}) {
                  window.parent.postMessage({type:"hideWindow", threadId:${threadId}, args}, "*");
                },
              }),
              //getCompletion: async function(options) {
              //  let data = {type:"getCompletion", options};
              //  return callParentWindow(data);
              //},
              getChatCompletion: async function(options) {
                let data = {type:"getChatCompletion", options};
                return callParentWindow(data);
              },
              messageRenderingPipeline: [],
            };


            // Construct StreamingMessage event out of StreamingMessageChunk events:
            class AsyncQueue {
              constructor() {
                this.queue = [];
                this.resolvers = [];
              }
              push(value) {
                if(this.resolvers.length > 0) this.resolvers.shift()(value);
                else this.queue.push(value);
              }
              async pop() {
                if(this.queue.length > 0) return this.queue.shift();
                return new Promise((resolve) => { this.resolvers.push(resolve); });
              }
            }
            async function* readChunks(streamId, queue) {
              while (true) {
                const chunk = await queue.pop();
                if(!chunk) break;
                yield chunk;
                if(chunk.last) {
                  streamQueues.delete(streamId);
                  break;
                }
              }
            }
            const streamQueues = new Map();
            oc.thread.on("StreamingMessageChunk", async function (chunk) {
              const { streamId } = chunk;
              let queue = streamQueues.get(streamId);
              if(!queue) {
                queue = new AsyncQueue();
                streamQueues.set(streamId, queue);
                for(let handler of userHandlers.streamingmessage) {
                  handler({ streamId, chunks: readChunks(streamId, queue) });
                }
              }
              queue.push(chunk);
            });

            function callParentWindow(data) {
              let _id = Math.random().toString()+Math.random().toString();
              return new Promise((resolve, reject) => {
                window.parent.postMessage({_id, data, threadId:${threadId}}, "*");
                function handler(e) {
                  if(e.data._id === _id) {
                    window.removeEventListener("message", handler);
                    if(e.data.success) resolve(e.data.result);
                    else reject(e.data.result);
                  }
                }
                window.addEventListener("message", handler);
              });
            }

            const originalOcObject = window.oc;

            // function watchObject(obj, callback) {
            //   let proxy = new Proxy(obj, {
            //     set: function(target, prop, value) {
            //       target[prop] = value;
            //       callback(prop, value);
            //       return true;
            //     }
            //   });
            //   return proxy;
            // }
            // function watchArray(arr, callback) {
            //   // note that we need to watch set and get because get is called for push/pop/etc.
            //   let proxy = new Proxy(arr, {
            //     set: function(target, prop, value) {
            //       target[prop] = value;
            //       callback(prop);
            //       return true;
            //     },
            //     get: function(target, prop) {
            //       if(isNaN(Number(prop))) { // ignore array indexing
            //         callback(prop); 
            //       }
            //       return target[prop];
            //     }
            //   });
            //   return proxy;
            // }

            // TODO: later we can track changes in a more fine-grained way to reduce data transfer between this frame and parent

            // oc.thread.messages = watchArray(oc.thread.messages, (prop) => {
            //   dataChangedByCustomCode = true;
            // });
            // let currentThreadMessagesArray = oc.thread.messages;
            // let ignoreMessagePropSetter = false;
            // window.oc.thread = watchObject(oc.thread, (prop, value) => {
            //   if(ignoreMessagePropSetter) return;
            //   // if they set the messages prop to a new array, we need to watch that array:
            //   if(prop === "messages" && value && value !== currentThreadMessagesArray) { // NOTE: oc.thread.messages is *already* set to 'value', so we need to track with currentThreadMessagesArray
            //     ignoreMessagePropSetter = true; // need to ignore because we're about to change oc.thread.messages which would cause infinite loop
            //     oc.thread.messages = watchArray(value, (prop) => {
            //       dataChangedByCustomCode = true;
            //     });
            //     ignoreMessagePropSetter = false;
            //     currentThreadMessagesArray = oc.thread.messages;
            //   }
            //   dataChangedByCustomCode = true;
            // });
            // window.oc.character = watchObject(oc.character, (prop) => {
            //   dataChangedByCustomCode = true;
            // });


            // https://stackoverflow.com/a/58983264/11950764
            // This tracks all changes to the object, including nested objects, and including new objects/arrays that are added as properties.
            let deepOnChangeProxyCache = new WeakMap();
            function createDeepOnChangeProxy(target, onChange) {
              return new Proxy(target, {
                get(target, property) {
                  const item = target[property];
                  if (item && typeof item === 'object') {
                    if (deepOnChangeProxyCache.has(item)) return deepOnChangeProxyCache.get(item);
                    const proxy = createDeepOnChangeProxy(item, onChange);
                    deepOnChangeProxyCache.set(item, proxy);
                    return proxy;
                  }
                  return item;
                },
                set(target, property, newValue) {
                  target[property] = newValue;
                  onChange();
                  return true;
                },
              });
            }


            window.oc.character = createDeepOnChangeProxy(window.oc.character, function() {
              dataChangedByCustomCode = true;
            });
            window.oc.thread = createDeepOnChangeProxy(window.oc.thread, function() {
              dataChangedByCustomCode = true;
            });

            window.oc = Object.freeze(window.oc);


            function getCurrentData() {
              // we need to ignore the Proxy trigger while we do this:
              let origFlag = dataChangedByCustomCode;
              let data = JSON.parse(JSON.stringify(oc));
              dataChangedByCustomCode = origFlag;
              return data;
            }
            function getChangedData() {
              let origFlag = dataChangedByCustomCode;
              let prevData = dataSnapshotWhenLastSentToMainThread;
              let changedData = getCurrentData();
              // delete any values of changedData that were the same as existing data so we only send back changes:
              for(let key in prevData.thread) {
                if(typeof prevData.thread[key] === "object") {
                  // need to stringify to test sameness of arrays and other non-primitives:
                  // TODO: maybe make this more efficient at some point - stringifying a huge thread could be sluggish
                  // TODO: and it should really just send back a *delta*, rather than whole messages array
                  if(JSON.stringify(prevData.thread[key]) === JSON.stringify(changedData.thread[key])) delete changedData.thread[key];
                } else {
                  if(prevData.thread[key] === changedData.thread[key]) delete changedData.thread[key];
                }
              }
              for(let key in prevData.character) {
                if(typeof prevData.character[key] === "object") {
                  if(JSON.stringify(prevData.character[key]) === JSON.stringify(changedData.character[key])) delete changedData.character[key];
                } else {
                  if(prevData.character[key] === changedData.character[key]) delete changedData.character[key];
                }
              }
              dataChangedByCustomCode = origFlag;
              return changedData;
            }
            async function sendBackDataUpdatesIfNeeded() {
              if(dataChangedByCustomCode) {
                let changedData = getChangedData();
                // if(changedData.thread.messages && new Set(changedData.thread.messages.map(m => m.content)).size < changedData.thread.messages.length) {
                //   debugger;
                // }
                dataChangedByCustomCode = false;
                dataSnapshotWhenLastSentToMainThread = getCurrentData();
                console.log("Custom code changed character/thread data:", changedData);
                await callParentWindow({type:"dataChanged", data:changedData})
              }
            }

            let currentlyProcessingMessageActionHandlers = false;
            (async function() {
              while(1) {
                try {
                  // TODO: make this more efficient - polling is not ideal
                  await new Promise(r => setTimeout(r, 100));

                  // MessageAdded/MessageEdited event is special in that it sends data back immediately afterwards,
                  // so to prevent any weirdness, we wait for it to finish:
                  while(currentlyProcessingMessageActionHandlers) {
                    await new Promise(r => setTimeout(r, 100));
                  }

                  if(dataChangedByCustomCode) {
                    await sendBackDataUpdatesIfNeeded();
                  }
                } catch(e) {
                  console.error(e);
                }
              }
            })();


            window.addEventListener("message", async function(e) {
              if(e.source !== window.parent || e.origin !== "${window.location.origin}") return;

              if(e.data.eventName?.toLowerCase() !== "streamingmessagechunk") {
                console.log("customCode iframe received message (note: streamingmessagechunk messages are not logged):", e.data);
              }

              if(!e.data._id) return;
              if(window.oc !== originalOcObject) {
                // oc is frozen and oc.character/thread are sealed, but they can still overwrite window.oc - however, this is a security issue, since oc gets JSONified and sent back to the main thread when data changes, and I don't want to have to deal with unexpected properties on the main thread because it could be dangerous
                window.parent.postMessage({_id:e.data._id, success:false, result:"oc has been modified. Please do not modify window.oc."}, "${window.location.origin}");
                return;
              }

              if(e.data.type === "function") {
                try {
                  let fn = new Function(\`return (\${e.data.functionText})\`)();
                  let output = await fn(e.data.functionArg);
                  window.parent.postMessage({_id:e.data._id, success:true, result:output}, "${window.location.origin}");
                } catch(err) {
                  console.error(err);
                  window.parent.postMessage({_id:e.data._id, success:false, result:err.message+"\\n"+err.stack}, "${window.location.origin}");
                }
              }

              if(e.data.type === "event") {
                let eventName = e.data.eventName.toLowerCase();
                
                if(eventName === "messageadded" || eventName === "messageedited"  || eventName === "messagedeleted" || eventName === "messageinserted") {
                  currentlyProcessingMessageActionHandlers = true; // <-- we use this variable to pause the normal data update polling.
                  let returnData = null;
                  try {
                    let updates = e.data.data.updates;
                    let eventData = e.data.data.eventData;

                    let userFacingEventData = {};

                    // this must come *before* overwriting oc.thread.messages because after that point we can't get the original message object
                    if(eventName === "messagedeleted") {
                      userFacingEventData.message = oc.thread.messages.find(m => m.id === eventData.messageId);
                      userFacingEventData.originalIndex = oc.thread.messages.findIndex(m => m.id === eventData.messageId);
                    }
                    
                    let origFlag = dataChangedByCustomCode;
                    oc.thread.messages = updates.thread.messages;
                    dataChangedByCustomCode = origFlag;

                    // this must come *after* overwriting oc.thread.messages because we want event.message to be an actual reference to the message object that's currently in the oc.thread.messages array.
                    if(eventName !== "messagedeleted") {
                      if(eventName === "messageadded") {
                        userFacingEventData.message = oc.thread.messages.at(-1);
                      } else {
                        userFacingEventData.message = oc.thread.messages.find(m => m.id === eventData.messageId);
                      }
                    }
                    
                    await Promise.all(userHandlers[eventName].map(handler => handler(userFacingEventData)));
                    
                    if(dataChangedByCustomCode) {
                      returnData = getChangedData();
                      dataChangedByCustomCode = false;
                      dataSnapshotWhenLastSentToMainThread = getCurrentData();
                    }
                  } catch(e) {
                    console.error(\`There was an error while processing the \${eventName} event:\`);
                    console.error(e);
                  }
                  console.log("custom code iframe sending back:", returnData);
                  window.parent.postMessage({_id:e.data._id, success:true, result:returnData}, "${window.location.origin}");
                  currentlyProcessingMessageActionHandlers = false;
                }

                if(eventName === "streamingmessagechunk") {
                  let data = e.data.data;
                  await Promise.all(userHandlers.streamingmessagechunk.map(handler => handler(data)));
                }

              }

              if(e.data.type === "init") {

                function applyObjectOverrides({object, overrides}) {
                  for(let key in overrides) {
                    if(Array.isArray(overrides[key])) {
                      object[key] = structuredClone(overrides[key]); // arrays are treated as "final" values - we don't go "into" them
                    } else if(typeof overrides[key] === "object" && overrides[key] !== null) {
                      if (!object.hasOwnProperty(key) || typeof object[key] !== "object" || object[key] === null) {
                        object[key] = {};
                      }
                      applyObjectOverrides({object:object[key], overrides:overrides[key]});
                    } else {
                      object[key] = overrides[key];
                    }
                  }
                }

                let data = e.data.initialData;
                applyObjectOverrides({object:oc.thread, overrides:data.thread});
                applyObjectOverrides({object:oc.character, overrides:data.character});
                window.___dataInitializationFINISHED_836283628 = true;
                dataChangedByCustomCode = false;
                dataSnapshotWhenLastSentToMainThread = getCurrentData();

                // it's important that we wait for custom code to finish loading before we indicate that init has finished.
                let loopDelay = 5;
                let waitedTime = 0;
                while(1) {
                  if(window.__customCodeInitializationIsComplete_846298638) {
                    break;
                  }
                  if(waitedTime > 10 && !window.__customCodeInitializationSTARTED_846298638) {
                    // it should at least *START* in milliseconds, so this almost certainly indicates they had a syntax error in their code which prevented the whole script tag from executing at all.
                    // note: *non-syntax* errors are caught by a try/catch loop. this is just for syntax errors.
                    break; // <-- break to prevent endless loading screen
                  }
                  await new Promise(r => setTimeout(r, loopDelay));
                  waitedTime += loopDelay;
                }
                
                window.parent.postMessage({_id:e.data._id, success:true, result:null}, "${window.location.origin}");
              }
            });
          })();

          // this must come before the wait-for-initialization below, because it's what ends up triggering initialization
          window.addEventListener("load", () => {
            window.parent.postMessage({_id:"${pageLoadId}"}, "${window.location.origin}");
          });

        <\/script>

        <!-- note: this must be a separate code block from above, because otherwise static imports are initialised before window.oc exists -->
        <script type="module" class="customCodeScriptElement">
          window.__customCodeInitializationSTARTED_846298638 = true;

          // we need to wait for the oc data to load because they may immediately reference it in their custom code
          while(1) {
            if(window.___dataInitializationFINISHED_836283628) break;
            await new Promise(r => setTimeout(r, 5));
          }
          console.log("Data initialization of sandboxed iframe is complete.");
          try {
            // currently the only reason this is wrapped in an async function is to throw an error if the user's code contains a static import, since static imports are pre-loaded and thus jump ahead of initialization
            // oh and maybe we need it to be able to catch wrap this try/catch around it too?
            await (async () => {
              {{customCode}}
            })();
          } catch(e) {
            console.error(e);
          }

          // backwards-compat with old processMessages function:
          if(window.processMessages) {
            oc.thread.on("MessageAdded", async function() {
              await window.processMessages(window.oc.thread.messages);
            });
          }
          window.__customCodeInitializationIsComplete_846298638 = true;
        <\/script>

        <!-- some code for helping devs with custom code bugs/problems: -->
        <script type="module">
          await new Promise(r => setTimeout(r, 100));

          let customCodeScriptElementText = document.querySelector(".customCodeScriptElement")?.textContent || ""; // optional chaining is needed since they may have deleted it via document.body.innerHTML=...

          if(!window.__customCodeInitializationSTARTED_846298638) { // if it hasn't *started* after 1 second, it's almost certainly a parsing bug
            let staticImportRegex = ${/(^|\s)import(\s+(\*\s+as\s+\w+|{[^}]*})?\s+from)?\s*['"][^'"]+\.js['"]\s*;?/.toString()};
            if(staticImportRegex.test(customCodeScriptElementText)) {
              console.warn("It looks like your character's custom code may have static import statements like:\\n\\nimport 'foo.js';  or  import { abc } from 'foo.js';\\n\\nIf so, please change them to dynamic imports like this:\\n\\nawait import('foo.js');  or  let { abc } = await import('foo.js');\\n\\nFor technical reasons, static imports are not supported in custom code.");
            }
          }
        <\/script>

        </body>
        </html>`); // need to escape the closing script tag so it doesn't close the script tag that this code is within
        
        // using template+split+join so dedent works properly
        iframe.srcdoc = srcDoc.split("{{customCode}}").join(customCode);

        await iframeLoadPromise;

        iframe.style.pointerEvents = "";
        iframe.style.opacity = "";
        iframe.style.display = "none";

        if(isMobile && activeThreadId === threadId && thread.customCodeWindow.visible && $.rightColumn.dataset.visible === "no") {
          // this is necessary (and must come before the triggerInitCustomCodeEvent call, below) because some iframes will require user interaction to initialize the thread - if dev shows the iframe, then they probably want the mobile user to see it first (new users probably wouldn't know to click the button that shows the iframe)
          $.toggleRightColumnButton.click();
        }

        await triggerInitCustomCodeEvent(threadId);

      }

      let customCodeResolvers = {}; // id -> resolver

      window.addEventListener("message", function(e) {
        let resolver = customCodeResolvers[e.data._id];
        if(resolver) {
          if(e.data.success) {
            resolver(e.data.result);
          } else {
            console.error(e);
            alert("There was a problem with this character's custom code:\n\n"+e.data.result);
            resolver(null);
          }
          delete customCodeResolvers[e.data._id];
        }
      });

      window.addEventListener("message", async function(e) {
        let threadId = e.data.threadId;
        let args = e.data.args;
        let types = ["showWindow", "hideWindow"];
        if(types.includes(e.data?.type) && customCodeIframes[threadId]?.contentWindow === e.source) {
          let visible = null;
          if(e.data.type === "showWindow") visible = true;
          if(e.data.type === "hideWindow") visible = false;
          let thread = await db.threads.get(threadId);
          thread.customCodeWindow.visible = visible;
          if(args.width !== undefined && typeof args.width === "number" || typeof args.width === "string") {
            thread.customCodeWindow.width = args.width;
          }
          await db.threads.update(threadId, {customCodeWindow: thread.customCodeWindow});
          await updateCustomCodeIframeVisibility();
        }
      });

      export async function updateCustomCodeIframeVisibility() {
        let visibleThreadId = null;
        if($.messageFeed.offsetWidth > 0 && activeThreadId !== null) {
          visibleThreadId = activeThreadId;
        }
        let visibleThread = null;
        if(visibleThreadId !== null) visibleThread = await db.threads.get(visibleThreadId);

        let character = null;
        if(visibleThread !== null) character = await db.characters.get(visibleThread.characterId);

        $.customCodeIframeCtn.querySelectorAll(`iframe`).forEach(iframe => iframe.style.display = "none");
        $.customCodeColumn.style.display = "none";

        if(visibleThread !== null && character.customCode.trim() && visibleThread.customCodeWindow.visible === true) {
          customCodeIframes[visibleThreadId].style.display = "block";
          let width = visibleThread.customCodeWindow.width ?? "300px";
          if(typeof width === "number") width = width+"px";
          $.customCodeIframeCtn.style.width = width;
          $.customCodeColumn.style.display = "flex";
          if(isMobile) {
            $.toggleRightColumnButton.style.display = "flex";
            $.customCodeIframeCtn.style.width = "100%";
            if($.rightColumn.dataset.visible === "no") {
              $.toggleRightColumnButton.click();
            }
          }
        } else {
          if(isMobile) {
            $.toggleRightColumnButton.style.display = "none";
            if($.rightColumn.dataset.visible === "yes") {
              $.toggleRightColumnButton.click();
            }
          }
        }
      }

      $.customCodeIframeHorizontalResizeBar.addEventListener("mousedown", function(e) {
        e.preventDefault();

        // display an element that covers the entire screen, so that the user can drag the mouse over the iframe without losing mouse events:
        let cover = document.createElement("div");
        cover.style.cssText = "position:fixed;top:0;left:0;right:0;bottom:0;z-index:99";
        document.body.appendChild(cover);
        cover.addEventListener("mouseup", function() {
          cover.remove();
        });

        let startX = e.clientX;
        let startWidth = $.customCodeIframeCtn.offsetWidth;
        let mousemove = function(e) {
          let newWidth = startWidth - (e.clientX - startX);
          $.customCodeIframeCtn.style.width = newWidth+"px";
        };
        let mouseup = async function(e) {
          window.removeEventListener("mousemove", mousemove);
          window.removeEventListener("mouseup", mouseup);
          let visibleThreadId = activeThreadId;
          let visibleThread = await db.threads.get(visibleThreadId);
          visibleThread.customCodeWindow.width = $.customCodeIframeCtn.offsetWidth;
          await db.threads.update(visibleThreadId, {customCodeWindow: visibleThread.customCodeWindow});
        };
        window.addEventListener("mousemove", mousemove);
        window.addEventListener("mouseup", mouseup);
      });

      // TODO: make this a user setting (in misc db)
      const customCodeCompletionTokenWarnLimit = 5_000_000; // $10 at current turbo-3.5 prices

      const customCodeCompletionUsage = {}; // token counts for each thread

      const threadIdsAllowedToGoOverTokenLimit = new Set();

      const threadIdsBlockedFromGoingOverTokenLimit = new Set();

      window.addEventListener("message", async function(e) {
        let threadId = e.data.threadId;
        let types = ["getChatCompletion", "dataChanged"];
        const data = e.data.data;
        if(data && types.includes(data.type) && customCodeIframes[threadId]?.contentWindow === e.source) {
          let thread = await db.threads.get(threadId);
          let character = await db.characters.get(thread.characterId);
          
          if(data.type === "getChatCompletion") {
            let options = data.options;
            let messages = options.messages;

            if(!messages || !messages[0].content || !messages[0].author) {
              let result = "Invalid parameter: The first input to oc.getChatCompletion should be an options object, and 'options.messages' must be an array of objects with 'content' and 'author' properties.";
              customCodeIframes[e.data.threadId].contentWindow.postMessage({_id:e.data._id, success:false, result}, "*");
              return;
            }

            // transform and clean the options data:
            options.messages.forEach(m => {
              m.content = m.content+"";
              m.role = m.author==="user"?"user" : m.author==="ai"?"assistant" : m.author==="system"?"system" : "system";
              if(m.name) m.name = m.name+"";
              let allowedKeys = ["content", "role", "name"];
              for(let key in m) {
                if(!allowedKeys.includes(key)) delete m[key];
              }
            });
            let o = {
              messages: options.messages,
              modelName: thread.modelName,
              temperature: options.temperature === undefined ? undefined : Number(options.temperature),
              stopSequences: Array.isArray(options.stopSequences) ? options.stopSequences.map(s => s+"") : undefined,
              topP: options.topP === undefined ? undefined : Number(options.topP),
              frequencyPenalty: options.frequencyPenalty === undefined ? undefined : Number(options.frequencyPenalty),
              presencePenalty: options.presencePenalty === undefined ? undefined : Number(options.presencePenalty),
            };
            if(!customCodeCompletionUsage[threadId]) customCodeCompletionUsage[threadId] = 0;
            let tokens = await countTokensInMessages(o.messages, thread.modelName);
            customCodeCompletionUsage[threadId] += tokens;
            if(customCodeCompletionUsage[threadId] > customCodeCompletionTokenWarnLimit && !threadIdsAllowedToGoOverTokenLimit.has(threadId)) {
              if(threadIdsBlockedFromGoingOverTokenLimit.has(threadId)) {
                return;
              }
              if(confirm(`This character's custom code has used ${customCodeCompletionUsage[threadId].toLocaleString()} tokens. Would you like to continue?`)) {
                threadIdsAllowedToGoOverTokenLimit.add(threadId);
              } else {
                threadIdsBlockedFromGoingOverTokenLimit.add(threadId);
                return;
              }
            }

            
            o.threadId = threadId; // this is just for tracking token usage

            let result = await getChatCompletion(o);
            customCodeCompletionUsage[threadId] += await countTokens(result, thread.modelName);
            customCodeIframes[e.data.threadId].contentWindow.postMessage({_id:e.data._id, success:true, result}, "*");
          }


          if(data.type === "dataChanged") {
            let receivedData = data.data;
            if(botIsCurrentlyReplyingPromise) {
              await botIsCurrentlyReplyingPromise; // otherwise we'll render the feed and thus delete the "typing indicator" placeholder or the streaming response
            }
            await updateDbWithNewDataFromCustomCode({threadId, receivedData});
            await renderMessageFeed(threadId);
            customCodeIframes[e.data.threadId].contentWindow.postMessage({_id:e.data._id, success:true, result:null}, "*");
          }

        }
      });

      export async function sendCustomCodeIframeMessage(threadId, data) {
        let iframe = customCodeIframes[threadId];
        let _id = Math.random().toString()+Math.random().toString();
        data._id = _id;
        iframe.contentWindow.postMessage(data, "*");
        return new Promise(r => {
          customCodeResolvers[_id] = r;
        });
      }

      // this is for onclick handlers in messages
      window.runCodeInCustomCodeIframe = function(code) {
        let threadId = activeThreadId;
        let functionText = `function() {
          ${code}
        }`;
        sendCustomCodeIframeMessage(threadId, {type:"function", functionText, functionArg:undefined});
      };

      async function getDataForCustomCode(threadId) {
        let thread = await db.threads.get(threadId);
        let threadCharacter = await db.characters.get(thread.characterId);

        let userCharacter = await getUserCharacterObj(threadId); // note that this function takes threadId as input because it thread-specific overrides, like for name and avatar url

        if(!threadCharacter.customCode?.trim()) return;

        let messages = await db.messages.where("threadId").equals(threadId).toArray();
        messages.sort((a,b) => a.order - b.order);
        // console.log("@@@@@@@@@@@ getDataForCustomCode: messages before formatting for custom code: ", messages);
        let formattedMessages = await messagesToCustomCodeFormat({messages});
        let data = {
          thread: {
            name: thread.name,
            messages: formattedMessages,
            userCharacter: thread.userCharacter,
            systemCharacter: thread.systemCharacter,
            customData: thread.customData,
            character: thread.character,
            messageWrapperStyle: thread.messageWrapperStyle,
          },
          character: {},
        };
        for(let key in characterPropertiesVisibleToCustomCode) {
          data.character[characterPropertiesVisibleToCustomCode[key]] = threadCharacter[key];
        }

        // backwards-compat properties:
        data.character.avatarUrl = threadCharacter.avatar.url;
        
        return {data, originalMessages:messages};
      }

      async function triggerInitCustomCodeEvent(threadId) {
        let {data, originalMessages} = await getDataForCustomCode(threadId);
        await sendCustomCodeIframeMessage(threadId, {type:"init", initialData:data});
      }

      // this function runs after every message is added: https://github.com/josephrocca/OpenCharacters/blob/main/docs/custom-code.md
      export async function triggerMessageActionCustomCodeEvent({threadId, eventData, eventName, triggerBotReply=true}={}) {
        let thread = await db.threads.get(threadId);
        let threadCharacter = await db.characters.get(thread.characterId);

        if(!threadCharacter.customCode) return;

        $.statusNotifier.innerHTML = "<span style='opacity: 0.6; font-size: 0.9rem;'>⌛ custom code processing</span><div style='width:0.5rem;'></div>"+createTypingIndicatorHtml();
        showEl($.statusNotifier);

        let { data, originalMessages } = await getDataForCustomCode(threadId);
        let updates = data;
        console.log(`@@@@@@@@@@@ Data sent to custom code for ${eventName} handler:`, updates);
        let receivedData = await sendCustomCodeIframeMessage(threadId, {type:"event", eventName:eventName.toLowerCase(), data:{updates, eventData}});
        console.log(`@@@@@@@@@@@ Data received from custom code after ${eventName} handler:`, receivedData);
        if(receivedData) await updateDbWithNewDataFromCustomCode({threadId, receivedData, originalMessages});
        $.statusNotifier.innerHTML = "";
        hideEl($.statusNotifier);

        let currentThreadId = activeThreadId;
        if(threadId === currentThreadId) { // <-- since user may have switched threads
          await renderMessageFeed(threadId, {triggerBotReply});
        }
      }

      export async function triggerStreamingMessageChunkCustomCodeEvent(threadId, chunkData) {
        let thread = await db.threads.get(threadId);
        let threadCharacter = await db.characters.get(thread.characterId);
        if(!threadCharacter.customCode) return;
        
        await sendCustomCodeIframeMessage(threadId, {type:"event", eventName:"streamingmessagechunk", data:chunkData});
      }

      // let alreadyCurrentlyUpdatingDbWithNewDataFromCustomCode = false;
      async function updateDbWithNewDataFromCustomCode({threadId, receivedData, originalMessages}) {

        // backwards-compat:
        if(receivedData.character?.avatarUrl) {
          if(!receivedData.character?.avatar?.url?.trim()) {
            if(!receivedData.character.avatar) receivedData.character.avatar = {};
            receivedData.character.avatar.url = receivedData.character.avatarUrl;
          }
          delete receivedData.character.avatarUrl;
        }

        let thread = await db.threads.get(threadId);
        let threadCharacter = await db.characters.get(thread.characterId);

        // THREAD MESSAGES:
        if(receivedData.thread?.messages) {
          // note that originalMessages will only be defined if this is part of the MessageHandler process - because in that case we actually sent the messages, whereas in the data polling updates, we didn't send anything
          // currentMessages and originalMessages can differ because e.g. a message could have been deleted by the user while the custom code was processing
          let currentMessages = await db.messages.where("threadId").equals(threadId).toArray();
          currentMessages.sort((a,b) => a.order - b.order);
          let outputMessageObjs = await messagesFromCustomCodeFormat({messages:receivedData.thread.messages, originalMessages: originalMessages ?? currentMessages, threadId});
          // console.log("@@@@@@@@@@@ Messages back in db format:", outputMessageObjs);

          // order the messages (from the db's perspective) according to how the custom code ordered the oc.thread.messages array
          let order = 0;
          for(let m of outputMessageObjs) {
            m.order = order++;
          }

          for(let m of outputMessageObjs) {
            if(typeof m.id !== "number") {
              delete m.id;
            }
          }

          // they may have duplicated an object, which means there'll be an id collision, so we remove all later duplicate ids
          let idsGotAlready = [];
          for(let m of outputMessageObjs) {
            if(idsGotAlready.includes(m.id)) {
              delete m.id;
            } else {
              idsGotAlready.push(m.id);
            }
          }

          // if they have added an id that's not an id that exists in currentMessages, we remove that message's id:
          let currentMessageIds = currentMessages.map(m => m.id);
          for(let m of outputMessageObjs) {
            if(typeof m.id === "number" && !currentMessageIds.includes(m.id)) {
              delete m.id;
            }
          } 

          // if messages have been deleted, then we need to set those m.messageIdsUsed to -1
          for(let m of outputMessageObjs) {
            m.messageIdsUsed = m.messageIdsUsed.map(referencedId => {
              if(currentMessageIds.includes(referencedId)) return referencedId;
              else return -1;
              // if(!originalOrCurrentMessageIds.includes(referencedId) && referencedId !== -1) {
              //   // this is fine (i.e. not an error) if we *don't* have originalMessages (i.e. if we're relying on a fresh db request right at this moment) because it's possible that e.g. the user deleted a message while the custom code was processing.
              //   // but if we *do* have originalMessages, then something is wrong - why would messageIdsUsed (which isn't exposed to custom code, to be clear) contain ids of messages that don't exist in the *original* messages that we sent to the custom code iframe?
              //   if(originalMessages) {
              //     throw new Error("messageIdsUsed should only contain ids of messages that exist in the original messages");
              //   } else {
              //     return -1;
              //   }
              // }
              // if(deletedMessageIds.includes(referencedId)) return -1;
              // else return referencedId;
            });
          }

          // note that messagesFromCustomCodeFormat re-numbers `message.order` so it matches the order of the oc.thread.messages array that was returned.

          // replace messages in the database with the new messages
          // we need to make sure that no other db.messages code runs between .delete and .bulkAdd, so we use a transaction that gets a read-write lock on the messages table.
          // otherwise e.g. another call to updateDbWithNewDataFromCustomCode could run between them, and that would cause `db.messages.where("threadId").equals(threadId).toArray()` to incorrectly return zero messages.
          await db.transaction('rw', db.messages, async (tx) => {
            let existingMessageIds = await tx.table("messages").where("threadId").equals(threadId).toArray().then(arr => arr.map(m => m.id));
            await safelyDeleteMessagesByIds(existingMessageIds, {tx});

            let ids = outputMessageObjs.filter(m => m.id !== undefined).map(m => m.id);
            if(new Set(ids).size !== ids.length) {
              throw new Error("Duplicate message ids after custom code processing. This is a bug.");
            }

            await tx.table("messages").bulkAdd(outputMessageObjs).catch(e => {
              console.error(e);
              alert("There was an error during custom code handling - updateDbWithNewDataFromCustomCode.\n\n"+e.stack);
            });
          });

          // let newMessages = await db.messages.where("threadId").equals(threadId).toArray();
          // debugger;
        }
        
        // OTHER THREAD STUFF:
        let threadListChanged = false;
        await db.transaction('rw', db.threads, async tx => {
          let thread = await tx.table("threads").get(threadId);
          let changed = false;
          if(receivedData.thread?.userCharacter) {
            applyObjectOverrides({object:thread.userCharacter, overrides:receivedData.thread.userCharacter});
            changed = true;
          }
          if(receivedData.thread?.systemCharacter) {
            applyObjectOverrides({object:thread.systemCharacter, overrides:receivedData.thread.systemCharacter});
            changed = true;
          }
          if(receivedData.thread?.character) {
            applyObjectOverrides({object:thread.character, overrides:receivedData.thread.character});
            changed = true;
          }
          if(receivedData.thread?.customData) {
            thread.customData = receivedData.thread.customData;
            changed = true;
          }
          if(receivedData.thread?.messageWrapperStyle) {
            thread.messageWrapperStyle = receivedData.thread.messageWrapperStyle;
            changed = true;
          }
          if(receivedData.thread?.name) {
            thread.name = receivedData.thread.name;
            threadListChanged = true;
            changed = true;
          }
          if(changed) {
            await tx.table("threads").put(thread);
          }
        });

        if(threadListChanged) {
          await renderThreadList();
        }


        // CHARACTER updates:
        let characterKeysChanged = Object.keys(receivedData.character);
        for(let key in characterPropertiesVisibleToCustomCode) {
          let k = characterPropertiesVisibleToCustomCode[key]; // since "public api" naming is different to db naming
          if(characterKeysChanged.includes(k)) {
            if(key === "customCode" && threadCharacter.customCode !== receivedData.character.customCode) {
              // custom code has changed, so we need to reload the iframe
              await createNewCustomCodeIframeForThread(threadId);
            }
            threadCharacter[key] = receivedData.character[k];
          }
        }
        await db.characters.put(threadCharacter);

      }
