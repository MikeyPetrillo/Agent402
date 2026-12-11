// One evidence scale for the extraction packs' per-field values (room-types and
// room-types-batch today): each value's `evidence` word, strongest first, so a
// caller can keep one rule across packs ("store only listed or photo"). Words
// in one step are equal. `inferred` is a place on the scale for a pack that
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
