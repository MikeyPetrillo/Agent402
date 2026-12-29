// A skill pack runs its steps' handlers in process, under the pack's own route
// and the pack's own payment. Every guard a step's route carries (long-running,
// the composite spend guard, a lasting effect, the AVM and EVM validity floors,
// the networks it can be paid on) is decided per ROUTE, by the route's slug or
// definition, so a step bought through a pack meets none of them unless the
// pack's route carries them too. This module is that rule: a pack's route is
// never less guarded than its strongest step, derived from the steps it runs,
// never typed per pack.
//
// No imports, so every guard module (src/composite-spend-guard.js,
// src/avm-validity.js, src/evm-validity.js, src/lasting-effect-slugs.js) can
// read it without a cycle. src/tools/skill-runner.js registers PACK_STEPS here
// when it loads, before any route is built or served.
// scripts/test-pack-step-guards.js walks every pack against every guard.

const PACKS = new Map(); // "skill-<pack>" -> { mode, slugs }

/** Register the step lists (PACK_STEPS: { <pack>: { mode, steps: [{ slug }] } }). */
export function registerPackSteps(packSteps) {
  for (const [pack, cfg] of Object.entries(packSteps || {})) {
    const slugs = [...new Set((cfg?.steps || []).map((s) => s?.slug).filter((s) => typeof s === "string" && s))];
    // A tool the pack runs only for some inputs: every step that names it
    // carries a `when`, or the pack lists it (`sometimes`) because it builds
    // its steps from the call (`stepsFor`) and can build none for that tool.
    const listed = new Set(Array.isArray(cfg?.sometimes) ? cfg.sometimes : []);
    const always = new Set((cfg?.steps || []).filter((s) => typeof s?.when !== "function" && !listed.has(s?.slug)).map((s) => s?.slug));
    PACKS.set(`skill-${pack}`, Object.freeze({ mode: cfg?.mode === "chain" ? "chain" : "parallel", slugs: Object.freeze(slugs), sometimes: Object.freeze(slugs.filter((s) => !always.has(s))) }));
  }
}

/** The pack catalog slugs registered ("skill-<pack>"). */
export function packRouteSlugs() {
  return [...PACKS.keys()];
}

/** { mode, slugs, sometimes } for a pack's catalog slug, else null. */
export function packStepsOf(slug) {
  return (typeof slug === "string" && PACKS.get(slug)) || null;
}

/** True when `slug` is a pack and any of its steps meets `pred`. */
export function packInherits(slug, pred) {
  const p = packStepsOf(slug);
  return !!p && p.slugs.some((s) => pred(s));
}

/** The run time a pack's route needs, from its steps' own (`secondsOf(step)`,
 *  0 or less for none): a chain runs its steps one after another, so their
 *  sum; any other pack runs them together, so the longest. 0 when no step
 *  declares one, or `slug` is not a pack. */
export function packRunSeconds(slug, secondsOf) {
  const p = packStepsOf(slug);
  if (!p) return 0;
  const each = p.slugs.map((s) => Number(secondsOf(s)) || 0).filter((n) => n > 0);
  if (!each.length) return 0;
  return p.mode === "chain" ? each.reduce((a, b) => a + b, 0) : each.reduce((a, b) => Math.max(a, b), -Infinity);
}

/** The definition fields a pack's route takes from its steps' definitions:
 *  a step that pays from one of our wallets or pays an outside seller makes
 *  the pack do so, and the networks it can be paid on are those every step
 *  that names its networks can serve (`onlyNetworks`, intersected). */
export function inheritedDefFields(stepDefs) {
  const defs = (stepDefs || []).filter(Boolean);
  const out = {};
  if (defs.some((d) => d.spendsOwnWallet === true)) out.spendsOwnWallet = true;
  if (defs.some((d) => d.paysThirdPartySeller === true)) out.paysThirdPartySeller = true;
  // A step that mints on this server's own key (src/own-origin-only.js) makes
  // the pack answer no page on another site either.
  if (defs.some((d) => d.ownOriginOnly === true)) out.ownOriginOnly = true;
  const named = defs.filter((d) => Array.isArray(d.onlyNetworks) && d.onlyNetworks.length);
  if (named.length) {
    let nets = new Set(named[0].onlyNetworks);
    for (const d of named.slice(1)) nets = new Set(d.onlyNetworks.filter((n) => nets.has(n)));
    // No network serves every step: the pack names none it could settle on.
    out.onlyNetworks = nets.size ? [...nets] : ["none"];
  }
  return out;
}
