// What a catalog.search row says of a tool in a few lines: a description that
// ends on a whole sentence, never mid-word ("…phone layout, sh…" left a
// caller unable to tell from search alone what launch-check reads), and, for a
// tool that runs several checks or steps, the list of them as `covers`.
// catalog.find rows use the same text; /api/find and /openapi.json keep the
// whole description. Pure; no network.

import { LAUNCH_CHECK_COVERS } from "./tools/launch-check-kit.js";

export const SEARCH_SUMMARY_MAX = 200;
const ABBREVIATIONS = new Set(["vs", "etc", "incl", "approx", "cf", "inc", "ltd", "co", "no", "fig", "est", "jr", "sr", "dr", "mr", "ms", "st"]);
// Does the dot at `i` end an abbreviation: a known short word, or letters
// each followed by a dot ("e.g.", "i.e.", "U.S.")?
function abbreviationAt(text, i) {
  if (text[i] !== ".") return false;
  const word = text.slice(text.lastIndexOf(" ", i) + 1, i + 1).replace(/^[("']+/, "");
  return /^(?:[a-z]\.){2,}$/i.test(word) || ABBREVIATIONS.has(word.slice(0, -1).toLowerCase());
}
// A cut that keeps less than this much of a sentence ends at a word instead.
const SENTENCE_MIN = 100;

/** The description shortened for a search row: whole when it fits, else up
 *  to the last sentence end inside the limit, else to the last whole word
 *  with "…". */
// Drops trailing spaces and , ; : ( - in one backward pass (a regex
// anchored at the end would rescan a long run of them from every start).
const TRAIL = new Set([" ", "\t", "\n", "\r", ",", ";", ":", "(", "-"]);
function trimEnd(text) {
  let end = text.length;
  while (end > 0 && (TRAIL.has(text[end - 1]) || /\s/.test(text[end - 1]))) end--;
  return text.slice(0, end);
}

export function searchSummary(text, max = SEARCH_SUMMARY_MAX) {
  const t = String(text ?? "").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max + 1);
  // A sentence ends at ". ", "! " or "? " (an abbreviation like "e.g. " is
  // rare in tool descriptions and still ends on whole words).
  // An abbreviation ("vs.", "e.g.", "U.S.") is not one.
  let end = -1;
  for (const m of head.matchAll(/[.!?](?=\s)/g)) if (m.index < max && !abbreviationAt(head, m.index)) end = m.index;
  if (end + 1 >= SENTENCE_MIN) return t.slice(0, end + 1);
  const cut = head.slice(0, max);
  const space = cut.lastIndexOf(" ");
  // A long run with no space (a URL, a token) ends at the last space before
  // it, so no word is ever cut.
  let kept = trimEnd(space > 0 ? cut.slice(0, space) : cut);
  // Nor on an abbreviation: "e.g.…" drops the abbreviation.
  for (let last = kept.lastIndexOf(" "); last > 0 && abbreviationAt(kept, kept.length - 1); last = kept.lastIndexOf(" ")) kept = trimEnd(kept.slice(0, last));
  return `${kept}…`;
}

/** What a multi-check tool or a skill pack covers, as short names; null for
 *  any other tool. `packSteps` maps a pack slug (without "skill-") to its
 *  tool slugs. */
export function searchCovers(def, packSteps) {
  if (!def || typeof def !== "object") return null;
  if (def.slug === "launch-check") return [...LAUNCH_CHECK_COVERS];
  if (def.category === "skill-pack" && typeof def.slug === "string" && def.slug.startsWith("skill-")) {
    const steps = packSteps?.get(def.slug.slice("skill-".length));
    return Array.isArray(steps) && steps.length ? [...steps] : null;
  }
  return null;
}
