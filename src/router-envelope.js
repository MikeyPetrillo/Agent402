// The router reads an outside row's own text as data (its match score, its
// category rules and the judges, which quote it fenced): /api/route serves the
// row's visible fields as neutral values and the seller's words only in
// sellerProvided, so the external leg (resolveExternalSeller, src/server.js)
// reads them back from there. The slug the answer and the receipt name stays
// the served one; the seller's own rides as matchSlug, which the match floor
// scores (lexicalScoreOf, src/tools/route-execute.js).
// scripts/test-router-envelope-readback.js.

/** One /api/route row as the router reads it. Our own rows and rows with no envelope are returned as given. */
export function routerRow(x) {
  const p = x && x.ours !== true && x.sellerProvided;
  if (!p || typeof p !== "object") return x;
  return { ...x, name: p.name ?? x.name, description: p.description ?? "", tags: Array.isArray(p.tags) ? p.tags : [], category: p.category ?? x.category, matchSlug: p.slug ?? x.slug };
}

/** A routeQuery result with every row read through routerRow. */
export const forRouter = (r) => (Array.isArray(r?.results) ? { ...r, results: r.results.map(routerRow) } : r);
