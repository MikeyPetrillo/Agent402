// The US state of a ZIP code (src/us-zip-state.js), and the least location
// every card checkout collects (src/checkout-tax.js, src/credits.js): the
// country and postal code, never a street address, with the state derived
// from the ZIP code for the North Carolina report and the sales ledger's
// buyer region (src/nc-sales-tax.js, src/buyer-location.js).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { stateOfUsZip, billingStateOf } from "../src/us-zip-state.js";
import { billingLocationOf } from "../src/buyer-location.js";
import { isNcBilling, ncTaxReport } from "../src/nc-sales-tax.js";
import { checkoutTaxFields } from "../src/checkout-tax.js";

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

// One ZIP code each, for every state and DC (a city's main post office).
const ONE_EACH = {
  AL: "35203", AK: "99501", AZ: "85001", AR: "72201", CA: "90012", CO: "80202", CT: "06103", DE: "19901",
  DC: "20001", FL: "33101", GA: "30303", HI: "96813", ID: "83702", IL: "60601", IN: "46204", IA: "50309",
  KS: "66603", KY: "40202", LA: "70112", ME: "04101", MD: "21201", MA: "02108", MI: "48226", MN: "55401",
  MS: "39201", MO: "63101", MT: "59601", NE: "68102", NV: "89501", NH: "03301", NJ: "07102", NM: "87501",
  NY: "10001", NC: "27601", ND: "58501", OH: "43215", OK: "73102", OR: "97201", PA: "19103", RI: "02903",
  SC: "29201", SD: "57501", TN: "37203", TX: "75201", UT: "84101", VT: "05601", VA: "23219", WA: "98101",
  WV: "25301", WI: "53202", WY: "82001", PR: "00901", VI: "00802",
};
const wrong = Object.entries(ONE_EACH).filter(([st, z]) => stateOfUsZip(z) !== st).map(([st, z]) => `${z}:${stateOfUsZip(z)}!=${st}`);
ok(wrong.length === 0, `every state's ZIP code reads that state (${wrong.join(", ") || "all 53"})`);
// The prefixes whose state is not their neighbors'.
const EDGES = { "00501": "NY", "05501": "MA", "20101": "VA", "20201": "DC", "39901": "GA", "56901": "DC", "73301": "TX", "88501": "TX", "96799": "AS", "27000": "NC", "28999": "NC", "26886": "WV", "29000": "SC" };
const edgeWrong = Object.entries(EDGES).filter(([z, st]) => stateOfUsZip(z) !== st).map(([z, st]) => `${z}:${stateOfUsZip(z)}!=${st}`);
ok(edgeWrong.length === 0, `the boundary and exception codes read their own state (${edgeWrong.join(", ") || "all"})`);
ok(["09001", "34002", "96201", "96910", "00000", "00100"].every((z) => stateOfUsZip(z) === null), "a military, shared-Pacific or unassigned prefix names no state");
ok(stateOfUsZip("27601-1234") === "NC" && stateOfUsZip("276011234") === "NC" && stateOfUsZip(" 27601 ") === "NC" && stateOfUsZip(27601) === "NC", "ZIP+4 and a number read the same");
ok([null, undefined, "", "2760", "276012", "ABCDE", "V1X 1X1", {}, ["27601"]].every((z) => stateOfUsZip(z) === null), "anything that is not a US ZIP code names no state");

// A given state wins; a ZIP code fills only a missing one, and only in the US.
ok(billingStateOf({ country: "US", state: "va", postal: "27601" }) === "VA", "a state the buyer gave is kept");
ok(billingStateOf({ country: "US", postal: "27601" }) === "NC" && billingStateOf({ country: "US", postal_code: "10001" }) === "NY", "a missing state comes from the ZIP code (our record or a Stripe address)");
ok(billingStateOf({ country: "CA", postal_code: "27601" }) === null && billingStateOf({ country: "US" }) === null, "control: no state outside the US or with no ZIP code");

// The sales ledger's region and the North Carolina report read it.
const loc = billingLocationOf({ country: "us", postal_code: "28202" });
ok(loc.buyerCountry === "US" && loc.buyerRegion === "US-NC", `a Stripe address with a ZIP code and no state books region US-NC (${JSON.stringify(loc)})`);
ok(billingLocationOf({ country: "US", postal: "10001" }).buyerRegion === "US-NY" && billingLocationOf({ country: "DE", postal_code: "10115" }).buyerRegion === null, "...New York for 10001, no region in Germany");
ok(billingLocationOf({ country: "US", state: "NC" }).buyerRegion === "US-NC" && billingLocationOf(null).buyerCountry === null, "control: a given state, and no address, read as before");
ok(isNcBilling({ country: "US", postal: "27601", state: null }) && isNcBilling({ country: "US", state: "NC" }) && !isNcBilling({ country: "US", postal: "10001" }) && !isNcBilling({ country: "CA", postal: "27601" }), "the report places a stateless US ZIP code in North Carolina only for its own codes");
{
  const ts = Date.UTC(2026, 11, 3);
  const keys = { k1: { country: "US", state: null, postal: "27601" }, k2: { country: "US", state: null, postal: "10001" } };
  const r = await ncTaxReport([{ ts, slug: "tts", priceUsd: 1, rail: "credits", creditsKey: "k1" }, { ts, slug: "tts", priceUsd: 2, rail: "credits", creditsKey: "k2" }], { billingForKey: (id) => keys[id] || null, billingForPayment: async () => null });
  const m = r.months["2026-12"];
  ok(m && m.calls === 1 && m.grossReceiptsUsd === 1 && Object.keys(m.byZip).join() === "27601", "a credits spend billed to a stateless North Carolina ZIP code is in the report; one in New York is not");
}

// Every checkout asks for the least location; a Customer only where its verification is read.
{
  const off = { STRIPE_AUTOMATIC_TAX: "" }, on = { STRIPE_AUTOMATIC_TAX: "true" };
  const p0 = checkoutTaxFields({ mode: "payment", env: off }), p1 = checkoutTaxFields({ mode: "payment", env: on }), s1 = checkoutTaxFields({ mode: "subscription", env: on });
  ok([p0, p1, s1].every((f) => f.billing_address_collection === "auto" && f.tax_id_collection?.enabled === true), "report and monitor checkouts collect the least billing location, with or without the computed tax");
  ok(p0.customer_creation === "if_required" && !p0.automatic_tax, "with the computed tax off, a report checkout saves no Customer");
  ok(p1.customer_creation === "always" && p1.automatic_tax?.enabled === true, "with it on, a report checkout saves one (a VAT number's verification is reported only for a saved Customer)");
  ok(s1.customer_creation === undefined, "a monitor (subscription) checkout leaves the Customer to Stripe, which always saves one");
  const credits = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  ok(!/billing_address_collection: "required"/.test(credits) && !/billing_address_collection: "required"/.test(readFileSync(new URL("../src/checkout-tax.js", import.meta.url), "utf8")), "no checkout asks for a full street address");
  ok(/customer_creation: "always"/.test(credits) && /taxIdVerification\(session, buyer\.customer\)/.test(credits), "credits checkouts keep a Customer: the VAT treatment reads the number's verification from it");
}

console.log(failed ? `${failed} FAILED` : "all ok");
process.exit(failed ? 1 : 0);
