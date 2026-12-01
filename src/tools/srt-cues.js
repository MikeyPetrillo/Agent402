// SubRip (.srt) subtitles from the word timestamps a transcription answer
// already holds (`words`: { word, start, end, speaker }, times in seconds).
// Pure code: nothing here asks an upstream for anything.
//
// A cue ends at a pause, a sentence end, a change of speaker, when its text
// would pass two lines of SRT_LINE_CHARS, or when it would run past
// SRT_MAX_CUE_SECONDS. Cue times never overlap and never run backwards. A
// transcript with more than one speaker opens each cue with the speaker
// number its words carry.

export const SRT_LINE_CHARS = 42;
export const SRT_MAX_LINES = 2;
export const SRT_MAX_CUE_SECONDS = 7;
export const SRT_GAP_SECONDS = 1.5;

/** Seconds as an SRT time, `HH:MM:SS,mmm`. */
export function srtTime(seconds) {
  const ms = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const p = (n, w) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000), 2)}:${p(Math.floor(ms / 60_000) % 60, 2)}:${p(Math.floor(ms / 1000) % 60, 2)},${p(ms % 1000, 3)}`;
}

/** Greedy wrap at word boundaries; a word longer than a line keeps its own line. */
function wrap(text, width = SRT_LINE_CHARS) {
  const lines = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (!w) continue;
    if (line && line.length + 1 + w.length > width) { lines.push(line); line = w; }
    else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines;
}

const ATTACHES = /^[,.;:!?%)\]}]+$/;
const ENDS_SENTENCE = /[.!?]["')\]]*$/;

/**
 * Cues from timed words.
 * @param {{word:string,start:number|null,end:number|null,speaker:number|null}[]} words
 * @param {{duration?:number|null, text?:string}} [o]  used only when no word carries a time
 * @returns {{start:number,end:number,text:string}[]}  times in seconds, text already wrapped
 */
export function wordsToCues(words, { duration = null, text = "" } = {}) {
  const toks = [];
  for (const w of Array.isArray(words) ? words : []) {
    const t = String(w?.word ?? "").replace(/\s+/g, " ").trim();
    if (!t) continue;
    toks.push({ t, start: Number.isFinite(w.start) ? w.start : null, end: Number.isFinite(w.end) ? w.end : null, speaker: Number.isInteger(w.speaker) ? w.speaker : null });
  }
  if (!toks.some((k) => k.start !== null || k.end !== null)) {
    // No timing to cut by: the whole transcript as one cue over the clip.
    const whole = (toks.length ? toks.map((k) => k.t).join(" ") : String(text ?? "")).replace(/\s+/g, " ").trim();
    if (!whole) return [];
    return [{ start: 0, end: Number.isFinite(duration) && duration > 0 ? duration : 1, text: wrap(whole).join("\n") }];
  }
  // A word with one time missing takes it from its neighbor.
  let last = 0;
  for (const k of toks) {
    if (k.start === null) k.start = k.end !== null ? Math.min(k.end, Math.max(last, 0)) : last;
    if (k.start < last) k.start = last;
    if (k.end === null || k.end < k.start) k.end = k.start;
    last = k.end;
  }
  const labeled = new Set(toks.map((k) => k.speaker).filter((n) => n !== null)).size > 1;
  const label = (speaker) => (labeled && speaker !== null ? `[speaker ${speaker}] ` : "");
  const cues = [];
  let cur = null;
  const close = () => { if (cur) { cues.push({ start: cur.start, end: cur.end, text: wrap(label(cur.speaker) + cur.text).join("\n") }); cur = null; } };
  for (const k of toks) {
    const joined = cur ? (ATTACHES.test(k.t) ? cur.text + k.t : `${cur.text} ${k.t}`) : k.t;
    if (cur) {
      const breaks = (k.speaker !== null && cur.speaker !== null && k.speaker !== cur.speaker)
        || k.start - cur.end > SRT_GAP_SECONDS
        || k.end - cur.start > SRT_MAX_CUE_SECONDS
        || (cur.sentenceEnd && !ATTACHES.test(k.t))
        || wrap(label(cur.speaker) + joined).length > SRT_MAX_LINES;
      if (breaks) close();
    }
    if (!cur) cur = { start: k.start, end: k.end, text: k.t, speaker: k.speaker, sentenceEnd: ENDS_SENTENCE.test(k.t) };
    else { cur.text = joined; cur.end = k.end; cur.sentenceEnd = ENDS_SENTENCE.test(k.t); if (cur.speaker === null) cur.speaker = k.speaker; }
  }
  close();
  // Never overlapping, never empty in time (a player drops a zero-length cue).
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (i > 0 && c.start < cues[i - 1].end) c.start = cues[i - 1].end;
    if (c.end < c.start + 0.001) c.end = c.start + 0.001;
  }
  return cues;
}

/** The SRT document of a cue list ("" for none). */
export function cuesToSrt(cues) {
  if (!cues.length) return "";
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}`).join("\n\n") + "\n";
}

/** A transcription answer's words as an SRT document. */
export function wordsToSrt(words, o = {}) {
  return cuesToSrt(wordsToCues(words, o));
}
