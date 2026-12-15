// The seller check pay.fetch (./pay-any.js) makes before it pays an outside
// seller: three free reads of the Agent402 service, each bounded in time.
//
//   /api/index?seller=<host>&purpose=pay        is the seller in the crawled index? (and its
//                                               router labels and the payTo the crawl saw)
//   /api/reputation?seller=<host>&purpose=pay   the free reputation verdict (high, medium, low
//                                               or not-enough-data), measured by the service
//   /api/payee-screen?address=<payTo>           is the payTo on the OFAC SDN list?
//
// Every value returned is one this module builds (a word, a boolean, a fixed
// warning): no text the seller or the index wrote is passed on. A seller is
// "known" only when it is in the index and its verdict is high or medium.
// The anonymous install id (./install-id.js) rides only on the two seller
// lookups, and only to the default service's exact origin.

import { jsonOf } from "./discovery.js";

const DEFAULT_ORIGIN = "https://agent402.tools";
export const KNOWN_VERDICTS = Object.freeze(["high", "medium"]);
const VERDICT_WORDS = new Set(["high", "medium", "low", "not-enough-data"]);

async function readJson(fetchImpl, url, { headers = {}, timeoutMs }) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal: ctl.signal, redirect: "error" });
    let body = null;
    try { body = await jsonOf(r); } catch { body = null; }
    return { status: r.status, body };
  } catch { return { status: 0, body: null }; } finally { clearTimeout(t); }
}

const sameAddress = (a, b) => (/^0x[0-9a-fA-F]{40}$/.test(a) && /^0x[0-9a-fA-F]{40}$/.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * @param {{ base: string, host: string, payTo: string, network: string, fetchImpl: Function,
 *           installId?: string|null, timeoutMs?: number }} o
 * @returns {Promise<{ indexed: boolean|null, verdict: string|null, screen: "clear"|"listed"|"unavailable"|"not-applicable",
 *           known: boolean, warnings: string[] }>}
 */
export async function checkSeller({ base, host, payTo, network, fetchImpl, installId = null, timeoutMs = 6000, screenPayTo = true }) {
  const b = String(base).replace(/\/$/, "");
  const own = (() => { try { return new URL(b).origin === DEFAULT_ORIGIN; } catch { return false; } })();
  const lookupHeaders = own && installId ? { "X-Agent402-Install": installId } : {};
  const q = encodeURIComponent(host);
  const [index, rep, screen] = await Promise.all([
    readJson(fetchImpl, `${b}/api/index?seller=${q}&purpose=pay`, { headers: lookupHeaders, timeoutMs }),
    readJson(fetchImpl, `${b}/api/reputation?seller=${q}&purpose=pay`, { headers: lookupHeaders, timeoutMs }),
    // A card payment names a Stripe profile, not a chain address: there is no
    // address to screen, and the card networks screen their own payments.
    screenPayTo ? readJson(fetchImpl, `${b}/api/payee-screen?address=${encodeURIComponent(payTo)}`, { timeoutMs }) : Promise.resolve(null),
  ]);
  const warnings = [];
  const indexed = index.status === 200 && index.body && typeof index.body === "object" ? true : index.status === 404 ? false : null;
  if (indexed === null) warnings.push("the seller index could not be read");
  if (indexed) {
    const labels = JSON.stringify(Object.fromEntries(Object.entries(index.body).filter(([k]) => /^routerDispatch/.test(k))));
    if (labels.includes("listed_only")) warnings.push("the router lists this seller and does not buy from it");
    if (labels.includes("category_excluded")) warnings.push("the router does not buy this seller's category");
    // A payee the index serves visibly, else one it holds unproven in the envelope (compared only, never shown).
    const visible = index.body.payToByNetwork && typeof index.body.payToByNetwork === "object" ? index.body.payToByNetwork[network] : null;
    const held = Array.isArray(index.body.sellerProvided?.payees) ? index.body.sellerProvided.payees.find((p) => p && p.network === network && typeof p.payTo === "string")?.payTo : null;
    const seen = typeof visible === "string" ? visible : held ?? null;
    if (typeof seen === "string" && !sameAddress(seen, String(payTo))) warnings.push("the payTo in this 402 differs from the one the index saw for this seller");
  }
  const word = rep.status === 200 ? rep.body?.reputation?.verdict : null;
  const verdict = typeof word === "string" && VERDICT_WORDS.has(word) ? word : null;
  if (verdict === "low") warnings.push("the reputation verdict is low");
  let screenWord = screenPayTo ? "unavailable" : "not-applicable";
  if (screen && screen.status === 200 && screen.body && screen.body.loaded === true && typeof screen.body.listed === "boolean") screenWord = screen.body.listed ? "listed" : "clear";
  if (screenWord === "unavailable") warnings.push("the sanctions screen could not be read, so this payment is not paid without asking");
  const known = indexed === true && KNOWN_VERDICTS.includes(verdict) && (screenWord === "clear" || screenWord === "not-applicable");
  return { indexed, verdict, screen: screenWord, known, warnings };
}
