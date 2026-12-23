#!/usr/bin/env node
// The paid canary's credits top-up leg (scripts/canary-credits-topup-leg.js),
// offline: skips with no key, a route that is switched off, credits not on
// sale, or a key with no room; pages, signing nothing, on a challenge naming
// another recipient, another chain or another amount; the ok path accepts the
// terms version the route names, signs once and reads a credited purchase; a
// 202 is read at the status URL; a payment that arrived and was not credited
// pages; one never sent warns. Its /status row shows only while the route
// sells. Every network call is a stub: nothing reaches a chain or production.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import { minOf } from "./lib/spread-safe.js";
import { Challenge } from "mppx";
import {
  runCreditsTopupLeg, canaryCreditsKey, topupChallengesOf, topupChallengeRefusal,
  TOPUP_LEG_PATH, TOPUP_LEG_PACK, TOPUP_LEG_USD,
} from "./canary-credits-topup-leg.js";

let failed = 0, passed = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (c) passed++; else failed++; };

const PAYTO = "0x1111111111111111111111111111111111111111";
const OTHER = "0x3333333333333333333333333333333333333333";
const PATH_USD = "0x20c0000000000000000000000000000000000000";
const USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
const KEY = `a402_${"k".repeat(40)}`;
const T = "http://t";
const TERMS = "2026-12-22";
const challenge = ({ recipient = PAYTO, chainId = 4217, amount = "2000000", currency = PATH_USD, feePayer } = {}) => Challenge.serialize(Challenge.from({
  secretKey: "k", realm: "t", method: "tempo", intent: "charge",
  request: { amount, currency, recipient, methodDetails: { chainId, ...(feePayer ? { feePayer } : {}) } },
}));
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// A site: the route's answers in order of the leg's requests, and the manifest.
function site({ noTerms = () => json(400, { code: "terms_version", termsVersion: TERMS }), offer = () => json(402, {}, { "WWW-Authenticate": challenge() }), paid = () => json(200, { id: "cp_1", status: "credited" }, { "Payment-Receipt": "r" }), status = () => json(200, { id: "cp_1", status: "credited" }), manifest = () => json(200, { payment: { x402: { payTo: PAYTO } } }) } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const h = init.headers || {};
    calls.push({ u, method: init.method || "GET", body, h });
    if (u === `${T}/.well-known/x402`) return manifest();
    if (u.startsWith(`${T}${TOPUP_LEG_PATH}/`)) return status(calls);
    if (u === `${T}${TOPUP_LEG_PATH}`) {
      if (h.Authorization) return paid(calls);
      return body && body.terms ? offer(calls) : noTerms(calls);
    }
    return json(404, {});
  };
  return { fetchImpl, calls };
}
const run = (s, o = {}) => runCreditsTopupLeg({ target: T, fetchImpl: s.fetchImpl, keyOf: () => KEY, credentialOf: async () => "Payment abc", currencies: [PATH_USD, USDC_E], env: {}, log: () => {}, sleep: async () => {}, retryPauseMs: 0, pollMs: 2, idempotencyKey: "canary-test", ...o });

// --- the pure parts ---
ok(canaryCreditsKey({}) === null && canaryCreditsKey({ CANARY_CREDITS_KEY: "nope" }) === null && canaryCreditsKey({ CANARY_CREDITS_KEY: ` ${KEY} ` }) === KEY, "the key is read from CANARY_CREDITS_KEY, and a malformed one is no key");
ok(topupChallengesOf(null).length === 0 && topupChallengesOf("garbage").length === 0 && topupChallengesOf(challenge()).length === 1, "the tempo charge challenges are read from the 402");
{
  const [c] = topupChallengesOf(challenge());
  ok(topupChallengeRefusal(c, { payTo: PAYTO }) === null, "a challenge for exactly the pack, to the published address, on Tempo mainnet, may be paid");
  ok(/recipient/.test(topupChallengeRefusal(c, { payTo: OTHER })) && /recipient/.test(topupChallengeRefusal(c, { payTo: "" })), "another recipient, or none published, is refused");
  ok(/mainnet/.test(topupChallengeRefusal(topupChallengesOf(challenge({ chainId: 1 }))[0], { payTo: PAYTO })), "another chain is refused");
  ok(/sponsorship/.test(topupChallengeRefusal(topupChallengesOf(challenge({ feePayer: true }))[0], { payTo: PAYTO })), "a challenge asking for fee sponsorship is refused");
  for (const amount of ["2000001", "1999999", "20000000", "0"]) ok(/exactly the pack/.test(topupChallengeRefusal(topupChallengesOf(challenge({ amount }))[0], { payTo: PAYTO })), `an amount of ${amount} base units is not the pack's price`);
}
ok(TOPUP_LEG_PACK === "credits-2" && TOPUP_LEG_USD === 2, "the leg buys the smallest pack");
{
  const { CREDIT_PACKS } = await import("../src/credits.js");
  ok(CREDIT_PACKS[TOPUP_LEG_PACK]?.cents === TOPUP_LEG_USD * 100 && minOf(Object.values(CREDIT_PACKS).map((p) => p.cents)) === TOPUP_LEG_USD * 100, "that pack exists at that price and is the smallest on the table");
}

// --- skips: nothing signed, nothing recorded ---
{
  let signed = 0;
  const count = { credentialOf: async () => { signed++; return "Payment abc"; } };
  let s = site();
  let out = await run(s, { keyOf: () => null, ...count });
  ok(out.kind === "skip" && s.calls.length === 0, `no key: skipped before any request (${out.detail})`);
  s = site({ noTerms: () => json(404, { error: "Not found" }) });
  out = await run(s, count);
  ok(out.kind === "skip" && /switched off/.test(out.detail) && s.calls.length === 1, "404: the route is switched off, skipped");
  s = site({ noTerms: () => json(503, { code: "closed" }) });
  out = await run(s, count);
  ok(out.kind === "skip" && /not on sale/.test(out.detail), "503 closed: credits are not on sale, skipped");
  s = site({ offer: () => json(409, { code: "balance_cap", roomUsd: 1 }) });
  out = await run(s, count);
  ok(out.kind === "skip" && /no room/.test(out.detail), "409 balance_cap: the key has no room, skipped");
  ok(signed === 0, "no skip signed anything");
}

// --- warns: before any money ---
{
  let out = await run(site({ noTerms: () => json(401, { code: "unknown_key" }) }));
  ok(out.kind === "warn" && /401/.test(out.detail) && !out.detail.includes(KEY), "an unknown key warns, and the key is not in the detail");
  out = await run(site({ offer: () => json(403, { code: "terms_not_accepted" }) }));
  ok(out.kind === "warn" && /403 \(terms_not_accepted\)/.test(out.detail), "a key the route refuses warns with the refusal's code");
  out = await run(site({ offer: () => json(409, { code: "topup_target", reason: "frozen" }) }));
  ok(out.kind === "warn" && /topup_target\) frozen/.test(out.detail), "a frozen key warns with its reason");
  out = await run(site({ offer: () => json(402, {}, { "WWW-Authenticate": challenge({ currency: "0x20c0000000000000000000006a37DA5C996874BE" }) }) }));
  ok(out.kind === "warn" && /no tempo charge challenge in a token/.test(out.detail), "no challenge in a token the payer holds warns");
  out = await run(site({ manifest: () => json(500, {}) }));
  ok(out.kind === "warn" && /receiving address could not be read/.test(out.detail), "an unreadable manifest warns and nothing is signed");
  out = await run(site(), { credentialOf: async () => { throw new Error("insufficient funds"); } });
  ok(out.kind === "warn" && /no transaction was signed/.test(out.detail), "a signing failure (funding or the chain) warns");
  out = await run(site(), { credentialOf: async () => "x402 abc" });
  ok(out.kind === "warn" && /no Payment credential/.test(out.detail), "a client that produced no Payment credential warns");
  out = await run(site({ paid: () => json(402, { reason: "validity-window" }) }));
  ok(out.kind === "warn" && /refused before it was sent \(validity-window\)/.test(out.detail), "a signed transaction refused before it was sent warns");
}

// --- pages: money asked for wrongly, nothing signed ---
{
  let signed = 0;
  const count = { credentialOf: async () => { signed++; return "Payment abc"; } };
  for (const [what, o] of [["another recipient", { recipient: OTHER }], ["another chain", { chainId: 8453 }], ["a larger amount", { amount: "10000000" }]]) {
    const out = await run(site({ offer: () => json(402, {}, { "WWW-Authenticate": challenge(o) }) }), count);
    ok(out.kind === "page", `a challenge with ${what} pages (${out.detail})`);
  }
  ok(signed === 0, "nothing was signed for a challenge the leg refuses");
  const out = await run(site({ offer: () => json(402, {}, { "WWW-Authenticate": challenge({ recipient: OTHER }) }) }), { ...count, env: { CANARY_TEMPO_PAYTO: OTHER } });
  ok(out.kind === "ok", "CANARY_TEMPO_PAYTO names the Tempo receiving address when the owner sets it");
}

// --- the ok path ---
{
  const s = site();
  let asked = null;
  const out = await run(s, { credentialOf: async (ch) => { asked = ch; return "Payment abc"; } });
  ok(out.kind === "ok" && out.purchase === "cp_1", `one pack credited (${out.detail})`);
  const posts = s.calls.filter((c) => c.u === `${T}${TOPUP_LEG_PATH}`);
  ok(posts.length === 3 && posts[0].body.terms === undefined && posts[1].body.terms === TERMS && posts[2].body.terms === TERMS && posts.every((c) => c.body.pack === TOPUP_LEG_PACK), "the terms version the route names is the one accepted");
  ok(posts.every((c) => c.h["X-Api-Key"] === KEY && c.h["Idempotency-Key"] === "canary-test"), "every request carries the key in X-Api-Key and one Idempotency-Key");
  ok(posts.filter((c) => c.h.Authorization).length === 1 && posts[2].h.Authorization === "Payment abc", "the credential is sent once, in Authorization");
  ok(asked && String(asked.request.currency).toLowerCase() === PATH_USD && asked.request.amount === "2000000", "the challenge signed is the one in the payer's token, for the pack's price");
  ok(!s.calls.some((c) => c.u.includes(KEY)), "the key is never in a URL");
}
{
  // Two tokens offered: the payer's preferred one is chosen.
  const s = site({ offer: () => json(402, {}, { "WWW-Authenticate": `${challenge({ currency: USDC_E })}, ${challenge({ currency: PATH_USD })}` }) });
  let asked = null;
  await run(s, { credentialOf: async (ch) => { asked = ch; return "Payment abc"; }, currencies: [PATH_USD] });
  ok(asked && String(asked.request.currency).toLowerCase() === PATH_USD, "of two challenges, the one in a token the payer holds is signed");
}
{
  const out = await run(site({ paid: () => json(200, { id: "cp_1", status: "credited" }) }));
  ok(out.kind === "page" && /Payment-Receipt/.test(out.detail), "a credited 200 without a Payment-Receipt pages");
}

// --- 202, then the status URL ---
{
  let reads = 0;
  const s = site({ paid: () => json(202, { id: "cp_1", status: "processing", statusUrl: `${TOPUP_LEG_PATH}/cp_1` }), status: () => (++reads < 3 ? json(200, { id: "cp_1", status: "processing" }) : json(200, { id: "cp_1", status: "credited" })) });
  const out = await run(s);
  ok(out.kind === "ok" && reads === 3, "a 202 is read at the purchase's status URL until it is credited");
  ok(s.calls.filter((c) => c.h.Authorization).length === 1 && s.calls.filter((c) => c.u.endsWith("/cp_1")).every((c) => c.h["X-Api-Key"] === KEY), "the paid request is not sent again, and the status read carries the key");
}
{
  const out = await run(site({ paid: () => json(202, { statusUrl: `${TOPUP_LEG_PATH}/cp_1` }), status: () => json(200, { status: "refund_owed" }) }));
  ok(out.kind === "page" && /arrived and was not credited \(refund_owed\)/.test(out.detail), "a payment that arrived and was not credited pages");
  const held = await run(site({ paid: () => json(202, { statusUrl: `${TOPUP_LEG_PATH}/cp_1` }), status: () => json(200, { status: "held" }) }));
  ok(held.kind === "page", "a payment held pages");
  const notPaid = await run(site({ paid: () => json(202, { statusUrl: `${TOPUP_LEG_PATH}/cp_1` }), status: () => json(200, { status: "failed", reason: "not_landed" }) }));
  ok(notPaid.kind === "warn" && /not charged \(not_landed\)/.test(notPaid.detail), "a purchase that ended not charged warns");
  const stuck = await run(site({ paid: () => json(202, { statusUrl: `${TOPUP_LEG_PATH}/cp_1` }), status: () => json(200, { status: "processing" }) }), { polls: 4 });
  ok(stuck.kind === "page" && /unconfirmed/.test(stuck.detail), "a purchase still unconfirmed past the leg's wait pages");
  // The wait is on the clock: when every pause takes far longer than asked (a loaded runner), the leg still stops at
  // polls x pollMs of wall time, having read the purchase a few times, never once per count.
  const slow = site({ paid: () => json(202, { statusUrl: `${TOPUP_LEG_PATH}/cp_1` }), status: () => json(200, { status: "processing" }) });
  const t0 = Date.now();
  const late = await run(slow, { polls: 40, pollMs: 3, sleep: () => new Promise((r) => setTimeout(r, 40)) });
  const reads = slow.calls.filter((c) => c.u.startsWith(`${T}${TOPUP_LEG_PATH}/`)).length;
  ok(late.kind === "page" && reads >= 1 && reads <= 8 && Date.now() - t0 < 1200, `with stretched pauses the wait ends at its deadline (${reads} reads in ${Date.now() - t0} ms, not 40)`);
}
{
  // No answer to the paid request: the same request (same Idempotency-Key, same signature) reads the purchase.
  let n = 0;
  const s = site({ paid: () => { if (++n === 1) throw new TypeError("fetch failed"); return json(202, { id: "cp_1", status: "processing", statusUrl: `${TOPUP_LEG_PATH}/cp_1` }); } });
  const out = await run(s);
  const paidCalls = s.calls.filter((c) => c.h.Authorization);
  ok(out.kind === "ok" && paidCalls.length === 2 && paidCalls.every((c) => c.h.Authorization === "Payment abc" && c.h["Idempotency-Key"] === "canary-test"), "with no answer, the same signed request is sent again under the same Idempotency-Key, never a new signature");
}

// --- the paid canary runs the leg, and /status has its row ---
{
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  ok(/runCreditsTopupLeg\(\{/.test(src) && /noteRail\("credits-topup", true\)/.test(src) && /railFail\("credits-topup", out\.detail\)/.test(src), "the paid canary runs the leg and records it under credits-topup");
  ok(/tempoCappedChargeOptions\(\{ maxAmount: String\(TOPUP_LEG_USD\), currencies: \[ch\.request\.currency\] \}\)/.test(src), "the canary's client is capped at the pack's price, in the challenge's token only");
  const wf = readFileSync(new URL("../.github/workflows/paid-canary.yml", import.meta.url), "utf8");
  ok(/CANARY_CREDITS_KEY: \$\{\{ secrets\.CANARY_CREDITS_KEY \}\}/.test(wf) && /add-mask::\$CANARY_CREDITS_KEY/.test(wf), "the workflow passes the key to the buy step only and masks it");
  const S = await import("../src/status.js");
  const row = S.SWITCHED_RAIL_COMPONENTS.find((c) => c.key === "rail_credits-topup");
  ok(row && /^Real .+, proven daily by the paid canary\.$/.test(row.blurb) && !/—/.test(row.blurb + row.label), "the /status row is keyed to the leg and worded like every rail row");
  const saved = { ...process.env };
  for (const k of ["CREDITS_MPP_PURCHASE", "MPP_SECRET_KEY", "TEMPO_API_KEY", "REDIS_URL", "STATE_DATABASE_URL", "DATABASE_URL"]) delete process.env[k];
  ok(row.on() === false && !S.switchedRailKeysOn().includes("rail_credits-topup"), "switch unset: no row");
  ok(!S.railComponentsNow(false, S.switchedRailKeysOn()).some((c) => c.key === "rail_credits-topup"), "switch unset: /status shows no such row");
  process.env.CREDITS_MPP_PURCHASE = "on";
  ok(row.on() === false, "switched on with nothing set up: still no row (the route does not sell)");
  process.env.TEMPO_CURRENCY = "usdc,pathusd";
  ok(row.asset === "USDC.e, pathUSD", `the row names the tokens the route takes (${row.asset})`);
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
