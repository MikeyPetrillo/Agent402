// The request board's own answer (src/request-board.js ownMatch): one of this
// server's tools that fits a new request, or none.
//
// ONLY A TOOL CREDITS PAY FOR. An answer of ours says "you can pay for it with
// credits or with a wallet" (BUY_OURS_NOTE, src/request-board-copy.js), and
// most posters hold a credits key. Credits do not pay for a tool bound to a
// wallet's identity (the memory tools and their kin) or for a route that buys
// from an outside seller, so those are passed over here: the rule is the
// credits gate's own two readings (src/credits-coverage.js creditsPay), never
// a list kept in this file.
//
// DISPLAY ONLY, as the board is: this reads the search's ranking and changes
// nothing in it.
import { creditsPay } from "./credits-coverage.js";
import { toolFitsTopic } from "./request-board-rules.js";

/**
 * @param {object} d
 * @param {object} d.catalog                     the served catalog (route -> entry)
 * @param {(text:string)=>Array<{slug:string,score:number,priceUsd:number,weak?:boolean}>} d.find  the search's own rows for a text, best first
 * @param {string} d.baseUrl
 * @param {number} d.minScore                    a row scoring under this is no match
 * @returns {(q:{topic:string,text:string,maxUsd:number})=>null|{slug:string,method:string,route:string,url:string,priceUsd:number}}
 */
export function createOwnMatch({ catalog, find, baseUrl, minScore }) {
  const bySlug = () => new Map(Object.values(catalog || {}).filter((d) => d && typeof d.slug === "string").map((d) => [d.slug, d]));
  return ({ topic, text, maxUsd }) => {
    let rows = [];
    try { rows = find(text) || []; } catch { rows = []; }
    const defs = bySlug();
    // The first strong, priced row that credits pay for; a tool they do not pay for is passed over.
    const row = rows.find((r) => !r.weak && Number(r.score) >= minScore && Number(r.priceUsd) > 0 && Number(r.priceUsd) <= maxUsd && creditsPay(defs.get(r.slug)));
    const def = row ? defs.get(row.slug) : null;
    if (!def || typeof def.quote === "function" || typeof def.route !== "string" || !toolFitsTopic(topic, `${def.name || ""} ${def.description || ""} ${(def.tags || []).join(" ")}`)) return null;
    const [method, route] = def.route.split(" ");
    return { slug: def.slug, method, route, url: `${baseUrl}${route}`, priceUsd: Number(row.priceUsd) };
  };
}
