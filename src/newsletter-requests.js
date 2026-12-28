// A newsletter issue never repeats a request from the demand board
// (src/wish.js): it says what agents look for in our own words. This finds a
// copy: a whole request of COPY_WORDS words or more, or any RUN words in a row
// of a longer one, read without case or punctuation. The operator's preview
// names it and the issue is not sent (src/newsletter.js approve).
import { getWishesAggregate, wishStoreReady, wishRetentionDays } from "./wish.js";

const PAGE = 500;
/** Shorter requests are ordinary words ("weather api"), so they are not looked for. */
const COPY_WORDS = 4;
const RUN = 8;

/** The text of every request still kept, on the board or not; null when it cannot be read. */
export async function boardTexts() {
  try {
    if (!(await wishStoreReady())) return null;
    const out = [];
    for (let offset = 0; offset !== null && offset <= 100_000;) {
      const b = getWishesAggregate({ detailed: true, limit: PAGE, offset, staleDays: wishRetentionDays() });
      for (const c of b.clusters) out.push(c.text);
      offset = b.nextOffset;
    }
    return out;
  } catch { return null; }
}

const wordsOf = (s) => String(s ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Does `text` repeat one of `requests`? */
export function repeatsRequest(text, requests) {
  const mine = wordsOf(text), runs = new Map();
  const has = (n, run) => {
    if (!runs.has(n)) { const s = new Set(); for (let i = 0; i + n <= mine.length; i++) s.add(mine.slice(i, i + n).join(" ")); runs.set(n, s); }
    return runs.get(n).has(run);
  };
  for (const r of requests) {
    const w = wordsOf(r), n = Math.min(w.length, RUN);
    if (n < COPY_WORDS) continue;
    for (let i = 0; i + n <= w.length; i++) if (has(n, w.slice(i, i + n).join(" "))) return true;
  }
  return false;
}
/** What stops this text from being sent, as sentences ([] when nothing does). */
export function requestProblems({ subject = "", body = "" }, requests) {
  if (!requests) return ["The demand board could not be read, so this text cannot be checked against it. Try again in a minute."];
  return repeatsRequest(`${subject}\n${body}`, requests) ? ["The text repeats a request from the demand board. Say it in our own words."] : [];
}
