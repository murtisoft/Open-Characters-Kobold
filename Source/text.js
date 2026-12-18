export function sanitizeHtml(text) {
  if(text === undefined) text = "";
  text = text+"";
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}




speechSynthesis.getVoices(); // this is needed to populate the list of voices in (some?) browsers

export function textToSpeech({text, voiceName}) {
  return new Promise((resolve, reject) => {
    const voices = speechSynthesis.getVoices();
    const voice = voices.find(v => v.name === voiceName);
    const utterance = new SpeechSynthesisUtterance();
    utterance.text = text;
    utterance.voice = voice;
    utterance.rate = 1.3;
    utterance.pitch = 1.0;
    utterance.onend = function() {
      resolve();
    };
    utterance.onerror = function(e) {
      reject(e);
    };
    speechSynthesis.speak(utterance);
  });
}


export async function sha256Text(text) {
  const msgUint8 = new TextEncoder().encode(text);                          
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);          
  const hashArray = Array.from(new Uint8Array(hashBuffer));                    
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  return hashHex;
}


export function dedent(str) {
  // find the first non-whitespace character on each line, and then we find the minimum indent of all lines
  // then we remove that many spaces from the beginning of each line
  let match = str.match(/^[ \t]*(?=\S)/gm);
  if (!match) {
    return str;
  }
  let indent = Math.min(...match.map(x => x.length));
  let re = new RegExp(`^[ \\t]{${indent}}`, 'gm');
  let result = indent > 0 ? str.replace(re, '') : str;
  return result.trim(); // trim because with indented multi-line strings, the first line will almost always have a newline at the beginning, assuming regular code formatting
}

// Avatar for characters/personas that have no avatar URL: their initials on a colored background.
// The color is derived from the character's uuid (or name), so it looks random but is the same every time and needs no stored data.
export function getDefaultAvatar(character) {
  let words = String(character?.name ?? "").trim().split(/\s+/).filter(Boolean);
  let initials = words.slice(0, 2).map(w => [...w].find(ch => /[\p{L}\p{N}]/u.test(ch)) ?? "").join("").toUpperCase();
  if(!initials) initials = "?";
  let hash = 0;
  for(let ch of String(character?.uuid ?? character?.name ?? "")) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  let hue = hash % 360;
  return {
    initials,
    style: `background-color:hsl(${hue}, 55%, 42%); color:white; display:flex; align-items:center; justify-content:center; font-weight:bold; font-size:1.2rem; user-select:none;`,
  };
}
