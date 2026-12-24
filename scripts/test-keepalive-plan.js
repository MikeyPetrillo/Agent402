#!/usr/bin/env node
// The keep-alive passes beyond the weekly ceiling: which routes the scheduled
// tail pass buys, which routes a deploy's price change buys, the spend caps
// that refuse a pass, and the burner low-water figure derived from one pass.
// Offline: a stub catalog on port 0. refresh-bazaar.js runs under DRY_RUN, or,
// for the in-pass cap, signs with a throwaway key against a loopback stub that
// records each signed authorization and settles nothing (no broadcast).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { load } from "js-yaml";
import {
  KEEPALIVE_CEILING_USD, usdMicros, exemptKind, fromInputOf, buyMicros, buyPriceUsd, aboveCeilingRoutes, passMicros, spendCapVerdict, routeCountVerdict,
  priceSnapshot, changedPriceRoutes, burnerLowWaterUsd, PRICE_CHANGE_MAX_ROUTES,
  PRESENCE_MAX_SPEND_USD, PRESENCE_ABOVE_CEILING_MAX_SPEND_USD, REPEAT_USE_RUN_MAX_USD, BUYER_JOURNEY_RUN_MAX_USD, CLEANUP_BUYS, DECIDE_EXECUTE_CLEANUP_SLUGS,
} from "./lib/keepalive-plan.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { EXECUTE_FROM_INPUT } from "../src/tools/decide-kit.js";
import { LASTING_EFFECT_SLUG_LIST } from "../src/lasting-effect-slugs.js";
import { LASTING_EFFECT_SLUG_LIST as SERVER_LASTING, defHasLastingEffect } from "../src/hangup-forgiveness.js";
import { signedSpendBudget } from "./refresh-bazaar.js";
import { run, presenceCheckMicros, mcpPassRoutes, repeatUseCheckMicros, buyerJourneyMicros } from "./keepalive-plan.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

const row = (slug, price, extra = {}) => ({ slug, path: `/api/${slug}`, method: "POST", price, ...extra });
const CATALOG = [
  row("cheap", "$0.010"),
  row("at-ceiling", "$0.10"),
  row("just-over", "$0.101"),
  row("report", "$0.85", { async: true }),
  row("pack", "$2.00"),
  row("quoted-one", "$0.14", { quoted: true }),
  row("model-one", "$0.50", { pricedByModel: true }),
  row("route-execute-pro", "$3.30"),
  row("route-execute-max", "$0.55"),
  row("Bad Slug\nslugs=x", "$1.00"),
  row("unpriced", "free"),
  // Routes whose effect outlives the answer: our wallet spends, an outside
  // seller is paid, or something lasting is written. Priced above the
  // ceiling here so only the exemption keeps them out.
  row("seller-payability", "$0.25"),
  row("flight-search", "$0.20"),
  row("attest", "$0.50"),
  row("memory-write", "$0.30"),
  row("decide-execute", "$0.40"),
  row("flagged-buyer", "$0.70", { paysThirdPartySeller: true }),
  row("flagged-spender", "$0.70", { spendsOwnWallet: true }),
];
// A $ followed by a figure: what no keep-alive log line may carry.
const DOLLAR_FIGURE = /\$\s?\d/;

// --- route selection: above the ceiling only, exempt kinds excluded ---------
{
  const sel = aboveCeilingRoutes({ endpoints: CATALOG });
  ok(JSON.stringify(sel.map((r) => r.slug)) === JSON.stringify(["just-over", "report", "pack"]), `the tail pass buys only fixed-price routes above the ceiling (${sel.map((r) => r.slug).join(", ")})`);
  ok(exemptKind(CATALOG[5]) === "quoted" && exemptKind(CATALOG[6]) === "model-priced" && exemptKind(CATALOG[7]) === "route-execute" && exemptKind(CATALOG[0]) === null, "quoted, model-priced and route-execute routes are exempt kinds");
  const lasting = CATALOG.filter((r) => ["seller-payability", "flight-search", "attest", "memory-write", "decide-execute", "flagged-buyer", "flagged-spender"].includes(r.slug));
  ok(lasting.every((r) => exemptKind(r) === "lasting-effect"), `every route that spends our wallet, pays an outside seller or writes something lasting is exempt (${lasting.map((r) => `${r.slug}:${exemptKind(r)}`).join(", ")})`);
  const creditsRow = row("credits-form", "$0.50", { paymentMethods: ["credits"] });
  ok(exemptKind(creditsRow) === "credits-only" && aboveCeilingRoutes({ endpoints: [creditsRow, row("pack", "$2.00")] }).map((r) => r.slug).join() === "pack" && exemptKind({ ...creditsRow, paymentMethods: ["credits", "x402"] }) === null, "a credits-only route is an exempt kind: no wallet can pay it");
  ok(LASTING_EFFECT_SLUG_LIST.every((slug) => exemptKind(row(slug, "$5.00")) !== null), `every slug on the server's lasting-effect list is exempt (${LASTING_EFFECT_SLUG_LIST.length})`);
  ok(SERVER_LASTING === LASTING_EFFECT_SLUG_LIST && defHasLastingEffect({ slug: "attest" }) && /from "\.\/lasting-effect-slugs\.js"/.test(read("src/hangup-forgiveness.js")), "the plan reads the server's own list (src/hangup-forgiveness.js re-exports the same frozen array), not a copy");
  ok(!/^import\s/m.test(read("src/lasting-effect-slugs.js")) && (read("scripts/lib/keepalive-plan.js").match(/^import .*$/gm) || []).every((l) => /lasting-effect-slugs\.js/.test(l)), "the plan's only import is the import-free list, so it runs before any install");
  ok(passMicros(sel) === 2_951_000, `one pass is the sum of the selected list prices in micro-USD (${passMicros(sel)})`);
  ok(KEEPALIVE_CEILING_USD === 0.1 && usdMicros("$0.10") === 100_000 && usdMicros("free") === 0 && usdMicros(0.101) === 101_000, "prices read as integer micro-USD");
  const weekly = load(read(".github/workflows/bazaar-keepalive.yml"));
  ok(weekly.on.workflow_dispatch.inputs.max_price_usd.default === String(KEEPALIVE_CEILING_USD.toFixed(2)), `the tail starts where the weekly pass's ceiling ends (${weekly.on.workflow_dispatch.inputs.max_price_usd.default})`);
}

// --- the upto guard's Base reads use a permitted RPC, never viem's default --
{
  const src = read("scripts/refresh-bazaar.js");
  ok(/export const BASE_READ_RPC_DEFAULT = PUBLICNODE_RPCS\.base;/.test(src) && /http\(process\.env\.BASE_RPC_URL \|\| BASE_READ_RPC_DEFAULT, /.test(src) && !/http\(process\.env\.BASE_RPC_URL \|\| undefined/.test(src), "the Permit2 allowance and nonce reads default to PublicNode's Base endpoint, never the chain's rate-limited default");
}

// --- the buy price: list, or a published fromInput quote above it ---------
{
  const tts = row("tts", "$0.005", { quoted: true, fromInput: { text: "Hi" }, fromInputQuoteUsd: 0.006, quoteRange: { minUsd: 0.005, maxUsd: 0.12 } });
  ok(buyMicros(tts) === 6000 && buyPriceUsd(tts) === 0.006 && exemptKind(tts) === null, "a fromInput published with its own quote above list is bought at that quote");
  ok(buyMicros({ ...tts, fromInputQuoteUsd: undefined }) === 5000, "control: with no published quote the buy price is the list price");
  ok(buyMicros({ ...tts, fromInputQuoteUsd: 0.5 }) === 5000, "a published quote above the row's ceiling is not read: the list price stands");
  ok(buyMicros({ ...tts, quoteRange: undefined }) === 5000, "a published quote with no ceiling on the row is not read");
  ok(buyMicros({ ...tts, fromInputQuoteUsd: 0.004 }) === 5000, "a published quote under list never lowers the buy price");
  ok(buyMicros({ ...tts, fromInput: undefined }) === 5000, "a quote with no fromInput is not read");
  ok(buyMicros(row("x", "$0.20")) === 200000, "a fixed-price route's buy price is its list price");
  const hd = row("tts-hd", "$0.110", { quoted: true, fromInput: { text: "Hi" }, fromInputQuoteUsd: 0.111, quoteRange: { minUsd: 0.11, maxUsd: 0.24 } });
  ok(aboveCeilingRoutes({ endpoints: [hd] }).map((r) => r.micros).join() === "111000", "the tail pass sizes a route by its buy price");
}

// --- a quoted route with a fromInput is bought; one without is not ----------
{
  const floored = row("quoted-floor", "$0.14", { quoted: true, fromInput: { sites: [{ lat: 1, lon: 2 }] } });
  ok(exemptKind(floored) === null && JSON.stringify(fromInputOf(floored)) === '{"sites":[{"lat":1,"lon":2}]}', "a quoted route that publishes a fromInput is not an exempt kind, and its body is read");
  ok(["", null, [], "x", 5].every((v) => exemptKind(row("q", "$0.14", { quoted: true, fromInput: v })) === "quoted"), "a quoted route with no fromInput, or one that is not an object, stays exempt");
  ok(exemptKind(row("q", "$0.50", { quoted: true, fromInput: { a: 1 }, pricedByModel: true })) === "model-priced" && exemptKind(row("decide-execute", "$0.40", { quoted: true, fromInput: { a: 1 } })) === "lasting-effect", "a fromInput lifts only the quoted exemption, never the others");
  const sel = aboveCeilingRoutes({ endpoints: [...CATALOG, floored] }).map((r) => r.slug);
  ok(sel.includes("quoted-floor") && !sel.includes("quoted-one"), `the tail pass takes a quoted route above the ceiling only with its fromInput (${sel.join(", ")})`);
}

// --- decide-execute: its fromInput lifts only the quoted exemption ----------
// It stays a lasting-effect kind, so no scheduled tail pass and no deploy's
// price-change buy takes it; only a buy through its cleanup rule
// (refresh-bazaar.js buyMissingRoute) may send it, and only its fromInput.
{
  const de = row("decide-execute", "$0.002", { path: "/api/decide/execute", quoted: true, fromInput: EXECUTE_FROM_INPUT, spendsOwnWallet: true, paysThirdPartySeller: true });
  ok(exemptKind(de) === "lasting-effect", `decide-execute with its fromInput is still a lasting-effect kind (${exemptKind(de)})`);
  const dear = { ...de, price: "$0.40" };
  ok(!aboveCeilingRoutes({ endpoints: [...CATALOG, dear] }).some((r) => r.slug === "decide-execute"), "the tail pass never takes it, even priced above the ceiling");
  const ch = changedPriceRoutes(priceSnapshot([{ ...de, price: "$0.001", fromInput: undefined }]), priceSnapshot([de]));
  ok(ch.length === 0, "the deploy's price-change buy never takes it ($0.001 to $0.002 is not bought)");
  ok(JSON.stringify(DECIDE_EXECUTE_CLEANUP_SLUGS) === JSON.stringify([...EXECUTE_FROM_INPUT.steps]) && Object.isFrozen(DECIDE_EXECUTE_CLEANUP_SLUGS), `the cleanup allowlist is exactly the fromInput's steps, frozen (${DECIDE_EXECUTE_CLEANUP_SLUGS.join(", ")})`);
  ok(DECIDE_EXECUTE_CLEANUP_SLUGS.every((x) => FREE_TIER_SLUGS.has(x) && !WALLET_ONLY_SLUGS.has(x)), "every allowlisted step is a proof-of-work tool (src/free-tier.js) that WALLET_ONLY_SLUGS does not override: pure CPU, no egress");
  ok(CLEANUP_BUYS["decide-execute"].requestClean(JSON.parse(JSON.stringify(EXECUTE_FROM_INPUT))) && !CLEANUP_BUYS["decide-execute"].requestClean({ steps: ["ens-resolve", "wallet-balance"], params: { 1: { name: "vitalik.eth" } } }), "the rule passes the fromInput and refuses the published example (its steps reach the network)");
  {
    const rc = CLEANUP_BUYS["decide-execute"].requestClean;
    const base = JSON.parse(JSON.stringify(EXECUTE_FROM_INPUT));
    for (const extra of [{ decisionId: "dec_1" }, { creditToken: "t" }, { replan: true }, { maxBudgetUsd: 0.002 }, { runKey: "k" }, { seller: "example.com" }]) {
      ok(!rc({ ...base, ...extra }), `the rule refuses the fromInput with ${Object.keys(extra)[0]} added`);
    }
    ok(!rc({ ...base, params: { ...base.params, __proto__x: {} } }) && !rc({ ...base, params: JSON.parse('{"1":{"markdown":"x"},"__proto__":{}}') }), "the rule refuses a params key that is not a step number");
    ok(!rc({ ...base, steps: [...base.steps, "wallet-balance"] }) && !rc({ ...base, steps: [{ slug: "markdown-to-html" }, "html-strip"] }), "the rule refuses a step off the list or a step object");
    ok(rc(base), "control: the plain fromInput still passes");
  }
}

// --- the alert registrations: the documentation-host rule mirrors the server's ---
// keepalive-plan.js may import nothing but the lasting-effect list, so it
// carries its own copy of the server's documentation-host test; the two are
// held equal here over a corpus, and a real registration's answer passes.
{
  const { isDocumentationHost, parseTarget } = await import("../src/price-webhooks.js");
  const { documentationHostOf, DOC_HOST_CLEANUP_SLUGS } = await import("./lib/keepalive-plan.js");
  const serverDoc = (raw) => { try { const t = parseTarget(raw); return isDocumentationHost(t.host) ? t.host : null; } catch { return null; } };
  const corpus = ["https://example.com/", "https://EXAMPLE.org/x?y=1", "https://example.net", "https://a.b.example/", "https://example/", " https://example.com/ ",
    "http://example.com/", "https://u:p@example.com/", "https://example.com.evil.net/", "https://notexample.com/", "https://example.co/", "https://hooks.agent402.tools/",
    "https://xn--exmple-cua.com/", "https://example.com:8443/", "ftp://example.com/", "https://[::1]/", "", "not a url", `https://example.com/${"a".repeat(2100)}`];
  const off = corpus.filter((u) => documentationHostOf(u) !== serverDoc(u));
  ok(off.length === 0, `the plan's documentation-host test reads every corpus URL as the server does${off.length ? ` (differs: ${off.map((u) => u.slice(0, 40)).join(", ")})` : ""}`);
  ok(documentationHostOf(42) === null && documentationHostOf(null) === null && documentationHostOf({ toString: () => "https://example.com/" }) === null, "a url that is not a string is not a documentation host");
  ok(JSON.stringify(DOC_HOST_CLEANUP_SLUGS) === JSON.stringify(["price-webhook", "coin-alert", "policy-alert"]) && DOC_HOST_CLEANUP_SLUGS.every((x) => CLEANUP_BUYS[x] && LASTING_EFFECT_SLUG_LIST.includes(x)), "the documentation-host rule covers exactly the three alert registrations, each a lasting-effect route");
  const { PRICE_WEBHOOK_TOOLS } = await import("../src/tools/price-webhook-kit.js");
  const pw = PRICE_WEBHOOK_TOOLS.find((t) => t.slug === "price-webhook");
  const answer = await pw.handler(pw.discovery.input, { headers: {} });
  ok(CLEANUP_BUYS["price-webhook"].requestClean(pw.discovery.input) && CLEANUP_BUYS["price-webhook"].answerClean(answer), `the real price-webhook handler, given its published example, answers what the rule confirms (registered ${answer?.registered}, delivers ${answer?.delivers})`);
  ok(!CLEANUP_BUYS["policy-alert"].answerClean({ ...answer, delivers: true }) && !CLEANUP_BUYS["policy-alert"].answerClean({ ...answer, url: "https://hooks.agent402.tools/" }) && !CLEANUP_BUYS["policy-alert"].answerClean(null), "an answer that delivers, names another receiver, or is not an object fails the rule");
}

// --- changed-price detection -----------------------------------------------
{
  const before = priceSnapshot([row("same", "$0.02"), row("up", "$0.60"), row("down", "$0.85"), row("gone", "$0.10"), row("now-quoted", "$0.10"), row("was-unpriced", "free")]);
  const after = priceSnapshot([row("same", "$0.020"), row("up", "$0.85"), row("down", "$0.60"), row("new", "$0.30"), row("now-quoted", "$0.20", { quoted: true }), row("was-unpriced", "$0.05")]);
  const ch = changedPriceRoutes(before, after);
  ok(JSON.stringify(ch.map((r) => r.slug)) === JSON.stringify(["down", "up"]), `a deploy buys the routes whose fixed price changed, and no new, removed, exempt or unreadable one (${ch.map((r) => r.slug).join(", ")})`);
  ok(ch[1].beforeMicros === 600_000 && ch[1].micros === 850_000 && ch[0].path === "/api/down", "a change carries the old and new price and the route");
  ok(changedPriceRoutes(before, before).length === 0, "the same catalog twice changes nothing");
  ok(changedPriceRoutes(after, priceSnapshot([row("same", "$0.02"), row("up", "$0.85", { pricedByModel: true })])).length === 0, "a route that is model-priced after the deploy is exempt");
}

// --- spend caps -------------------------------------------------------------
{
  const sel = aboveCeilingRoutes(CATALOG);
  ok(spendCapVerdict(sel, "2.951").ok && !spendCapVerdict(sel, "2.95").ok, "a pass at its cap starts and a pass a tenth of a cent over it is refused");
  ok(!spendCapVerdict(sel, "").ok && !spendCapVerdict(sel, "0").ok && spendCapVerdict(sel, "").reason === "no cap set", "no cap refuses everything");
  const bud = signedSpendBudget("1");
  ok(bud.fits("0.85") && bud.signCapUsd(2) === 1, "a fresh budget fits a route under the cap and lets a signature reach the cap");
  bud.forRoute("0.60");
  ok(bud.signCapUsd(2) === 0.6 && bud.signCapUsd(0.5) === 0.5, "a signature is held to the route's planned price and to the per-signature ceiling");
  bud.record(600_000);
  ok(!bud.fits("0.60") && bud.fits("0.40") && bud.signCapUsd(2) === 0.4 && bud.signatures === 1, "what was signed is counted: the next route must fit what is left, and so must the next signature");
  bud.record(400_000);
  ok(bud.signCapUsd(2) === 0 && !signedSpendBudget("0").fits("0.01"), "a spent budget, or no cap, refuses every signature");
  ok(routeCountVerdict(new Array(25), 25).ok && !routeCountVerdict(new Array(26), 25).ok && !routeCountVerdict([], "x").ok && PRICE_CHANGE_MAX_ROUTES === 100, "the price-change set is refused above its route-count cap (default 100)");
  const outFile = join(mkdtempSync(join(tmpdir(), "ka-plan-")), "out");
  writeFileSync(outFile, "");
  const logs = [];
  const fetchPricing = async () => ({ endpoints: CATALOG });
  const code = await run(["tail"], { env: { MAX_SPEND_USD: "2", GITHUB_OUTPUT: outFile }, log: (m) => logs.push(m), err: (m) => logs.push(m), fetchPricing });
  ok(code === 3 && /refusing/.test(logs.join("\n")) && /^slugs=$/m.test(readFileSync(outFile, "utf8")), "the tail plan over its cap exits 3 and hands the buy step no slugs");
  const L = (m) => logs.push(m);
  writeFileSync(outFile, "");
  const code2 = await run(["tail"], { env: { MAX_SPEND_USD: "25", GITHUB_OUTPUT: outFile }, log: L, err: L, fetchPricing });
  const out = readFileSync(outFile, "utf8");
  ok(code2 === 0 && /^slugs=just-over,report,pack$/m.test(out) && /^max_price=2$/m.test(out), `the tail plan under its cap writes the slugs and the highest price (${out.trim().replace(/\n/g, " ")})`);
  const snap = join(mkdtempSync(join(tmpdir(), "ka-snap-")), "before.json");
  writeFileSync(snap, JSON.stringify(priceSnapshot([row("report", "$0.60"), row("pack", "$1.10")])));
  writeFileSync(outFile, "");
  const code3 = await run(["changed", snap], { env: { MAX_SPEND_USD: "1", GITHUB_OUTPUT: outFile }, log: L, err: L, fetchPricing });
  ok(code3 === 3 && /^slugs=$/m.test(readFileSync(outFile, "utf8")), "a price-change set over its cap exits 3 with no slugs");
  writeFileSync(outFile, "");
  const code4 = await run(["changed", snap], { env: { MAX_SPEND_USD: "5", GITHUB_OUTPUT: outFile }, log: L, err: L, fetchPricing });
  ok(code4 === 0 && /^slugs=report,pack$/m.test(readFileSync(outFile, "utf8")), "a price-change set under its cap names its routes");
  writeFileSync(outFile, "");
  const code4b = await run(["changed", snap], { env: { MAX_SPEND_USD: "5", MAX_ROUTES: "1", GITHUB_OUTPUT: outFile }, log: L, err: L, fetchPricing });
  ok(code4b === 3 && /^slugs=$/m.test(readFileSync(outFile, "utf8")) && /route-count cap/.test(logs.join("\n")), "a price-change set over its route-count cap exits 3 with no slugs");
  const many = Array.from({ length: 101 }, (_, i) => row(`r${i}`, "$0.20"));
  const snapMany = join(mkdtempSync(join(tmpdir(), "ka-snap-")), "before.json");
  writeFileSync(snapMany, JSON.stringify(priceSnapshot(many.map((r) => ({ ...r, price: "$0.10" })))));
  writeFileSync(outFile, "");
  const code4c = await run(["changed", snapMany], { env: { MAX_SPEND_USD: "100", GITHUB_OUTPUT: outFile }, log: L, err: L, fetchPricing: async () => ({ endpoints: many }) });
  ok(code4c === 3 && /^slugs=$/m.test(readFileSync(outFile, "utf8")), "with no MAX_ROUTES set the default cap of 100 still refuses 101 changed routes");
  // A repricing deploy is bought by the deploy itself. The 2026-12-03 deploy
  // changed 45 fixed prices; at the old cap of 25 the whole set was refused,
  // the hand pass bought only what the 402 Index importer had already written
  // back, and the rest kept their old Bazaar price (issue #2131 reopened).
  const reprice = Array.from({ length: 45 }, (_, i) => row(`p${i}`, "$0.008"));
  const snapReprice = join(mkdtempSync(join(tmpdir(), "ka-snap-")), "before.json");
  writeFileSync(snapReprice, JSON.stringify(priceSnapshot(reprice.map((r) => ({ ...r, price: "$0.009" })))));
  writeFileSync(outFile, "");
  const code4d = await run(["changed", snapReprice], { env: { MAX_SPEND_USD: "5", GITHUB_OUTPUT: outFile }, log: L, err: L, fetchPricing: async () => ({ endpoints: reprice }) });
  const repriceSlugs = (/^slugs=(.*)$/m.exec(readFileSync(outFile, "utf8")) || [])[1] || "";
  ok(code4d === 0 && repriceSlugs.split(",").length === 45, `a 45-route repricing under the default caps is bought whole by the deploy (${repriceSlugs.split(",").filter(Boolean).length} slugs)`);
  ok(logs.length >= 6 && !logs.some((m) => DOLLAR_FIGURE.test(m)), `the plan's log lines carry no dollar figure (${logs.filter((m) => DOLLAR_FIGURE.test(m)).join(" | ")})`);
  const code5 = await run(["changed", join(tmpdir(), "no-such-snapshot.json")], { env: {}, log: () => {}, err: () => {}, fetchPricing });
  const code6 = await run(["tail"], { env: { MAX_SPEND_USD: "25" }, log: () => {}, err: () => {}, fetchPricing: async () => { throw new Error("down"); } });
  ok(code5 === 2 && code6 === 2, "no snapshot or no catalog is exit 2, never a plan");
}

// --- burner low-water derivation --------------------------------------------
{
  ok(burnerLowWaterUsd(15.801) === 21, `one pass of $15.801 plus the $5 minimum margin is $21 (${burnerLowWaterUsd(15.801)})`);
  ok(burnerLowWaterUsd(40) === 50 && burnerLowWaterUsd(0) === 5 && burnerLowWaterUsd(15) === 20, "the margin is a quarter of the pass, never under $5, rounded up to a dollar");
  ok(burnerLowWaterUsd(15.801, { floorUsd: 30 }) === 30 && burnerLowWaterUsd(15.801, { floorUsd: 2 }) === 21, "never under the repo variable's floor");
  const lw = async (env, endpoints = CATALOG) => { const logs = []; const code = await run(["low-water"], { env, log: (m) => logs.push(m), err: () => {}, fetchPricing: async () => ({ endpoints }) }); return code === 0 ? logs.join("") : `exit ${code}`; };
  // The tail pass alone is the 8 of before; one presence check's most at the
  // default caps (route buy, buy above the ceiling; no MCP listing here) adds
  // PRESENCE_MAX_SPEND_USD + PRESENCE_ABOVE_CEILING_MAX_SPEND_USD before the margin.
  const tailOnly = burnerLowWaterUsd(passMicros(aboveCeilingRoutes(CATALOG)) / 1e6);
  ok(tailOnly === 8, `control: the tail pass alone gives the mark of before (${tailOnly})`);
  const want = burnerLowWaterUsd(passMicros(aboveCeilingRoutes(CATALOG)) / 1e6 + PRESENCE_MAX_SPEND_USD + PRESENCE_ABOVE_CEILING_MAX_SPEND_USD + REPEAT_USE_RUN_MAX_USD + BUYER_JOURNEY_RUN_MAX_USD);
  const got = await lw({ FLOOR_USD: "2" });
  ok(got === String(want) && want > tailOnly, `the CLI prints the mark alone: the tail pass plus one presence check's and one repeat-use check's most at the default caps (${got}, want ${want})`);
  ok(await lw({ FLOOR_USD: "2", BAZAAR_PRESENCE_MAX_USD: "", BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD: "", BAZAAR_PRESENCE_MCP_MAX_USD: "", REPEAT_USE_CHECK_MAX_USD: "", BUYER_JOURNEY_MAX_USD: "" }) === String(want), "empty repo variables read as the checks' defaults");
  const raised = await lw({ FLOOR_USD: "2", BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD: "20" });
  ok(Number(raised) === burnerLowWaterUsd(passMicros(aboveCeilingRoutes(CATALOG)) / 1e6 + PRESENCE_MAX_SPEND_USD + 20 + REPEAT_USE_RUN_MAX_USD + BUYER_JOURNEY_RUN_MAX_USD), `a raised cap above the ceiling raises the mark (${raised})`);
  // The daily repeat-use check buys with the same burner under its run cap.
  ok(repeatUseCheckMicros({}) === usdMicros(REPEAT_USE_RUN_MAX_USD) && repeatUseCheckMicros({ runCapUsd: "3" }) === 3_000_000, "the repeat-use check counts its run cap, the default when unset");
  const { RUN_MAX_USD_DEFAULT } = await import("./repeat-use-check.js");
  ok(RUN_MAX_USD_DEFAULT === REPEAT_USE_RUN_MAX_USD, "the repeat-use check's run cap default is the one low-water counts");
  const repeatRaised = await lw({ FLOOR_USD: "2", REPEAT_USE_CHECK_MAX_USD: "12" });
  ok(Number(repeatRaised) === burnerLowWaterUsd(passMicros(aboveCeilingRoutes(CATALOG)) / 1e6 + PRESENCE_MAX_SPEND_USD + PRESENCE_ABOVE_CEILING_MAX_SPEND_USD + 12 + BUYER_JOURNEY_RUN_MAX_USD) && Number(repeatRaised) > Number(got), `a raised repeat-use run cap raises the mark (${repeatRaised})`);
  // The weekly buyer-journey check buys with the same burner under its run cap.
  ok(buyerJourneyMicros({}) === usdMicros(BUYER_JOURNEY_RUN_MAX_USD) && buyerJourneyMicros({ runCapUsd: "4" }) === 4_000_000, "the buyer-journey check counts its run cap, the default when unset");
  const { RUN_MAX_USD_DEFAULT: JOURNEY_DEFAULT } = await import("./buyer-journey.js");
  ok(JOURNEY_DEFAULT === BUYER_JOURNEY_RUN_MAX_USD, "the buyer-journey check's run cap default is the one low-water counts");
  const journeyRaised = await lw({ FLOOR_USD: "2", BUYER_JOURNEY_MAX_USD: "7" });
  ok(Number(journeyRaised) === burnerLowWaterUsd(passMicros(aboveCeilingRoutes(CATALOG)) / 1e6 + PRESENCE_MAX_SPEND_USD + PRESENCE_ABOVE_CEILING_MAX_SPEND_USD + REPEAT_USE_RUN_MAX_USD + 7) && Number(journeyRaised) > Number(got), `a raised buyer-journey run cap raises the mark (${journeyRaised})`);
  // The MCP listing buy: at most the live listings' list prices together, less under a lower cap.
  const withMcp = [...CATALOG, row("pdf-to-markdown", "$0.02"), row("weather-current", "$0.003")];
  const pool = passMicros(mcpPassRoutes(withMcp));
  ok(pool === 23_000, `control: two live MCP listings (${pool})`);
  ok(presenceCheckMicros(withMcp, {}) === usdMicros(PRESENCE_MAX_SPEND_USD) + usdMicros(PRESENCE_ABOVE_CEILING_MAX_SPEND_USD) + pool, "unset, the MCP buy counts its listings' list prices together");
  ok(presenceCheckMicros(withMcp, { mcpCapUsd: "0.01" }) - presenceCheckMicros(withMcp, { mcpCapUsd: "0" }) === 10_000 && presenceCheckMicros(withMcp, { mcpCapUsd: "5" }) === presenceCheckMicros(withMcp, {}), "a set MCP cap counts itself, never more than the listings");
  ok(presenceCheckMicros(withMcp, { routeCapUsd: "1", aboveCapUsd: "4" }) === 1_000_000 + 4_000_000 + pool, "each cap counts as given");
}

// --- the presence check's split: a tier with its cleanup rule goes above the ceiling ---
{
  const split = aboveCeilingRoutes({ endpoints: CATALOG }, { withCleanup: true }).map((r) => r.slug);
  ok(JSON.stringify(split) === JSON.stringify(["just-over", "decide-execute", "route-execute-max", "report", "pack", "route-execute-pro"]), `the presence check buys max and pro (and decide-execute, its rule) in the buy above the ceiling (${split.join(", ")})`);
  ok(!["seller-payability", "flight-search", "attest", "memory-write", "flagged-buyer", "flagged-spender", "quoted-one", "model-one"].some((x) => split.includes(x)), "control: no exempt route without a cleanup rule joins it");
  ok(!aboveCeilingRoutes({ endpoints: CATALOG }).some((r) => /^route-execute/.test(r.slug)), "the tail pass and the low-water mark still read the list without the tiers (the tail pass never buys them)");
  ok(presenceCheckMicros(CATALOG, {}) === usdMicros(PRESENCE_MAX_SPEND_USD) + usdMicros(PRESENCE_ABOVE_CEILING_MAX_SPEND_USD) && usdMicros(PRESENCE_ABOVE_CEILING_MAX_SPEND_USD) === 3_300_000, "the low-water mark counts one presence check at the raised cap above the ceiling");
  ok(spendCapVerdict([{ micros: usdMicros("$3.30") }], PRESENCE_ABOVE_CEILING_MAX_SPEND_USD).ok && !spendCapVerdict([{ micros: usdMicros("$3.30") }], 3).ok, "route-execute-pro alone fits the default cap; the old one refused it");
}

// --- the caller path: refresh-bazaar buys exactly the plan, under the cap ----
{
  const spec = { paths: Object.fromEntries(CATALOG.map((r) => [r.path, { post: { requestBody: { content: { "application/json": { example: { q: "x" } } } } } }])) };
  const server = createServer((req, res) => {
    const body = req.url === "/api/pricing" ? { endpoints: CATALOG } : req.url === "/openapi.json" ? spec : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body || {}));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${server.address().port}`;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TARGET_URL: target, MODE: "sweep", DRY_RUN: "1", STALE_DAYS: "0", BATCH_COUNT: "1", REQUIRE_SLUGS: "1" };
  const rb = (extra) => new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL("./refresh-bazaar.js", import.meta.url))], { env: { ...env, ...extra } });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
  const plan = aboveCeilingRoutes(CATALOG);
  const slugs = plan.map((r) => r.slug).join(",");
  const a = await rb({ SLUGS: slugs, MAX_PRICE_USD: "2", MAX_SPEND_USD: "25" });
  ok(a.code === 0 && /sweeping 3 routes/.test(a.out) && /The 3 routes' list prices together are within the MAX_SPEND_USD cap/.test(a.out), `refresh-bazaar sweeps exactly the plan's routes within the cap (exit ${a.code})`);
  const b = await rb({ SLUGS: slugs, MAX_PRICE_USD: "2", MAX_SPEND_USD: "2.9" });
  ok(b.code === 2 && /Refusing to run/.test(b.out), `refresh-bazaar refuses the pass when its estimate is over MAX_SPEND_USD (exit ${b.code})`);
  const c = await rb({ SLUGS: "", MAX_PRICE_USD: "2", MAX_SPEND_USD: "25" });
  ok(c.code === 2 && /REQUIRE_SLUGS/.test(c.out) && !/sweeping/.test(c.out), `an empty plan never becomes a sweep of every route (exit ${c.code})`);
  ok(![a, b, c].some((x) => DOLLAR_FIGURE.test(x.out)), "refresh-bazaar's pass logs carry route counts, no dollar figure");
  server.close();
}

// --- the in-pass cap counts what was SIGNED, held to each route's plan -------
// A loopback stub: /api/pricing lists each route at its list price, each paid
// route's 402 asks `ask` (a deploy that raised the price mid-pass asks more),
// and a route marked failFirst answers its first signed call 502 (a buy that
// may have settled and reads as failed). Every signed authorization is
// recorded; nothing is settled or broadcast. The key is thrown away.
// The burner's Permit2 allowance (an upto buy reads it first) is answered by
// the same stub's /rpc: `allowance` in base units, max by default.
// A 402 with `sponsoring` declares eip2612GasSponsoring (the extension
// production sends on its upto-only routes); each permit a payment carries is
// recorded in `permits`.
async function signedPass({ routes, cap, maxPrice = "2", allowance = (1n << 256n) - 1n, sponsoring = null }) {
  const endpoints = routes.map((r) => ({ slug: r.slug, path: `/api/${r.slug}`, method: "POST", price: r.list }));
  const spec = { paths: Object.fromEntries(endpoints.map((r) => [r.path, { post: { requestBody: { content: { "application/json": { example: { q: "x" } } } } } }])) };
  const signed = [];
  const permits = [];
  const seen = new Map();
  const rpcReads = [];
  const srv = createServer((req, res) => {
    if (req.url === "/rpc") {
      if (allowance === "unreadable") { req.resume(); rpcReads.push("refused"); return res.writeHead(503).end("busy"); }
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        const one = (m) => { rpcReads.push(m.method); return { jsonrpc: "2.0", id: m.id, result: m.method === "eth_call" ? `0x${allowance.toString(16).padStart(64, "0")}` : "0x2105" }; };
        const msg = JSON.parse(b);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
      });
      return;
    }
    req.resume();
    if (req.url === "/api/pricing") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ endpoints }));
    if (req.url === "/openapi.json") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(spec));
    const slug = req.url.replace("/api/", "");
    const r = routes.find((x) => x.slug === slug);
    if (!r) return res.writeHead(404).end("{}");
    const sig = req.headers["payment-signature"];
    if (sig) {
      const p = JSON.parse(Buffer.from(sig, "base64").toString());
      signed.push([slug, Number(p.payload.authorization?.value ?? p.payload.permit2Authorization?.permitted?.amount), p.accepted?.scheme]);
      const permit = p.extensions?.eip2612GasSponsoring?.info;
      if (permit?.signature) permits.push(permit);
      const n = (seen.get(slug) || 0) + 1;
      seen.set(slug, n);
      if (r.failFirst && n === 1) return res.writeHead(502, { "content-type": "application/json" }).end("{}");
      return res.writeHead(200, { "content-type": "application/json" }).end("{}");
    }
    // A route that settles what its run spent (room-types-batch) offers x402
    // upto only (`schemes: ["upto"]`); a metered route lists upto before exact.
    const exactAccept = { scheme: "exact", network: "eip155:8453", amount: String(r.ask), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
    const uptoAccept = { scheme: "upto", network: "eip155:8453", amount: String(r.ask), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 240, extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2", facilitatorAddress: "0x000000000000000000000000000000000000bEEF" } };
    const pr = { x402Version: 2, error: "payment required", resource: { url: `http://127.0.0.1${req.url}`, description: "", mimeType: "application/json" },
      accepts: (r.schemes || ["exact"]).map((x) => (x === "upto" ? uptoAccept : exactAccept)), ...(sponsoring ? { extensions: sponsoring } : {}) };
    res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") }).end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TARGET_URL: `http://127.0.0.1:${srv.address().port}`, MODE: "sweep", PAY_NETWORK: "base",
    SLUGS: routes.map((r) => r.slug).join(","), REQUIRE_SLUGS: "1", MAX_PRICE_USD: maxPrice, MAX_SPEND_USD: cap, STALE_DAYS: "0", BATCH_COUNT: "1",
    BURNER_KEY: `0x${randomBytes(32).toString("hex")}`, BASE_RPC_URL: `http://127.0.0.1:${srv.address().port}/rpc` };
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL("./refresh-bazaar.js", import.meta.url))], { env });
    let o = "";
    p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d));
    p.on("close", (code) => resolve({ code, out: o }));
  });
  srv.close();
  return { ...out, signed, permits, rpcReads, total: signed.reduce((s, [, v]) => s + v, 0) };
}
{
  // Raised mid-pass: listed at $0.60, the live 402 asks $2.00. The plan-time
  // estimate ($1.80) is under the $4 cap; signing the asked price would come
  // to $6.
  const raised = await signedPass({ routes: ["a1", "a2", "a3"].map((slug) => ({ slug, list: "$0.60", ask: 2_000_000 })).concat([{ slug: "ok1", list: "$0.60", ask: 600_000 }]), cap: "4" });
  ok(raised.total <= 4_000_000 && raised.signed.every(([slug, v]) => v <= 600_000 && slug === "ok1") && raised.signed.length === 1, `a 402 asking more than the route's planned price is refused, and the pass stays under its cap (signed ${JSON.stringify(raised.signed)})`);
  ok(!DOLLAR_FIGURE.test(raised.out), "the signing pass's logs carry no dollar figure");
  // A buy that answers 502 after signing is retried: both signatures count.
  // Cap $1.30 (the plan's $1.30 fits): r1 signs twice ($1.20 in all), so r2
  // ($0.70, bought after r1, cheapest first) must not be bought.
  const retry = await signedPass({ routes: [{ slug: "r1", list: "$0.60", ask: 600_000, failFirst: true }, { slug: "r2", list: "$0.70", ask: 700_000 }], cap: "1.3" });
  ok(JSON.stringify(retry.signed.map(([s]) => s)) === JSON.stringify(["r1", "r1"]) && retry.total === 1_200_000 && /CAP POST \/api\/r2/.test(retry.out), `a retry's signature counts too: the next route is not bought past the cap (signed ${JSON.stringify(retry.signed)})`);
  // Cap $1.00: the retry itself would take the signed total to $1.20, so it is refused.
  const clamp = await signedPass({ routes: [{ slug: "r1", list: "$0.60", ask: 600_000, failFirst: true }], cap: "1" });
  ok(clamp.signed.length === 1 && clamp.total === 600_000, `a retry that would sign past the cap is refused before signing (signed ${JSON.stringify(clamp.signed)})`);
  // Cap $25: 95 routes at $0.26 sign $24.70, then a route listed at $0.29
  // (the plan estimate stays under the cap) whose 402 asks $0.50 meets the
  // guard with $0.30 left. The refusal line says it was over the cap and
  // names no amount, in dollars or base units.
  const fillers = Array.from({ length: 95 }, (_, i) => ({ slug: `f${i}`, list: "$0.26", ask: 260_000 }));
  const left = await signedPass({ routes: fillers.concat([{ slug: "probe", list: "$0.29", ask: 500_000 }]), cap: "25" });
  const refusals = left.out.split("\n").filter((l) => /over the cap/.test(l));
  const BASE_UNITS = /\d+\s*base units|\d+ at \d+ decimals|no positive cap \(/;
  ok(left.total === 24_700_000 && !left.signed.some(([s]) => s === "probe") && refusals.length >= 1, `the guard refuses the probe with $0.30 left (signed ${left.signed.length}, refusals ${refusals.length})`);
  ok(!refusals.some((l) => BASE_UNITS.test(l) || /over the cap \(/.test(l)) && !BASE_UNITS.test(left.out) && !DOLLAR_FIGURE.test(left.out), `a budgeted refusal names no amount (${refusals.join(" | ")})`);
  // An upto-only route (room-types-batch: x402 upto on Base, no exact accept)
  // is bought through the upto scheme, its signed maximum held to the
  // route's planned list price and the pass's cap like any signature.
  const upto = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 60_000, schemes: ["upto"] }], cap: "1" });
  ok(upto.code === 0 && JSON.stringify(upto.signed) === JSON.stringify([["room-types-batch", 60_000, "upto"]]) && !/No network\/scheme registered/.test(upto.out), `an upto-only route is signed once over upto at its list price (exit ${upto.code}, signed ${JSON.stringify(upto.signed)})`);
  ok(upto.rpcReads.includes("eth_call"), "the upto buy read the burner's Permit2 allowance first");
  // No Permit2 allowance: nothing is signed and the route fails with the reason.
  const noAllowance = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 60_000, schemes: ["upto"] }], cap: "1", allowance: 0n });
  ok(noAllowance.code !== 0 && noAllowance.signed.length === 0 && /Permit2 allowance missing for upto buys: the 402 declares no eip2612GasSponsoring on Base, so a one-time approval is needed/.test(noAllowance.out), `with no Permit2 allowance and no sponsoring declared, the upto route fails unsigned, naming both (exit ${noAllowance.code}, signed ${JSON.stringify(noAllowance.signed)})`);
  // No allowance, and the 402 declares eip2612GasSponsoring (as production's
  // upto-only routes do): the buy signs the sponsored permit (Permit2 as its
  // spender) beside the Permit2 authorization for the list price, and pays.
  const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
  const sponsored = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 60_000, schemes: ["upto"] }], cap: "1", allowance: 0n, sponsoring: { eip2612GasSponsoring: { info: { description: "permit", version: "1" } } } });
  ok(sponsored.code === 0 && JSON.stringify(sponsored.signed) === JSON.stringify([["room-types-batch", 60_000, "upto"]]), `with no allowance and eip2612GasSponsoring declared, the upto route is bought once at its list price (exit ${sponsored.code}, signed ${JSON.stringify(sponsored.signed)})`);
  ok(sponsored.permits.length === 1 && String(sponsored.permits[0].spender).toLowerCase() === PERMIT2.toLowerCase(), `the payment carries one EIP-2612 permit whose spender is Permit2 (permits ${sponsored.permits.length})`);
  ok(sponsored.rpcReads.filter((m) => m === "eth_call").length >= 2, "the allowance and the permit nonce were read before signing");
  // Control: only the raw approve sponsoring declared is still refused unsigned.
  const approveOnly = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 60_000, schemes: ["upto"] }], cap: "1", allowance: 0n, sponsoring: { erc20ApprovalGasSponsoring: { info: { description: "approve", version: "1" } } } });
  ok(approveOnly.code !== 0 && approveOnly.signed.length === 0 && approveOnly.permits.length === 0, `control: a 402 declaring only the raw approve sponsoring is refused unsigned (exit ${approveOnly.code})`);
  // The RPC refuses the allowance read: the Permit2 authorization is signed
  // alone (an approved burner pays), and the log names the status, not the URL.
  const unreadable = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 60_000, schemes: ["upto"] }], cap: "1", allowance: "unreadable", sponsoring: { eip2612GasSponsoring: { info: { description: "permit", version: "1" } } } });
  ok(unreadable.code === 0 && unreadable.signed.length === 1 && unreadable.permits.length === 0 && /allowance could not be read \(HTTP 503\)/.test(unreadable.out) && !/127\.0\.0\.1:\d+\/rpc/.test(unreadable.out), `an unreadable allowance signs the Permit2 authorization alone and logs the status only (exit ${unreadable.code}, signed ${JSON.stringify(unreadable.signed)})`);
  // Control: allowance in place with sponsoring declared signs no permit.
  const approved = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 60_000, schemes: ["upto"] }], cap: "1", sponsoring: { eip2612GasSponsoring: { info: { description: "permit", version: "1" } } } });
  ok(approved.code === 0 && approved.signed.length === 1 && approved.permits.length === 0, `control: a wallet whose allowance covers the amount signs no permit (permits ${approved.permits.length})`);
  // Its maximum asked over the planned price is refused before signing.
  const uptoOver = await signedPass({ routes: [{ slug: "room-types-batch", list: "$0.06", ask: 2_000_000, schemes: ["upto"] }], cap: "5" });
  ok(uptoOver.signed.length === 0 && /over the cap/.test(uptoOver.out) && !DOLLAR_FIGURE.test(uptoOver.out), `an upto maximum over the route's planned price is refused, nothing signed (signed ${JSON.stringify(uptoOver.signed)})`);
  // Its maximum is held to what is left of the pass's cap too.
  const uptoCap = await signedPass({ routes: [{ slug: "a", list: "$0.60", ask: 600_000 }, { slug: "room-types-batch", list: "$0.50", ask: 500_000, schemes: ["upto"] }], cap: "1.1", maxPrice: "0.6" });
  ok(uptoCap.signed.every(([, v]) => v <= 600_000) && uptoCap.total <= 1_100_000, `the upto maximum counts toward the pass's cap (signed ${JSON.stringify(uptoCap.signed)})`);
  // Control: a route offering upto first and exact too is still paid exact.
  const both = await signedPass({ routes: [{ slug: "metered", list: "$0.06", ask: 60_000, schemes: ["upto", "exact"] }], cap: "1" });
  ok(JSON.stringify(both.signed) === JSON.stringify([["metered", 60_000, "exact"]]), `control: with an exact accept beside upto, the buy signs exact (signed ${JSON.stringify(both.signed)})`);
}

// --- the workflows wire it ---------------------------------------------------
{
  const wf = load(read(".github/workflows/bazaar-keepalive-tail.yml"));
  const crons = (wf.on?.schedule || []).map((x) => x.cron);
  const days = (crons[0] || "").split(/\s+/)[2]?.split(",").map(Number) || [];
  const gaps = days.map((d, i) => (i + 1 < days.length ? days[i + 1] - d : 31 - d + days[0]));
  ok(crons.length === 1 && days.length >= 2 && maxOf(gaps) <= 17 && wf.on.workflow_dispatch, `the tail pass is scheduled about every two weeks, at most 17 days apart, and can be dispatched (${crons.join(" | ")})`);
  ok(wf.concurrency?.group === load(read(".github/workflows/bazaar-keepalive.yml")).concurrency?.group, "it shares the weekly keep-alive's concurrency group: one burner, one pass at a time");
  const steps = wf.jobs?.sweep?.steps || [];
  const planStep = steps.find((s) => s.id === "plan") || {};
  const buy = steps.find((s) => /refresh-bazaar\.js/.test(String(s.run || ""))) || {};
  ok(/node scripts\/keepalive-plan\.js tail/.test(planStep.run || "") && planStep.env?.MAX_SPEND_USD === buy.env?.MAX_SPEND_USD && /'25'/.test(String(buy.env?.MAX_SPEND_USD)), "the plan and the buy read one pass cap");
  ok(buy.env?.SLUGS === "${{ steps.plan.outputs.slugs }}" && buy.env?.REQUIRE_SLUGS === "1" && buy.env?.BATCH_COUNT === "1" && buy.env?.MODE === "sweep" && buy.env?.PAY_NETWORK === "base", "the buy is the keep-alive's sweep over the plan's slugs, in one process");
  ok(/steps\.plan\.outputs\.slugs != ''/.test(String(buy.if)) && !planStep.env?.BURNER_KEY, "no plan, no buy; the plan step holds no key");
  ok(buy.env?.BURNER_KEY === "${{ secrets.BURNER_KEY }}" && /BURNER_KEY is not set[^\n]*exit 1/.test(buy.run) && /add-mask::\$BURNER_KEY/.test(buy.run), "a missing burner key fails the pass, and the key is masked");
  ok(/node scripts\/check-issue\.js --title /.test(JSON.stringify(wf.jobs?.report || {})) && wf.jobs?.report?.if === "always()", "a failed pass pages");

  const dep = load(read(".github/workflows/deploy.yml")).jobs.deploy.steps;
  const snapAt = dep.findIndex((s) => /keepalive-plan\.js snapshot/.test(String(s.run || "")));
  const trigAt = dep.findIndex((s) => /serviceInstanceDeployV2/.test(String(s.run || "")));
  const valAt = dep.findIndex((s) => /bazaar-validate\.js/.test(String(s.run || "")));
  const buyAt = dep.findIndex((s) => /keepalive-plan\.js changed/.test(String(s.run || "")));
  ok(snapAt >= 0 && snapAt < trigAt && buyAt > valAt, `the deploy snapshots prices before it ships and buys after the Bazaar validation (${snapAt} < ${trigAt}, ${valAt} < ${buyAt})`);
  const b = dep[buyAt] || {};
  ok(/REQUIRE_SLUGS=1/.test(b.run) && /STALE_DAYS=0/.test(b.run) && /node scripts\/refresh-bazaar\.js/.test(b.run) && /BAZAAR_PRICE_CHANGE_MAX_USD/.test(String(b.env?.MAX_SPEND_USD)), "the price-change buy is the keep-alive's sweep, every changed route, under its own cap");
  ok(/BURNER_KEY="" POW_SECRET="" node scripts\/keepalive-plan\.js changed/.test(b.run) && /steps\.verify\.outcome == 'success'/.test(String(b.if)), "the plan runs without the key, and only on a verified deploy");
  ok(b["continue-on-error"] === true, "the price-change buy can never fail the deploy job (continue-on-error)");
  ok(Number.isInteger(b["timeout-minutes"]) && b["timeout-minutes"] >= 15 && b["timeout-minutes"] <= 20, `the price-change buy has its own 15 to 20 minute bound (${b["timeout-minutes"]})`);
  ok(String(b.env?.MAX_ROUTES) === `\${{ vars.BAZAAR_PRICE_CHANGE_MAX_ROUTES || '${PRICE_CHANGE_MAX_ROUTES}' }}`, `the price-change buy refuses more routes than the repo variable BAZAAR_PRICE_CHANGE_MAX_ROUTES names, the plan's default when it is unset (MAX_ROUTES ${b.env?.MAX_ROUTES})`);
  const warnings = String(b.run).split("\n").filter((l) => /::warning::/.test(l));
  ok(warnings.length >= 3 && !warnings.some((l) => DOLLAR_FIGURE.test(l) || /\$OUT\b/.test(l) || /\$MAXP\b|\$MAX_SPEND_USD\b/.test(l)), "no warning in the price-change step echoes a figure, the cap or the plan's output");
  const tailWf = read(".github/workflows/bazaar-keepalive-tail.yml");
  ok(!/removes a resource|30-day (removal|rule)|rank|quality/i.test(tailWf) && /observed to leave the Bazaar listing after about 30 days/.test(tailWf) && /keep (them|those routes) listed/.test(tailWf), "the tail workflow and its issue state the 30-day behavior as observed and the purpose as keeping routes listed");
  const weeklyWf = read(".github/workflows/bazaar-keepalive.yml");
  const CDP_RULE = /CDP(?:'s)?\s+(?:own\s+)?(?:seller\s+)?docs|CDP\s+(?:removes|culls|deletes)|removes a resource|30-day (?:removal|rule)|\bcull\b/i;
  ok(![tailWf, weeklyWf].some((t) => CDP_RULE.test(t)) && /observed to leave the Bazaar listing after about 30 days/.test(weeklyWf) && /keep(s)? (them|routes) listed/.test(weeklyWf), `neither keep-alive workflow states the 30-day removal as a CDP rule (${[tailWf, weeklyWf].map((t) => (t.match(CDP_RULE) || [""])[0]).join(" | ")})`);

  const hb = read(".github/workflows/heartbeat.yml");
  const burnerRun = String(Object.values(load(hb).jobs || {}).flatMap((j) => j.steps || []).find((st) => /Canary burner balance watch/.test(st.name || ""))?.run || "");
  ok(/\$WARN_USD/.test(burnerRun) && !burnerRun.split("\n").some((l) => /(?:echo|--body)\s+["']?[^"'\n]*\$\{?WARN_USD\b/.test(l)), "the burner balance step never echoes its derived mark");
  ok(/keepalive-plan\.js low-water/.test(hb) && /FLOOR_USD: \$\{\{ vars\.CANARY_BURNER_LOW_USD/.test(hb) && /WARN_USD="\$FLOOR_USD"/.test(hb), "the burner alarm reads the derived mark, floored by the repo variable, which also stands in when the catalog is unreadable");
  {
    const burnerStep = Object.values(load(hb).jobs || {}).flatMap((j) => j.steps || []).find((st) => /Canary burner balance watch/.test(st.name || "")) || {};
    const pres = load(read(".github/workflows/bazaar-presence.yml")).jobs.presence.env;
    for (const v of ["BAZAAR_PRESENCE_MAX_USD", "BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD", "BAZAAR_PRESENCE_MCP_MAX_USD"]) {
      ok(burnerStep.env?.[v] === `\${{ vars.${v} }}`, `the burner alarm hands low-water the repo variable ${v} as it is (empty reads as the default)`);
      ok(Object.values(pres).some((x) => new RegExp(`vars\\.${v}\\b`).test(String(x))), `the presence check reads the same repo variable ${v}`);
    }
    ok(/vars\.BAZAAR_PRESENCE_MAX_USD \|\| '(\d+)'/.exec(read(".github/workflows/bazaar-presence.yml"))?.[1] === String(PRESENCE_MAX_SPEND_USD), "the presence workflow's route cap default is the one low-water counts");
    const repeatWf = load(read(".github/workflows/repeat-use-check.yml"));
    const repeatBuy = Object.values(repeatWf.jobs || {}).flatMap((j) => j.steps || []).find((st) => /repeat-use-check\.js/.test(String(st.run || ""))) || {};
    ok(burnerStep.env?.REPEAT_USE_CHECK_MAX_USD === "${{ vars.REPEAT_USE_CHECK_MAX_USD }}" && repeatBuy.env?.REPEAT_USE_CHECK_MAX_USD === "${{ vars.REPEAT_USE_CHECK_MAX_USD }}",
      "the burner alarm hands low-water the repeat-use check's run cap variable, the one the check itself reads");
    const journeyWf = load(read(".github/workflows/buyer-journey.yml"));
    const journeyBuy = Object.values(journeyWf.jobs || {}).flatMap((j) => j.steps || []).find((st) => /^node scripts\/buyer-journey\.js$/m.test(String(st.run || ""))) || {};
    ok(burnerStep.env?.BUYER_JOURNEY_MAX_USD === "${{ vars.BUYER_JOURNEY_MAX_USD }}" && journeyBuy.env?.BUYER_JOURNEY_MAX_USD === "${{ vars.BUYER_JOURNEY_MAX_USD }}",
      "the burner alarm hands low-water the buyer-journey check's run cap variable, the one the check itself reads");
  }
  const claude = read("CLAUDE.md");
  ok(/`BAZAAR_PRICE_CHANGE_MAX_USD`/.test(claude) && /`BAZAAR_PRICE_CHANGE_MAX_ROUTES`[^\n]*default 100/.test(claude) && /`CANARY_BURNER_LOW_USD`[^\n]*floor/.test(claude), "CLAUDE.md documents both repo variables");
}

// --- the burner alarm, run as written with stubbed node, curl and gh ---------
{
  const hbSteps = Object.values(load(read(".github/workflows/heartbeat.yml")).jobs).flatMap((j) => j.steps || []);
  const step = hbSteps.find((s) => /^Canary burner balance watch/.test(String(s.name || "")));
  const dir = mkdtempSync(join(tmpdir(), "ka-hb-"));
  writeFileSync(join(dir, "node"), `#!/usr/bin/env bash\nif [ "$1" = "scripts/keepalive-plan.js" ]; then [ -n "$LW_OUT" ] && echo "$LW_OUT"; exit \${LW_CODE:-0}; fi\nif [ "$1" = "scripts/check-issue.js" ]; then shift; exec "${process.execPath}" "${fileURLToPath(new URL("./check-issue.js", import.meta.url))}" "$@"; fi\nexec "${process.execPath}" "$@"\n`);
  writeFileSync(join(dir, "curl"), `#!/usr/bin/env bash\nprintf '{"jsonrpc":"2.0","id":1,"result":"%s"}' "$BAL_HEX"\n`);
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
jqx=""; prev=""; for a in "$@"; do [ "$prev" = "--jq" ] && jqx="$a"; prev="$a"; done
if [ "$1 $2" = "issue list" ]; then printf '%s' "$ISSUES_JSON" | jq -r "$jqx"; exit 0; fi
if [ "$1 $2" = "issue view" ]; then printf '%s' "$VIEW_JSON" | jq -r "$jqx"; exit 0; fi
echo "$1 $2 $3" >> "$GH_LOG"
`);
  for (const f of ["node", "curl", "gh"]) await chmod(join(dir, f), 0o755);
  const TITLE = "Scheduled check needs review: canary-wallet";
  const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const runHb = ({ lw = "21", open = false, view = null, balance = 10 }) => {
    const log = join(dir, "gh.log");
    writeFileSync(log, "");
    const r = spawnSync("bash", ["-e", "-c", step.run], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", BURNER: step.env.BURNER, FLOOR_USD: "1", LW_OUT: lw,
        BAL_HEX: `0x${(balance * 1e6).toString(16)}`, ISSUES_JSON: JSON.stringify(open ? [{ number: 5, title: TITLE, author: { login: "github-actions[bot]" } }] : []), VIEW_JSON: JSON.stringify(view || {}), GH_LOG: log },
      encoding: "utf8",
    });
    return { status: r.status, calls: readFileSync(log, "utf8").split("\n").filter(Boolean), out: r.stdout + r.stderr };
  };
  const a = runHb({});
  ok(a.status === 0 && a.calls.length === 1 && /^issue create/.test(a.calls[0]), `below the derived mark with no issue open files one (${a.calls.join(" | ")})`);
  const b = runHb({ open: true, view: { createdAt: hoursAgo(30), comments: [{ createdAt: hoursAgo(2) }] } });
  ok(b.status === 0 && b.calls.length === 0, `an open LOW issue noted within the last day gets no comment (${b.calls.join(" | ")})`);
  const c = runHb({ open: true, view: { createdAt: hoursAgo(50), comments: [{ createdAt: hoursAgo(25) }] } });
  ok(c.status === 0 && c.calls.length === 1 && /^issue comment 5/.test(c.calls[0]), `an open LOW issue last noted over a day ago gets one comment (${c.calls.join(" | ")})`);
  const c2 = runHb({ open: true, view: { createdAt: hoursAgo(3), comments: [] } });
  ok(c2.status === 0 && c2.calls.length === 0, "an issue opened within the last day with no comment yet gets none");
  const d = runHb({ open: true, lw: "" });
  ok(d.status === 0 && d.calls.length === 0 && /stand-in mark/.test(d.out), `an unreadable catalog (the floor stands in) never closes an open LOW issue (${d.calls.join(" | ")})`);
  const e = runHb({ open: true, balance: 30 });
  ok(e.status === 0 && e.calls.length === 1 && /^issue close 5/.test(e.calls[0]), `above the derived mark the open issue closes (${e.calls.join(" | ")})`);
}

// --- cleanup buys of the memory writers, feedback and two route-execute tiers --
// Pure rules first: every request that could leave a key, a grant, a counted
// verdict or an outside payment is refused before anything is signed.
{
  const { CLEANUP_STEPS, CLEANUP_SEQUENCES, cleanupContext, cleanupSequenceOf, sequenceMicros, planMicros, MEMORY_CLEANUP_SLUGS, ROUTE_EXECUTE_CLEANUP_TIERS, ROUTE_EXECUTE_KEEPALIVE_BODY,
    KEEPALIVE_MEMORY_KEY, KEEPALIVE_MEMORY_TEXT, KEEPALIVE_GRANTEE, KEEPALIVE_GRANT_TTL_SECONDS } = await import("./lib/keepalive-plan.js");
  const { collapseSequences, explicitSelection, sweepExemption } = await import("./refresh-bazaar.js");
  const NINE = [...MEMORY_CLEANUP_SLUGS, "feedback", ...ROUTE_EXECUTE_CLEANUP_TIERS];
  ok(NINE.length === 11 && NINE.every((s) => LASTING_EFFECT_SLUG_LIST.includes(s) && CLEANUP_BUYS[s]), `the eleven routes are lasting-effect routes with a cleanup rule (${NINE.join(", ")})`);
  ok(ROUTE_EXECUTE_CLEANUP_TIERS.join() === "route-execute-plus,route-execute-mid,route-execute-max,route-execute-pro", "every route-execute tier but the base one (the paid canary buys it) has the cleanup rule");
  ok(NINE.every((s) => sweepExemption(row(s, "$0.001")) === null), "MODE sweep keeps every one of them, held to its rule");
  ok(["route-execute", "memory-write", "attest"].every((s) => !CLEANUP_BUYS[s] && sweepExemption(row(s, "$0.001")) !== null), "the base route-execute tier, memory-write and attest stay exempt");
  ok(MEMORY_CLEANUP_SLUGS.every((s) => cleanupSequenceOf(s)?.name === "memory") && cleanupSequenceOf("feedback")?.name === "feedback" && !cleanupSequenceOf("route-execute-plus"), "the memory writers and feedback are bought through a sequence, the tiers alone");
  ok(Object.values(CLEANUP_BUYS).filter((r) => r.sequence).every((r) => r.requestClean({}) === false && r.requestClean(null) === false), "a sequence route is never sent alone: its own request rule passes nothing");

  const P = "0x" + "ab".repeat(20);
  const ctx = () => cleanupContext(P);
  const rc = (name, req, c = ctx()) => CLEANUP_STEPS[name].requestClean(req, c);
  // Each built request passes its own rule.
  const c1 = ctx(); c1.count = 3; c1.docIds.add("d1"); c1.subjectTx = "0x" + "1".repeat(64); c1.subjectSlug = "memory-read";
  const built = { "memory-incr": [], "memory-cas": [], "memory-remember": [], "memory-forget": ["d1"], "memory-grant": [], "memory-revoke": [], "memory-read-list": [], "memory-read-key": [], "memory-grants": [], "memory-recall": [], feedback: [] };
  ok(Object.entries(built).every(([n, a]) => { const r = CLEANUP_STEPS[n].request(c1, ...a); return r && CLEANUP_STEPS[n].requestClean(r, c1); }), "every step's own request passes its rule");
  // Refused: a key elsewhere or in another namespace, a write that stays, a grant to anyone else or for longer.
  const refusedMem = [
    ["memory-incr", { body: { key: "other", by: 1 } }, "another key"],
    ["memory-incr", { body: { key: KEEPALIVE_MEMORY_KEY, by: 1, owner: "0x" + "cd".repeat(20) } }, "another wallet's namespace (owner)"],
    ["memory-incr", { body: { key: KEEPALIVE_MEMORY_KEY, by: 1, requestId: "r1" } }, "a requestId (kept a day)"],
    ["memory-incr", { body: { key: KEEPALIVE_MEMORY_KEY, by: 1 }, query: { owner: "0x" + "cd".repeat(20) } }, "an owner in the query"],
    ["memory-cas", { body: { key: KEEPALIVE_MEMORY_KEY, expected: 3, value: "x" } }, "a cas that writes a value"],
    ["memory-cas", { body: { key: KEEPALIVE_MEMORY_KEY, expected: null, value: "x", ttlSeconds: 30 } }, "a lock acquire (the published example)"],
    ["memory-cas", { body: { key: KEEPALIVE_MEMORY_KEY, expected: null } }, "a cas at no value"],
    ["memory-remember", { body: { text: "something else", meta: { keepalive: true } } }, "other text"],
    ["memory-remember", { body: { text: KEEPALIVE_MEMORY_TEXT, meta: { keepalive: true }, owner: "0x" + "cd".repeat(20) } }, "remember into another namespace"],
    ["memory-forget", { body: { id: "not-ours" } }, "forget of a document this run did not store or find"],
    ["memory-grant", { body: { grantee: "0x" + "cd".repeat(20), mode: "read", ttlSeconds: KEEPALIVE_GRANT_TTL_SECONDS } }, "a grant to anyone but the throwaway"],
    ["memory-grant", { body: { grantee: KEEPALIVE_GRANTEE, mode: "readwrite", ttlSeconds: KEEPALIVE_GRANT_TTL_SECONDS } }, "a readwrite grant"],
    ["memory-grant", { body: { grantee: KEEPALIVE_GRANTEE, mode: "read" } }, "a grant with no expiry"],
    ["memory-revoke", { body: { grantee: "0x" + "cd".repeat(20) } }, "a revoke of another grantee"],
    ["memory-read-list", { query: { owner: "0x" + "cd".repeat(20) } }, "a read of another namespace"],
    ["memory-read-key", { query: { key: "other" } }, "a read of another key"],
  ];
  for (const [n, req, why] of refusedMem) ok(!rc(n, req), `refused before signing: ${n} with ${why}`);
  const cf = ctx(); cf.subjectTx = "0x" + "1".repeat(64);
  for (const [body, why] of [[{ tx: cf.subjectTx, verdict: "bad", reason: "it returned nothing at all" }, "a bad verdict"], [{ tx: cf.subjectTx, verdict: "good", reason: "fine" }, "a reason"], [{ tx: "0x" + "2".repeat(64), verdict: "good" }, "a transaction this run did not pay"]]) {
    ok(!rc("feedback", { body }, cf), `refused before signing: feedback with ${why}`);
  }
  const reRule = CLEANUP_BUYS["route-execute-plus"];
  ok(ROUTE_EXECUTE_CLEANUP_TIERS.every((s) => CLEANUP_BUYS[s] === reRule) && reRule.requestClean(JSON.parse(JSON.stringify(ROUTE_EXECUTE_KEEPALIVE_BODY))) && DECIDE_EXECUTE_CLEANUP_SLUGS.includes(ROUTE_EXECUTE_KEEPALIVE_BODY.slug), "the tiers' body names one of our own pure-CPU tools by slug");
  for (const [body, why] of [
    [{ ...ROUTE_EXECUTE_KEEPALIVE_BODY, include: "external" }, "include external"],
    [{ task: "weather forecast", include: "external", params: { lat: 1, lon: 2 } }, "the published external example"],
    [{ slug: "markdown-to-html", params: {}, target: "https://seller.example/x" }, "a target"],
    [{ slug: "markdown-to-html", params: {}, maxUsd: 0.04 }, "a maxUsd"],
    [{ task: "convert markdown", params: {} }, "a task (ranked, may resolve anywhere)"],
    [{ slug: "dns", params: { name: "example.com" } }, "a tool that reaches the network"],
  ]) ok(!reRule.requestClean(body), `route-execute tier refused before signing: ${why}`);
  const good = { receipt: { slug: "markdown-to-html", seller: "internal", resolvedBy: "slug" }, result: { html: "<h1>x</h1>" } };
  ok(reRule.answerClean(good), "an internal run of the listed tool is clean");
  for (const [a, why] of [[{ ...good, receipt: { ...good.receipt, seller: "https://seller.example" } }, "an outside seller"], [{ ...good, receipt: { ...good.receipt, external: true } }, "external"], [{ ...good, receipt: { ...good.receipt, settleTx: "0x1" } }, "a settlement to a seller"], [{ ...good, purchaseReceipt: {} }, "a purchase receipt"]]) {
    ok(!reRule.answerClean(a), `route-execute answer refused: ${why}`);
  }
  // Answers must name the paying wallet as the namespace they acted on.
  const cx = ctx();
  ok(CLEANUP_STEPS["memory-incr"].answerClean({ key: KEEPALIVE_MEMORY_KEY, value: 1, owner: P }, cx) && !CLEANUP_STEPS["memory-incr"].answerClean({ key: KEEPALIVE_MEMORY_KEY, value: 1, owner: "0x" + "cd".repeat(20) }, cx), "a write that answers for another namespace fails its step");

  // Sizing: the planned spend of a sequence, the collapse, the explicit list.
  const prices = { "memory-incr": "$0.001", "memory-cas": "$0.001", "memory-remember": "$0.003", "memory-forget": "$0.001", "memory-grant": "$0.002", "memory-revoke": "$0.001", "memory-read": "$0.001", "memory-grants": "$0.001", "memory-recall": "$0.002", feedback: "$0.001", "route-execute-plus": "$0.05", "route-execute-mid": "$0.12", "route-execute-max": "$0.55", "route-execute-pro": "$3.30" };
  const cat = Object.entries(prices).map(([s, p]) => ({ ...row(s, p), priceUsd: Number(p.slice(1)) }));
  const micros = (s) => usdMicros(prices[s]);
  const memMicros = sequenceMicros(CLEANUP_SEQUENCES.memory, micros);
  ok(memMicros === CLEANUP_SEQUENCES.memory.plannedSteps.reduce((t, n) => t + micros(CLEANUP_STEPS[n].slug), 0) && memMicros > micros("memory-remember"), `the memory sequence is sized by every step it may pay, leftover removal included (${CLEANUP_SEQUENCES.memory.plannedSteps.length} steps)`);
  ok(sequenceMicros(CLEANUP_SEQUENCES.memory, (s) => (s === "memory-recall" ? 0 : micros(s))) === null, "a step with no readable price leaves the sequence unpriced");
  ok(planMicros(cat[0], cat) === memMicros && planMicros(cat.find((r) => r.slug === "feedback"), cat) === micros("memory-read") + micros("feedback") && planMicros(cat.find((r) => r.slug === "route-execute-mid"), cat) === micros("route-execute-mid"), "the presence check sizes a sequence route by its sequence, a tier by its price");
  const col = collapseSequences(cat.filter((r) => NINE.includes(r.slug)), cat);
  const lead = col.find((r) => r.sequence === "memory");
  ok(col.length === 6 && lead.slug === "memory-incr" && lead.covers.length === 5 && Math.round(lead.priceUsd * 1e6) === memMicros && col.filter((r) => r.sequence).length === 2, `the eleven collapse to six buys: one memory run covering six routes, one feedback run, four tiers (${col.map((r) => r.slug).join(", ")})`);
  ok(collapseSequences([cat[0]], cat.filter((r) => r.slug !== "memory-recall"))[0].priceUsd === Infinity, "a sequence whose step is unpriced is sized at Infinity, which no cap admits");
  const ex = explicitSelection(cat, [...NINE, "memory-incr"]);
  ok(ex.refused.length === 0 && ex.routes.length === 11, "MODE=slugs takes the eleven, each once");
  const bad = explicitSelection([...cat, row("route-execute", "$0.01"), row("attest", "$0.01")], ["memory-incr", "route-execute", "attest", "no-such"]);
  ok(bad.refused.length === 3 && /route-execute: route-execute/.test(bad.refused.join()) && /attest: lasting-effect/.test(bad.refused.join()) && /no-such: not in the catalog/.test(bad.refused.join()), `MODE=slugs refuses a slug with no cleanup rule or not in the catalog (${bad.refused.join(" | ")})`);
  ok(/credits-form: credits-only/.test(explicitSelection([row("credits-form", "$0.01", { paymentMethods: ["credits"] })], ["credits-form"]).refused.join()), "MODE=slugs refuses a credits-only route");
  const rb = read("scripts/refresh-bazaar.js");
  ok(/paymentMethods: t\.paymentMethods,/.test(rb) && /: !isCreditsOnlyRow\(t\),/.test(rb), "the register and sweep selections leave a credits-only route out, with or without a chain filter");
  ok(/if \(MODE === "slugs"\) \{\s*process\.exit\(await runMissingMode\(\{ explicit: true \}\)\);/.test(rb) && /refusing the whole list; nothing is bought/.test(rb), "MODE=slugs runs the explicit selection and refuses the whole list on one bad entry");
}

// The same rules against the real server: a paid boot (a stub facilitator that
// verifies and settles anything), the burner a fresh local key listed as one
// of our own wallets. Each sequence is paid through the x402 client, then the
// memory file and the public tally are read directly.
{
  const { CLEANUP_SEQUENCES, CLEANUP_BUYS: CB } = await import("./lib/keepalive-plan.js");
  const { runCleanupSequence, buyMissingRoute, buyOnce } = await import("./refresh-bazaar.js");
  const { bootServer } = await import("./lib/boot-server.js");
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const { x402Client } = await import("@x402/core/client");
  const { ExactEvmScheme } = await import("@x402/evm/exact/client");
  const { wrapFetchWithPayment } = await import("@x402/fetch");
  const { disableVendorSpendControls } = await import("../src/x402-spend-controls.js");
  const Database = (await import("better-sqlite3")).default;
  const BASE = "eip155:8453";
  const settled = [];
  const fac = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const reply = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      let b = {}; try { b = JSON.parse(body || "{}"); } catch { b = {}; }
      const payer = b?.paymentPayload?.payload?.authorization?.from || "0x" + "ab".repeat(20);
      if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} });
      if (req.url === "/verify") return reply({ isValid: true, payer });
      if (req.url === "/settle") { settled.push({ payer: payer.toLowerCase(), payTo: String(b?.paymentRequirements?.payTo || "").toLowerCase() }); return reply({ success: true, transaction: `0x${String(settled.length).padStart(64, "0")}`, network: BASE, payer }); }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const burner = privateKeyToAccount(generatePrivateKey());
  const outsider = privateKeyToAccount(generatePrivateKey());
  const BURNER = burner.address.toLowerCase();
  const PAY_TO = "0x000000000000000000000000000000000000beef";
  const memDir = mkdtempSync(join(tmpdir(), "ka-cleanup-mem-"));
  const MEM_FILE = join(memDir, "memory.db");
  let srv = null;
  try {
    srv = await bootServer({
      stores: "keepalive-cleanup",
      env: {
        FREE_MODE: "", NODE_ENV: "test", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: PAY_TO,
        FACILITATOR_URL: `http://127.0.0.1:${fac.address().port}`, PAYMENT_SETTLE_FALLBACK: "", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
        MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "", EMBEDDINGS_URL: "",
        FIRST_CALL_ALLOWANCE: "", TRIAL_MODE: "", FACILITATOR_GAS_CHECK: "off", SOR_EXTERNAL_ENABLED: "",
        X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
        MEMORY_DB_FILE: MEM_FILE,
        // The burner is one of our own wallets, as the CI burner is in production.
        OUR_WALLETS: BURNER,
      },
    });
    const URL_ = srv.url;
    const payFetchOf = (account) => {
      // The vendor's own per-payment default is lifted as refresh-bazaar.js's
      // buyer lifts it (its own caps hold each signature), so a tier priced
      // over that default is bought as the presence buy would buy it.
      const client = disableVendorSpendControls(new x402Client((_v, accepts) => accepts.find((a) => a.scheme === "exact" && a.network === BASE) || accepts[0]));
      client.register(BASE, new ExactEvmScheme(account));
      return wrapFetchWithPayment(fetch, client);
    };
    const payFetch = payFetchOf(burner);
    const pricing = await (await fetch(`${URL_}/api/pricing`)).json();
    const rows = pricing.endpoints || pricing.tools || [];
    const bySlug = new Map(rows.map((r) => [r.slug, { slug: r.slug, path: r.path, method: String(r.method || "GET").toUpperCase(), priceUsd: Number(String(r.price).replace(/[^\d.]/g, "")) }]));
    const quiet = { log: () => {}, warn: () => {} };
    const memRows = () => {
      const db = new Database(MEM_FILE, { readonly: true });
      try {
        const n = (sql, ...a) => db.prepare(sql).get(...a).n;
        return { kv: n("SELECT COUNT(*) AS n FROM kv WHERE ns = ?", BURNER), docs: n("SELECT COUNT(*) AS n FROM docs WHERE ns = ?", BURNER), grants: n("SELECT COUNT(*) AS n FROM grants WHERE owner = ?", BURNER), requests: n("SELECT COUNT(*) AS n FROM requests WHERE ns = ?", BURNER) };
      } finally { db.close(); }
    };
    const clean = (m) => m.kv === 0 && m.docs === 0 && m.grants === 0 && m.requests === 0;

    // 1. The memory sequence ends with nothing in the burner's namespace.
    const s0 = settled.length;
    const order = [];
    const spy = (pf, url, init, o) => { order.push(new URL(url).pathname.replace(/^\/api\/memory\/?/, "") || (init.method === "GET" ? "read" : "write")); return buyOnce(pf, url, init, o); };
    const mem = await runCleanupSequence(CLEANUP_SEQUENCES.memory, { bySlug, payFetch, budget: signedSpendBudget(1), payer: BURNER, target: URL_, buy: spy, ...quiet });
    const m1 = memRows();
    ok(mem.ok && mem.problems.length === 0, `the memory sequence is bought and ends clean (${mem.problems.join("; ")})`);
    ok(clean(m1), `the burner's namespace holds no key, document, grant or request id after it (${JSON.stringify(m1)})`);
    ok(settled.length - s0 === 9 && settled.slice(s0).every((x) => x.payer === BURNER && x.payTo === PAY_TO), `nine paid calls, every one from the burner to this server (${settled.length - s0})`);
    ok(order.join() === "incr,cas,remember,forget,grant,revoke,read,grants,recall", `each closer runs right after its opener, then the final reads (${order.join()})`);

    // 2. Answers lost after their writes landed: the final reads find what
    // they left and remove it; the run fails (a step failed) but ends clean.
    const lossy = async (pf, url, init, o) => {
      const res = await buyOnce(pf, url, init, o);
      if (/\/api\/memory\/(incr|remember|grant)$/.test(new URL(url).pathname) && !lossy.dropped?.has(new URL(url).pathname)) {
        (lossy.dropped ||= new Set()).add(new URL(url).pathname);
        return { status: 502, text: "" };
      }
      return res;
    };
    const lost = await runCleanupSequence(CLEANUP_SEQUENCES.memory, { bySlug, payFetch, budget: signedSpendBudget(1), payer: BURNER, target: URL_, buy: lossy, ...quiet });
    const m2 = memRows();
    ok(!lost.ok && lost.problems.some((p) => /^memory-incr/.test(p)) && lost.problems.some((p) => /^memory-remember/.test(p)), `a run whose answers were lost fails (${lost.problems.join("; ")})`);
    ok(clean(m2), `and still leaves nothing: the key, the document and the grant its lost answers wrote are removed (${JSON.stringify(m2)})`);
    const after = await runCleanupSequence(CLEANUP_SEQUENCES.memory, { bySlug, payFetch, budget: signedSpendBudget(1), payer: BURNER, target: URL_, ...quiet });
    ok(after.ok && clean(memRows()), "the next run is clean again");

    // 3. A run with no EVM payer (a Solana pass) buys nothing.
    const s3 = settled.length;
    const noPayer = await runCleanupSequence(CLEANUP_SEQUENCES.memory, { bySlug, payFetch, budget: signedSpendBudget(1), payer: null, target: URL_, ...quiet });
    ok(!noPayer.ok && settled.length === s3, "with no EVM payer nothing is signed");

    // 4. A spend cap under the sequence stops it before the step that would pass it.
    const capped = await runCleanupSequence(CLEANUP_SEQUENCES.memory, { bySlug, payFetch, budget: signedSpendBudget(0.0015), payer: BURNER, target: URL_, ...quiet });
    ok(!capped.ok && capped.problems.some((p) => /over the spend cap/.test(p)) && clean(memRows()), "a budget too small for the sequence refuses its dearer steps, and what ran still ends clean");

    // 5. Feedback: the verdict is recorded, and no public tally moves.
    const outsiderFetch = payFetchOf(outsider);
    const summary = async () => (await outsiderFetch(`${URL_}${bySlug.get("feedback-summary").path}?days=90`)).json();
    const before = await summary();
    const fb = await runCleanupSequence(CLEANUP_SEQUENCES.feedback, { bySlug, payFetch, budget: signedSpendBudget(1), payer: BURNER, target: URL_, ...quiet });
    ok(fb.ok, `the feedback sequence is bought: a verdict on a call of its own run (${fb.problems.join("; ")})`);
    const mid = await summary();
    ok(JSON.stringify(mid.totals) === JSON.stringify(before.totals) && !mid.tools.some((t) => t.slug === "memory-read"), `the public tally (feedback-summary) does not count it (${JSON.stringify(mid.totals)})`);
    // Control: an outside buyer's verdict on the same tool counts.
    const sub = await outsiderFetch(`${URL_}${bySlug.get("memory-read").path}`);
    const subTx = JSON.parse(Buffer.from(sub.headers.get("payment-response") || "", "base64").toString("utf8") || "{}").transaction;
    const outFb = await outsiderFetch(`${URL_}${bySlug.get("feedback").path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tx: subTx, verdict: "good" }) });
    const ctl = (await summary()).tools.find((t) => t.slug === "memory-read");
    ok(outFb.status === 200 && ctl?.good === 1 && ctl?.raters === 1, `an outside wallet's verdict on the same tool counts (${outFb.status}, ${JSON.stringify(ctl)})`);

    // 6. The route-execute tiers: one paid call each, its own body (never the
    // published external example), run on our own tool, nothing paid to anyone else.
    // Each is bought under the most the presence buy above the ceiling may sign.
    const { ROUTE_EXECUTE_CLEANUP_TIERS: TIERS, KEEPALIVE_CEILING_USD: CEIL } = await import("./lib/keepalive-plan.js");
    const dearest = rows.filter((r) => Object.hasOwn(CB, r.slug) && usdMicros(r.price) > usdMicros(CEIL)).reduce((m, r) => (usdMicros(r.price) > usdMicros(m?.price) ? r : m), null);
    ok(dearest?.slug === "route-execute-pro" && usdMicros(dearest.price) <= usdMicros(PRESENCE_ABOVE_CEILING_MAX_SPEND_USD), `the served catalog's dearest route with a cleanup rule fits the default cap above the ceiling alone (${dearest?.slug} ${dearest?.price})`);
    for (const slug of TIERS) {
      const t = { ...bySlug.get(slug), slug };
      const results = { ok: 0, fail: 0, errors: [], bought: new Set(), failedPaths: [] };
      const s6 = settled.length;
      const sent = [];
      const examples = new Map([[`POST ${t.path}`, { task: "weather forecast", include: "external", params: { lat: 1, lon: 2 } }]]);
      await buyMissingRoute(t, { payFetch, examples, budget: signedSpendBudget(PRESENCE_ABOVE_CEILING_MAX_SPEND_USD), results, bySlug, payer: BURNER, target: URL_, buy: (pf, url, init, o) => { sent.push(init.body); return buyOnce(pf, url, init, o); }, ...quiet });
      ok(sent.length === 1 && sent[0] === JSON.stringify(CB[slug].body), `${slug}: sends its cleanup body, never the published external example (${sent.join(" | ")})`);
      ok(results.ok === 1 && results.fail === 0 && settled.length - s6 === 1 && settled.at(-1).payTo === PAY_TO, `${slug}: bought once, its answer confirmed an internal run, one settlement, to this server (${results.errors.join("; ")})`);
    }
    ok(clean(memRows()), "and the burner's namespace is still empty at the end");
  } catch (e) {
    fail++;
    console.error(`FAIL - cleanup boot threw: ${e?.stack || e}`);
    if (srv) for (const l of srv.log().split("\n").slice(-25)) console.error("  server:", l);
  } finally {
    if (srv) await srv.stop();
    await new Promise((r) => fac.close(r));
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
