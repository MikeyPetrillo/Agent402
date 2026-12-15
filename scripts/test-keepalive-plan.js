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

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
