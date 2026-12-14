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
import { CAP_DROP_FIRST, ACCEPTED_TAIL_CUTS } from "../../src/accepts-cap.js";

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
export function capDropVerdict(info, option) {
  if (!info || !WORDS_THAT_CUT.has(info.word)) return null;
  const row = (info.options || []).find((o) => o.option === option);
  if (!row) return null;
  if (row.cut === "by-order" && BY_ORDER.has(option)) return "by-order";
  if (row.cut === "tail") return ACCEPTED_TAIL_CUTS.includes(option) ? "accepted-tail" : "tail";
  return null;
}

/** The leg outcome for an option missing from the live 402: { kind, detail }
 *  with kind "skip" (cut by the owner's order), "cap-dropped" (an accepted
 *  tail cut), "fail" (a tail cut nobody accepted), or null (not reported cut:
 *  the leg's own verdict stands). */
export function missingOptionOutcome(info, option) {
  const v = capDropVerdict(info, option);
  if (v === "by-order") return { kind: "skip", detail: `cap-dropped by owner order: the server lists ${option} as left out of full 402s first` };
  if (v === "accepted-tail") return { kind: "cap-dropped", detail: `left out of full 402s by the 16-accept cap (an accepted tail cut, ACCEPTED_TAIL_CUTS)` };
  if (v === "tail") return { kind: "fail", detail: `left out of full 402s by the 16-accept cap past its drop order, and not an accepted tail cut` };
  return null;
}
