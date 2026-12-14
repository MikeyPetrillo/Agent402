// What the paid canary does with a payment option missing from a live 402.
//
// A 402 carries at most 16 accepts (src/accepts-cap.js). A route whose list is
// longer gives up the accepts named in CAP_DROP_FIRST first (the owner's
// order), then its tail. The server says what it cut in two public reads:
// /api/gateway-status `capDropped.status` (none / by-order / tail-cut / off)
// and /.well-known/x402 `payment.x402.capDropped` (each option cut, and
// whether by the order or past it). A leg whose option is missing reads them:
//   - cut by the order (CAP_DROP_FIRST): SKIP (cap-dropped by owner order),
//     never a failure and never a page;
//   - cut past the order and named in ACCEPTED_TAIL_CUTS: CAP-DROPPED, a
//     status line, never a failure;
//   - cut past the order and not accepted: a failure;
//   - not reported cut at all (or the reads fail): the leg's own verdict, as
//     before (an EVM rail missing for any other reason still fails).
import { CAP_DROP_FIRST, ACCEPTED_TAIL_CUTS, acceptKey } from "../../src/accepts-cap.js";
import { RAILS, GATED_RAILS, railKey } from "../../src/rails.js";

export const CASHCAT_OPTION = "cashcat@eip155:4663";
// The x402 lnbtc mainnet accept (src/x402-lnbtc.js LNBTC_MAINNET; held equal
// by scripts/test-canary-cap-drop.js, not imported, so the canary loads no
// Lightning module).
export const LNBTC_OPTION = "exact@lnbtc:000000000019d6689c085ae165831e93";
const BY_ORDER = new Set(CAP_DROP_FIRST.map((d) => `${d.scheme}@${d.network}`));
const WORDS_THAT_CUT = new Set(["by-order", "tail-cut"]);

/** The two public reads, or { word: null, options: [] } when either fails. */
export async function readCapDrop(target, fetchImpl = fetch) {
  const get = async (path) => {
    const r = await fetchImpl(`${target}${path}`, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
    if (r.status !== 200) throw new Error(`${path} answered HTTP ${r.status}`);
    return r.json();
  };
  try {
    const [status, manifest] = await Promise.all([get("/api/gateway-status"), get("/.well-known/x402")]);
    const word = typeof status?.capDropped?.status === "string" ? status.capDropped.status : null;
    const block = manifest?.payment?.x402?.capDropped;
    const options = Array.isArray(block?.options) ? block.options.filter((o) => o && typeof o.option === "string") : [];
    return { word, options };
  } catch (e) {
    return { word: null, options: [], error: String(e?.message || e).slice(0, 160) };
  }
}

/** How the server says it cut one option: "by-order", "accepted-tail",
 *  "tail", or null when it does not say it cut it. */
export function capDropVerdict(info, option, { byOrder = BY_ORDER, accepted = ACCEPTED_TAIL_CUTS } = {}) {
  if (!info || !WORDS_THAT_CUT.has(info.word)) return null;
  const row = (info.options || []).find((o) => o.option === option);
  if (!row) return null;
  if (row.cut === "by-order" && byOrder.has(option)) return "by-order";
  if (row.cut === "tail") return accepted.includes(option) ? "accepted-tail" : "tail";
  return null;
}

/** The leg outcome for an option missing from the live 402: { kind, detail }
 *  with kind "skip" (cut by the owner's order), "cap-dropped" (an accepted
 *  tail cut), "fail" (a tail cut nobody accepted), or null (not reported cut:
 *  the leg's own verdict stands). */
export function missingOptionOutcome(info, option, lists = undefined) {
  const v = capDropVerdict(info, option, lists);
  if (v === "by-order") return { kind: "skip", detail: `cap-dropped by owner order: the server lists ${option} as left out of full 402s first` };
  if (v === "accepted-tail") return { kind: "cap-dropped", detail: `left out of full 402s by the 16-accept cap (an accepted tail cut, ACCEPTED_TAIL_CUTS)` };
  if (v === "tail") return { kind: "fail", detail: `left out of full 402s by the 16-accept cap past its drop order, and not an accepted tail cut` };
  return null;
}

// ---------------------------------------------------------------------------
// No silent absence: the offered accepts against the live 402 and the legs.
//
// /api/pricing `payment.acceptKinds` says which accept kinds each network's
// 402 carries (read from the same rails the 402 builder reads). On the
// canary's probe route every such option must be in the live 402 unless the
// cap report names it cut, and every option the live 402 carries must have a
// canary leg that ran this run, apart from the kinds OPTIONS_WITHOUT_LEG
// names with the reason.

export const BATCH_OPTION = "batch-settlement@eip155:8453";
export const BATCH_LEG_KEY = "base-batch";
// Accept kinds no canary leg pays yet, each with why. A kind here is listed
// in the audit's output every run, never silently.
export const OPTIONS_WITHOUT_LEG = Object.freeze({
  gateway: "Circle Gateway batched accepts are paid from a Gateway deposit the burner does not hold; settled off chain and read from the sales ledger",
  upto: "the upto scheme is proven by the metered-upto leg on its own route, not on the probe route",
});
const RAIL_BY_NAME = () => new Map([...RAILS, ...GATED_RAILS].map((r) => [railKey(r), r]));
const RAIL_BY_CAIP2 = () => new Map([...RAILS, ...GATED_RAILS].map((r) => [r.caip2, r]));

/** The option keys /api/pricing says the probe route's 402 carries: exact
 *  on every network, the batch-settlement and Gateway kinds where listed
 *  (upto is offered on quoted routes only, so it is not expected here). */
export function expectedOptions(acceptKinds) {
  const byName = RAIL_BY_NAME();
  const out = new Set();
  for (const [name, kinds] of Object.entries(acceptKinds || {})) {
    const caip2 = byName.get(name)?.caip2 || (String(name).includes(":") ? name : null);
    if (!caip2 || !Array.isArray(kinds)) continue;
    if (kinds.includes("exact")) out.add(`exact@${caip2}`);
    if (kinds.includes("batch-settlement")) out.add(`batch-settlement@${caip2}`);
    if (kinds.includes("exact:GatewayWalletBatched")) out.add(`gateway@${caip2}`);
  }
  return out;
}

/** The option keys a live 402's accepts carry (src/accepts-cap.js acceptKey). */
export function liveOptions(accepts, isCashcat = () => false) {
  return new Set((accepts || []).map((a) => acceptKey(a, { isCashcat })));
}

/** The canary leg that pays an option, or null when none does. */
export function legFor(option) {
  const at = String(option).indexOf("@");
  const scheme = option.slice(0, at), network = option.slice(at + 1);
  if (option === CASHCAT_OPTION) return "robinhood-cashcat";
  if (option === LNBTC_OPTION) return "lightning-lnbtc";
  if (option === BATCH_OPTION) return BATCH_LEG_KEY;
  if (scheme !== "exact") return null;
  const rail = RAIL_BY_CAIP2().get(network);
  return rail ? railKey(rail) : null;
}

/**
 * The audit: { missing, noLeg, notRun, excused, skipped }. `missing`: expected options
 * absent from the live 402 that the cap report does not name cut by the order
 * or as an accepted tail cut. `noLeg`:
 * live options no leg pays and OPTIONS_WITHOUT_LEG does not excuse.
 * `notRun`: live options whose leg recorded nothing this run. `excused`:
 * live options OPTIONS_WITHOUT_LEG names. `skipped`: live options whose leg
 * did not run because the run's rail plan skips it by design
 * (scripts/lib/canary-rail-plan.js `skippedByDesign`: leg key -> reason),
 * each as { option, leg, reason }. Pure.
 */
export function auditOfferedOptions({ expected, live, capInfo, legsRan, skippedByDesign = {}, lists = undefined }) {
  const ran = new Set(legsRan || []);
  const skippedLegs = skippedByDesign && typeof skippedByDesign === "object" ? skippedByDesign : {};
  // A cut the order or ACCEPTED_TAIL_CUTS names is the server's stated
  // choice; any other absence (a tail cut nobody accepted included) is missing.
  const stated = new Set(["by-order", "accepted-tail"]);
  const missing = [...expected].filter((o) => !live.has(o) && !stated.has(capDropVerdict(capInfo, o, lists)));
  const noLeg = [], notRun = [], excused = [], skipped = [];
  for (const o of live) {
    const leg = legFor(o);
    if (leg) {
      if (ran.has(leg)) continue;
      const reason = Object.prototype.hasOwnProperty.call(skippedLegs, leg) ? skippedLegs[leg] : null;
      if (typeof reason === "string" && reason) skipped.push({ option: o, leg, reason }); else notRun.push(o);
      continue;
    }
    const kind = o.slice(0, o.indexOf("@"));
    if (OPTIONS_WITHOUT_LEG[kind]) excused.push(o); else noLeg.push(o);
  }
  return { missing, noLeg, notRun, excused, skipped };
}
