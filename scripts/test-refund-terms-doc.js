#!/usr/bin/env node
// The refund terms document (/.well-known/agent402-refund-terms.json,
// src/refund-terms-doc.js) states only what the code runs. Offline:
//   - each switch it reads moves its field: HANGUP_FORGIVE=off turns hang-up
//     forgiveness off in the rules and in every rail's cell; CREDITS_SALES on
//     offers the refund route, and the route itself answers only then;
//   - the families it names are the ones scripts/refund-run.js sends on and
//     proves outbound (its own constants, not this module's), so a change to
//     the refund run's senders fails here until the document follows;
//   - the never-forgiven routes are the hang-up module's list;
//   - every rail row is the conformance row's money cells, and
//     chargedOnErrorAnswer is derived from settleAfterAnswer;
//   - the clauses are the /terms sentences; no budget, cap or dollar figure
//     is published; the document is cached per window and reset on listen;
//     the conformance document, the 402 block and /api/pricing link it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import { readFileSync } from "node:fs";
import { familyOf, OUTBOUND_PROOF_FAMILIES as RUN_PROVES } from "./refund-run.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

delete process.env.HANGUP_FORGIVE;
delete process.env.CREDITS_SALES;
const D = await import("../src/refund-terms-doc.js");
const { conformanceRails, conformanceDocument } = await import("../src/conformance.js");
const { refundClauses } = await import("../src/refund-terms.js");
const { LASTING_EFFECT_SLUG_LIST, hasLastingEffect } = await import("../src/hangup-forgiveness.js");
const { RAILS } = await import("../src/rails.js");

const doc = D.refundTermsFullDocument("https://a.example");
ok(doc.document === "agent402-refund-terms" && doc.version === D.REFUND_TERMS_VERSION && doc.url === `https://a.example${D.REFUND_TERMS_PATH}` && doc.terms === "https://a.example/terms", "identity: document, version, url, the terms it restates");

// ---- switches ----
ok(doc.rules.hangupForgiveness.enabled === true && doc.rails.filter((r) => r.hangupForgiveness.supported === true).length === 0, "default: forgiveness on in the rules (offline no gate is mounted, so no rail cell claims it)");
process.env.HANGUP_FORGIVE = "off";
const off = D.refundTermsFullDocument("");
delete process.env.HANGUP_FORGIVE;
ok(off.rules.hangupForgiveness.enabled === false && /Off on this server/.test(off.rules.hangupForgiveness.note), "HANGUP_FORGIVE=off: the rules say forgiveness is off");
ok(doc.rules.credits.onSale === false && doc.rules.credits.refundOnRequest === null && /not on sale/.test(doc.rules.credits.note), "credits off sale: no refund route offered, and the note says why");
process.env.CREDITS_SALES = "on";
const sale = D.refundTermsFullDocument("https://a.example");
delete process.env.CREDITS_SALES;
ok(sale.rules.credits.onSale === true && sale.rules.credits.refundOnRequest?.url === "https://a.example/api/credits/refund" && sale.rules.credits.refundOnRequest.method === "POST" && !("note" in sale.rules.credits), "CREDITS_SALES on: the refund route is offered");
{
  const server = serverSource();
  const at = server.indexOf('app.post("/api/credits/refund"');
  ok(at > 0 && /if \(!creditsHoldersServed\(\)\) return next\(\);/.test(server.slice(at, at + 200)) && /refundOnRequest: served/.test(src("src/refund-terms-doc.js")), "and the route answers while a key sold is served (on sale, or winding down), the switch the document reads");
}
// The rule for a payment made in USDC: with the document's refund route whenever /terms prints it, and only then.
{
  const { termsPage } = await import("../src/terms.js");
  const { USDC_REFUND_SENTENCE } = await import("../src/credits-sales.js");
  const kept = ["CREDITS_SALES", "SERVICE_WIND_DOWN"].map((k) => [k, process.env[k]]);
  for (const [name, env, shown] of [["off sale", {}, false], ["on sale", { CREDITS_SALES: "on" }, true], ["winding down", { CREDITS_SALES: "on", SERVICE_WIND_DOWN: "on" }, true]]) {
    for (const [k] of kept) if (env[k]) process.env[k] = env[k]; else delete process.env[k];
    const inTerms = termsPage("https://a.example").replace(/\s+/g, " ").includes(USDC_REFUND_SENTENCE), rule = D.refundTermsFullDocument("https://a.example").rules.credits.refundOnRequest;
    ok(inTerms === shown && (rule?.usdc ?? null) === (shown ? USDC_REFUND_SENTENCE : null), `credits ${name}: the document and /terms ${shown ? "give the same" : "both leave out the"} USDC refund rule`);
  }
  for (const [k, v] of kept) if (v === undefined) delete process.env[k]; else process.env[k] = v;
}
ok(doc.rules.credits.debitedOnlyOnFinal200 === true && /debited only on \$\{SUCCESS_ANSWER\}/.test(serverSource()), "credits: debited only on a successful answer, as the pricing surface says");

// ---- families, held to the refund run's own constants ----
{
  const sample = { evm: "eip155:8453", tempo: "eip155:4217", solana: RAILS.find((r) => r.name === "Solana").caip2, stellar: "stellar:pubnet", algorand: RAILS.find((r) => r.name === "Algorand").caip2 };
  const fams = doc.rules.refundLedger.repaymentFamilies;
  ok(fams.length === Object.keys(sample).length && fams.every((f) => familyOf(sample[f]) === f), `every repayment family is one the refund run sends on (${fams.join(",")})`);
  ok(JSON.stringify([...doc.rules.refundLedger.repaymentProvenOn].sort()) === JSON.stringify([...RUN_PROVES].sort()), `the families whose repayment is proven are the refund run's own (${RUN_PROVES.join(",")})`);
  for (const r of doc.rails) {
    if (r.network) ok(r.repaymentFamily === (familyOf(r.network) === "unknown" ? null : familyOf(r.network)), `${r.id}: repayment family ${r.repaymentFamily} is the refund run's`);
  }
}

// ---- hang-up: the never-forgiven routes ----
ok(JSON.stringify(doc.rules.hangupForgiveness.neverForgivenSlugs) === JSON.stringify(LASTING_EFFECT_SLUG_LIST) && doc.rules.hangupForgiveness.neverForgivenSlugs.every(hasLastingEffect), "the never-forgiven routes are the hang-up module's list");

// ---- rails: the conformance rows' money cells ----
{
  const rows = conformanceRails();
  ok(JSON.stringify(doc.rails.map((r) => r.id)) === JSON.stringify(rows.map((r) => r.id)), `one row per conformance rail, same order (${rows.length})`);
  for (const r of doc.rails) {
    const c = rows.find((x) => x.id === r.id);
    const same = ["settleAfterAnswer", "hangupForgiveness", "refundOnChargedFailure"].every((k) => JSON.stringify(r[k]) === JSON.stringify(c.features[k]));
    const expect = c.features.settleAfterAnswer.supported === null ? null : c.features.settleAfterAnswer.supported !== true;
    if (!same || r.chargedOnErrorAnswer !== expect) ok(false, `${r.id}: cells and chargedOnErrorAnswer follow the conformance row`);
  }
  ok(true, "every row's cells are the conformance row's, and chargedOnErrorAnswer is derived from settleAfterAnswer");
  const by = (id) => doc.rails.find((r) => r.id === id);
  ok(by("x402:exact:eip155:8453").chargedOnErrorAnswer === false && by("mpp:tempo:pull").chargedOnErrorAnswer === false, "x402 and a Tempo pull: an error answer is not charged");
  ok(by("mpp:tempo:push").chargedOnErrorAnswer === true && by("mpp:tempo:push").refundOnChargedFailure.supported === true, "a Tempo push transfer is final before the call, and a failure is repaid");
  ok(by("pow").chargedOnErrorAnswer === null && by("credits").chargedOnErrorAnswer === false, "proof of work charges nothing; credits debit only a final 200");
}

// ---- clauses, figures, cache, links ----
ok(JSON.stringify(doc.clauses) === JSON.stringify(refundClauses({ gatewayBatched: false })), "the clauses are the /terms sentences");
{
  const numbers = [];
  const walk = (o, path) => { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, `${path}.${k}`); else if (typeof o === "number") numbers.push(`${path}=${o}`); };
  walk(doc, "");
  // One period is published as a number: the years after which an owed
  // refund is reported as unclaimed property, which the clause's own sentence
  // states in words (a holding period set by law, not a budget or a cap).
  const WORDS = { 1: "one", 2: "two", 3: "three", 4: "four", 5: "five" };
  const periodOk = (n) => {
    const m = /^\.clauses\.(\d+)\.unclaimedAfterYears=(\d+)$/.exec(n);
    const c = m && doc.clauses[Number(m[1])];
    return Boolean(c && WORDS[m[2]] && new RegExp(`\\b${WORDS[m[2]]} years\\b`).test(c.text));
  };
  ok(numbers.length > 0 && numbers.every((n) => /^\.(version|rules\.x402Ordering\.settlesOnlyBelow)=/.test(n) || periodOk(n)), `no budget, cap or dollar figure is published (${numbers.join(", ")})`);
  ok(numbers.filter(periodOk).length === 1, "the unclaimed-property period is the one other number, and its clause states it in words");
}
// The sanctions screen before a repayment is for an address: the refund run
// skips it for Lightning (it pays the buyer's own invoice), so while Lightning
// is on the clause says so and marks the rail; while off it names no rail.
{
  const LN = { MPP_LIGHTNING: "on", LIGHTNING_WALLET_MNEMONIC: "test-fake:refund-terms", LIGHTNING_MEMORY_STORE: "on", LIGHTNING_NETWORK: "mainnet", MPP_SECRET_KEY: "refund-terms-test-secret-not-real" };
  const { lightningAnyEnabled } = await import("../src/lightning-config.js");
  const runSrc = src("scripts/refund-run.js");
  ok(/if \(screen && familyOf\(row\.network\) !== "lightning"\)/.test(runSrc), "control: the refund run screens every repayment but a Lightning one");
  const row = () => refundClauses().find((c) => c.id === "sanctions-before-repayment");
  const off = row();
  ok(!lightningAnyEnabled() && /to a wallet address/.test(off.text) && !/Lightning/.test(off.text) && !("notScreened" in off), "Lightning off: the screen clause names an address and no Lightning rail");
  const keep = Object.fromEntries(Object.keys(LN).map((k) => [k, process.env[k]]));
  Object.assign(process.env, LN);
  try {
    const on = row();
    ok(lightningAnyEnabled() && /to a wallet address/.test(on.text) && /over Lightning pays the invoice you give us and names no address to check/.test(on.text) && on.notScreened?.[0] === "lightning", "Lightning on: the clause says a Lightning repayment has no address to screen, and marks the rail");
  } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
{
  const t0 = Date.now();
  D.resetRefundTermsCache();
  const a = D.refundTermsFullDocumentCached("https://a.example", { now: t0 });
  ok(D.refundTermsFullDocumentCached("https://a.example", { now: t0 + D.REFUND_TERMS_CACHE_MS - 1 }) === a && D.refundTermsFullDocumentCached("https://a.example", { now: t0 + D.REFUND_TERMS_CACHE_MS }) !== a, "cached for one window, rebuilt after it");
  const server = serverSource();
  const listen = server.slice(server.indexOf("const httpServer = app.listen("), server.indexOf("const httpServer = app.listen(") + 600);
  ok(/resetRefundTermsCache\(\)/.test(listen) && /app\.get\(REFUND_TERMS_PATH, /.test(server), "served under its path constant and dropped when the server listens");
  ok(/refundTerms: `\$\{BASE_URL\}\$\{REFUND_TERMS_PATH\}`/.test(server), "/api/pricing links it");
}
ok(conformanceDocument("https://a.example").refundTerms.perRail === `https://a.example${D.REFUND_TERMS_PATH}`, "the conformance document points to it");
// The hang-up note says what happens past the budget, as the code does it: the
// refund planner holds a budget-denied disconnect for review
// (scripts/refund-run.js REPEAT_HANGUP_REASONS), and a credits debit is booked
// on the "credits" network and given back to its key by hand (src/server.js).
{
  const { REPEAT_HANGUP_REASONS } = await import("../scripts/refund-run.js");
  const note = doc.rules.hangupForgiveness.note;
  ok(REPEAT_HANGUP_REASONS.includes("payer budget") && REPEAT_HANGUP_REASONS.includes("global budget"), "control: the refund planner holds a disconnect past a forgiveness budget for review");
  ok(/network: "credits",[\s\S]{0,200}tx: `credits-hangup:/.test(serverSource()) && /repaid by hand\n\s+\/\/ \(re-credit the key\)/.test(serverSource()), "control: a credits hang-up past the budget is booked to be re-credited to its key");
  // A card capture past the budget is booked on "stripe", which the refund
  // run holds as a network it has no sender for: it is repaid by hand.
  ok(/network: req\.tempoSettled \? "tempo" : "stripe"/.test(serverSource()) && !/stripe/.test(String(src("scripts/refund-run.js").match(/function familyOf[\s\S]{0,600}?\n\}/)?.[0] || "stripe")), "control: a card capture past the budget is booked on the stripe network, which the refund run has no sender for");
  ok(/past the budget the charge stands and the undelivered answer is recorded as owed and reviewed before it is repaid: after on-chain proof, or, for a card capture or a credits debit, by hand \(a refund to the card, or re-crediting the key\)\./.test(note), `the hang-up note says a disconnect past the budget is reviewed, and how a card capture or a credits debit is repaid ("${note.slice(0, 160)}...")`);
}
ok(src("src/well-known-store.js").includes('"agent402-refund-terms.json"'), "the well-known store refuses an entry that would shadow it");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
