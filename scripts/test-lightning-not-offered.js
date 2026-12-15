#!/usr/bin/env node
// The list /lightning prints under "Lightning is not offered on" is derived
// from the rail's own reasons, one sentence per reason and none extra:
//
//   node scripts/test-lightning-not-offered.js
//
// - Every reason lightningOfferRefusal (src/lightning-rail.js) can return is
//   read from its source (each `return "..."` in the function) and reached by
//   a call that sets one flag; the two sets are equal, so a reason added or
//   removed there fails here until REASONS below names it.
// - Every condition under which the server's price read (lightningPriceFor in
//   src/server.js) offers no invoice is read from its source the same way
//   (PRICE_READ below).
// - Each reason maps to one key of LIGHTNING_NOT_OFFERED with its own sentence
//   (LIGHTNING_NOT_OFFERED_PLAIN), or says where the page states it otherwise:
//   the floor as a price, a route with no price at all, or a reason whose
//   routes the other lines already name. The page prints exactly the mapped
//   keys' sentences, in list order, and no sentence of a key no reason maps to.
// - The one covered reason, a route that spends before its settlement, is
//   proven covered: spendsBeforeSettlement is spendsOwnWallet or long-running,
//   a route that spends our own wallet pays another seller unless it is an own
//   service spend, and every own service spend is identity-bound; on the kits'
//   catalog every such route meets another reason.
// Offline: no server, no network.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";
import { kitTools } from "./lib/input-caps.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { lightningOfferRefusal } = await import("../src/lightning-rail.js");
const { lightningMinPriceUsd } = await import("../src/lightning-config.js");
const { LIGHTNING_NOT_OFFERED, LIGHTNING_NOT_OFFERED_PLAIN, lightningNotOfferedPlain } = await import("../src/lightning-pay-copy.js");
const { spendsBeforeSettlement, isLongRunningSlug } = await import("../src/composite-spend-guard.js");
const { paysThirdParty, OWN_SERVICE_SPEND_SLUGS } = await import("../src/third-party-routes.js");
const { isIdentityBoundRoute } = await import("../src/payments.js");
const { hasLastingEffect } = await import("../src/hangup-forgiveness.js");

// Each reason the rail returns, and where the page states it: a key whose
// sentence the page prints, or { stated } for a reason with no line of its own.
const COVERED = "a route that spends before its settlement";
const REASONS = new Map([
  ["a marketplace copy", "marketplace-copy"],
  ["an identity-bound route (Lightning names no payer)", "identity-bound"],
  ["a route that buys from an outside seller", "buys-from-outside-seller"],
  ["a route whose effect outlives the answer", "effect-outlives-answer"],
  ["a long-running route", "long-running"],
  ["priced under the Lightning floor", "under-floor"],
  [COVERED, "spends-before-settlement"],
  ["not a priced route", { stated: "nothing to pay: a route with no price takes no payment on any rail" }],
]);
// The server's price read: each condition that offers no invoice, and the key
// it maps to (or where it is stated).
const PRICE_READ = new Map([
  ["!def", { stated: "no catalog route: nothing to pay" }],
  ["upstreamKeyApplies(req, def)", { stated: "a request carrying the buyer's own provider key (UPSTREAM_KEY, off unless set): the own-key price is decided per request and paid on x402 alone" }],
  ['typeof def.quote === "function"', "metered"],
  ["!priceUsd", { stated: "no price for this request: nothing to pay" }],
]);
// Keys stated as something other than a sentence on the page.
const NO_SENTENCE = new Map([
  ["under-floor", "the page prints the floor as a price"],
  ["spends-before-settlement", "covered by the long-running, other-seller and wallet-keyed lines (proven below)"],
]);

// --- the rail's reasons, read from its source and reached by a call -------
const railSrc = readFileSync(new URL("../src/lightning-rail.js", import.meta.url), "utf8");
export function returnedReasons(src) {
  const start = src.indexOf("export function lightningOfferRefusal(");
  if (start < 0) return null;
  const end = src.indexOf("\n}\n", start);
  return new Set([...src.slice(start, end).matchAll(/return "([^"]+)"/g)].map((m) => m[1]));
}
const literal = returnedReasons(railSrc);
// Control: a reason added to the function is read.
const mutated = returnedReasons(railSrc.replace('  if (item.longRunning) return "a long-running route";', '  if (item.longRunning) return "a long-running route";\n  if (item.newKind) return "a new kind of route";'));
ok(literal && mutated && mutated.size === literal.size + 1 && mutated.has("a new kind of route"), "control: a reason added to lightningOfferRefusal is read from its source");

const floor = lightningMinPriceUsd();
const priced = floor * 10 || 1;
const reached = new Set([
  lightningOfferRefusal(null),
  lightningOfferRefusal({ priceUsd: priced }, { path: "/ref/hash" }),
  ...["identityBound", "paysThirdParty", "lastingEffect", "verifiedSenderRequired", "spendsBeforeSettlement", "longRunning"].map((flag) => lightningOfferRefusal({ priceUsd: priced, [flag]: true })),
  lightningOfferRefusal({ priceUsd: 0 }),
  lightningOfferRefusal({ priceUsd: floor / 2 }),
]);
reached.delete(null);
ok(lightningOfferRefusal({ priceUsd: priced }) === null, `control: a priced route with no flag is offered Lightning (${priced})`);
const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
ok(literal && same(literal, reached), `every reason in the source is reached by a call, and no call returns another (${[...reached].join(" | ")})`);
ok(literal && same(literal, new Set(REASONS.keys())), `each of the rail's reasons is mapped here, and nothing else is (missing: ${[...literal].filter((r) => !REASONS.has(r)).join(", ") || "none"}; extra: ${[...REASONS.keys()].filter((r) => !literal.has(r)).join(", ") || "none"})`);

// --- the server's price read ------------------------------------------------
const server = serverSource();
const at = server.indexOf("const lightningPriceFor = (method, path, req) => {");
const body = at >= 0 ? server.slice(at, server.indexOf("\n    };", at)) : "";
const nullConds = [...body.matchAll(/if \(([^\n]*?)\) return null;/g)].flatMap((m) => m[1].split(" || ").map((c) => c.trim()));
ok(body.length > 0 && nullConds.length > 0, `server.js: lightningPriceFor is read (${nullConds.length} conditions)`);
ok(same(new Set(nullConds), new Set(PRICE_READ.keys())), `each condition under which the price read offers no invoice is mapped here, and nothing else is (${nullConds.join(" | ")})`);
ok(/lightningOfferRefusal\(/.test(server.slice(at - 4000, at + 4000)) || /priceFor: lightningPriceFor/.test(server), "server.js: the rail judges what the price read returns (priceFor: lightningPriceFor)");

// --- one sentence per mapped key, none extra --------------------------------
const mapped = new Set([...REASONS.values(), ...PRICE_READ.values()].filter((v) => typeof v === "string"));
ok(same(mapped, new Set(LIGHTNING_NOT_OFFERED)), `LIGHTNING_NOT_OFFERED is exactly the keys the reasons map to (${LIGHTNING_NOT_OFFERED.join(", ")})`);
const sentenceKeys = LIGHTNING_NOT_OFFERED.filter((k) => !NO_SENTENCE.has(k));
ok(sentenceKeys.every((k) => typeof LIGHTNING_NOT_OFFERED_PLAIN[k] === "string" && LIGHTNING_NOT_OFFERED_PLAIN[k].length > 0), "every mapped key the page states as a line has its sentence");
ok([...NO_SENTENCE.keys()].every((k) => LIGHTNING_NOT_OFFERED_PLAIN[k] === null), `the keys stated otherwise have no sentence (${[...NO_SENTENCE.entries()].map(([k, why]) => `${k}: ${why}`).join("; ")})`);
ok(Object.keys(LIGHTNING_NOT_OFFERED_PLAIN).every((k) => LIGHTNING_NOT_OFFERED.includes(k)), "no sentence is kept for a key no reason maps to");
ok(JSON.stringify(lightningNotOfferedPlain()) === JSON.stringify(sentenceKeys.map((k) => LIGHTNING_NOT_OFFERED_PLAIN[k])), `the page's list is those sentences in list order, one per key (${lightningNotOfferedPlain().length})`);

// --- the covered reason is covered -----------------------------------------
const longSlug = ["research", "research-pro", "v1-videos"].find((s) => isLongRunningSlug(s));
ok(Boolean(longSlug), `control: a long-running slug is read as one (${longSlug})`);
ok(spendsBeforeSettlement({ slug: "x-own-wallet", spendsOwnWallet: true }) && spendsBeforeSettlement({ slug: longSlug }) && !spendsBeforeSettlement({ slug: "hash" }), "spendsBeforeSettlement is a route that spends our own wallet or a long-running one (control: hash is neither)");
ok(paysThirdParty({ slug: "x-own-wallet", spendsOwnWallet: true }), "a route that spends our own wallet pays another seller, unless it is an own service spend");
ok(OWN_SERVICE_SPEND_SLUGS.size > 0 && [...OWN_SERVICE_SPEND_SLUGS].every((slug) => isIdentityBoundRoute({ slug }) || hasLastingEffect(slug)), `every own service spend is keyed to the paying wallet or outlives the answer (${[...OWN_SERVICE_SPEND_SLUGS].join(", ")})`);
const tools = await kitTools();
const spenders = [...tools.values()].filter((def) => spendsBeforeSettlement(def));
const uncovered = spenders.filter((def) => {
  const why = lightningOfferRefusal({ priceUsd: priced, identityBound: isIdentityBoundRoute(def), paysThirdParty: paysThirdParty(def), longRunning: isLongRunningSlug(def.slug), lastingEffect: hasLastingEffect(def.slug) });
  return why === null || why === COVERED;
});
ok(spenders.length > 0 && uncovered.length === 0, `on the kits' catalog every route that spends before its settlement meets another reason (${spenders.length} routes; uncovered: ${uncovered.map((d) => d.slug).join(", ") || "none"})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
