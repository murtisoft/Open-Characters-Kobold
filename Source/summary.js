// Strict summaries: pure helpers (no db, no DOM). A summary is plain text, only the punctuation . : , ; and a word limit of 10% of the text it covers.

export const summaryWordFraction = 0.10;
export const minSummaryWords = 40;

export function countWords(text) {
  return String(text ?? "").trim().split(/\s+/).filter(Boolean).length;
}

// Removes all punctuation except . : , ; (dashes and slashes become spaces, apostrophes vanish: "don't" -> "dont"), collapses whitespace.
export function stripSummaryPunctuation(text) {
  return String(text ?? "")
    .replace(/[\u2010-\u2015\-_/\\]+/g, " ")
    .replace(/[^\p{L}\p{N}\s.:,;]/gu, "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/([.:,;])\1+/g, "$1")
    .trim();
}

// Max words for a new summary: what the previous summary already had, plus 10% of the new messages (never less than `minSummaryWords` of new room).
export function summaryWordLimit({prevSummaryWords=0, newTextWords}) {
  return prevSummaryWords + Math.max(minSummaryWords, Math.ceil(newTextWords * summaryWordFraction));
}

export function buildSummaryInstruction({prevSummary, batchText, wordLimit}) {
  const rules = `Write plain text only: no lists, no markdown, no quotes. Use only these punctuation marks: . : , ; Use names instead of pronouns. Keep who, what, where, decisions, promises, changes between characters and key facts. Drop small talk. At most ${wordLimit} words. Reply with the summary only.`;
  if(prevSummary) {
    return `Summary so far:\n------\n${prevSummary}\n------\n\nNew messages:\n------\n${batchText}\n------\n\nWrite a new summary that covers both the summary so far and the new messages. ${rules}`;
  }
  return `Messages:\n------\n${batchText}\n------\n\nSummarize the messages. ${rules}`;
}

export function cleanSummaryText(text) {
  return stripSummaryPunctuation(String(text ?? "").replace(/^\s*(NEW )?(OVERALL )?SUMMARY\s*:/i, ""));
}
