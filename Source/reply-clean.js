// Reply cleanup: one pure function that turns raw model output into the text that is shown and stored.
// Meant to be prefix-stable: cleaning the first part of a text gives (nearly) the first part of cleaning the whole text, so the same function can run on a
// stream (`final` false: trailing whitespace and a trailing `*` run are held back until the next character shows what they are; an action that is still
// open keeps its opening `*`) and on the finished reply (`final` true).
// Step 49: quotes, newlines, em/en dashes, repeated spaces. Step 50: asterisks.
// Asterisk rules: runs of `*` count as one; `*word*` (one word, no ending . ! ?) is emphasis and loses its asterisks; adjacent actions merge
// (`*a.* *b.*` -> `*a. b.*`); an unpaired `*` is dropped in the final text; a space is kept between an action and the text next to it.

export function cleanReplyText(text, {final=true}={}) {
  if(typeof text !== "string") return text;
  let out = text
    .replace(/["\u201C\u201D\u201E\u201F]/g, "") // quotes are removed
    .replace(/\r\n|\r|\n/g, " ") // newlines become spaces
    .replace(/\s*[\u2014\u2013\u2015]+\s*/g, (m, offset, whole) => /[.,;:!?]$/.test(whole.slice(0, offset)) ? " " : ", ") // dashes become a comma (or just a space after punctuation)
    .replace(/[ \t]{2,}/g, " ")
    .trimStart();
  out = cleanAsterisks(out, final);
  return final ? out.trim() : out.replace(/\s+$/, "");
}

function cleanAsterisks(text, final) {
  text = text.replace(/\*+/g, "*"); // `**` and `***` count as one
  if(!final) text = text.replace(/[\s*]+$/, ""); // hold back a trailing `*` run (and spaces) until the next character arrives
  if(!text.includes("*")) return text;

  const parts = text.split("*"); // even index = outside an action, odd index = inside one
  const unclosedLast = parts.length % 2 === 0; // an odd number of asterisks: the last one never closed
  let items = []; // {t:"text"|"act"|"open", v}
  parts.forEach((part, i) => {
    if(i % 2 === 0) { items.push({t:"text", v:part}); return; }
    if(i === parts.length - 1 && unclosedLast) {
      if(final) items.push({t:"text", v:part}); // unpaired `*` is dropped, its words stay
      else items.push({t:"open", v:part.trimStart()});
      return;
    }
    const inner = part.trim();
    if(!inner) return; // `* *`: nothing inside, drop both asterisks
    if(!/\s/.test(inner) && !/[.!?]["')\]]*$/.test(inner)) items.push({t:"text", v:inner}); // one word, no ending punctuation: emphasis
    else items.push({t:"act", v:inner});
  });

  // join neighbouring text pieces
  let merged = [];
  for(const it of items) {
    const last = merged[merged.length - 1];
    if(it.t === "text" && last?.t === "text") last.v += it.v;
    else merged.push({...it});
  }
  // two actions with only spaces between them become one
  let joined = [];
  for(let i = 0; i < merged.length; i++) {
    const it = merged[i];
    const last = joined[joined.length - 1];
    if(it.t === "act" && last?.t === "act") { last.v += " " + it.v; continue; }
    if(it.t === "text" && !it.v.trim() && last?.t === "act" && merged[i+1]?.t === "act") continue; // spaces between two actions
    joined.push({...it});
  }

  let out = "";
  for(const it of joined) {
    if(it.t === "text") {
      if(it.v && out.endsWith("*") && !/^\s/.test(it.v)) out += " ";
      out += it.v;
    } else {
      if(out && !/\s$/.test(out)) out += " ";
      out += it.t === "act" ? "*" + it.v + "*" : "*" + it.v;
    }
  }
  return out.replace(/ {2,}/g, " ");
}
