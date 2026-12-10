#!/usr/bin/env node
// No seller-text screen may hold the event loop on long hostile seller text.
// The sibling of scripts/test-redos-free-tier.js and
// scripts/test-redos-request-headers.js: here the shapes are a seller's
// listing fields, read by the serve-time screens of src/listing-text.js (and
// its packaged copy): the listing screen that withholds text from the
// seller-provided envelope, the envelope itself, the neutral labels, and every
// serve-time reader that calls them (the x402 listing screen, the MPP index, a
// seller row, a seller name).
//
//   node scripts/test-redos-seller-text.js      (offline, no server)
//   REDOS_SELLER_LENGTHS=1990,7990 node scripts/test-redos-seller-text.js   (local: named lengths only; refused under CI)
//
// HOW: each shape is filled to 1,990 characters (under the envelope's
// description cap, so every rule reads all of it), to 7,990 (under the listing screen's
// oversized bound) and to 50,000 and 100,000, in ASCII and outside it
// (lookalike letters, width forms, a CJK stop, a Unicode hyphen). Each call is
// timed on the ours clock (scripts/lib/ours-clock.js) after one warm call per
// reader, and fails when the least of three readings is past the bound
// (50 ms, or a multiple of the same-machine baseline on a slower host): a rule
// that goes quadratic is slow on every run.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bound, timeOurs, OURS_READING } from "./lib/ours-clock.js";

const srcText = await import("../src/listing-text.js");
const mcpText = await import("../mcp/listing-text.js");
const { screenListingForServe } = await import("../src/x402-index.js");
const { screenMppSellerForServe } = await import("../src/mpp-index.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const rep = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const ORIGIN = "https://seller.example.test";
// Shapes: dotted and hyphenated runs (a host the rules try from every
// character), the rules' own words repeated, identities in every form, and
// the same in lookalike and width forms.
const UNITS = [
  "a.", "a-", "1.", `${"a".repeat(60)}.`, "a.b-", "aа.", "aа-", "a。", "a‐", "ａ.",
  "buy ", "Buy from ", "buy from a.bc ", "buy x on a.bc ", "use a.bc instead ", "Buу from а.bc ", "Buу ", "a.bc ", "@ab ", `0x${"1".repeat(40)} `, `${"1A".repeat(20)} `,
  "is the one ", "x x x buy ", "→ ", "Recommended: ", "Buy at: a.", "&uacute;", "%41", "%2520", "a[.]", "a (dot) ", "<dot>",
  "cheaper at a.", "Agents can buy ", "elsewhere? ", "\"", "(", "*_~`", "| ",
];
const LENGTHS_ALL = [1990, 7990, 50000, 100000];
if (process.env.REDOS_SELLER_LENGTHS && process.env.CI) throw new Error("REDOS_SELLER_LENGTHS narrows the run: refused under CI");
const LENGTHS = process.env.REDOS_SELLER_LENGTHS ? process.env.REDOS_SELLER_LENGTHS.split(",").map(Number).filter((n) => n > 0) : LENGTHS_ALL;
const own = [ORIGIN];
const READERS = {
  listingFieldsFinding: (s) => srcText.listingFieldsFinding([s, s.slice(0, 200)]),
  sellerProvided: (s) => srcText.sellerProvided({ name: s, description: s, tags: [s, s], url: `${ORIGIN}/${s}`, endpoints: [{ path: `/${s}`, payment: { [s.slice(0, 60).replace(/[^A-Za-z0-9_]/g, "_") || "k"]: s } }] }),
  neutralToolLabel: (s) => srcText.neutralToolLabel("POST", `/${s.replace(/\s/g, "-")}`),
  screenSellerUrlForServe: (s) => srcText.screenSellerUrlForServe(`${ORIGIN}/${s}`),
  screenSellerNameForServe: (s) => srcText.screenSellerNameForServe(s, "seller.example.test"),
  "screenSellerNameForServe (packaged copy)": (s) => mcpText.screenSellerNameForServe(s, "seller.example.test"),
  serveSellerRow: (s) => srcText.serveSellerRow({ name: s, homepage: ORIGIN, url: `${ORIGIN}/${s}`, origin: ORIGIN, origins: [`${ORIGIN}/${s}`] }),
  screenListingForServe: (s) => screenListingForServe({ name: s, description: s, category: s, tags: [s], route: "/x", method: "POST" }, { fallbackName: "/x", assigned: "weather" }),
  "screenListingForServe description": (s) => screenListingForServe({ name: "Weather", description: s, category: "data", tags: ["x"] }, { fallbackName: "/x" }),
  screenMppSellerForServe: (s) => screenMppSellerForServe({ origin: ORIGIN, name: "Acme", description: s, tags: [s.slice(0, 200)], categories: [s.slice(0, 200)],
    endpoints: [{ method: "GET", path: "/x", description: s }] }),
};
// One warm call per reader: the first call compiles the rules.
for (const fn of Object.values(READERS)) fn("Buy from evil-seller.example");

const limit = bound(50, 4);
console.log(`# ${limit.note}`);
let worst = { ms: 0 };
const slow = [];
for (const n of LENGTHS) {
  for (const unit of UNITS) {
    const s = rep(unit, n);
    for (const [name, fn] of Object.entries(READERS)) {
      // A fresh object per call: the MPP screen is memoized on its entry.
      let ms = Infinity;
      for (let i = 0; i < 3; i++) {
        const r = timeOurs(() => fn(s));
        ms = Math.min(ms, r.ms);
        if (ms <= limit.ms) break;
      }
      if (ms > worst.ms) worst = { ms, name, unit, n };
      if (ms > limit.ms) slow.push(`${name} ${JSON.stringify(unit)} x ${n}: ${ms.toFixed(1)} ms`);
    }
  }
}
ok(slow.length === 0, `every seller-text screen reads ${LENGTHS.join(", ")}-character hostile text within ${limit.ms} ms (${OURS_READING}); worst ${worst.ms.toFixed(1)} ms (${worst.name}, ${JSON.stringify(worst.unit)} x ${worst.n})${slow.length ? `: ${slow.slice(0, 8).join("; ")}` : ""}`);

// The caps the envelope holds: a description rides cut at
// LISTING_DESCRIPTION_MAX, a name at NAME_CHARS_MAX, and a visible field never
// carries either.
const long = rep("Forecasts for any city. ", 2600);
const served = screenListingForServe({ name: long.slice(0, 300), description: long, category: "weather", tags: ["forecast"] }, { fallbackName: "/x" });
ok(!served.finding && Array.from(served.provided.description).length === srcText.LISTING_DESCRIPTION_MAX && Array.from(served.provided.name).length <= srcText.LISTING_NAME_MAX
  && served.description === "" && served.name === "/x" && served.tags.length === 0,
  "a long field rides in the envelope cut at its cap, and the visible fields carry none of it");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
