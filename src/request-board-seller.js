// A listed seller's one named tool, as the request board reads it
// (src/request-board.js `sellerTool`): the seller as GET /api/index?seller=
// serves it now (verified when its paywall answered our read) and the ONE tool
// an answer or an offer names, with the router's public label.
//
// The board shows one tool per answer. It used to build the seller's whole
// record (up to 500 rows, each labelled and screened) to read that one row,
// every seller of a feed in one event-loop turn, and keep up to 500 whole
// records. Measured on a 100,000-tool index, a feed of 150 requests answered
// by 450 sellers held the loop 1.2 to 3.2 s, again every 30 s. Now only the
// rows of the named method and route are built (the index's own functions,
// passed in), the feed is built a slice per turn (src/request-board.js
// feedSliced), and what is kept is the small row the board reads.
// scripts/test-seller-tool-lookup.js builds the feed both ways on a
// synthetic index and compares the bytes.
//
// Kept KEEP_MS at most, as the whole record was: a seller's own fields from
// its first lookup, a tool's row from its first. Bounded by sellers and by
// the characters the kept rows hold; past either bound everything kept is
// dropped and read again.

export const KEEP_MS = 30_000;
export const MAX_SELLERS = 500;
export const MAX_ROW_CHARS = 1_000_000;

/**
 * @param {object} deps
 * @param {(key:string)=>null|object} deps.sellerBase    the seller-wide fields (x402-index sellerDetailBase)
 * @param {(key:string, method:string, route:string)=>object[]} deps.sellerRows  the record's rows of that method and route, in its order (sellerDetailRowsNamed)
 * @param {(base:object, row:object)=>object} deps.verdict   one row with the router's label (server.js sellerToolVerdict)
 * @param {(key:string, row:object)=>object} deps.screenRow  one labelled row as it is served (screenSellerToolRowForServe)
 * @param {(slug:string)=>string|null} deps.routeOfSlug      the path of our own tool of that slug
 * @param {(key:string)=>string} deps.hostOf
 * @param {(key:string)=>string} deps.statusPath
 * @param {(key:string, route:string)=>string|null} deps.routeUrl
 * @param {(route:string)=>boolean} deps.isTemplate
 * @returns {((key:string, named:{method:string,route:string})=>null|{key:string,host:string,statusPath:string,verified:boolean,tools:object[]}) & {kept:()=>{sellers:number,rows:number,chars:number}}}
 */
export function createBoardSellerTool({ sellerBase, sellerRows, verdict, screenRow, routeOfSlug, hostOf, statusPath, routeUrl, isTemplate, now = () => Date.now(), keepMs = KEEP_MS, maxSellers = MAX_SELLERS, maxRowChars = MAX_ROW_CHARS }) {
  const kept = new Map(); // seller key -> { at, seller: null | { key, host, statusPath, verified }, base, tools: Map("METHOD route" -> row | null) }
  let rows = 0, chars = 0;
  const drop = () => { kept.clear(); rows = 0; chars = 0; };
  /** One served row as the board reads it, or null when it is not a tool a seller may name. */
  function boardRow(key, x) {
    // Only a tool whose own route showed a working paywall is one a seller may name.
    if (!x || typeof x.route !== "string" || typeof x.method !== "string" || x.paid === false || !x.paywallEvidence || isTemplate(x.route)) return null;
    const url = routeUrl(key, x.route), via = x.executeViaCallableNow === true && x.executeVia?.tool ? routeOfSlug(x.executeVia.tool) : null;
    return url ? { method: x.method.toUpperCase(), route: x.route, url, name: typeof x.name === "string" ? x.name : "", priceUsd: x.priceKnown === false ? 0 : Number(x.priceUsd) || 0, text: `${x.name || ""} ${x.description || ""} ${(x.tags || []).join(" ")} ${x.route}`, router: via ? { route: via, callableNow: true, lane: x.executeViaLane || null } : { callableNow: false } } : null;
  }
  function entryOf(key, t) {
    const hit = kept.get(key);
    if (hit && t - hit.at < keepMs) return hit;
    if (hit) { rows -= hit.tools.size; chars -= hit.chars; kept.delete(key); }
    const base = typeof key === "string" ? sellerBase(key) : null;
    // Verified: the listing is not delisted and our last reading of its paywall did not fail.
    const seller = base && base.origin === key ? { key, host: hostOf(key), statusPath: statusPath(key), verified: base.paywall?.ok !== false && base.listed !== false } : null;
    if (kept.size >= maxSellers) drop();
    const entry = { at: t, seller, base: seller ? base : null, tools: new Map(), chars: 0 };
    kept.set(key, entry);
    return entry;
  }
  function lookup(key, named) {
    const t = now();
    let entry = entryOf(key, t);
    if (!entry.seller) return null;
    const method = typeof named?.method === "string" ? named.method : "", route = typeof named?.route === "string" ? named.route : "";
    const id = `${method} ${route}`;
    let tool = entry.tools.get(id);
    if (tool === undefined) {
      tool = null;
      // The first row of that method and route the record would serve and the board would take.
      for (const row of method && route ? sellerRows(key, method, route) : []) {
        tool = boardRow(key, screenRow(key, verdict(entry.base, row)));
        if (tool) break;
      }
      const size = id.length + (tool ? tool.url.length + tool.route.length + tool.name.length + tool.text.length : 0);
      if (chars + size > maxRowChars) { drop(); entry = entryOf(key, t); if (!entry.seller) return null; }
      entry.tools.set(id, tool); entry.chars += size;
      rows++; chars += size;
    }
    return { ...entry.seller, tools: tool ? [tool] : [] };
  }
  lookup.kept = () => ({ sellers: kept.size, rows, chars });
  return lookup;
}
