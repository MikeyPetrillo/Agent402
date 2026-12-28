// A source that answers 200 without its data is an uncharged 502, never a
// false fact the buyer pays for (src/tools/source-field.js).
//
// Two boots' worth of evidence from one server whose every outbound read is
// stubbed (scripts/lib/stub-source-preload.js), each tool called with its own
// published example:
//   1. `{}` from the source: every tool in HELD answers 502 naming the source.
//   2. the same tools' real empty answers (what each source sends when nothing
//      matched) still answer 200 with a count of 0, so a true "none" is sold.
//   3. the class: a tool that reads one source and answers 200 to `{}` is on
//      ANSWERS_ANYWAY with its reason; a new one fails here until it is read.
//
//   node scripts/test-source-field.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { METERED_SLUGS } from "../src/metered-slugs.js";
import { sourceField, sourceList, sourceFieldMissing } from "../src/tools/source-field.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const threw = (fn) => { try { fn(); return null; } catch (e) { return e; } };

// ---- the rule itself ----
ok(sourceField({ rows: [] }, "rows", "list", "S").length === 0, "an empty list is an answer");
ok(sourceField({ result: null }, "result", "any", "S") === null, "a null JSON-RPC result is an answer");
for (const [data, kind] of [[{}, "any"], [null, "list"], ["x", "any"], [{ a: "x" }, "list"], [{ a: null }, "value"], [{ a: "" }, "text"], [{ a: 1 }, "flag"], [{ a: [] }, "object"]]) {
  const e = threw(() => sourceField(data, "a", kind, "S"));
  ok(e?.statusCode === 502 && e.attribution === "upstream", `${JSON.stringify(data)} read as ${kind} is an upstream 502`);
}
ok(threw(() => sourceList({}, "S"))?.statusCode === 502 && sourceList([], "S").length === 0, "a list source must answer a list");
ok(sourceFieldMissing("S", "list").message.startsWith("S answered without its list"), "the refusal names the source");

// ---- every tool that reads its source's field through the rule ----
const HELD = [
  "weather-alerts", "earthquakes", "vehicle-recalls", "college-lookup", "fec-candidates", "federal-awards", "edgar-xbrl-frame",
  "wallet-balance", "token-metadata", "token-price", "wallet-transactions", "nft-holdings", "nft-metadata", "gas-snapshot",
  "asset-transfers", "token-balances", "token-allowance", "l2-gas-comparison", "nft-collection", "captcha-verify",
  "whois", "github-repo", "lei-lookup", "wikidata-entity", "selector-lookup", "ens-bulk-resolve", "eas-attestations",
  "crypto-trending", "crypto-history", "coin-search", "rwa-markets", "rwa-asset", "rwa-perps", "rwa-issuer", "perp-dex-limits",
  "sol-token-pairs", "sol-trending", "barcode-lookup", "flood-outlook",
];
// What each source sends when nothing matched, read from the live source, and
// the field of our answer that must read "none" (and the source's status when not 200).
const EMPTY = [
  ["earthquakes", { type: "FeatureCollection", metadata: { count: 0 }, features: [] }, (b) => b.count === 0],
  ["weather-alerts", { type: "FeatureCollection", features: [] }, (b) => b.count === 0],
  ["vehicle-recalls", { Count: 0, Message: "Results returned successfully", results: [] }, (b) => b.count === 0],
  ["federal-awards", { results: [], page_metadata: { page: 1, hasNext: false } }, (b) => b.count === 0],
  ["asset-transfers", { jsonrpc: "2.0", id: 1, result: { transfers: [] } }, (b) => b.count === 0],
  ["token-metadata", { jsonrpc: "2.0", id: 1, result: { symbol: null, name: null, decimals: null, logo: null } }, (b) => b.symbol === null],
  ["captcha-verify", { success: false, "error-codes": ["invalid-input-response"] }, (b) => b.success === false && b.errorCodes.length === 1],
  ["wikidata-entity", { error: { code: "no-such-entity", info: "none" } }, (b) => b.found === false],
  ["barcode-lookup", { code: "4099999999990", status: 0, status_verbose: "product not found" }, (b) => b.found === false, 404],
  ["selector-lookup", { count: 0, next: null, results: [] }, (b) => b.found === false],
];
// Tools that answer 200 when their source sends `{}`, and why that is right.
const ANSWERS_ANYWAY = {
  "the body is the subject": ["fetch-json", "http-check", "http-headers", "tech-stack", "page-change", "robots-check", "x402-quote", "x402-audit", "seller-payability", "a2a-card-fetch", "favicon-grab", "launch-check", "unshorten-url", "site-map", "site-crawl", "site-crawl-large", "page-speed", "html-frames", "archive-snapshot", "official-site"],
  "answered from DNS, TLS or this process": ["ip-info", "email-validate", "tls-cert", "dns", "dns-lookup", "dns-propagation", "dmarc-check", "dkim-lookup", "spf-check", "asn-info", "email-deliverability", "transfer-authorization", "x402-trending", "demand-radar", "bestsellers", "onchain-sql-schema", "action-gate", "loop-gate", "sql-guard", "seller-dossier", "seller-reputation"],
  "the source leaves its field out when nothing matched": ["place-lookup", "coin-price-by-contract", "sol-token-search", "search-suggest", "licensed-media-search", "name-records"],
  "each read has a state of its own in the answer": ["nft-floor", "b20-token-info", "calldata-decode"],
};
const anyway = new Set(Object.values(ANSWERS_ANYWAY).flat());
// Not driven: needs a browser, a session, a file worker or a payer.
const SKIP = /^(skill-|memory-|browser|render|screenshot|page-speed$|page-images$|html-frames$|pdf|image|video|audio|ocr)/;

const srv = await bootServer({
  stores: "source-field", ipc: true, args: ["--import", "./scripts/lib/stub-source-preload.js"],
  env: { FREE_MODE: "true", REDIS_URL: "", ROUTER_WORKERS: "0", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", ALCHEMY_API_KEY: "test", COINGECKO_API_KEY: "", GITHUB_TOKEN: "" },
});
const setBody = (b, sourceStatus = 200) => new Promise((resolve) => { srv.child.once("message", resolve); srv.child.send({ sourceBody: JSON.stringify(b), sourceStatus }); });
try {
  const doc = await (await fetch(`${srv.url}/openapi-full.json`)).json();
  const { endpoints } = await (await fetch(`${srv.url}/api/pricing`)).json();
  const bySlug = new Map(endpoints.map((e) => [e.slug, e]));
  const call = async (slug) => {
    const e = bySlug.get(slug);
    if (!e) return null;
    const op = doc.paths[e.path]?.[e.method.toLowerCase()] ?? {};
    const json = op.requestBody?.content?.["application/json"];
    const query = new URLSearchParams((op.parameters || []).filter((p) => p.in === "query" && p.example !== undefined).map((p) => [p.name, typeof p.example === "string" ? p.example : JSON.stringify(p.example)]));
    const init = e.method === "GET" ? {} : { method: e.method, headers: { "content-type": "application/json" }, body: JSON.stringify(json?.example ?? json?.schema?.example ?? {}) };
    try {
      const r = await fetch(`${srv.url}${e.path}${e.method === "GET" && query.size ? `?${query}` : ""}`, { ...init, signal: AbortSignal.timeout(30_000) });
      const text = await r.text();
      let body = null; try { body = JSON.parse(text); } catch { /* bytes */ }
      return { status: r.status, body, text };
    } catch (err) { return { status: 0, body: null, text: String(err?.message || err) }; }
  };

  for (const slug of HELD) {
    const r = await call(slug);
    ok(r && r.status === 502 && /answered without its/.test(r.text), `${slug}: a source that answers {} is an uncharged 502 (${r ? `${r.status} ${r.text.slice(0, 140)}` : "not served"})`);
  }
  for (const slug of ["contract-source", "contract-abi"]) {
    const r = await call(slug);
    ok(r && r.status >= 500, `${slug}: never "not verified" on a source that answers {} (${r?.status})`);
  }

  const rest = endpoints.map((e) => e.slug).filter((s) => WALLET_ONLY_SLUGS.has(s) && !METERED_SLUGS.has(s) && !HELD.includes(s) && !anyway.has(s) && !SKIP.test(s));
  const answered = [];
  const queue = [...rest];
  await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) { const s = queue.shift(); if ((await call(s))?.status === 200) answered.push(s); } }));
  ok(rest.length > 80, `the class is driven (${rest.length} more tools)`);
  ok(answered.length === 0, `no other tool sells an answer over a source that sent {} (${answered.join(", ") || "none"})`);

  for (const [slug, body, none, status] of EMPTY) {
    await setBody(body, status);
    const r = await call(slug);
    ok(r?.status === 200 && none(r.body), `${slug}: a true "none" is still answered (${r?.status} ${r?.text.slice(0, 120)})`);
  }
} finally {
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
