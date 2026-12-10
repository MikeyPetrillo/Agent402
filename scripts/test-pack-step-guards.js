#!/usr/bin/env node
// A skill pack is never less guarded than any step it runs.
//
// A pack runs its steps' handlers in process, under the pack's own route and
// its own payment, so every guard a step's route carries must be carried by
// the pack's route, or buying the step through the pack walks around it. The
// rule lives in src/pack-step-guards.js and is derived from the steps; this
// suite walks EVERY pack against EVERY step and asks the server's own readers:
//   - long-running (isLongRunningSlug): EVM exact only, no Tempo, no lightning;
//   - the composite spend guard (isExpensiveCompositeSlug): per-buyer bound,
//     drain refusal, abort scope;
//   - a lasting effect (hasLastingEffect): no hang-up forgiveness, no replay;
//   - spends before settlement (spendsBeforeSettlement);
//   - the AVM validity floor (requiredSecondsFor) and the EVM one
//     (requiredEvmSecondsFor): at least the step's, a chain's steps summed;
//   - the free tier: a proof-of-work pack runs only proof-of-work steps;
//   - the 402's accepts (acceptsForItem): no scheme and network a step lacks.
// Then controls: the rule changes nothing for a pack whose steps carry none of
// these, and a slug that is not a pack inherits nothing.
//
//   node scripts/test-pack-step-guards.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readdir } from "node:fs/promises";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { PACK_STEPS, buildSkillTools } = await import("../src/tools/skill-runner.js");
const csg = await import("../src/composite-spend-guard.js");
const { isLongRunningSlug, spendsBeforeSettlement, EXPENSIVE_COMPOSITE_SLUGS } = csg;
const isExpensiveCompositeSlug = csg.isExpensiveCompositeSlug ?? ((s) => EXPENSIVE_COMPOSITE_SLUGS.has(s));
const { hasLastingEffect } = await import("../src/hangup-forgiveness.js");
const { requiredSecondsFor } = await import("../src/avm-validity.js");
const { requiredEvmSecondsFor } = await import("../src/evm-validity.js");
const { isComputePayable } = await import("../src/pow.js");
const { acceptsForItem, isIdentityBoundRoute } = await import("../src/payments.js");

// Every tool definition the kits export, as the catalog holds them.
const tools = new Map();
for (const file of (await readdir(new URL("../src/tools/", import.meta.url))).filter((f) => f.endsWith(".js") && !/-worker\.js$/.test(f)).sort()) {
  const mod = await import(new URL(`../src/tools/${file}`, import.meta.url));
  for (const v of Object.values(mod)) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && typeof t.slug === "string" && typeof t.route === "string" && !tools.has(t.slug)) tools.set(t.slug, t);
}
const catalog = Object.fromEntries([...tools.values()].map((t) => [t.route, t]));
// The flags server.js sets on every catalog definition before it is served.
const served = (def) => ({ ...def, ...(isLongRunningSlug(def.slug) ? { longRunning: true } : {}), ...(isIdentityBoundRoute(def) ? { identityBound: true } : {}) });
// The packs (buildSkillTools also registers room-types-batch, a tool of its own).
const packs = new Map(buildSkillTools({ getCatalog: () => catalog }).filter((d) => d.slug.startsWith("skill-")).map((d) => [d.slug, served(d)]));
ok(packs.size >= 60 && [...packs.keys()].every((s) => PACK_STEPS[s.slice(6)]), `every listed pack is built from its steps (${packs.size} listed, ${Object.keys(PACK_STEPS).length} with steps)`);

// Every rail family, upto included, so a narrower offer shows.
const ALGO = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const rails = {
  evmCaip2: ["eip155:8453", "eip155:137"], svmCaip2: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], stellarCaip2: ["stellar:pubnet"], avmCaip2: [ALGO],
  uptoCaip2: ["eip155:8453"], walletAddress: "0x" + "ab".repeat(20), solanaWallet: "So1ana1111111111111111111111111111111111111", stellarWallet: "G" + "A".repeat(55), algorandWallet: "A".repeat(58),
};
const offer = (def) => new Set(acceptsForItem(def, rails).map((a) => `${a.scheme}@${a.network}`));

const findings = [];
let stepsRead = 0, stepsWithoutDef = 0;
for (const [pack, cfg] of Object.entries(PACK_STEPS)) {
  const slug = `skill-${pack}`;
  const def = packs.get(slug);
  const steps = [...new Set(cfg.steps.map((s) => s.slug))];
  const packOffer = def ? offer(def) : new Set();
  for (const step of steps) {
    stepsRead++;
    const stepDef = tools.get(step) ? served(tools.get(step)) : null;
    if (!stepDef) stepsWithoutDef++;
    const less = [];
    if (isLongRunningSlug(step) && !isLongRunningSlug(slug)) less.push("long-running");
    if (isExpensiveCompositeSlug(step) && !isExpensiveCompositeSlug(slug)) less.push("composite spend guard");
    if (hasLastingEffect(step) && !hasLastingEffect(slug)) less.push("lasting effect");
    if (stepDef && spendsBeforeSettlement(stepDef) && !spendsBeforeSettlement(def)) less.push("spends before settlement");
    if (requiredSecondsFor(slug) < requiredSecondsFor(step)) less.push(`AVM window ${requiredSecondsFor(slug)} s < ${requiredSecondsFor(step)} s`);
    if (requiredEvmSecondsFor(slug) < requiredEvmSecondsFor(step)) less.push(`EVM window ${requiredEvmSecondsFor(slug)} s < ${requiredEvmSecondsFor(step)} s`);
    if (isComputePayable({ slug }) && !isComputePayable({ slug: step })) less.push("proof-of-work over a wallet-only step");
    if (stepDef) {
      const stepOffer = offer(stepDef);
      const wider = [...packOffer].filter((k) => !stepOffer.has(k));
      if (wider.length) less.push(`offered ${wider.join(", ")}`);
    }
    if (less.length) findings.push(`${pack} < ${step}: ${less.join("; ")}`);
  }
}
ok(stepsRead > 100 && stepsWithoutDef < stepsRead / 4, `the walk reads every step (${stepsRead}; ${stepsWithoutDef} bound in server.js, read by slug)`);
ok(findings.length === 0, `no pack is less guarded than a step it runs${findings.length ? `:\n    ${findings.join("\n    ")}` : ""}`);

// character-sheet, the pack this rule was written for: two picture tiers
// chained, each EVM exact only with a 240 s AVM floor.
{
  const d = packs.get("skill-character-sheet");
  const nets = [...offer(d)];
  ok(isLongRunningSlug("skill-character-sheet") && d.longRunning === true, "character-sheet is long-running, from its picture steps");
  ok(isExpensiveCompositeSlug("skill-character-sheet"), "...meets the composite spend guard");
  ok(nets.length > 0 && nets.every((k) => k.startsWith("exact@eip155:")), `...is offered x402 exact on EVM only (${nets.join(", ")})`);
  ok(requiredSecondsFor("skill-character-sheet") === requiredSecondsFor("v1-images-pro") + requiredSecondsFor("v1-images-edit-pro"), `...and a hand-built Algorand payment must cover both pictures one after another (${requiredSecondsFor("skill-character-sheet")} s)`);
}

// Controls: a pack whose steps carry none of these guards keeps every rail and
// the default window, and a slug that is not a pack inherits nothing.
{
  const plain = [...packs.values()].find((d) => {
    const steps = PACK_STEPS[d.slug.slice(6)].steps.map((s) => s.slug);
    return steps.every((s) => !isLongRunningSlug(s) && !isExpensiveCompositeSlug(s) && requiredSecondsFor(s) === requiredSecondsFor("no-such-slug"));
  });
  const nets = plain ? [...offer(plain)] : [];
  ok(!!plain && !isLongRunningSlug(plain.slug) && !isExpensiveCompositeSlug(plain.slug) && !plain.longRunning, `control: ${plain?.slug} (no guarded step) is neither long-running nor a guarded composite`);
  ok(nets.some((k) => k.includes("solana:")) && nets.some((k) => k.includes("algorand:")) && !nets.some((k) => k.startsWith("upto@")), `...and keeps every rail, with no upto on a fixed-price pack (src/payments.js offersUpto) (${nets.length} accepts)`);
  ok(requiredSecondsFor(plain?.slug) === requiredSecondsFor("no-such-slug"), "...and the default AVM window");
  ok(!isLongRunningSlug("skill-no-such-pack") && !isExpensiveCompositeSlug("skill-no-such-pack") && !hasLastingEffect("skill-no-such-pack"), "control: a pack slug never registered inherits nothing");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
