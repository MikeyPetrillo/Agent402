// Counting and splitting a text's tokens with a loaded encoder: one function for
// the event loop (a short text) and the JSON worker (src/json-work-worker.js: a
// long one, about 1 ms per KB of punctuation). No imports.

// Caller text may spell a control token; it is counted as ordinary text.
const ORDINARY_TEXT = { disallowedSpecial: new Set() };

/** { tokens } and, with `split` ({ size, step, plan }), its chunks of `size`
 *  tokens every `step`: none when they come to more than `split.maxCount`
 *  chunks or `split.maxTotal` tokens (the caller refuses on the count). */
export function tokenWork(enc, text, split = null) {
  const toks = enc.encode(text, ORDINARY_TEXT);
  if (!split) return { tokens: toks.length };
  const { size, step, maxCount, maxTotal } = split;
  const count = toks.length <= size ? 1 : Math.ceil((toks.length - size) / step) + 1;
  if (count > maxCount || count * size - size > maxTotal) return { tokens: toks.length, chunks: null };
  const chunks = [];
  for (let s = 0; s < toks.length; s += step) {
    chunks.push(enc.decode(toks.slice(s, s + size)));
    if (s + size >= toks.length) break; // reached the end; skip redundant tail chunks
  }
  return { tokens: toks.length, chunks };
}
