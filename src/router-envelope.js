// The router reads an outside row's own text as data (its match score, its
// category rules and the judges, which quote it fenced): /api/route serves the
// row's visible fields as neutral values and the seller's words only in
// sellerProvided, so the external leg (resolveExternalSeller, src/server.js)
// reads them back from there. The slug the answer and the receipt name stays
// the served one; the seller's own rides as matchSlug, which the match floor
// scores (lexicalScoreOf, src/tools/route-execute.js).
// scripts/test-router-envelope-readback.js.

// The listing's whole description, for matching: the envelope serves only its
// descriptive sentences (descriptiveSentences, src/listing-screen.js), and the
// router's match, category and people-data rules read the whole text. The
// index sets the resolver when it loads (listedDescriptionFor, src/x402-index.js),
// in the server and in the router worker alike. A row read once keeps the text
// under a symbol, so reading it again (dispatchEligibility) reads the same.
let fullDescriptionOf = null;
export function setFullDescriptionResolver(fn) { fullDescriptionOf = typeof fn === "function" ? fn : null; }
const FULL_DESCRIPTION = Symbol("routerFullDescription");

/** One /api/route row as the router reads it. Our own rows and rows with no envelope are returned as given. */
export function routerRow(x, fullOf = fullDescriptionOf) {
  const p = x && x.ours !== true && x.sellerProvided;
  if (!p || typeof p !== "object") return x;
  const full = typeof x[FULL_DESCRIPTION] === "string" ? x[FULL_DESCRIPTION] : typeof fullOf === "function" ? fullOf(x) : null;
  const out = { ...x, name: p.name ?? x.name, description: (typeof full === "string" ? full : null) ?? p.description ?? "", tags: Array.isArray(p.tags) ? p.tags : [], category: p.category ?? x.category, matchSlug: p.slug ?? x.slug };
  if (typeof full === "string") out[FULL_DESCRIPTION] = full;
  return out;
}

/** A routeQuery result with every row read through routerRow. */
export const forRouter = (r) => (Array.isArray(r?.results) ? { ...r, results: r.results.map((x) => routerRow(x)) } : r);
