#!/usr/bin/env node
// The paid canary's reading of an option missing from a live 402
// (scripts/lib/canary-cap-drop.js, wired in scripts/paid-canary.js).
//
//   1. An EVM rail the server reports cut by the cap's own order (an option
//      in the drop order; CAP_DROP_FIRST names no plain accept, only the Base channel since
//      2026-12-14 and the Gateway batched accept on Arc, so an EVM rail's order is passed in) is a SKIP, never a failure; the same rail missing
//      with no such report still fails (the negative assertion, against that
//      live control).
//   2. CASHCAT and the x402 lnbtc entry, cut past the order: CAP-DROPPED
//      while the accepted list names them, a failure when it does not (and
//      with production's empty ACCEPTED_TAIL_CUTS, a failure).
//   3. The two public reads, against a stub on port 0, and a read that fails.
//   4. paid-canary.js calls it on each of the three paths before its own
//      verdict, and keeps the DROPPED OUT failure behind it.
//   5. The offered-options audit: an offered option absent from the live
//      402 and not named cut, a live option with no leg, and one whose leg
//      did not run are each named; a Gateway accept is listed as having no
//      leg; with everything present and run, nothing is named.
//   6. The rail plan (scripts/lib/canary-rail-plan.js): a leg the run skips
//      by design (Celo off the one-a-day run) is listed as skipped with its
//      reason, never as not run; with the switch on the same absence is
//      still not run (the control), and a rail that is not set up (Ink with
//      no switch) is never excused. paid-canary's legs and its audit read
//      the one plan.
//   7. Networks removed on purpose: a pinned leg whose network is absent
//      from the live 402 and not configured on the server (GET /api/rails)
//      is a SKIP, never a page, and its funding is not read; one the server
//      still configures is a failure (the control), and so is every absence
//      while /api/rails cannot be read. No leg or funding row names a
//      retired network (src/rails.js RETIRED_RAILS).
//
//   node scripts/test-canary-cap-drop.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { readCapDrop, capDropVerdict, missingOptionOutcome, CASHCAT_OPTION, LNBTC_OPTION, BATCH_OPTION, BATCH_LEG_KEY, expectedOptions, liveOptions, legFor, auditOfferedOptions, OPTIONS_WITHOUT_LEG } from "./lib/canary-cap-drop.js";
import { CAP_DROP_FIRST, ACCEPTED_TAIL_CUTS, capDropKey } from "../src/accepts-cap.js";
import { canaryRailPlan, CELO_SKIP_REASON, configuredNetworksFrom, readConfiguredNetworks, absentLegOutcome, fundingDue } from "./lib/canary-rail-plan.js";
import { RETIRED_RAILS } from "../src/rails.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// A drop order and an accepted list as a test names them (production's are empty).
const ORDERED = "exact@eip155:137";
const ORDER = { byOrder: new Set([ORDERED]), accepted: [CASHCAT_OPTION, LNBTC_OPTION] };
const ARC_GATEWAY_OPTION = "gateway@eip155:5042";
ok(JSON.stringify(CAP_DROP_FIRST.map(capDropKey)) === JSON.stringify([BATCH_OPTION, ARC_GATEWAY_OPTION]) && ACCEPTED_TAIL_CUTS.length === 0, "production: the drop order names the Base channel, then the Gateway batched accept on Arc, and no tail cut is accepted");
const info = (word, options) => ({ word, options });
ok(missingOptionOutcome(info("by-order", [{ option: BATCH_OPTION, network: "base", cut: "by-order" }]), BATCH_OPTION)?.kind === "skip", "the Base channel reported cut by production's own order is a SKIP");
ok(missingOptionOutcome(info("by-order", [{ option: ARC_GATEWAY_OPTION, network: "arc", cut: "by-order" }]), ARC_GATEWAY_OPTION)?.kind === "skip", "so is the Gateway batched accept on Arc");

// ---- 1. an EVM rail ---------------------------------------------------------
{
  const live = info("by-order", [{ option: ORDERED, network: "polygon", cut: "by-order" }]);
  ok(missingOptionOutcome(live, ORDERED, ORDER)?.kind === "skip", "control: a rail reported cut by the order is a SKIP");
  ok(/SKIP|owner order/.test(missingOptionOutcome(live, ORDERED, ORDER).detail), "and says it was cut by the owner's order");
  ok(missingOptionOutcome(info("tail-cut", live.options), ORDERED, ORDER)?.kind === "skip", "control: the same while other options are cut past the order");
  ok(missingOptionOutcome(live, ORDERED) === null, "the same report with production's empty order excuses nothing: the leg fails as before");
  ok(missingOptionOutcome(info("none", live.options), ORDERED, ORDER) === null, "missing while the word reads none: no excuse, the leg fails as before");
  ok(missingOptionOutcome(info("by-order", []), ORDERED, ORDER) === null, "missing and not listed as cut: the leg fails as before");
  ok(missingOptionOutcome(info(null, []), ORDERED, ORDER) === null, "missing and the reads failed: the leg fails as before");
  ok(missingOptionOutcome(live, "exact@eip155:42161", ORDER) === null, "Arbitrum missing: not reported cut, the leg fails as before");
  ok(missingOptionOutcome(info("by-order", [{ option: "exact@eip155:42161", cut: "by-order" }]), "exact@eip155:42161", ORDER) === null, "a server listing Arbitrum as cut by order, which the order does not name, excuses nothing");
  ok(missingOptionOutcome(info("tail-cut", [{ option: "exact@eip155:42161", cut: "tail" }]), "exact@eip155:42161", ORDER)?.kind === "fail", "Arbitrum cut past the order: a failure");
}

// ---- 2. CASHCAT and lnbtc ---------------------------------------------------
{
  const cut = info("tail-cut", [{ option: CASHCAT_OPTION, cut: "tail" }, { option: LNBTC_OPTION, cut: "tail" }]);
  for (const o of [CASHCAT_OPTION, LNBTC_OPTION]) {
    ok(capDropVerdict(cut, o, ORDER) === "accepted-tail", `${o}: cut past the order while accepted reads accepted-tail`);
    ok(missingOptionOutcome(cut, o, ORDER)?.kind === "cap-dropped", `${o}: CAP-DROPPED while accepted, not a failure`);
    ok(capDropVerdict(cut, o) === "tail" && missingOptionOutcome(cut, o)?.kind === "fail", `${o}: with production's empty accepted list, a failure`);
    ok(missingOptionOutcome(info("none", []), o, ORDER) === null, `${o}: not reported cut keeps the leg's own verdict`);
  }
  const lnSrc = readFileSync(new URL("../src/x402-lnbtc.js", import.meta.url), "utf8");
  ok(lnSrc.includes(`LNBTC_MAINNET = "${LNBTC_OPTION.replace(/^exact@/, "")}"`), "LNBTC_OPTION names src/x402-lnbtc.js's network");
}

// ---- 3. the public reads ----------------------------------------------------
{
  let mode = "ok";
  const srv = createServer((req, res) => {
    req.resume();
    if (mode === "down") { res.writeHead(503); res.end(); return; }
    const body = req.url === "/api/gateway-status" ? { capDropped: { status: "by-order" } }
      : req.url === "/.well-known/x402" ? { payment: { x402: { networks: ["base", "polygon"], capDropped: { networks: ["polygon"], options: [{ option: ORDERED, network: "polygon", cut: "by-order" }], note: "n" } } } } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body || {}));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${srv.address().port}`;
  const got = await readCapDrop(target);
  ok(got.word === "by-order" && got.options.length === 1 && missingOptionOutcome(got, ORDERED, ORDER)?.kind === "skip", "the two reads give the SKIP verdict for a rail cut by the order");
  mode = "down";
  const down = await readCapDrop(target);
  ok(down.word === null && missingOptionOutcome(down, ORDERED, ORDER) === null, "a read that fails excuses nothing");
  srv.close();
}

// ---- 4. the canary's paths --------------------------------------------------
{
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const at = src.indexOf("if (!accepts.length) {");
  const evm = src.slice(at, src.indexOf("const payload = await client.createPaymentPayload", at));
  ok(/missingOptionOutcome\(await capDropInfo\(\), `exact@\$\{leg\.caip2\}`\)/.test(evm) && /capCut\.kind !== "fail"/.test(evm) && evm.indexOf("capCut") < evm.indexOf("DROPPED OUT"), "the EVM legs read the cap report first and still fail DROPPED OUT otherwise");
  ok(/missingOptionOutcome\(await capDropInfo\(\), CASHCAT_OPTION\)/.test(src), "the CASHCAT leg reads it when its accept is not offered");
  ok(/missingOptionOutcome\(await capDropInfo\(\), LNBTC_OPTION\)/.test(src), "the lnbtc leg reads it when its result is missing or a skip");
  ok(/CAP-DROPPED/.test(src) && /SKIP \(cap-dropped by owner order\)/.test(src), "the status lines name CAP-DROPPED and SKIP (cap-dropped by owner order)");
}

// ---- 5. the offered-options audit -------------------------------------------
{
  const kinds = { base: ["exact", "upto", "exact:GatewayWalletBatched", "batch-settlement"], polygon: ["exact"], solana: ["exact"] };
  const expected = expectedOptions(kinds);
  ok(expected.has("exact@eip155:8453") && expected.has(BATCH_OPTION) && expected.has("gateway@eip155:8453") && expected.has("exact@eip155:137") && [...expected].some((o) => o.startsWith("exact@solana:")), "expected options: exact on every network, the channel and Gateway kinds where listed");
  ok(![...expected].some((o) => o.startsWith("upto@")), "upto is not expected on the probe route (quoted routes only)");
  ok(!expectedOptions({ sei: ["exact"], optimism: ["exact"], avalanche: ["exact"] }).size, "a retired network's name maps to no expected option");
  const accepts = [...expected].map((o) => { const [scheme, network] = [o.slice(0, o.indexOf("@")), o.slice(o.indexOf("@") + 1)]; return scheme === "gateway" ? { scheme: "exact", network, extra: { name: "GatewayWalletBatched", verifyingContract: "0x0000000000000000000000000000000000000001" } } : { scheme, network }; });
  const live = liveOptions(accepts);
  ok(live.size === expected.size && [...expected].every((o) => live.has(o)), "liveOptions keys a 402's accepts as the cap report does");
  ok(legFor(BATCH_OPTION) === BATCH_LEG_KEY && legFor("exact@eip155:8453") === "base" && legFor("exact@eip155:4663") === "robinhood" && legFor(CASHCAT_OPTION) === "robinhood-cashcat", "each option names the leg that pays it");
  ok(legFor("exact@eip155:1329") === null && legFor("exact@eip155:10") === null && legFor("exact@eip155:43114") === null, "a retired network has no leg");
  const ran = ["base", "polygon", "solana", BATCH_LEG_KEY];
  const clean = auditOfferedOptions({ expected, live, capInfo: info("none", []), legsRan: ran });
  ok(!clean.missing.length && !clean.noLeg.length && !clean.notRun.length, "control: everything offered is live and every leg ran: nothing named");
  ok(clean.excused.length === 1 && clean.excused[0] === "gateway@eip155:8453" && OPTIONS_WITHOUT_LEG.gateway, "the Gateway accept is listed as having no leg, with its reason");
  const noBatch = new Set([...live].filter((o) => o !== BATCH_OPTION));
  ok(auditOfferedOptions({ expected, live: noBatch, capInfo: info("none", []), legsRan: ran }).missing.join() === BATCH_OPTION, "the channel offered but absent from the live 402, not named cut: missing");
  ok(auditOfferedOptions({ expected, live: noBatch, capInfo: info("tail-cut", [{ option: BATCH_OPTION, cut: "tail" }]), legsRan: ran }).missing.join() === BATCH_OPTION, "absent and cut past the order, not accepted: still missing");
  ok(auditOfferedOptions({ expected, live: noBatch, capInfo: info("tail-cut", [{ option: BATCH_OPTION, cut: "tail" }]), legsRan: ran, lists: { byOrder: new Set(), accepted: [BATCH_OPTION] } }).missing.length === 0, "absent and an accepted tail cut: not missing");
  ok(auditOfferedOptions({ expected, live, capInfo: info("none", []), legsRan: ran.filter((k) => k !== BATCH_LEG_KEY) }).notRun.join() === BATCH_OPTION, "the channel in the live 402 with no verdict from its leg: not run");
  ok(auditOfferedOptions({ expected, live: new Set([...live, "foo@eip155:8453"]), capInfo: info("none", []), legsRan: ran }).noLeg.join() === "foo@eip155:8453", "an option no leg pays and no reason excuses: no leg");
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  ok(/auditOfferedOptions\(\{ expected: expectedOptions\(kinds\), live: liveOptions\(pr\?\.accepts\), capInfo: await capDropInfo\(\), legsRan, skippedByDesign: RAIL_PLAN\.skippedByDesign \}\)/.test(src), "paid-canary runs the audit on the live /api/hash 402 against /api/pricing's acceptKinds");
  for (const k of ["missing", "noLeg", "notRun"]) ok(new RegExp(`if \\(a\\.${k}\\.length\\) railFail\\("offered-options"`).test(src), `paid-canary fails the run on ${k}`);
  ok(/legsRan\.add\(key\);\n\}/.test(src), "every noteRail verdict counts as a leg that ran");
}

// ---- 6. the rail plan ------------------------------------------------------
{
  const CELO = "exact@eip155:42220", INK = "exact@eip155:57073";
  const expected = new Set(["exact@eip155:8453", CELO, INK]);
  const live = new Set(expected);
  const ran = ["base"];
  const off = canaryRailPlan({ CANARY_CELO: "false", CANARY_INK: "false" });
  ok(off.due("celo") === false && off.due("mpp-celo") === false && off.due("base") === true && off.due("polygon") === true, "plan: CANARY_CELO=false turns both Celo legs off and leaves every other leg due");
  ok(off.skippedByDesign.celo === CELO_SKIP_REASON && off.skippedByDesign["mpp-celo"] === CELO_SKIP_REASON, "plan: the Celo skip carries its reason");
  ok(!("ink" in off.skippedByDesign) && off.due("ink") === false, "plan: Ink with no switch is off but never a skip by design");
  const a = auditOfferedOptions({ expected, live, capInfo: info("none", []), legsRan: ran, skippedByDesign: off.skippedByDesign });
  ok(!a.notRun.includes(CELO) && a.skipped.length === 1 && a.skipped[0].option === CELO && a.skipped[0].leg === "celo" && a.skipped[0].reason === CELO_SKIP_REASON, "audit: Celo in the live 402 on a run that skips it by design is skipped with the reason, not not-run (run 49325821312's false failure)");
  ok(a.notRun.join() === INK, "audit: Ink offered with no switch is still not run (a rail with no leg is never excused)");
  const on = canaryRailPlan({});
  ok(on.due("celo") && on.due("mpp-celo") && !Object.keys(on.skippedByDesign).length, "control: unset switches (a hand run) run every by-design leg and skip nothing");
  const b = auditOfferedOptions({ expected, live, capInfo: info("none", []), legsRan: ran, skippedByDesign: on.skippedByDesign });
  ok(b.notRun.includes(CELO) && !b.skipped.length, "control: Celo due and silent is still not run");
  ok(auditOfferedOptions({ expected, live, capInfo: info("none", []), legsRan: [...ran, "celo"], skippedByDesign: off.skippedByDesign }).skipped.length === 0, "a leg that ran is never reported skipped");
  ok(auditOfferedOptions({ expected, live, capInfo: info("none", []), legsRan: ran, skippedByDesign: { celo: "" } }).notRun.includes(CELO), "a skip with no reason excuses nothing");
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  ok(/const RAIL_PLAN = canaryRailPlan\(process\.env\);/.test(src), "paid-canary builds the one plan from the workflow's switches");
  ok(/\]\.filter\(\(leg\) => RAIL_PLAN\.due\(leg\.key\)\)\) \{/.test(src) && /const CELO_DUE = RAIL_PLAN\.due\("mpp-celo"\);/.test(src), "the pinned legs and the MPP Celo leg run from the plan");
  ok(/skippedByDesign: RAIL_PLAN\.skippedByDesign \}\)/.test(src), "the audit reads the same plan's skips");
  ok(!/process\.env\.CANARY_(CELO|INK|BNB)/.test(src), "no leg reads a rail switch around the plan");
}

// 7. Networks removed on purpose (the server's own configured list).
{
  // The live /api/rails shape after the 2026-12-14 removals: OP Mainnet, Sei
  // and Avalanche are not configured; Celo is.
  const rails = { configured: 3, offered: 2, rails: [
    { network: "base", caip2: "eip155:8453", offered: true },
    { network: "celo", caip2: "eip155:42220", offered: false, reasonWord: "not-advertised" },
    { network: "polygon", caip2: "eip155:137", offered: true },
  ] };
  const configured = configuredNetworksFrom(rails);
  ok(configured instanceof Set && configured.size === 3 && configured.has("eip155:42220"), "the configured set is every network /api/rails lists, offered or not");
  for (const r of RETIRED_RAILS) ok(absentLegOutcome(configured, r.caip2) === "not-configured", `${r.caip2} (${r.name}), removed from the configuration, is a SKIP`);
  ok(absentLegOutcome(configured, "eip155:42220") === "missing", "control: a configured network absent from the 402 still fails (the dropped-rail shape)");
  ok(absentLegOutcome(null, "eip155:10") === "missing", "an unreadable /api/rails excuses nothing");
  ok(configuredNetworksFrom({ rails: [] }) === null && configuredNetworksFrom({}) === null && configuredNetworksFrom(null) === null && configuredNetworksFrom({ rails: [{ network: "x" }] }) === null, "an empty or malformed rail list reads as unreadable, never as an empty configuration");
  ok(fundingDue(configured, "eip155:137") && !fundingDue(configured, "eip155:10") && fundingDue(null, "eip155:10") && fundingDue(configured, undefined), "funding is read for configured networks, for every network while the list is unreadable, and for a row with no network");
  const answer = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
  ok((await readConfiguredNetworks("http://x", answer(200, rails)))?.size === 3, "readConfiguredNetworks reads the list");
  ok(await readConfiguredNetworks("http://x", answer(500, rails)) === null, "a non-200 /api/rails reads as unreadable");
  ok(await readConfiguredNetworks("http://x", async () => { throw new Error("down"); }) === null, "a failed read reads as unreadable");
  let asked = null;
  await readConfiguredNetworks("http://t", async (u) => { asked = u; return { ok: true, status: 200, json: async () => rails }; });
  ok(asked === "http://t/api/rails", `it asks the target's own /api/rails (${asked})`);

  const { CHAIN_FUNDING } = await import("./paid-canary.js");
  const retired = new Set(RETIRED_RAILS.map((r) => r.caip2));
  const retiredKeys = new Set(RETIRED_RAILS.map((r) => r.key || r.name.toLowerCase()));
  ok(CHAIN_FUNDING.every((c) => !retired.has(c.caip2) && !retiredKeys.has(c.key)), "no funding row names a retired network");
  ok(CHAIN_FUNDING.filter((c) => !c.key.startsWith("tempo-")).every((c) => typeof c.caip2 === "string" && c.caip2), "every x402 EVM funding row names its network, so the sweep can stand it down (the Tempo rows are MPP, never on /api/rails)");
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const legs = [...src.matchAll(/\{ key: "([a-z]+)", caip2: "(eip155:\d+)"/g)].map((m) => m[2]);
  ok(legs.length >= 6 && legs.every((c) => !retired.has(c)), `no pinned leg or funding row carries a retired network (${legs.length} read)`);
  const pinned = src.slice(src.indexOf("const capCut = missingOptionOutcome(await capDropInfo(), `exact@${leg.caip2}`);"));
  ok(/reportCapCut\(leg\.key[^\n]*\n[\s\S]{0,400}absentLegOutcome\(await configuredNetworks\(\), leg\.caip2\) === "not-configured"\) \{ reportNotConfigured\(leg\.key, leg\.caip2\); continue; \}\n\s*railFail\(leg\.key, `\$\{leg\.caip2\} NOT among/.test(pinned), "a pinned leg checks the cap, then the configuration, then fails");
  ok(/absentLegOutcome\(await configuredNetworks\(\), "eip155:4663"\) === "not-configured"\) \{\n\s*reportNotConfigured\("robinhood"/.test(src), "the Robinhood leg stands down the same way");
  ok(/CHAIN_FUNDING\.filter\(\(c\) => fundingDue\(configuredForFunding, c\.caip2\)\)/.test(src), "the funding sweep reads only configured networks");
  ok(!/optimism|eip155:10\b|eip155:1329|eip155:43114|avalanche/i.test(src), "the canary names no retired network");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
