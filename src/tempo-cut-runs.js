// Runs cut short by the life of the Tempo payment that bought them.
//
// A Tempo pull names its own life (its validBefore, and its challenge's
// expiry), and a run still going when the broadcast must begin is ended with
// nothing charged: the work was done and cannot be paid for. The stock client
// signs about 25 s ahead and offers no way to sign longer, so an honest buyer
// of a slow model meets it, and so does a buyer who means to.
//
// Neither is refused or made to wait. Once an account's cut runs come to
// CUT_RUNS_MAX times the price of the run it asks for, beyond what its runs
// settled after the work have paid, its payment is settled BEFORE the paid
// upstream work (src/settle-first.js), on the routes that have a settle point.
// The run is then bound by no payment's life, so the slow call finishes, and
// every further run is paid for. A payment settled first pays nothing back
// here: a slow model would otherwise be cut again every other call.
//
// Sums in src/shared-limits.js, one count for every replica. A store that does
// not answer reads as nothing cut: the run is settled after the work, as ever.
import { randomBytes } from "node:crypto";
import { shared } from "./shared-limits.js";

/** Cut runs, at the price of the run asked for, before an account settles first. */
export const CUT_RUNS_MAX = 3;
export const CUT_RUN_WINDOW_MS = 15 * 60_000;
const CUT = "tempo-cut", PAID = "tempo-cut-paid";

export function createCutRuns({ max = CUT_RUNS_MAX, windowMs = CUT_RUN_WINDOW_MS, limits = shared, now = Date.now } = {}) {
  const self = randomBytes(6).toString("hex");
  let seq = 0;
  const add = (name, key, price) => limits.windowAdd(name, key, { windowMs, member: `${self}:${++seq}`, weight: price, now: now() });
  return {
    /** A run was ended by its payment's life, unpaid. */
    cut: (key, price) => add(CUT, key, price),
    /** A run settled after its work. */
    paid: (key, price) => add(PAID, key, price),
    /** Should a run priced `price` settle first? */
    async due(key, price) {
      const r = await limits.windowReadMany([CUT, PAID].map((name) => ({ name, key, windowMs })), { now: now() });
      return r?.ok === true && r.results[0].sum > 0 && r.results[0].sum - r.results[1].sum >= max * price;
    },
  };
}
