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
