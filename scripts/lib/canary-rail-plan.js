// The paid canary's rail plan: which legs this run pays and which it skips
// by design, read from the workflow's switches once. The legs themselves
// (scripts/paid-canary.js) and the offered-options audit
// (scripts/lib/canary-cap-drop.js auditOfferedOptions) both read this one
// plan, so a leg the run skips on purpose is never also graded as an option
// whose leg "recorded nothing".
//
// A skip by design is a leg the workflow turned off for a stated reason
// while its rail stays offered (Celo: bought on one canary a day). A leg off
// because its rail is not set up (Ink, BNB Chain without their switch) is not
// a skip by design: when such a rail is in the live 402 anyway, the audit
// still names it, since an offered rail with no leg is the defect it exists
// to catch.

export const CELO_SKIP_REASON = "Celo settlements draw prepaid facilitator credits, so the Celo legs run on one canary a day (CANARY_CELO)";

/**
 * The plan for one run: `due(key)` says whether the leg named `key` runs,
 * `skippedByDesign` maps each leg this run skips on purpose to its reason.
 * Unset switches (a local or hand run) mean every by-design leg runs.
 */
export function canaryRailPlan(env = process.env) {
  const celoDue = env.CANARY_CELO !== "false";
  const switches = {
    celo: celoDue,
    "mpp-celo": celoDue,
    ink: env.CANARY_INK === "true",
    bnb: env.CANARY_BNB === "true",
  };
  const skippedByDesign = {};
  if (!celoDue) {
    skippedByDesign.celo = CELO_SKIP_REASON;
    skippedByDesign["mpp-celo"] = CELO_SKIP_REASON;
  }
  return Object.freeze({
    due: (key) => (Object.prototype.hasOwnProperty.call(switches, key) ? switches[key] : true),
    skippedByDesign: Object.freeze(skippedByDesign),
  });
}
