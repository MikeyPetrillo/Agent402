// Offline tests for src/external-spend-guard.js.
//
// The hole it closes: settlement runs AFTER the handler, and the external
// routing handler pays a third-party seller from our wallet. A payment that
// VERIFIES and then fails to SETTLE leaves us out the upstream spend with the
// buyer charged nothing. Self-dealt - one wallet listing the seller and buying
// from it - every drained dollar returns to the attacker.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import {
  maySpend, noteSpend, adjustSpend, resolveSpend, payerExposureUsd, exposureSnapshot, __reset,
} from "../src/external-spend-guard.js";

import { readFile } from "node:fs/promises";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const A = "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01";

// --- the attack, in one block ------------------------------------------------
{
  __reset();
  // An explicit ceiling, not the shipped default: this block is about the
  // MECHANISM, and tying it to whatever the default happens to be today would
  // make it pass for the wrong reason the next time a tier moves.
  const CEIL = { maxUnsettledUsd: 0.75 };
  // Call 1: allowed, we spend upstream.
  ok(maySpend(A, 0.5, CEIL).ok, "a fresh payer may spend");
  const h1 = noteSpend(A, 0.5);
  ok(payerExposureUsd(A) === 0.5, "the spend counts as exposure while unresolved");

  // Their payment FAILS to settle. This is the whole point: handler success is
  // not revenue, and the exposure must survive it.
  resolveSpend(h1, false);
  ok(payerExposureUsd(A) === 0.5,
    `an UNSETTLED spend keeps counting against the payer (got ${payerExposureUsd(A)})`);

  // Call 2 from the same wallet is refused before we spend a second time.
  const second = maySpend(A, 0.5, CEIL);
  ok(second.ok === false, "a second call is refused while the first is unpaid - the drain stops at one");
  ok(/has not settled/i.test(second.reason), `the refusal explains itself (got: ${second.reason})`);
}

{
  // The honest buyer's path: settle, and exposure clears immediately.
  __reset();
  const h = noteSpend(A, 0.5);
  resolveSpend(h, true);
  ok(payerExposureUsd(A) === 0, "a SETTLED spend clears the exposure at once");
  ok(maySpend(A, 0.5, { maxUnsettledUsd: 0.75 }).ok, "and the payer may immediately spend again - this is a debt ceiling, not a reputation");
}

{
  // A wallet that pays reliably is never impeded, however many calls it makes.
  __reset();
  let everRefused = false;
  for (let i = 0; i < 25; i++) {
    if (!maySpend(A, 0.5).ok) everRefused = true;
    resolveSpend(noteSpend(A, 0.5), true);
  }
  ok(!everRefused && payerExposureUsd(A) === 0 && maySpend(A, 0.5).ok,
    "25 settled calls in a row are never refused and leave zero exposure - a good buyer never hits the ceiling");
}

// --- identity handling -------------------------------------------------------
{
  __reset();
  const h = noteSpend(A.toLowerCase(), 0.5);
  resolveSpend(h, false);
  ok(payerExposureUsd(A.toUpperCase().replace("0X", "0x")) === 0.5,
    "EVM addresses are case-insensitive, so a payer cannot reset their ledger by changing case");

  // base58 / Stellar / Algorand are case-SENSITIVE: folding them merges
  // distinct payers, the same rule src/payer.js enforces.
  const s1 = "GDNJXCKW7ZM7GEEVP674TWPU26YJNBQ2FI4ZIPRKTPTNUEJMDHFJWWRL";
  const h2 = noteSpend(s1, 0.4);
  resolveSpend(h2, false);
  ok(payerExposureUsd(s1.toLowerCase()) === 0,
    "a base58/Stellar address is NOT case-folded - folding would merge distinct payers");
}

{
  __reset();
  // An unattributable payer (free mode, a rail whose payer we cannot read) is
  // allowed: refusing would break every legitimate buyer on those rails, and a
  // single call is still bounded by the tier cap.
  const v = maySpend(null, 0.5);
  ok(v.ok === true && /not attributable/i.test(v.reason),
    "an unreadable payer is allowed and says why - the tier cap still bounds the call");
  ok(noteSpend(null, 0.5) === null, "…and nothing is recorded for a payer we cannot name");
}

// --- ceiling arithmetic ------------------------------------------------------
{
  __reset();
  ok(maySpend(A, 0.5, { maxUnsettledUsd: 0.5 }).ok, "exactly at the ceiling is allowed");
  const h = noteSpend(A, 0.5);
  resolveSpend(h, false);
  ok(maySpend(A, 0.01, { maxUnsettledUsd: 0.5 }).ok === false,
    "one cent past the ceiling is refused - the check is on the TOTAL, not the single call");
}

{
  // An unresolved row must not bar a payer forever (a process restart, a
  // response that never finished), but must not clear so fast a loop outruns it.
  __reset();
  const now = 1_000_000;
  noteSpend(A, 0.5, now);
  ok(payerExposureUsd(A, now + 60_000) === 0.5, "exposure stands a minute later");
  ok(payerExposureUsd(A, now + 11 * 60_000) === 0, "an unresolved spend ages out after the stale window");
}

{
  __reset();
  const h = noteSpend(A, 0.25);
  resolveSpend(h, false);
  const snap = exposureSnapshot();
  ok(snap.length === 1 && snap[0].unsettledUsd === 0.25 && snap[0].calls === 1,
    `the operator view reports who owes upstream spend (got ${JSON.stringify(snap)})`);
}

{
  // resolveSpend must never throw on junk - it runs inside a response
  // finish handler, where an exception would break the response.
  __reset();
  let threw = null;
  try { resolveSpend(null, true); resolveSpend({ payer: "nope", id: 9 }, true); resolveSpend(undefined, false); }
  catch (e) { threw = e; }
  ok(!threw, "resolving an unknown or missing handle is a no-op, never a throw");
}

// --- the coupling that would silently kill a tier ----------------------------
// If the ceiling is ever smaller than the largest execution tier's underlying
// cap, that tier is dead on arrival: a single legitimate call exceeds the
// ceiling and EVERY payer is refused, honest ones included. Nothing else would
// report this - the tier would simply never succeed - so it gets an assertion
// rather than the comment it started as.
{
  __reset();
  const { EXEC_TIERS } = await import("../src/tools/route-execute.js");
  const { __config } = await import("../src/external-spend-guard.js");
  const biggest = maxOf(EXEC_TIERS.map((t) => t.underlyingMaxUsd));
  ok(__config.DEFAULT_MAX_UNSETTLED_USD >= biggest,
    `the unsettled ceiling ($${__config.DEFAULT_MAX_UNSETTLED_USD}) covers the largest tier's underlying cap ($${biggest}) - otherwise that tier can never run`);
  ok(maySpend("0x1111111111111111111111111111111111111111", biggest).ok,
    "a single largest-tier call is allowed for a payer with no exposure");
}

// --- a seller must not be able to set our own debt ceiling -------------------
// Since 2026-08-29 a route's resolved price comes from the origin's OWN current
// declaration (the fix for a price-cut ratchet). That makes the declared price
// a single seller-controlled document, so it must not be the number booked
// against the ceiling: a seller declaring $0.0001 while quoting the tier cap on
// the live 402 would make each call count as a fiftieth of its real exposure,
// and the ceiling is exactly what stops a RUN of those. Book the worst case,
// correct down once the real quote is known.
{
  __reset();
  const PAYER = "0x4444444444444444444444444444444444444444";
  const CAP = 0.005;
  const h = noteSpend(PAYER, CAP);
  ok(payerExposureUsd(PAYER) === CAP,
    `the worst case a call could cost is booked up front ($${CAP}), not a declared price`);

  adjustSpend(h, 0.0001);
  ok(payerExposureUsd(PAYER) === 0.0001,
    "once the seller has actually quoted, the exposure is corrected DOWN to what was paid");

  adjustSpend(h, 99);
  ok(payerExposureUsd(PAYER) === 0.0001,
    "adjustSpend only ever lowers - nothing may book itself above the cap it was authorized under");

  adjustSpend(h, -5);
  adjustSpend(h, Number.NaN);
  ok(payerExposureUsd(PAYER) === 0.0001, "a negative or unreadable amount is ignored, never applied");

  adjustSpend(null, 0.001);
  adjustSpend({ payer: PAYER, id: 999999 }, 0.001);
  ok(payerExposureUsd(PAYER) === 0.0001, "a missing handle or unknown row is a no-op, never a throw");

  resolveSpend(h, true);
  ok(payerExposureUsd(PAYER) === 0, "a settled spend still clears normally after an adjustment");
}

// The ceiling has to bite on the WORST case, or a payer can run far more calls
// than it is meant to before being paused.
{
  __reset();
  const PAYER = "0x5555555555555555555555555555555555555555";
  const CAP = 0.005;
  let allowed = 0;
  for (let i = 0; i < 5000; i++) {
    if (!maySpend(PAYER, CAP).ok) break;
    noteSpend(PAYER, CAP);
    allowed++;
  }
  const { __config } = await import("../src/external-spend-guard.js");
  const expected = Math.floor(__config.DEFAULT_MAX_UNSETTLED_USD / CAP);
  ok(allowed === expected,
    `a payer whose calls never settle is paused after ${expected} worst-case calls (got ${allowed})`);
}

// --- the WIRING, not just the primitive ---------------------------------------
// The two mutations differ in how visible they are: making adjustSpend able to
// raise fails three assertions above, but quietly changing the caller back to
// booking the seller's declared price fails NOTHING - the primitive is still
// correct, it is just handed the wrong number. That is the shape of defect this
// repo keeps rediscovering, so the call site is read directly.
{
  const src = await readFile(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
  ok(/reserveSpend\(\s*spendPayer\s*,\s*cap\s*,\s*\{\s*chain\s*\}\s*\)/.test(src),
    "route-execute authorizes and books the tier cap (not the seller's declared price) in one step, naming the chain the spend leaves from");
  ok(/const spendHandle = allowed\.handle;/.test(src) && !/await maySpend\(/.test(src) && !/await noteSpend\(/.test(src),
    "route-execute books through that one step only (no separate check and book an await apart)");
  ok(/adjustSpend\(\s*spendHandle\s*,\s*underlyingUsd\s*\)/.test(src),
    "route-execute corrects the exposure down to the amount actually quoted");
  ok(src.indexOf("adjustSpend(spendHandle, underlyingUsd)") > src.indexOf("const underlyingUsd"),
    "the correction happens AFTER the real quote is known, never before");
  ok(/allowed\.code\s*===\s*"wallet_daily_ceiling"/.test(src) && /paused for everyone/.test(src),
    "route-execute tells the buyer a wallet_daily_ceiling refusal is a global pause, not their own limit");
}

// --- the per-CHAIN-WALLET daily ceiling ----------------------------------------
// The per-payer ceiling is keyed on the buyer, so rotating wallets or IPs walks
// around it and the only hard bound on a spending wallet was its balance. The
// daily ceiling is keyed on the CHAIN the money leaves from, counts settled and
// unsettled spend alike over a rolling 24 h, and refuses with its own code so a
// caller can say "global pause" rather than "your limit".
const guard = await import("../src/external-spend-guard.js");
const { walletDailySpentUsd, walletDailyStatus, walletDailyCeilingUsd, WALLET_CHAINS, __config } = guard;
const noEnv = () => { for (const k of Object.keys(process.env)) if (k.startsWith("SOR_WALLET_DAILY_MAX_USD")) delete process.env[k]; };

{
  __reset(); noEnv();
  const CEIL = { walletDailyMaxUsd: 1.0 };
  const P = "0x6666666666666666666666666666666666666666";
  ok(maySpend(P, 0.4, { chain: "base", ...CEIL }).ok, "under the ceiling: allowed");
  const h1 = noteSpend(P, 0.4, { chain: "base" });
  resolveSpend(h1, true); // SETTLED - and it still counts toward the day
  ok(walletDailySpentUsd("base") === 0.4 && payerExposureUsd(P) === 0,
    "a SETTLED spend clears the payer's exposure but still counts against the chain wallet's day");
  ok(maySpend(P, 0.6, { chain: "base", ...CEIL }).ok, "exactly AT the ceiling: allowed (the check is on the total, inclusive)");
  noteSpend(P, 0.6, { chain: "base" });
  const over = maySpend(P, 0.001, { chain: "base", ...CEIL });
  ok(over.ok === false && over.code === "wallet_daily_ceiling" && over.chain === "base",
    `one tenth of a cent OVER the ceiling is refused with the distinct code (got ${JSON.stringify(over)})`);
  ok(/every buyer/i.test(over.reason) && /24 h/.test(over.reason),
    `the refusal says it is a global pause on the chain (got: ${over.reason})`);
  ok(over.spentUsd === 1.0 && over.ceilingUsd === 1.0, "the refusal carries the figures");
  // A DIFFERENT payer is refused on the same chain - it is the wallet that is capped.
  ok(maySpend("0x7777777777777777777777777777777777777777", 0.001, { chain: "base", ...CEIL }).ok === false,
    "rotating to a fresh payer does not help: the ceiling is per chain wallet, not per buyer");
  ok(maySpend(null, 0.001, { chain: "base", ...CEIL }).ok === false,
    "an unattributable payer is refused too - the chain check runs before the payer check");
  // Another chain is untouched.
  ok(maySpend(P, 0.9, { chain: "solana", ...CEIL }).ok, "another chain's wallet has its own day");
  // A per-payer refusal carries its OWN code, so the two are distinguishable.
  const perPayer = maySpend(P, 5, { maxUnsettledUsd: 0.5, chain: "solana", walletDailyMaxUsd: 100 });
  ok(perPayer.ok === false && perPayer.code === "payer_unsettled_ceiling" && /has not settled/.test(perPayer.reason),
    "a per-payer refusal has its own code, never the wallet ceiling's");
}

{
  // An unattributable payer with a chain is RECORDED against the chain (the
  // attest gas spend has no payer of its own).
  __reset(); noEnv();
  const h = noteSpend(null, 0.005, { chain: "base" });
  ok(h && h.payer === null && h.chain === "base" && typeof h.id === "number",
    `a payer-less spend with a chain gets a chain-only handle (got ${JSON.stringify(h)})`);
  ok(walletDailySpentUsd("base") === 0.005, "and counts toward that wallet's day");
  ok(noteSpend(null, 0.5) === null, "with neither payer nor chain nothing is recorded (unchanged)");
  adjustSpend(h, 0.002);
  ok(walletDailySpentUsd("base") === 0.002, "adjustSpend lowers the chain row to the real quote");
  adjustSpend(h, 9);
  ok(walletDailySpentUsd("base") === 0.002, "and only ever lowers it");
  let threw = null;
  try { resolveSpend(h, true); resolveSpend(h, false); } catch (e) { threw = e; }
  ok(!threw && walletDailySpentUsd("base") === 0.002, "resolving a chain-only handle is a no-op on the chain ledger (a settled buy still spent the money)");
  // The legacy positional `now` still works.
  const h2 = noteSpend("0x8888888888888888888888888888888888888888", 0.1, 1_000_000);
  ok(h2 && payerExposureUsd("0x8888888888888888888888888888888888888888", 1_000_000 + 60_000) === 0.1, "noteSpend(payer, usd, now) keeps its legacy positional form");
}

{
  // Rolling window: spend ages out after 24 h, not at midnight.
  __reset(); noEnv();
  const t0 = 5_000_000_000;
  noteSpend(null, 10, { chain: "solana", now: t0 });
  noteSpend(null, 10, { chain: "solana", now: t0 + 12 * 3600_000 });
  ok(walletDailySpentUsd("solana", t0 + 23 * 3600_000) === 20, "both spends stand 23 h later");
  // Reads prune what has aged out under the clock they are given, so the
  // refusal-then-allow pair runs BEFORE the later reads below.
  ok(maySpend(null, 5, { chain: "solana", walletDailyMaxUsd: 20, now: t0 + 23 * 3600_000 }).ok === false
     && maySpend(null, 5, { chain: "solana", walletDailyMaxUsd: 20, now: t0 + 25 * 3600_000 }).ok === true,
    "a refusal at hour 23 ($20 + $5 over a $20 ceiling) becomes an allow at hour 25 ($10 + $5) as the window rolls");
  ok(walletDailySpentUsd("solana", t0 + 24 * 3600_000 + 1) === 10, "the first ages out at 24 h; the second still counts");
  ok(walletDailySpentUsd("solana", t0 + 36 * 3600_000 + 1) === 0, "and the second at its own 24 h");
}

{
  // Env: default, per-chain override, off/0, malformed.
  __reset(); noEnv();
  ok(walletDailyCeilingUsd("base") === __config.DEFAULT_WALLET_DAILY_MAX_USD, "no env: the default ceiling");
  process.env.SOR_WALLET_DAILY_MAX_USD = "3";
  ok(walletDailyCeilingUsd("base") === 3 && walletDailyCeilingUsd("tempo") === 3, "SOR_WALLET_DAILY_MAX_USD sets every chain");
  process.env.SOR_WALLET_DAILY_MAX_USD_SOLANA = "0.5";
  ok(walletDailyCeilingUsd("solana") === 0.5 && walletDailyCeilingUsd("base") === 3, "SOR_WALLET_DAILY_MAX_USD_<CHAIN> overrides one chain only");
  noteSpend(null, 0.5, { chain: "solana" });
  ok(maySpend(null, 0.001, { chain: "solana" }).ok === false && maySpend(null, 0.001, { chain: "base" }).ok === true,
    "the override is what the check reads (solana paused at $0.50, base still open at $3)");
  process.env.SOR_WALLET_DAILY_MAX_USD_SOLANA = "off";
  ok(walletDailyCeilingUsd("solana") === null && maySpend(null, 999, { chain: "solana", maxGlobalUnsettledUsd: null }).ok === true, "`off` disables the ceiling for that chain");
  process.env.SOR_WALLET_DAILY_MAX_USD_SOLANA = "0";
  ok(walletDailyCeilingUsd("solana") === null, "`0` disables it too");
  process.env.SOR_WALLET_DAILY_MAX_USD_SOLANA = "lots";
  ok(walletDailyCeilingUsd("solana") === 3, "a malformed per-chain value falls back to the global setting, never to disabled");
  delete process.env.SOR_WALLET_DAILY_MAX_USD_SOLANA;
  process.env.SOR_WALLET_DAILY_MAX_USD = "banana";
  ok(walletDailyCeilingUsd("base") === __config.DEFAULT_WALLET_DAILY_MAX_USD, "a malformed global value falls back to the DEFAULT, never to disabled");
  process.env.SOR_WALLET_DAILY_MAX_USD = "off";
  ok(walletDailyCeilingUsd("base") === null && maySpend(null, 1e6, { chain: "base", maxGlobalUnsettledUsd: null }).ok === true, "`off` globally disables every chain's ceiling");
  noEnv();
}

{
  // Status: counts only, every known chain present, paused flag honest.
  __reset(); noEnv();
  noteSpend("0x9999999999999999999999999999999999999999", 2, { chain: "tempo" });
  noteSpend(null, 1, { chain: "tempo" });
  const st = walletDailyStatus();
  ok(WALLET_CHAINS.every((c) => st.chains[c]), `every chain wallet has a row (${Object.keys(st.chains).join(", ")})`);
  ok(st.chains.tempo.spentUsd === 3 && st.chains.tempo.calls === 2 && st.chains.tempo.paused === false
     && st.chains.tempo.ceilingUsd === __config.DEFAULT_WALLET_DAILY_MAX_USD
     && st.chains.tempo.remainingUsd === __config.DEFAULT_WALLET_DAILY_MAX_USD - 3,
    `the tempo row carries spent/calls/ceiling/remaining (got ${JSON.stringify(st.chains.tempo)})`);
  ok(st.chains.base.spentUsd === 0 && st.chains.base.calls === 0, "an untouched chain reads zero");
  process.env.SOR_WALLET_DAILY_MAX_USD_TEMPO = "3";
  ok(walletDailyStatus().chains.tempo.paused === true, "paused reads true once spend reaches the ceiling");
  noEnv();
  ok(!/0x9999/.test(JSON.stringify(st)), "status never carries a payer");
}

{
  // The default ceiling must clear a single largest-tier call, or that tier is
  // dead on arrival for every buyer (the same coupling as the unsettled ceiling).
  const { EXEC_TIERS } = await import("../src/tools/route-execute.js");
  const biggest = maxOf(EXEC_TIERS.map((t) => t.underlyingMaxUsd));
  ok(__config.DEFAULT_WALLET_DAILY_MAX_USD >= biggest,
    `the default daily wallet ceiling ($${__config.DEFAULT_WALLET_DAILY_MAX_USD}) covers the largest tier's underlying cap ($${biggest})`);
}

// --- attest's gas spend books against the Base wallet too -------------------
// It does not go through route-execute, so the kit books itself: worst case
// before the send, corrected to the estimate after, chain "base", refused 503
// when the wallet has hit its day.
{
  const src = await readFile(new URL("../src/tools/attest-kit.js", import.meta.url), "utf8");
  ok(/reserve\(\s*null\s*,\s*MAX_GAS_USD\(\)\s*,\s*\{\s*chain:\s*"base"\s*\}\s*\)/.test(src), "attest checks and books the gas ceiling against the Base wallet in one step before signing");
  ok(/adjustSpend\(\s*handle\s*,\s*estimate\s*\)/.test(src), "attest corrects the booking down to the estimate");
  ok(src.indexOf("reserve(null, MAX_GAS_USD()") < src.indexOf("chain.attest(") && src.indexOf("adjustSpend(handle, estimate)") < src.indexOf("chain.attest("),
    "booked and corrected before the attestation is sent");
  ok(/Attestations are briefly paused[^\n]*,\s*503\)/.test(src), "a ceiling refusal there is a 503 (a >= 400 cancels the buyer's settlement)");
}

// --- check and book are one step ----------------------------------------------
// Two calls in flight against a ceiling with room for one: the second must see
// the first's booking. maySpend then noteSpend with an await between them let
// both pass (two $0.60 calls against $1 both booked).
{
  const g = await import("../src/external-spend-guard.js");
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  g.__reset();
  const two = await Promise.all([0, 1].map(async () => g.reserveSpend(null, 0.6, { chain: "tempo", walletDailyMaxUsd: 1 })));
  ok(two.filter((d) => d.ok).length === 1 && near(g.walletDailySpentUsd("tempo"), 0.6), `two concurrent reservations, room for one: one booked (${two.map((d) => d.ok).join(",")}, spent ${g.walletDailySpentUsd("tempo")})`);
  ok(two.find((d) => d.ok)?.handle?.chain === "tempo" && two.find((d) => !d.ok)?.code === "wallet_daily_ceiling", "the booked one carries its handle; the other names the ceiling");
  const split = await Promise.all([0, 1].map(async () => { const d = await g.maySpend(null, 0.6, { chain: "solana", walletDailyMaxUsd: 1 }); if (d.ok) await g.noteSpend(null, 0.6, { chain: "solana" }); return d.ok; }));
  ok(split.every(Boolean), "(control) a check and a booking an await apart both pass: the race reserveSpend closes");
  g.__reset();
}

// --- the global unsettled ceiling -------------------------------------------
// The per-payer ceiling is per key, so a fresh key per call gets a fresh
// ceiling. The global window bounds the unsettled total across all payers.
{
  const g = await import("../src/external-spend-guard.js");
  g.__reset(); noEnv(); delete process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD;
  const chainSum = g.WALLET_CHAINS.reduce((s2, c) => s2 + g.walletDailyCeilingUsd(c), 0);
  ok(g.globalUnsettledCeilingUsd() === chainSum && chainSum >= g.WALLET_CHAINS.length * g.__config.DEFAULT_WALLET_DAILY_MAX_USD,
    `the default global ceiling is the sum of the chain wallets' daily ceilings ($${g.globalUnsettledCeilingUsd()})`);
  process.env.SOR_WALLET_DAILY_MAX_USD_BASE = "40";
  ok(g.globalUnsettledCeilingUsd() === chainSum + 15, "raising a chain's ceiling raises the default with it");
  delete process.env.SOR_WALLET_DAILY_MAX_USD_BASE;
  ok((await g.globalUnsettledStatus()).status === "ok", "status word: ok when nothing is unsettled");
  process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD = "5";
  const handles = [];
  let refusedAt = -1, refusal = null;
  for (let i = 0; i < 10; i++) {
    const d = await g.reserveSpend(`ip:198.51.100.${i}`, 1.5);
    if (!d.ok) { refusedAt = i; refusal = d; break; }
    handles.push(d.handle);
  }
  ok(refusedAt === 3 && refusal?.code === "global_unsettled_ceiling", `distinct payers each under their own ceiling stop at the global one (refused at call ${refusedAt}, code ${refusal?.code})`);
  ok(/every buyer/.test(refusal?.reason || ""), "the refusal says it is a pause for every buyer");
  ok((await g.globalUnsettledStatus()).status === "refusing", "status word: refusing after a refusal");
  ok(Math.abs(g.globalExposureUsd() - 4.5) < 1e-9, `the global exposure is the sum across payers (${g.globalExposureUsd()})`);
  g.resolveSpend(handles[0], true);
  ok(Math.abs(g.globalExposureUsd() - 3.0) < 1e-9 && (await g.reserveSpend("ip:198.51.100.99", 1.5)).ok === true, "a settled spend frees global room");
  g.adjustSpend(handles[1], 0.1);
  ok(Math.abs(g.globalExposureUsd() - 3.1) < 1e-9, `lowering a spend lowers the global total (${g.globalExposureUsd()})`);
  ok((await g.reserveSpend("ip:198.51.100.98", 1.5)).ok === true && (await g.reserveSpend("ip:198.51.100.97", 1.5)).ok === false, "and the ceiling still binds after the corrections");
  process.env.EXTERNAL_SPEND_EXEMPT = "0xexempt";
  ok((await g.reserveSpend("0xexempt", 100)).ok === true, "an exempt payer is outside the global window");
  delete process.env.EXTERNAL_SPEND_EXEMPT;
  process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD = "off";
  ok(g.globalUnsettledCeilingUsd() === null && (await g.reserveSpend("ip:198.51.100.96", 5)).ok === true, "`off` disables the global ceiling");
  process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD = "banana";
  ok(g.globalUnsettledCeilingUsd() === chainSum, "a malformed value reads as the default, never as off");
  delete process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD;
  g.__reset();

  // Settled spend never accumulates: many calls, each settled, against a
  // small ceiling all pass and leave nothing behind; a spend lowered to zero
  // (nothing paid) leaves nothing; an unresolved row ages out with the window.
  process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD = "5";
  let allOk = true;
  for (let i = 0; i < 500; i++) {
    const d = await g.reserveSpend(`ip:203.0.113.${i % 250}`, 1.5);
    if (!d.ok) { allOk = false; break; }
    if (i % 2) g.resolveSpend(d.handle, true); else { g.adjustSpend(d.handle, 0); g.resolveSpend(d.handle, false); }
  }
  ok(allOk && g.globalExposureUsd() === 0, `500 settled or zeroed spends never accumulate (all passed ${allOk}, exposure ${g.globalExposureUsd()})`);
  ok((await g.globalUnsettledStatus()).status === "ok", "and the status word stays ok");
  const old = Date.now() - g.__config.STALE_MS - 1000;
  await g.reserveSpend("ip:203.0.113.1", 4, { now: old });
  ok(g.globalExposureUsd() === 0 && (await g.reserveSpend("ip:203.0.113.2", 4)).ok === true, "an unresolved spend ages out with the window");
  ok((await g.globalUnsettledStatus()).status === "near", "status word: near at three quarters of the ceiling");
  delete process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD;
  g.__reset();
}

// A withheld answer is never charged, so a settled run does not clear what was
// paid for it: the payer's ceiling stops a run of them.
{
  __reset();
  const W = "0xwithheld";
  const h = noteSpend(W, 0.5); h.withheld = true;
  resolveSpend(h, true);
  ok(payerExposureUsd(W) === 0.5, `withheld spend stays as exposure after a settled 200 (${payerExposureUsd(W)})`);
  let n = 0;
  for (; n < 50; n++) { if (!maySpend(W, 1).ok) break; const x = noteSpend(W, 1); x.withheld = true; resolveSpend(x, true); }
  ok(n > 0 && n < 50, `a run of withheld answers reaches the payer's ceiling (${n} of $1)`);
  __reset();
}

// What a buyer's own settled payment covered leaves the chain's daily ceiling;
// everything paid out stays under a second one. Off unless
// SOR_WALLET_DAILY_PAID_BACK=on: unset, every spend is decided as before.
{
  const g = await import("../src/external-spend-guard.js");
  __reset();
  const t = Date.now(), P = "0xpaidback", close = (x, y) => Math.abs(x - y) < 1e-9;
  const buy = (usd, at = t) => { const d = g.reserveSpend(null, usd, { chain: "base", now: at }); return d.ok ? d.handle : null; };
  let n = 0;
  delete process.env.SOR_WALLET_DAILY_PAID_BACK;
  ok(g.paidBackOn() === false && g.paidBackOn({ SOR_WALLET_DAILY_PAID_BACK: " ON " }) === true && ["1", "true", "yes", "off", ""].every((v) => g.paidBackOn({ SOR_WALLET_DAILY_PAID_BACK: v }) === false), "the paid-back rule is off unless SOR_WALLET_DAILY_PAID_BACK is on");
  for (; n < 40; n++) { const h = buy(2); if (!h) break; resolveSpend(h, true); g.spendPaidBack([h], 2.1, t); }
  ok(n === 12 && close(g.walletDailySpentUsd("base", t), 24), `off: a paid-back purchase stays counted and the day stops at the $25 ceiling (${n} of $2)`);
  {
    const st = g.walletDailyStatus(t).chains.base;
    ok(st.spentUsd === 24 && st.calls === 12 && st.paidOutCeilingUsd === null && st.paused === false, "off: the status reads every spend as counted and no second ceiling");
  }
  process.env.SOR_WALLET_DAILY_GROSS_USD = "4";
  __reset();
  for (n = 0; n < 40 && buy(2); n++);
  ok(n === 12, `off: a second ceiling set on its own refuses nothing (${n} of $2)`);
  delete process.env.SOR_WALLET_DAILY_GROSS_USD;
  __reset();
  process.env.SOR_WALLET_DAILY_PAID_BACK = "on";
  n = 0;
  for (; n < 40; n++) { const h = buy(2); if (!h) break; resolveSpend(h, true); g.spendPaidBack([h], 2.1, t); }
  ok(n === 40 && g.walletDailySpentUsd("base", t) === 0 && close(g.walletDailyPaidOutUsd("base", t), 80), `paid-back purchases do not use up the day (${n} of $2)`);
  ok(g.walletDailyStatus(t).chains.base.calls === 40, "and every one is still counted");
  for (n = 0; n < 40 && buy(2); n++);
  ok(n === 12, `purchases no payment covered stop at the $25 ceiling (${n} of $2)`);
  __reset();
  const h1 = buy(2), h2 = buy(2), h3 = buy(0.5);
  h3.withheld = true;
  g.spendPaidBack([h1, h2, h3], 3, t);
  ok(close(g.walletDailySpentUsd("base", t), 2.5), "a payment clears only what it covers, never a withheld answer");
  g.spendPaidBack([h1], 3, t);
  adjustSpend(h1, 0);
  ok(close(g.walletDailySpentUsd("base", t), 2.5) && close(g.walletDailyPaidOutUsd("base", t), 4.5), "a spend is cleared once");
  g.spendPaidBack([h2], NaN, t); g.spendPaidBack([h2], -1, t); g.spendPaidBack([null, {}], 5, t); g.spendPaidBack(undefined, 5, t);
  ok(close(g.walletDailySpentUsd("base", t), 2.5), "no amount, no clearing");
  delete process.env.SOR_WALLET_DAILY_PAID_BACK;
  ok(close(g.walletDailySpentUsd("base", t), 4.5) && g.walletDailyStatus(t).chains.base.spentUsd === 4.5, "switched off again, a spend cleared earlier counts again");
  process.env.SOR_WALLET_DAILY_PAID_BACK = "on";
  ok(close(g.walletDailySpentUsd("base", t), 2.5), "and leaves again when it is back on");
  ok(close(g.walletDailyPaidOutUsd("base", t + 24 * 3600_000 + 1), 0), "paid-back rows age out too");
  __reset();
  for (n = 0; n < 200; n++) { const h = buy(2); if (!h) break; resolveSpend(h, true); g.spendPaidBack([h], 2, t); }
  const over = maySpend(P, 2, { chain: "base", now: t });
  ok(n === 125 && over.code === "wallet_daily_ceiling" && /paid out the most/.test(over.reason), `everything paid out stops at ten times the ceiling (${n} of $2)`);
  process.env.SOR_WALLET_DAILY_GROSS_USD = "off";
  ok(maySpend(P, 2, { chain: "base", now: t }).ok === true, "and can be switched off");
  delete process.env.SOR_WALLET_DAILY_GROSS_USD;
  delete process.env.SOR_WALLET_DAILY_PAID_BACK;
  __reset();
}

// A charge owed back to its buyer is not a payment kept: its spends stay
// counted, and one cleared earlier counts again (spendOwedBack).
{
  const g = await import("../src/external-spend-guard.js");
  const t = Date.now(), close = (x, y) => Math.abs(x - y) < 1e-9;
  const buy = (usd, at = t) => g.reserveSpend(null, usd, { chain: "base", now: at }).handle;
  process.env.SOR_WALLET_DAILY_PAID_BACK = "on";
  __reset();
  const a = buy(2), b = buy(1.5, t + 5), c = buy(0.5, t + 9);
  for (const h of [a, b, c]) g.spendPaidBack([h], 5, t + 10);
  ok(g.walletDailySpentUsd("base", t + 10) === 0 && close(g.walletDailyPaidOutUsd("base", t + 10), 4), "control: three covered purchases leave the ceiling");
  ok(g.spendOwedBack([b]) === true && close(g.walletDailySpentUsd("base", t + 10), 1.5) && close(g.walletDailyPaidOutUsd("base", t + 10), 4), "a charge owed back puts its purchase under the ceiling again; what was paid out is unchanged");
  ok(g.walletDailyStatus(t + 10).chains.base.calls === 3, "and every purchase is still counted once");
  ok(g.spendOwedBack([b]) === false && close(g.walletDailySpentUsd("base", t + 10), 1.5), "owed back twice counts it once");
  g.spendPaidBack([b], 5, t + 11);
  ok(close(g.walletDailySpentUsd("base", t + 11), 1.5), "a purchase whose charge is owed back never leaves the ceiling again");
  adjustSpend(b, 1);
  ok(close(g.walletDailySpentUsd("base", t + 11), 1), "and is lowered like any counted purchase");
  g.spendOwedBack([a, c]);
  ok(close(g.walletDailySpentUsd("base", t + 11), 3.5) && close(g.walletDailyPaidOutUsd("base", t + 11), 3.5) && g.walletDailyStatus(t + 11).chains.base.calls === 3, "an hour's row emptied by owed charges is gone");
  __reset();
  {
    const x = buy(2), y = buy(1.5, t + 5), z = buy(0.5, t + 9), DAY = 24 * 3600_000;
    for (const h of [x, y, z]) g.spendPaidBack([h], 5, t + 10);
    g.spendOwedBack([y]);
    ok(close(g.walletDailySpentUsd("base", t + 5 + DAY - 1), 1.5) && g.walletDailySpentUsd("base", t + 5 + DAY) === 0, "it ages out at its own time, no earlier");
  }
  __reset();
  const d = buy(2);
  ok(g.spendOwedBack([d, null, {}, undefined]) === false && d.owedBack === true, "owed before it was cleared: nothing to put back, and it is marked");
  g.spendPaidBack([d], 5, t);
  ok(close(g.walletDailySpentUsd("base", t), 2), "so the outcome hook cannot clear it afterwards");
  delete process.env.SOR_WALLET_DAILY_PAID_BACK;
  __reset();
  const e = buy(2);
  ok(g.spendOwedBack([e]) === false && close(g.walletDailySpentUsd("base", t), 2), "switch off: an owed charge changes nothing");
  __reset();
}

// The rule for a call's outcome (src/spend-paid-back.js), run as the server
// wires it: the block is cut out of the settlement-outcome hook in
// src/server.js and run here against the real guard and the real settle
// evidence. Every case but the first control leaves the purchase counted.
{
  const g = await import("../src/external-spend-guard.js");
  const rule = await import("../src/spend-paid-back.js");
  const { paidAndSettled } = await import("../src/paid-quote-trust.js");
  const { mppSettledMethod, lightningPaymentOf } = await import("../src/mpp-settled-method.js");
  const { decodeSettleReceipt } = await import("../src/stats.js");
  const threw = []; // the block swallows an error and the purchase stays counted: a case that throws proves nothing
  const server = serverSource();
  const from = server.indexOf("// What an outside seller was paid for this call"), to = server.indexOf("// A router call's record for the operator's report", from);
  const block = server.slice(from, to);
  ok(from > 0 && to > from && block.length < 2500 && server.lastIndexOf("onSettleOutcome(req, res, (outcome) => {", from) > from - 2500, "the paid-back block sits in the settlement-outcome hook");
  // Every name the block may read; a name it reads that is not here throws
  // inside its own try, the purchase stays counted and the first control fails.
  const names = ["req", "res", "outcome", "FREE_MODE", "settleReceipt", "def", "callSpendsPaidBack", "callIsOurs", "isOwnWallet", "payerFromPaymentResponse", "loopbackCallCut",
    "mppSettledMethod", "lightningPaymentOf", "settledPriceUsd", "paidUsdOf", "decodeSettleReceipt", "paidAndSettled", "spendPaidBack"];
  const hook = new Function(...names, block);
  const receipt = Buffer.from(JSON.stringify({ success: true, network: "eip155:8453", transaction: "0xabc", payer: "0xbuyer" })).toString("base64");
  const OURS = "0xours";
  // One call: a $2 purchase on Base, the buyer's $2.50 payment settled by x402.
  // `kept`: what the call's run said it keeps of the payment (a decide-execute
  // run, noted as its handler notes it); `spends`: the purchases, in order.
  const { noteKeptCharge = () => {}, keptChargeUsdOf = () => undefined } = await import("../src/actual-charge.js");
  const run = ({ via = "finish", status = 200, free = false, cut = false, synthetic = false, payer = "0xbuyer", headers = {}, reqMore = {}, paid = 2.5, forgiven = false, allowance = false, noOutcome = false, kept: keptUsd, spends = [2] } = {}) => {
    g.__reset();
    const handles = spends.map((usd) => g.reserveSpend(null, usd, { chain: "base" }).handle), handle = handles[0];
    const all = { "payment-response": receipt, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
    const res = { statusCode: status, getHeader: (k) => all[String(k).toLowerCase()] };
    const req = { __externalSpends: handles, ...reqMore };
    if (keptUsd !== undefined) noteKeptCharge(req, keptUsd);
    const deps = {
      req, res, outcome: noOutcome ? undefined : { via, forgiven, allowance }, FREE_MODE: free, settleReceipt: all["payment-response"], def: { slug: "route-execute", price: "$2.50" },
      callSpendsPaidBack: (...a) => { try { return rule.callSpendsPaidBack(...a); } catch (e) { threw.push(e); throw e; } }, callIsOurs: () => synthetic, isOwnWallet: (p) => p === OURS, payerFromPaymentResponse: () => payer, loopbackCallCut: () => cut,
      mppSettledMethod, lightningPaymentOf, settledPriceUsd: () => paid, paidUsdOf: () => paid, decodeSettleReceipt, paidAndSettled, spendPaidBack: g.spendPaidBack,
    };
    hook(...names.map((n) => deps[n]));
    return { counted: g.walletDailySpentUsd("base"), paidOut: g.walletDailyPaidOutUsd("base"), req, handle };
  };
  process.env.SOR_WALLET_DAILY_PAID_BACK = "on";
  const kept = run();
  ok(kept.counted === 0 && kept.paidOut === 2, `control: a settled 200 written in full clears the purchase (counted ${kept.counted}, paid out ${kept.paidOut})`);
  const stays = (r, m) => ok(r.counted === 2 && r.paidOut === 2, `${m} (counted ${r.counted})`);
  stays(run({ via: "undelivered" }), "a buyer gone before the first byte, charged and owed back, leaves the purchase counted");
  stays(run({ via: "close" }), "an answer cut part way leaves it counted");
  stays(run({ noOutcome: true }), "no outcome, no clearing");
  stays(run({ forgiven: true }), "a forgiven hang-up leaves it counted");
  stays(run({ allowance: true }), "a first-call allowance leaves it counted");
  stays(run({ cut: true }), "a connector that stopped waiting for the answer leaves it counted");
  stays(run({ reqMore: { __a402HangupDebt: { tx: "0xabc" } } }), "a charge already booked as owed leaves it counted");
  stays(run({ synthetic: true }), "a call of our own (a signed probe) leaves it counted");
  stays(run({ payer: OURS }), "a payment from one of our own wallets leaves it counted");
  stays(run({ reqMore: { creditsSettled: true }, headers: { "payment-response": undefined } }), "a credits debit leaves it counted");
  stays(run({ reqMore: { creditsSettled: true, creditsStarter: true }, headers: { "payment-response": undefined } }), "a starter balance leaves it counted");
  stays(run({ reqMore: { stripeSettled: true }, headers: { "payment-response": undefined } }), "a card charged for the one call leaves it counted");
  stays(run({ headers: { "X-Pow-Accepted": "true" } }), "a proof-of-work call leaves it counted");
  stays(run({ headers: { "X-Trial-Accepted": "true" } }), "a trial call leaves it counted");
  stays(run({ headers: { "X-Replayed-Answer": "1" } }), "a replayed answer leaves it counted");
  stays(run({ status: 402 }), "a payment that did not settle leaves it counted");
  stays(run({ status: 500 }), "a failed run leaves it counted");
  stays(run({ free: true }), "FREE_MODE leaves it counted");
  stays(run({ paid: 1.99 }), "a payment smaller than the purchase leaves it counted");
  stays(run({ paid: NaN }), "no readable amount leaves it counted");
  stays(run({ headers: { "payment-response": Buffer.from(JSON.stringify({ success: false })).toString("base64") } }), "a settle receipt that reports a failure leaves it counted");
  {
    const r = run({ reqMore: { tempoSettled: true }, headers: { "payment-response": undefined } });
    ok(r.counted === 0 && r.paidOut === 2, "control: a settled Tempo payment clears it too");
  }
  ok(threw.length === 0, `each of these was decided by the rule, none by an error (${threw.map((e) => e?.message)})`);
  // A decide-execute run on an exact payment settles its whole budget and
  // books the unspent rest as owed back on the same 200, a debt the hang-up
  // recorder never sees. The run names what it keeps, and only that part
  // covers a purchase: budget on its way back to the buyer covers none.
  {
    const route = { headers: {} }; // the handler notes it on a route call's request
    const full = run({ paid: 5, kept: 2.5, reqMore: route });
    ok(full.counted === 0 && full.paidOut === 2, `control: a run that keeps $2.50 of a settled $5 clears its $2 purchase (counted ${full.counted})`);
    const short = run({ paid: 5, kept: 1.99, reqMore: route });
    ok(short.counted === 2 && short.paidOut === 2 && short.handle.paidBack === undefined, `a run that keeps $1.99 of a settled $5 and owes the rest back leaves its $2 purchase counted (counted ${short.counted})`);
    stays(run({ paid: 5, kept: 0.001, reqMore: route }), "a run its credit covered keeps the settlement floor alone: the purchase stays counted");
    stays(run({ paid: 5, kept: 0, reqMore: route }), "a run that keeps nothing covers nothing");
    const two = run({ paid: 5, kept: 1.5, spends: [1, 1.2], reqMore: route });
    const near = (x, y) => Math.abs(x - y) < 1e-9;
    ok(near(two.counted, 1.2) && near(two.paidOut, 2.2), `the kept part clears the purchases it covers in full and no more: $1.50 kept clears the $1 purchase, the $1.20 one stays (counted ${two.counted})`);
    stays(run({ paid: 1.5, kept: 9, reqMore: route }), "a kept figure above what settled covers no more than what settled");
    const unnamed = run({ paid: 5, reqMore: route });
    ok(unnamed.counted === 0 && keptChargeUsdOf(unnamed.req) === null, "control: a call whose run names nothing keeps all that settled, as before");
    // Only the paid route call's own run names it: a request without headers
    // (a step of another answer is handed none) takes no note.
    const step = { __externalSpends: [] }; noteKeptCharge(step, 1); noteKeptCharge(null, 1);
    const bad = { headers: {} }; noteKeptCharge(bad, NaN); noteKeptCharge(bad, -1); noteKeptCharge(bad, "x");
    ok(keptChargeUsdOf(step) === null && keptChargeUsdOf(bad) === null && keptChargeUsdOf(null) === null && keptChargeUsdOf({ __keptChargeUsd: "5" }) === null, "a request that is no route call, and a figure that is no amount, names nothing");
    const named = { headers: {} }; noteKeptCharge(named, 0.0089);
    ok(keptChargeUsdOf(named) === 0.0089 && !Object.keys(named).includes("__keptChargeUsd") && !JSON.stringify(named).includes("0.0089"), "the note rides the request out of sight: no copy of the request carries it");
  }
  // The connector stopped waiting AFTER the answer was written: the charge is
  // booked as owed then, and the purchase cleared a moment ago counts again.
  {
    const r = run();
    ok(r.counted === 0 && rule.owedBackSpends(r.req) === true && g.walletDailySpentUsd("base") === 2 && g.walletDailyPaidOutUsd("base") === 2, "a charge booked as owed after the answer puts the cleared purchase back");
    ok(rule.owedBackSpends({}) === false && rule.owedBackSpends({ __externalSpends: [] }) === false && rule.owedBackSpends(null) === false, "a call that bought nothing has nothing to put back");
  }
  {
    const at = server.indexOf("req.__a402HangupDebt = row;"), fn = server.lastIndexOf("function recordHangupDebt(", at), next = server.indexOf("owedBackSpends(req)", at);
    ok(at > 0 && fn > 0 && at - fn < 12_000 && next > at && next - at < 800 && server.indexOf("recordRefundOwed(", at) > next && server.split("req.__a402HangupDebt = row;").length === 2, "the hang-up debt recorder puts the purchase back where it books the charge as owed");
  }
  delete process.env.SOR_WALLET_DAILY_PAID_BACK;
  const off = run();
  ok(off.counted === 2 && off.handle.paidBack === undefined, "switch off: the block clears nothing");
  g.__reset();
}

// route-execute keys a non-EVM x402 buyer on the signer of its payload and
// words the global refusal as a pause for everyone.
{
  const src = await readFile(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
  ok(/nonEvmPayerFromRequest\(req\)/.test(src) && src.indexOf("nonEvmPayerFromRequest(req)") < src.indexOf("`ip:${limiterKey(String(req.ip))}`"), "route-execute keys a non-EVM payer on its signer before the IP fallback");
  ok(/global_unsettled_ceiling/.test(src), "route-execute words the global refusal as a pause for everyone");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
