// The buyer's country and region a sale keeps for tax records
// (src/buyer-location.js, the sales ledger's buyer_country and buyer_region):
// read from the CDN's own headers only on a request proven to come through it,
// never from a client header; from the billing address on card and credits
// sales; stored on the row and read by the operator's tax report, never by a
// public reader.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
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
  // A credits key sold as a consumer sale (VAT number not yet confirmed) is
  // relabeled reverse-charge once confirmed; amounts never change.
  {
    const Database = (await import("better-sqlite3")).default;
    const K = "abcdef012345";
    sl.recordSale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: K, tx: "pi_tax1", wire: "stripe-checkout", taxStatus: "consumer-unverified" });
    sl.recordSale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: K, tx: "pi_tax2", wire: "stripe-checkout", taxStatus: "consumer-unverified" });
    const read = () => { const d = new Database(process.env.SALES_LEDGER_DB, { readonly: true }); const r = Object.fromEntries(d.prepare("SELECT tx, price_usd, tax_status FROM sales WHERE rail = 'card-prepaid'").all().map((x) => [x.tx, x])); d.close(); return r; };
    ok(read().pi_tax1?.tax_status === "consumer-unverified", "a credits sale records consumer-unverified");
    ok(sl.relabelCreditsTax(["pi_tax1"]) === 1, "the relabel moves the sale that loaded the key");
    const after = read();
    ok(after.pi_tax1.tax_status === "reverse-charge" && after.pi_tax2.tax_status === "consumer-unverified", "only that sale is relabeled reverse-charge");
    ok(after.pi_tax1.price_usd === 20, "the amount is unchanged");
    ok(sl.relabelCreditsTax(["not-a-pi"]) === 0 && sl.cleanTaxStatus("bogus") === null, "a bad id or status changes nothing");
  }
  // A credits row keeps its key in credits_key (payer holds wallets only, so a
  // key id there is stored NULL), and the tax report's reader returns it.
  {
    sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "credits", network: "stripe", payer: "a1b2c3d4e5f6", tx: null, wire: "credits", creditsKey: "a1b2c3d4e5f6" });
    sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "credits", network: "stripe", payer: null, tx: null, wire: "credits", creditsKey: "not a key" });
    const cr = sl.externalSalesForSlugs(["tts"], 0, Date.now() + 1000).filter((r) => r.rail === "credits");
    ok(cr.length === 2 && cr.every((r) => r.payer === null), "a credits row's payer is NULL, as production records it");
    ok(cr.some((r) => r.creditsKey === "a1b2c3d4e5f6") && cr.some((r) => r.creditsKey === null), "its key is in creditsKey; an unclean key stores NULL");
  }
}

// Every sale writer passes the location; no public reader selects it.
{
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const server = serverSource();
  ok(/tokenColumnsOf\(paidTokenOf\(paymentHeaderOf\(req\), settleReceipt\)\) : \{\}\),\s*\/\/[^\n]*\n[^\n]*\n\s*\.\.\.saleLocationOf\(req\),/.test(server), "the served-call sale carries the proven location");
  ok(/bookCappedServe\(\{[^}]*\.\.\.saleLocationOf\(req\)/.test(server), "a resend served after a cut carries it");
  ok(/onSale: \(\{[^}]*\bbilling\b[^}]*\}\) => \{\s*recordSale\(\{[^}]*\.\.\.billingLocationOf\(billing\)/.test(server), "a card report sale carries the billing location");
  ok(/onInvoicePaid: \(\{[^}]*\bbilling\b[^}]*\}\) => \{\s*recordSale\(\{[^}]*\.\.\.billingLocationOf\(billing\)/.test(server), "a card monitor invoice carries the billing location");
  // Each hook may run its card-funnel event first (a try block that never
  // breaks the sale), then returns the recorded sale.
  ok(/onLoad: \(\{[^}]*billing, taxStatus \}\) => (?:\{[^\n]*?return )?recordSale\(\{[^\n]*\.\.\.billingLocationOf\(billing\), taxStatus, creditsKey: keyId \}/.test(server) && /onDebit: \(\{[^}]*billing, taxStatus(?:, runKey = null)?(?:, calls = null)? \}\) => (?:\{[^\n]*?return )?recordSale\(\{[^}]*\.\.\.billingLocationOf\(billing\), taxStatus, creditsKey: keyId \}/.test(server), "credits packs and debits carry the key's billing location and tax status");
  ok(/\.\.\.\(req \? saleLocationOf\(req\) : \{\}\)/.test(src("referral-gate.js")), "a referral sale carries it");
  const ledger = src("sales-ledger.js");
  // The readers that select the location are the operator tax reports'
  // (NC sales tax, VAT and credits by state), and the server calls each only inside an
  // operator route.
  const readers = [...ledger.matchAll(/export function (\w+)\([^)]*\) \{[^]*?\n\}/g)].filter((m) => /SELECT[^;`"]*\b(?:buyer_country|buyer_region|credits_key|tax_status)\b[^;`"]*FROM/.test(m[0])).map((m) => m[1]);
  ok(readers.sort().join() === "creditsSalesByState,externalSalesForSlugs,salesForBuyerCountries", `only the operator's tax-report readers select the location (${readers.join(", ")})`);
  for (const fn of readers) {
    const calls = [...server.matchAll(new RegExp(`\\b${fn}\\(`, "g"))].map((m) => m.index);
    ok(calls.length > 0 && calls.every((i) => { const route = server.lastIndexOf("app.get(", i); return /^app\.get\("\/__operator\//.test(server.slice(route, route + 30)) && server.slice(route, i).includes("operatorAuthed(req)"); }), `${fn} is called only inside a token-authed operator route`);
  }
}

try { rmSync(dir, { recursive: true, force: true }); } catch { /* cleanup */ }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
