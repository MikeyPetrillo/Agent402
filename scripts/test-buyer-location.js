// The buyer's country and region a sale keeps for tax records
// (src/buyer-location.js, the sales ledger's buyer_country and buyer_region):
// read from the CDN's own headers only on a request proven to come through it,
// never from a client header; from the billing address on card and credits
// sales; stored on the row and read by the operator's tax report, never by a
// public reader.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "buyer-loc-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const { saleLocationOf, billingLocationOf, cleanBuyerCountry, cleanBuyerRegion } = await import("../src/buyer-location.js");
const req = (headers, viaCdn) => ({ headers, viaCdn });

// Proven peer: the CDN's headers are read.
{
  const l = saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "NC" }, true));
  ok(l.buyerCountry === "US" && l.buyerRegion === "US-NC", `a request proven to come through the CDN keeps its country and region (${JSON.stringify(l)})`);
  const full = saleLocationOf(req({ "cf-ipcountry": "de", "cf-region-code": "DE-BY" }, true));
  ok(full.buyerCountry === "DE" && full.buyerRegion === "DE-BY", "a full subdivision code reads the same");
  const noRegion = saleLocationOf(req({ "cf-ipcountry": "FR" }, true));
  ok(noRegion.buyerCountry === "FR" && noRegion.buyerRegion === null, "no region header: the country alone");
}
// Unproven peer: never read, whatever it sends.
{
  const l = saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "NC" }, false));
  ok(l.buyerCountry === null && l.buyerRegion === null, "a request not proven to come through the CDN keeps no location");
  const l2 = saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "NC" }, undefined));
  ok(l2.buyerCountry === null && l2.buyerRegion === null, "no viaCdn mark: no location");
}
// Malformed, repeated or non-country values prove nothing.
{
  ok(saleLocationOf(req({ "cf-ipcountry": "XX" }, true)).buyerCountry === null && saleLocationOf(req({ "cf-ipcountry": "T1" }, true)).buyerCountry === null, "XX and T1 are not a country");
  ok(saleLocationOf(req({ "cf-ipcountry": "US, CA" }, true)).buyerCountry === null, "a joined repeat proves nothing");
  ok(saleLocationOf(req({ "cf-ipcountry": ["US", "US"] }, true)).buyerCountry === null, "a repeated header proves nothing");
  ok(saleLocationOf(req({ "cf-ipcountry": "USA" }, true)).buyerCountry === null, "a three-letter value is not kept");
  ok(saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "North Carolina" }, true)).buyerRegion === null, "a region name is not a code and is not kept");
  ok(saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "CA-ON" }, true)).buyerRegion === null, "a region code of another country is not kept");
}
// Billing address (card and credits).
{
  const b = billingLocationOf({ country: "us", state: "nc", postal: "27601" });
  ok(b.buyerCountry === "US" && b.buyerRegion === "US-NC", "a billing address keeps its country and state, never the postal code");
  ok(billingLocationOf(null).buyerCountry === null && billingLocationOf({ country: "IE", state: "County Dublin" }).buyerRegion === null, "no address or a state name: nothing kept beyond the country");
  ok(cleanBuyerCountry("<b>") === null && cleanBuyerRegion("US-NC; DROP") === null, "only clean codes are stored");
}

// The ledger stores them on the row; the NC report reads them back.
{
  const sl = await import("../src/sales-ledger.js");
  sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: "0x1111111111111111111111111111111111111111", tx: "0xloc1", wire: "x402", ...saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "NC" }, true)) });
  sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: "0x2222222222222222222222222222222222222222", tx: "0xloc2", wire: "x402", ...saleLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "NC" }, false)) });
  sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: "0x3333333333333333333333333333333333333333", tx: "0xloc3", wire: "x402", buyerCountry: "<x>", buyerRegion: "nope" });
  const rows = Object.fromEntries(sl.externalSalesForSlugs(["tts"], 0, Date.now() + 1000).map((r) => [r.tx, r]));
  ok(rows["0xloc1"]?.buyerCountry === "US" && rows["0xloc1"]?.buyerRegion === "US-NC", "a proven sale stores its country and region");
  ok(rows["0xloc2"] && rows["0xloc2"].buyerCountry === null && rows["0xloc2"].buyerRegion === null, "a sale from an unproven peer stores no location");
  ok(rows["0xloc3"] && rows["0xloc3"].buyerCountry === null && rows["0xloc3"].buyerRegion === null, "unclean values store NULL");
}

// Every sale writer passes the location; no public reader selects it.
{
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const server = src("server.js");
  ok(/tokenColumnsOf\(paidTokenOf\(paymentHeaderOf\(req\), settleReceipt\)\) : \{\}\),\s*\/\/[^\n]*\n[^\n]*\n\s*\.\.\.saleLocationOf\(req\),/.test(server), "the served-call sale carries the proven location");
  ok(/bookCappedServe\(\{[^}]*\.\.\.saleLocationOf\(req\)/.test(server), "a resend served after a cut carries it");
  ok(/onSale: \(\{[^}]*billing \}\) => \{\s*recordSale\(\{[^}]*\.\.\.billingLocationOf\(billing\)/.test(server), "a card report sale carries the billing location");
  ok(/onInvoicePaid: \(\{[^}]*billing \}\) => \{\s*recordSale\(\{[^}]*\.\.\.billingLocationOf\(billing\)/.test(server), "a card monitor invoice carries the billing location");
  ok(/onLoad: \(\{[^}]*billing \}\) => recordSale\(\{[^\n]*\.\.\.billingLocationOf\(billing\)/.test(server) && /onDebit: \(\{[^}]*billing \}\) => recordSale\(\{[^}]*\.\.\.billingLocationOf\(billing\)/.test(server), "credits packs and debits carry the key's billing location");
  ok(/\.\.\.\(req \? saleLocationOf\(req\) : \{\}\)/.test(src("referral-gate.js")), "a referral sale carries it");
  const ledger = src("sales-ledger.js");
  // The readers that select the location are the two operator tax reports'
  // (NC sales tax and VAT), and the server calls each only inside an
  // operator route.
  const readers = [...ledger.matchAll(/export function (\w+)\([^)]*\) \{[^]*?\n\}/g)].filter((m) => /SELECT[^;`"]*\bbuyer_(?:country|region)\b[^;`"]*FROM/.test(m[0])).map((m) => m[1]);
  ok(readers.sort().join() === "externalSalesForSlugs,salesForBuyerCountries", `only the operator's tax-report readers select the location (${readers.join(", ")})`);
  for (const fn of readers) {
    const calls = [...server.matchAll(new RegExp(`\\b${fn}\\(`, "g"))].map((m) => m.index);
    ok(calls.length > 0 && calls.every((i) => { const route = server.lastIndexOf("app.get(", i); return /^app\.get\("\/__operator\//.test(server.slice(route, route + 30)) && server.slice(route, i).includes("operatorAuthed(req)"); }), `${fn} is called only inside a token-authed operator route`);
  }
}

try { rmSync(dir, { recursive: true, force: true }); } catch { /* cleanup */ }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
