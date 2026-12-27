// How long a refused request has to wait, in words: the same whole seconds
// its Retry-After header carries. A leaf module (no imports), so any route
// can read it.
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * A wait in words: the limiter's whole seconds, kept exactly, and minutes or
 * hours beside them once the wait is long enough that seconds read badly.
 */
export function waitInWords(retryAfterSeconds) {
  const s = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 1));
  if (s < 120) return plural(s, "second");
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `about ${plural(minutes, "minute")} (${s} seconds)`;
  return `about ${plural(Math.round(s / 3600), "hour")} (${s} seconds)`;
}

/** The seconds of a wait given as a number, or read back from the Retry-After a response already carries (60 when neither says). */
const secondsOf = (at) => {
  const n = at && typeof at === "object" ? Number(typeof at.getHeader === "function" ? at.getHeader("Retry-After") : at.get?.("Retry-After")) : Number(at);
  return n > 0 ? n : 60;
};
/** What a limited request is told. `at`: the wait in seconds, or the response whose Retry-After is already set. */
export const slowDownText = (at) => `Too many requests. Try again in ${waitInWords(secondsOf(at))}.`;
/** A client that keeps presenting credits keys that are not good. The words
 *  hold no count or window (scripts/test-credits.js), so every failed key is
 *  answered the same; the header they name carries the wait. */
export const BAD_KEY_SLOW_DOWN = "Too many requests with a credits key from this client. Wait the seconds in the Retry-After header, then try again.";
