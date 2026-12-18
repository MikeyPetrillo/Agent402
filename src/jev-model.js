// The one place the TypeSafe Jev version is set. Every caller reads it from
// here: the paid judgment routes (src/tools/judge-kit.js), the router's and the
// paywall probe's judge (src/tool-judge.js), the wish board (src/wish-classify.js),
// the discovery rerank (src/discovery-rerank.js), Decide (services/decide/jev.js)
// and the paid canary. "jev-latest" upstream moves when TypeSafe promotes a
// release, so we ask for a version by its id.
//
// jev-1.16.0 since 2026-12-17: compared with jev-1.14.0 on this repository's
// labeled sets (tool choice, refusals, step fit, wish intent, people data,
// customer-shaped judgments, long context). The thresholds that moved with it
// carry their own measurement where they are set: ROUTE_JUDGE_REFUSE_CONFIDENCE
// and ROUTER_PEOPLE_JUDGE_PROBABILITY (src/tool-judge.js) and
// TYPESAFE_MIN_PROBABILITY (src/wish-classify.js). TypeSafe states 24 months of
// support for it from 2026-12-16 and 12 months' notice before it is retired.
// Compare again, and re-measure those three, before moving the pin.
export const JEV_PINNED = (process.env.JEV_MODEL || "jev-1.16.0").trim();

// The versions a buyer may name on the judgment routes besides "jev-latest":
// the pinned one, and earlier ones TypeSafe still serves. Remove an earlier
// one when TypeSafe stops serving it.
export const JEV_NAMED = Object.freeze([...new Set([JEV_PINNED, "jev-1.16.0", "jev-1.14.0"])]);

/** The version our own callers ask for: TYPESAFE_MODEL when set, else the pin. */
export const internalJevModel = () => (process.env.TYPESAFE_MODEL || JEV_PINNED).trim();
