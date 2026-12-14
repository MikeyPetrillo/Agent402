// Runtime switches read through a flag provider, with an environment fallback.
//
// A switch declared here is read in this order:
//   1. the flag provider, when one is registered and answers a boolean for the
//      name (a provider that throws, or answers anything else, is skipped);
//   2. the environment variable of the same name (on/off, true/false, 1/0,
//      yes/no, read without regard to case; any other text is skipped);
//   3. the declared default.
// So with no provider and no variable a switch reads its default, and a
// provider that is down changes nothing: the read falls through to the
// variable, then the default. The read is synchronous and at call time.
//
// ONLY BOOLEANS, ONLY DECLARED NAMES. A name that is not in RUNTIME_FLAGS
// throws at the read site, and there is no number read: a price, a cap or a
// spend limit is never read through here.
//
// A provider is an object with a synchronous `getBoolean(name)`. This module
// registers none itself: src/feature-flags-railway.js registers Railway's
// feature flags at boot when FEATURE_FLAGS_RAILWAY_TOKEN is set, and with it
// unset no provider exists and every read is the variable, then the default.

/** Every runtime switch, with its default and a purpose line. */
export const RUNTIME_FLAGS = Object.freeze({
  // Price webhook deliveries (src/price-webhooks.js): off stops every outbound
  // delivery; registrations, listings and removals keep working.
  PRICE_WEBHOOK_DELIVERIES: Object.freeze({ default: true, purpose: "outbound price webhook and coin price alert deliveries" }),
  // Research reports (src/tools/research-deep-kit.js): on, the tiers that
  // plan many sub-questions rank each search's sources against its own
  // sub-question and take turns across them, so no sub-question is left
  // without sources; off, every source is ranked against the question. On by
  // default since the research-max A/B (2026-12-13): no sub-question was left
  // with one source or none, at the same spend.
  RESEARCH_SUBQUESTION_RERANK: Object.freeze({ default: true, purpose: "per-sub-question source ranking in the research reports that plan many sub-questions" }),
  // Starter balance (src/credits-starter.js): on, a first sign-in by email at
  // the credits connector may come with a one-time balance of promotional
  // credit (only while credits are on sale and the connector sign-in is on);
  // off, no new one is given and starter balances already given keep spending.
  CREDITS_STARTER_BALANCE: Object.freeze({ default: true, purpose: "a one-time starter balance of promotional credit at a first connector sign-in" }),
});

let provider = null;
const counts = { provider: 0, env: 0, default: 0, providerErrors: 0 };

/** Register (or clear, with null) the flag provider. */
export function setFlagProvider(p) {
  provider = p && typeof p.getBoolean === "function" ? p : null;
  return provider !== null;
}

/** "on"/"off" text as a boolean, or null when it is neither. */
export function parseSwitch(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(s)) return true;
  if (["off", "false", "0", "no"].includes(s)) return false;
  return null;
}

/** { value, source } for a declared switch; source is provider, env or default. */
export function evaluateFlag(name, { env = process.env } = {}) {
  const decl = Object.hasOwn(RUNTIME_FLAGS, name) ? RUNTIME_FLAGS[name] : null;
  if (!decl) throw new Error(`feature-flags: "${name}" is not a declared runtime switch`);
  if (provider) {
    try {
      const v = provider.getBoolean(name);
      if (typeof v === "boolean") { counts.provider++; return { value: v, source: "provider" }; }
    } catch { counts.providerErrors++; }
  }
  const fromEnv = parseSwitch(env?.[name]);
  if (fromEnv !== null) { counts.env++; return { value: fromEnv, source: "env" }; }
  counts.default++;
  return { value: decl.default, source: "default" };
}

/** Is the declared switch on? */
export function flagEnabled(name, opts) { return evaluateFlag(name, opts).value; }

/** Where reads were answered from, per process (counts only). */
export function flagReadCounts() { return { ...counts, providerRegistered: provider !== null }; }
