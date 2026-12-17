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

// The networks this server is configured to take, as it reports them itself
// (GET /api/rails: every network PAYMENT_NETWORKS lists and the code keeps,
// offered or not). A pinned leg reads it only when its network is absent
// from the live 402: a network the server does not configure was removed on
// purpose (an owner decision, PAYMENT_NETWORKS or a code retirement), so its
// leg and its funding read stand down with a SKIP line instead of paging. A
// network the server still configures and leaves out of the 402 is the
// dropped-rail shape and still fails, and so does every absence while the
// list cannot be read.

/** The configured CAIP-2 set from an /api/rails body, or null when the body
 *  is not a readable rail list. */
export function configuredNetworksFrom(body) {
  const rails = body && Array.isArray(body.rails) ? body.rails : null;
  if (!rails || !rails.length) return null;
  const out = new Set();
  for (const r of rails) if (r && typeof r.caip2 === "string" && r.caip2) out.add(r.caip2);
  return out.size ? out : null;
}

/** Read the configured set once per run; null on any failure. */
export async function readConfiguredNetworks(target, fetchFn = fetch) {
  try {
    const res = await fetchFn(`${target}/api/rails`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    return configuredNetworksFrom(await res.json());
  } catch { return null; }
}

/** A leg whose network is absent from the live 402: "not-configured" (the
 *  server no longer configures it: a SKIP) or "missing" (a failure). */
export function absentLegOutcome(configured, caip2) {
  if (!(configured instanceof Set)) return "missing";
  return configured.has(caip2) ? "missing" : "not-configured";
}

/** Whether a chain's funding is read this run: always while the list cannot
 *  be read, else only for a network the server configures. */
export function fundingDue(configured, caip2) {
  if (!(configured instanceof Set) || !caip2) return true;
  return configured.has(caip2);
}
