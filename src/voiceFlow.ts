/** Keep commands, numbers and proper names intact. Remove standalone hesitation
 * sounds only; let the recognizer handle casing and language-specific punctuation. */
export function cleanDictation(text: string) {
  const cleaned = text.replace(/(^|\s)(?:u+h+|u+m+|e+rm+)(?:[,;.]+)?(?=\s|$)/gi, ' ')
    .replace(/\s+([,.!?;:])/g, '$1').replace(/\s+/g, ' ').trim();
  if (!cleaned || /[.?!]$/.test(cleaned) || cleaned.split(' ').length < 4) return cleaned;
  return cleaned + (/^(what|why|where|when|how|who|which|is|are|does|did)\b/i.test(cleaned) ? '?' : '.');
}

export function isEcho(heard: string, spoken: string) {
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const words = normalize(heard);
  return !words || (' ' + normalize(spoken) + ' ').includes(' ' + words + ' ');
}

/** Accept a growing, marker-free answer. Queue one utterance at a time.
 * A trailing fragment isn't spoken until the provider closes the stream. */
export function speechQueue(play: (sentence: string, shown: string) => Promise<void>, active: () => boolean) {
  let offset = 0;
  let tail = Promise.resolve();
  const push = (value: string, final = false) => {
    if (!active()) return;
    const safe = value.split('[[')[0];
    const rest = safe.slice(offset);
    const ends = [...rest.matchAll(/[.!?。！？]+["”')]*?(?=\s|$)|\n+/gu)];
    const start = offset;
    const boundaries = ends.map(m => start + m.index! + m[0].length);
    if (final) boundaries.push(safe.length);
    for (const end of boundaries) {
      const sentence = safe.slice(offset, end).trim();
      offset = end;
      if (!sentence) continue;
      const shown = safe.slice(0, end);
      tail = tail.then(async () => { if (active()) await play(sentence, shown); }).catch(() => {});
    }
  };
  return { push, async finish(value: string) { push(value, true); await tail; } };
}


/* ---------------- Transcript cleanup (Wispr-style voice-in) ---------------- */

export function cleanupTranscript(raw: string, final = false): string {
  let text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // Spoken punctuation / line breaks (only where they can't be real words:
  // at the very end, or standing alone).
  text = text
    .replace(/\s+(?:new paragraph)\s*$/i, '\n\n')
    .replace(/\s+(?:new line)\s*$/i, '\n')
    .replace(/\s+(?:question mark)\s*$/i, '?')
    .replace(/\s+(?:exclamation (?:point|mark))\s*$/i, '!')
    .replace(/\s+(?:full stop|period)\s*$/i, '.')
    .replace(/\s+(?:comma)\s*$/i, ',');
  // Filler words.
  text = text.replace(/(^|\s)(?:um+|uh+|erm+|hmm+)(?=[\s,.!?]|$)/gi, '$1');
  // Spacing around punctuation + doubled punctuation.
  text = text
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/([,.!?;:])([A-Za-z])/g, '$1 $2')
    .replace(/\.{2,}/g, '…')
    .replace(/([!?])[!?]+/g, '$1')
    .replace(/,{2,}/g, ',')
    .replace(/\s+/g, ' ')
    .replace(/ ([,.!?;:])/g, '$1')
    .trim();
  // "i" and its contractions.
  text = text
    .replace(/\bim\b/g, "I'm")
    .replace(/\bive\b/g, "I've")
    .replace(/\bi'm\b/g, "I'm")
    .replace(/\bi've\b/g, "I've")
    .replace(/\bi'll\b/g, "I'll")
    .replace(/\bi'd\b/g, "I'd")
    .replace(/\bi\b/g, 'I');
  // Capitalize the first letter and after sentence terminators.
  text = text.replace(/(^|[.!?…]\s+|\n\s*)([a-z])/g, (_m, pre, ch) => pre + ch.toUpperCase());
  if (final) {
    // A trailing comma from spoken punctuation reads as a period at the end.
    text = text.replace(/,$/, '.');
    const words = text.split(/\s+/).filter(Boolean).length;
    if (words >= 2 && /[A-Za-z0-9]$/.test(text)) text += '.';
  }
  return text.trim();
}
