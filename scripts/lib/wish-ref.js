// A wish cluster as a public page may name it: never its text. Issues, step
// logs and summaries on this repository are public and a wish is written by a
// visitor, so a workflow that reads the board prints counts, dates and this
// reference, and the text is read on the operator board alone.
//
// The reference is the moment the cluster was first seen, in base 36: the
// board's own record of the row, printed beside it as a date anyway. It is
// made from no text and from no key, so it neither tells a guessed text from a
// wrong one nor lets anyone test a guess at a credential.

export const WISH_BOARD_URL = "https://agent402.tools/__operator/wishes";
/** "w" and the first-seen time, or "?" (which matches nothing) when it has none. */
export function wishRef(firstSeen) {
  const t = Date.parse(String(firstSeen ?? ""));
  return Number.isFinite(t) && t > 0 ? `w${t.toString(36)}` : "?";
}
/** A count or an ISO date as printed: anything else reads as "?" so no other text gets through. */
export const wishCount = (v) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? String(Number(v)) : "?");
export const wishDate = (v) => { const t = Date.parse(String(v ?? "")); return Number.isFinite(t) ? new Date(t).toISOString() : "?"; };
/** "api 3, mcp 1": the board's own source names only. */
export const wishSources = (s) => ["api", "mcp", "find-miss"].filter((k) => Number(s?.[k]) > 0).map((k) => `${k} ${wishCount(s[k])}`).join(", ") || "none";
