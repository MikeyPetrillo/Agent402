// One evidence scale for the extraction packs' per-field values (room-types,
// room-types-batch and policy-finder; EVIDENCE_PACKS): each value's `evidence`
// word, strongest first, so a caller can keep one rule across packs ("store
// only listed or photo"). Words in one step are equal. A field the pack read
// from the page's own words is `listed`; one the pages read do not state is
// `not_listed`, whatever the pack's own state word says about where it looked. `inferred` is a place on the scale for a pack that
// reads a value from other values; room-types never writes it: its values are
// the page's own words or a photo, never a guess.
export const EVIDENCE_SCALE = Object.freeze([
  Object.freeze(["listed"]),
  Object.freeze(["photo_yes", "photo_no"]),
  Object.freeze(["inferred"]),
  Object.freeze(["not_listed"]),
]);
export const EVIDENCE_WORDS = Object.freeze(EVIDENCE_SCALE.flat());

/** A word's step on the scale: 0 is the strongest; -1 for a word not on it. */
export const evidenceRank = (word) => EVIDENCE_SCALE.findIndex((step) => step.includes(word));

/** Whether `word` is at least as strong as `floor` (both on the scale). */
export const evidenceAtLeast = (word, floor) => {
  const a = evidenceRank(word), b = evidenceRank(floor);
  return a >= 0 && b >= 0 && a <= b;
};

/** The packs whose per-field values carry `evidence` on EVIDENCE_SCALE, and
 *  the answer field that holds the scale (scripts/test-evidence-scale.js). */
export const EVIDENCE_PACKS = Object.freeze(["room-types", "room-types-batch", "policy-finder"]);

/** The evidence word of a field a pack read from text: listed when the pages
 *  state it, not_listed when they do not. */
export const statedEvidence = (stated) => (stated ? "listed" : "not_listed");

// ONE CONFIDENCE SCALE. Where a tool's answer carries `confidence` as a word
// (a photo answer within its evidence step, a name's type, the site chosen as
// a business's own), it is one of CONFIDENCE_WORDS, strongest first, with the
// same meaning everywhere: how sure the reading is, never where it came from
// (that is `evidence`). "none" is the word for no reading at all (no site
// chosen, nothing asked); a number is never written under this name by these
// tools (CONFIDENCE_WORD_TOOLS, scripts/test-evidence-scale.js).
export const CONFIDENCE_WORDS = Object.freeze(["high", "medium", "low"]);
export const CONFIDENCE_NONE = "none";
export const CONFIDENCE_WORD_TOOLS = Object.freeze(["room-types", "room-types-batch", "image-describe", "official-site", "named-entities"]);
/** A word's step on the confidence scale: 0 is the strongest; -1 off it. */
export const confidenceRank = (word) => CONFIDENCE_WORDS.indexOf(word);
