// The words that stand where a price would, when a sentence names a route this
// catalog does not price (a subset document, a self-host without that tool).
//
// A noun phrase, so it reads in every slot a price takes: "for <price> a
// call", "<price> per call", "(<price>)", "(from <price>, ...)". An
// instruction in that slot ("see /api/pricing") made "for see /api/pricing a
// call". A table cell, which holds no sentence, keeps its own wording
// (src/task-table.js).
export const UNLISTED_PRICE = "the price listed at /api/pricing";

/** A catalog entry's price string, or the phrase above. */
export const priceOrUnlisted = (def) => (def && typeof def.price === "string" && def.price ? def.price : UNLISTED_PRICE);
