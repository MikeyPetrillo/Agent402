// What a wallet has at risk in runs still going on payments that may end
// before the run does, by price, in one count for every server process.
//
// Runs started together have none of them been counted as cut short yet
// (src/tempo-cut-runs.js), so each is held to what the ones before it come to.
// The figure decides only when an exact payment is settled (before its run or
// after it): nothing here refuses a call or makes one wait its turn.
//
// This process's own runs are always counted here, at once. With the shared
// store on, each run is also an entry in the wallet's window there, added when
// it starts and taken out when its response ends, and the larger of the two
// figures counts. A store that does not answer leaves this process's own.
// An entry whose process stopped before it could take it out ages out of the
// window: no payment counted here lives as long as that.
import { randomBytes } from "node:crypto";
import { shared, sharedLimitsEnabled, sharedWrite } from "./shared-limits.js";

/** A payment signed for this long outlives a run (a stock client signs for five minutes). */
export const LONG_LIFE_MS = 240_000;
export const SHORT_LIFE_WINDOW_MS = LONG_LIFE_MS + 60_000;
export const SHORT_LIFE_NAME = "short-life-runs";

export function createShortLifeRuns({ limits = shared, on = sharedLimitsEnabled(), windowMs = SHORT_LIFE_WINDOW_MS } = {}) {
  const self = randomBytes(6).toString("hex");
  const own = new Map(); // wallet -> micro-dollars in flight on this process
  let seq = 0;
  const larger = (mine, p, less = 0) => p.then((r) => (r?.ok === true ? Math.max(mine, r.sum - less) : mine));
  return {
    /** A run of `price` starts: `before`, what the wallet's other runs in
     *  flight come to (a number, or a promise of one that never rejects),
     *  `own`, this process's part of it, and `release`, called once when its response ends. */
    hold(key, price) {
      const mine = own.get(key) || 0, member = `${self}:${++seq}`;
      own.set(key, mine + price);
      const added = on ? sharedWrite(SHORT_LIFE_NAME, limits.windowAdd(SHORT_LIFE_NAME, key, { windowMs, member, weight: price })) : null;
      let held = true;
      return {
        own: mine,
        before: added ? larger(mine, added, price) : mine,
        release() {
          if (!held) return;
          held = false;
          const left = (own.get(key) || 0) - price;
          if (left > 0) own.set(key, left); else own.delete(key);
          // After its add, whatever that answered: an add that landed late is taken out too.
          if (added) void added.then(() => sharedWrite(SHORT_LIFE_NAME, limits.windowRemove(SHORT_LIFE_NAME, key, { member, weight: price })));
        },
      };
    },
    /** What the wallet's runs in flight come to, for a run that is not one of them. */
    inFlight(key) {
      const mine = own.get(key) || 0;
      return on ? larger(mine, sharedWrite(SHORT_LIFE_NAME, limits.windowRead(SHORT_LIFE_NAME, key, { windowMs }))) : mine;
    },
    /** The same on this process alone, read at once. */
    ownInFlight: (key) => own.get(key) || 0,
    /** Test seam: wallets counted on this process. */
    _size: () => own.size,
  };
}
