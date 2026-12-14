// The one rule a yes or no question's answers over several pictures are
// combined by: image-describe's `overall` and the room types pack's photo
// answer per row (src/tools/room-rows.js) both read it.
//
// A yes or no answer that is not low confidence speaks first, yes before no.
// A "no" is absence: it stands only at high confidence when another picture
// shows the place and still cannot tell after its closer look (a result with
// `closerLook` whose answer stayed "can't tell"). A medium "no" read from a
// kitchen far in a bedroom's background does not outweigh the kitchen's own
// photo that cannot be read; the combined answer is then "can't tell".
export const CANT_TELL = "can't tell";
const ORDER = { high: 0, medium: 1, low: 2 };

/** The combined answer `{ answer, confidence, image }`, or null when an
 *  answer is not yes, no or can't tell (an open question). */
export function overallOf(results) {
  const got = (Array.isArray(results) ? results : []).filter((r) => r && r.answer);
  if (!got.length || !got.every((r) => ["yes", "no", CANT_TELL].includes(r.answer))) return null;
  const pick = ["yes", "no"].find((a) => got.some((r) => r.answer === a && r.confidence !== "low")) || ["yes", "no"].find((a) => got.some((r) => r.answer === a));
  const from = pick ? got.filter((r) => r.answer === pick).sort((a, b) => ORDER[a.confidence] - ORDER[b.confidence])[0] : null;
  const unresolved = got.find((r) => r.answer === CANT_TELL && r.closerLook && r.closerLook.answer !== "yes" && r.closerLook.answer !== "no");
  if (pick === "no" && from?.confidence !== "high" && unresolved) return { answer: CANT_TELL, confidence: unresolved.confidence || "medium", image: unresolved.image || null };
  return { answer: pick || CANT_TELL, confidence: from?.confidence || "high", image: from?.image || null };
}
