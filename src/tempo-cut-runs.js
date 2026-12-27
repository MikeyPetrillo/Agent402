// Runs cut short by the life of the Tempo payment that bought them.
//
// A Tempo pull names its own life (its validBefore, and its challenge's
// expiry), and a run still going when the broadcast must begin is ended with
// nothing charged: the work was done and cannot be paid for. The stock client
// signs about 25 s ahead and offers no way to sign longer, so an honest buyer
// of a slow model meets it, and so does a buyer who means to.
//
// Neither is refused or made to wait. Once an account's cut runs come to
// CUT_RUNS_MAX times the price of the run it asks for, beyond PAID_OFFSET of
// what its runs settled after the work have paid (so paying for every other
// run does not keep the rest free), its payment is settled BEFORE the paid
// upstream work (src/settle-first.js), on the routes that have a settle point.
// The run is then bound by no payment's life, so the slow call finishes, and
// every further run is paid for. A payment settled first pays nothing back
// here: a slow model would otherwise be cut again every other call.
//
// A FAILING MODEL IS NOT THE BUYER'S DOING. A run paid first that then ends in
// a 5xx puts its account back to paying after the work: the first such failure
// in the window clears all its cut runs, a later one clears the price of one
// (so failures a buyer can cause do not buy a burst each time). Nothing one
// account does changes what another's payments do.
//
// Sums in src/shared-limits.js, one count for every replica. A store that does
// not answer reads as nothing cut: the run is settled after the work, as ever.
import { randomBytes } from "node:crypto";
import { shared } from "./shared-limits.js";

/** Cut runs, at the price of the run asked for, before an account settles first. */
export const CUT_RUNS_MAX = 3;
export const CUT_RUN_WINDOW_MS = 15 * 60_000;
/** The share of what an account paid after its work that its cut runs are set against. */
export const PAID_OFFSET = 0.25;
const CUT = "tempo-cut", PAID = "tempo-cut-paid", CLEARED = "tempo-cut-cleared", FORGIVEN = "tempo-cut-forgiven";

export function createCutRuns({ max = CUT_RUNS_MAX, windowMs = CUT_RUN_WINDOW_MS, limits = shared, now = Date.now } = {}) {
  const self = randomBytes(6).toString("hex");
  let seq = 0;
  const add = (name, key, price) => limits.windowAdd(name, key, { windowMs, member: `${self}:${++seq}`, weight: price, now: now() });
  // What an account's cut runs come to beyond what it paid for (0: nothing, or not read).
  const owing = async (key) => {
    const r = await limits.windowReadMany([CUT, PAID, FORGIVEN].map((name) => ({ name, key, windowMs })), { now: now() });
    return r?.ok === true && r.results[0].sum > 0 ? Math.max(0, r.results[0].sum - r.results[1].sum * PAID_OFFSET - r.results[2].sum) : 0;
  };
  return {
    /** A run was ended by its payment's life, unpaid. */
    cut: (key, price) => add(CUT, key, price),
    /** A run that had paid `price` before it ran ended in a 5xx. */
    async failed(key, price) {
      if (!await owing(key)) return;
      // The mark first, in one step: of failures that end together only its
      // first holder clears the sum, the others the price of their own run.
      const mark = await add(CLEARED, key, 1);
      const sum = await owing(key);
      if (sum > 0) await add(FORGIVEN, key, mark?.ok === true && mark.count === 1 ? sum : Math.min(price, sum));
    },
    /** A run settled after its work. */
    paid: (key, price) => add(PAID, key, price),
    /** Should a run priced `price` settle first? `atRisk`: what the account's
     *  runs still going on payments about to end come to (or a promise of it,
     *  read beside the account's sums). `own`: the part of it this process
     *  knows at once, which may settle it with no read. `alone`: those runs
     *  count with no cut run yet (a wallet that has never paid here).
     *  `headroom`: for a wallet that has paid here, what its runs still going
     *  may come to beyond that with no cut run yet, in the unit of `price` (a
     *  number, or a function read only once they reach the first figure):
     *  it grows with what the wallet has paid (src/paid-record.js). Not given,
     *  or not a number: they never count alone, as before. */
    async due(key, price, atRisk = 0, { alone = true, own = 0, headroom = null } = {}) {
      const bar = max * price;
      const room = () => {
        if (alone) return 0;
        let h = headroom;
        if (typeof h === "function") { try { h = h(); } catch { h = null; } }
        return typeof h === "number" && h >= 0 ? h : Infinity;
      };
      const over = (going) => going >= bar && going >= bar + room();
      if (over(Math.max(own, typeof atRisk === "number" ? atRisk : 0))) return true;
      const [going, sum] = await Promise.all([atRisk, owing(key)]);
      if (over(going)) return true;
      return sum > 0 && sum + going >= bar;
    },
  };
}
