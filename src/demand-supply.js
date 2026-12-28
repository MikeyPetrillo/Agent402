// What outside sellers list for a demand topic, read from the public index
// (/marketplace/tools): how many listings and sellers, and their prices. Facts
// a visitor of that page can count, with no order, score or choice of ours, and
// no seller's name or words. That page holds only sellers whose last read
// succeeded, so a counted seller answered us then.
//
// NO WEAK MATCHES. A listing counts only when its own name or path carries every
// word of one of the searches below, as whole words. A listing that only
// mentions them somewhere in its text is not counted, and it takes away the
// right to say that nobody sells it: that is said only when the index is loaded
// and no listing mentions them at all.

/** Our own searches for each topic (src/demand-topics.js). Never a caller's words. */
export const TOPIC_SEARCHES = Object.freeze({
  "crypto-prices": ["crypto price", "bitcoin price", "token price"], "stocks-filings": ["stock price", "stock quote", "sec filings"],
  "economic-data": ["cpi", "unemployment", "inflation"], "forecasts-markets": ["prediction market", "polymarket", "kalshi"],
  "time-zones": ["timezone", "time zone", "timestamp"], dates: ["holidays", "business days", "calendar"], hashing: ["hash", "checksum"],
  encoding: ["base64", "encode", "decode"], "sign-in-tokens": ["jwt"], "unique-ids": ["uuid"], units: ["unit convert", "unit conversion", "unit converter"],
  "math-statistics": ["calculator", "statistics"], tables: ["csv", "spreadsheet"], json: ["json format", "json validate", "json schema"], "log-analysis": ["log analysis", "log parser"],
  writing: ["rewrite", "translate", "proofread"], research: ["research", "summarize"], "web-search": ["web search", "news search"], "web-pages": ["scrape", "crawl", "web page"],
  "social-media": ["instagram", "tiktok", "twitter", "linkedin"], "images-codes": ["qr", "ocr", "screenshot"], "audio-video": ["transcribe", "transcription", "youtube"],
  documents: ["pdf", "invoice"], jobs: ["job search", "job postings", "jobs"], travel: ["flight search", "flights", "hotels"], shopping: ["product search", "shopping"],
  "site-building": ["site builder", "website builder", "landing page"], weather: ["weather"], network: ["dns", "whois", "cidr"], "agent-safety": ["prompt injection", "mcp security"],
  security: ["cve", "vulnerability"], "receipts-proofs": ["receipt", "attestation", "verify signature"], "wallets-chains": ["wallet balance", "token balance"],
  "ai-models": ["chat completions", "embeddings"], code: ["run python", "execute code", "code execution"], "public-records": ["patent", "business registry"],
});

export const SUPPLY_TTL_MS = 6 * 3_600_000;
const words = (t) => String(t || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w));
/** Does a listing's own name or path carry every word of the search? */
export function namesIt(search, row) {
  const have = new Set(words(`${row?.name || ""} ${row?.route || ""}`));
  return words(search).every((w) => have.has(w));
}

/** One set of searches -> { state, listings, sellers, prices }. `find(search)`
 *  answers { matched, results: [{ seller, name, route, url, priceUsd }] }. */
export async function readSupply(searches, find) {
  const kept = new Map();
  let mentions = 0, more = false;
  for (const q of searches) {
    const d = await find(q);
    if (!d) return { state: "not checked" };
    mentions += Number(d.matched) || 0;
    if ((Number(d.matched) || 0) > d.results.length) more = true;
    for (const r of d.results) if (namesIt(q, r)) kept.set(`${r.method || ""} ${r.url}`, r);
  }
  const rows = [...kept.values()];
  if (!rows.length) return { state: mentions ? "unclear" : "none found" };
  const prices = rows.map((r) => r.priceUsd).filter((p) => typeof p === "number" && p > 0).sort((a, b) => a - b);
  return {
    state: "offered", listings: rows.length, sellers: new Set(rows.map((r) => r.seller)).size, ...(more ? { atLeast: true } : {}),
    ...(prices.length ? { lowestUsd: prices[0], middleUsd: prices[Math.floor((prices.length - 1) / 2)], highestUsd: prices[prices.length - 1] } : {}),
  };
}
