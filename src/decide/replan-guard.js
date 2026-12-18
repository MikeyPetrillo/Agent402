// Re-plans that cost us a planner run and were never paid.
//
// `replan: true` runs the planner (a model call) before the plan's steps, and
// a request that then ends in an error (4xx or 5xx) is never settled. A wallet
// that keeps sending re-plans whose runs end that way (params no step can
// take, a caller that hangs up) would buy planner runs for nothing. An end
// that is ours (a drain, our ledger) or a tool's or seller's own failure never
// counts. Each such re-plan is counted
// per payer; past the limit in the window, `replan` is refused before the
// planner until the window passes. A re-plan whose run is paid never counts,
// and a run of the saved plan (no `replan`) is never limited.
//
// The count is shared across containers through the same Redis counters the
// rate limits use. When the shared counter cannot be read, this process keeps
// its own count instead of refusing: a cost guard that failed closed would
// refuse paying buyers during a Redis blip.
import { sharedLimitEnabled, peek, spend, refund } from "../shared-limit.js";

export const REPLAN_UNCHARGED_WINDOW_S = 3600;
export function replanUnchargedLimit(env = process.env) {
  const n = Number(env.DECIDE_REPLAN_UNCHARGED_PER_HOUR);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}
const NAME = "decide-replan-uncharged";
const OPEN = "decide-replan-open";

// RESERVED BEFORE THE PLANNER. A count written when a run ends says nothing
// about the re-plans still running, so each takes a place first: reserve()
// answers { place, release }: place "ok", "unpaid" (the limit is spent by re-plans that were never
// paid: refused) or "busy" (it is spent only with the wallet's re-plans still
// running, which may all be paid for: the caller runs the saved plan instead,
// and nobody is turned away). release() gives back exactly the place taken, in
// the window it was taken in, once, and nothing when none was;
// note() records one that ended uncharged.

const noPlace = (place) => ({ place, async release() {} });

/** In-process counts, by payer and window bucket. */
export function createLocalReplanGuard({ limit = replanUnchargedLimit(), windowS = REPLAN_UNCHARGED_WINDOW_S, nowMs = () => Date.now() } = {}) {
  const counts = new Map();
  const keyOf = (who) => `${who}|${Math.floor(nowMs() / 1000 / windowS)}`;
  const open = new Map(); // who -> re-plans running now
  return {
    limit,
    async reserve(who) {
      const unpaid = counts.get(keyOf(who)) || 0, running = open.get(who) || 0;
      if (unpaid >= limit) return noPlace("unpaid");
      if (unpaid + running >= limit) return noPlace("busy");
      open.set(who, running + 1);
      let held = true;
      return { place: "ok", async release() { if (!held) return; held = false; const n = (open.get(who) || 0) - 1; if (n > 0) open.set(who, n); else open.delete(who); } };
    },
    async blocked(who) { return (counts.get(keyOf(who)) || 0) >= limit; },
    async note(who) {
      const k = keyOf(who);
      counts.set(k, (counts.get(k) || 0) + 1);
      if (counts.size > 10_000) for (const old of [...counts.keys()].slice(0, 5_000)) counts.delete(old);
    },
  };
}

/** Shared counts when Redis is configured and answering, else this process's. */
export function createReplanGuard({ limit = replanUnchargedLimit(), windowS = REPLAN_UNCHARGED_WINDOW_S } = {}) {
  const local = createLocalReplanGuard({ limit, windowS });
  return {
    limit,
    async blocked(who) {
      if (!sharedLimitEnabled()) return local.blocked(who);
      const r = await peek(NAME, who, limit, windowS);
      return r.degraded ? local.blocked(who) : r.limited;
    },
    async reserve(who) {
      const here = await local.reserve(who);
      if (here.place !== "ok" || !sharedLimitEnabled()) return here;
      // The place is taken first (atomic), then the uncharged count is read, so
      // two replicas never both see the last place free.
      const taken = await spend(OPEN, who, limit, windowS);
      if (taken.degraded) return here; // no shared place taken: none to give back
      const past = await peek(NAME, who, limit, windowS);
      const giveBack = async () => { if (!taken.limited) await refund(OPEN, who, windowS, { takenKey: taken.key }); };
      if (!taken.limited && (past.degraded || taken.count + past.count <= limit)) {
        let held = true;
        return { place: "ok", async release() { if (!held) return; held = false; await here.release(); await giveBack(); } };
      }
      await giveBack();
      await here.release();
      return noPlace(!past.degraded && past.limited ? "unpaid" : "busy");
    },
    async note(who) {
      await local.note(who);
      if (sharedLimitEnabled()) await spend(NAME, who, Number.MAX_SAFE_INTEGER, windowS);
    },
  };
}
