// The last complete reading of outside supply (src/demand-supply.js), kept in
// the state store so a restart does not empty it: the seller index takes up to
// 45 minutes to load after one, and a report sold without this part was a
// thinner report at full price. Our own searches' counts and prices, and how
// many listings each shown request had, under the request's keyed hash. No
// wording, no seller's name and no caller is held.
import { createHash } from "node:crypto";
import { SKIP_UPDATE, createJsonDocument } from "./json-document.js";

/** A reading older than this is not sold as the state of the market. */
export const SUPPLY_KEEP_MS = 7 * 86_400_000;
let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: "demand-supply", file: process.env.DEMAND_SUPPLY_FILE || "/data/demand-supply.json", log: () => {} }));
/** What a reading was made with: a changed search makes its old count another question's answer. */
export const searchKey = (searches) => createHash("sha256").update(JSON.stringify(searches)).digest("hex").slice(0, 12);

/** Keep a reading; a later one, by another server, is never replaced by an earlier. */
export async function keepSupply({ at, supply, searches, rows }) {
  const sets = Object.fromEntries([...supply].map(([k, o]) => [k, { q: searchKey(searches.get(k)), o }]));
  const r = await docOf().update((b) => (Number(b?.at) > at ? SKIP_UPDATE : { at, sets, rows: Object.fromEntries(rows) }), { fallback: null });
  if (!r?.ok) console.warn("[demand-radar] the outside sellers reading was not stored; it is kept in memory");
}
/** The kept reading, or null: none, too old, or made with other searches than
 *  this build's for more than half of them. A search this build changed since is
 *  left out of `supply`, never answered with the old one's count. A read that
 *  failed throws: it says nothing about whether a reading is kept. */
export async function readKeptSupply(searches, now = Date.now()) {
  const r = await docOf().read({ quiet: true });
  if (!r?.ok) throw new Error("the kept reading was not read");
  const b = r.body;
  if (!b || !(Number(b.at) > now - SUPPLY_KEEP_MS) || b.at > now + 60_000) return null;
  const supply = new Map();
  for (const [k, q] of searches) { const s = b.sets?.[k]; if (s?.o?.state && s.q === searchKey(q)) supply.set(k, s.o); }
  if (supply.size * 2 < searches.size) return null;
  return { at: b.at, supply, rows: new Map(Object.entries(b.rows || {}).filter(([, n]) => Number.isSafeInteger(n))) };
}
/** Test seam. */
export function __resetKeptSupply() { doc = null; }
