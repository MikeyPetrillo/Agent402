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
// A FAILING MODEL IS NOT THE BUYER'S DOING. A run paid first that then ends in
// a 5xx puts its account back to paying after the work: the first such failure
// in the window clears all its cut runs, a later one clears the price of one
// (so failures a buyer can cause do not buy a burst each time). And while a
// model has failed OUTAGE_ACCOUNTS accounts within OUTAGE_MS and served nobody
// since, its cut runs are nobody's and nobody settles first for it. A run cut
// by its payment's life is not such a failure: the payer chose that life.
//
// Sums in src/shared-limits.js, one count for every replica. A store that does
// not answer reads as nothing cut: the run is settled after the work, as ever.
import { randomBytes } from "node:crypto";
import { shared } from "./shared-limits.js";

/** Cut runs, at the price of the run asked for, before an account settles first. */
export const CUT_RUNS_MAX = 3;
export const CUT_RUN_WINDOW_MS = 15 * 60_000;
const CUT = "tempo-cut", PAID = "tempo-cut-paid", CLEARED = "tempo-cut-cleared";
export const OUTAGE_ACCOUNTS = 2, OUTAGE_MS = 2 * 60_000;
const OUTAGE_MODELS_MAX = 500, OUTAGE_KEYS_MAX = 50;

export function createCutRuns({ max = CUT_RUNS_MAX, windowMs = CUT_RUN_WINDOW_MS, limits = shared, now = Date.now } = {}) {
  const self = randomBytes(6).toString("hex");
  let seq = 0;
  const add = (name, key, price) => limits.windowAdd(name, key, { windowMs, member: `${self}:${++seq}`, weight: price, now: now() });
  const failures = new Map(); // route and model -> Map(account -> when), since it last served anyone
  const outage = (where) => [...(failures.get(where)?.values() || [])].filter((at) => now() - at < OUTAGE_MS).length >= OUTAGE_ACCOUNTS;
  const owing = async (key, names = [CUT, PAID]) => {
    const r = await limits.windowReadMany(names.map((name) => ({ name, key, windowMs })), { now: now() });
    return r?.ok === true ? { sum: r.results[0].sum > 0 ? r.results[0].sum - r.results[1].sum : 0, cleared: r.results[2]?.count > 0 } : null;
  };
  return {
    /** A run was ended by its payment's life, unpaid. */
    cut: async (key, price, where = null) => { if (!outage(where)) await add(CUT, key, price); },
    /** A run ended in a 5xx of its own. `price`: what it had paid before it ran, else null. */
    async failed(key, price, where = null) {
      if (where) {
        const seen = failures.get(where) || new Map();
        failures.delete(where); failures.set(where, seen);
        if (seen.size < OUTAGE_KEYS_MAX || seen.has(key)) seen.set(key, now());
        if (failures.size > OUTAGE_MODELS_MAX) failures.delete(failures.keys().next().value);
      }
      if (!(price > 0)) return;
      const o = await owing(key, [CUT, PAID, CLEARED]);
      if (!o || !(o.sum > 0)) return;
      await add(PAID, key, o.cleared ? Math.min(price, o.sum) : o.sum);
      if (!o.cleared) await add(CLEARED, key, 1);
    },
    /** A run was served: its model works. */
    served: (where) => { failures.delete(where); },
    /** A run settled after its work. */
    paid: (key, price) => add(PAID, key, price),
    /** Should a run priced `price` settle first? */
    async due(key, price, where = null) {
      if (outage(where)) return false;
      const o = await owing(key);
      return !!o && o.sum > 0 && o.sum >= max * price;
    },
  };
}
