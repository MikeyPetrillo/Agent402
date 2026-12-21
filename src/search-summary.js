// What a catalog.search row says of a tool in a few lines: a description that
// ends on a whole sentence, never mid-word ("…phone layout, sh…" left a
// caller unable to tell from search alone what launch-check reads), and, for a
// tool that runs several checks or steps, the list of them as `covers`.
// catalog.find rows use the same text; /api/find and /openapi.json keep the
// whole description. Pure; no network.

import { LAUNCH_CHECK_COVERS } from "./tools/launch-check-kit.js";

export const SEARCH_SUMMARY_MAX = 200;
// A cut that keeps less than this much of a sentence ends at a word instead.
const SENTENCE_MIN = 100;

/** The description shortened for a search row: whole when it fits, else up
 *  to the last sentence end inside the limit, else to the last whole word
 *  with "…". */
export function searchSummary(text, max = SEARCH_SUMMARY_MAX) {
  const t = String(text ?? "").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max + 1);
  // A sentence ends at ". ", "! " or "? " (an abbreviation like "e.g. " is
  // rare in tool descriptions and still ends on whole words).
  let end = -1;
  for (const m of head.matchAll(/[.!?](?=\s)/g)) if (m.index < max) end = m.index;
  if (end + 1 >= SENTENCE_MIN) return t.slice(0, end + 1);
  const cut = head.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > SENTENCE_MIN ? cut.slice(0, space) : cut).replace(/[\s,;:(-]+$/, "")}…`;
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
