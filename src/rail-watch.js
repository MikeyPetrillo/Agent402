// The live offer follows what the facilitators confirm, without a restart.
//
// The boot guard (src/payments.js) offers only the networks a facilitator's
// /supported read confirms at boot, and src/rail-recheck.js reads again only
// the facilitators whose BOOT read failed, until each answers once. Two
// shapes were left for the next restart: a rail dropped at boot while every
// facilitator answered (not-advertised: its facilitator listed it again a
// minute later, and nothing read it), and a rail whose facilitator stops
// listing it while the process runs (it stayed in every 402 though nothing
// could settle it). This watch closes both, on a bounded schedule:
//
//   - every routing facilitator's /supported is read once per round
//     (`everyMs`, default 10 minutes), each read under `timeoutMs`; a
//     facilitator whose read fails waits twice as long before its next read,
//     up to `backoffMaxMs`, and no facilitator is read more than
//     `readsPerHour` times in any hour;
//   - a CONFIGURED network that is not offered and that an answering
//     facilitator lists `exact` on is handed to `restore` (the same restore the
//     re-read uses: one synchronous turn, the vendor's route check, rolled back
//     if it objects). A network that was never configured (or is retired) is
//     never a candidate, whatever a facilitator lists;
//   - an OFFERED network that no answering facilitator lists is handed to
//     `drop` once `dropAfter` rounds in a row read it so (not-advertised), or
//     once `failDropAfter` rounds in a row could not confirm it because the
//     facilitators that listed it did not answer (read-failed);
//   - a round in which NO facilitator answers changes nothing (the boot
//     guard's fail-open rule: that shape is our own egress as often as theirs).
//
// `restore` answers true (offered), "defer" (not yet: asked again next round)
// or false (not here: asked again next round, said once in the log). `drop`
// answers true when the network left the offer. A network a facilitator lists
// whose restore answers false is `held`: this process cannot take it back
// (Arc outside the boot offer, a lookup kept elsewhere, a route check that
// objects), so it stays out and the word reads dropped until a restart, or
// until a later restore takes it. The status legend says so.
export const RAIL_WATCH_EVERY_MS = 10 * 60_000;
export const RAIL_WATCH_READS_PER_HOUR = 6;
export const RAIL_WATCH_DROP_AFTER = 2;
export const RAIL_WATCH_FAIL_DROP_AFTER = 3;
const HOUR_MS = 60 * 60_000;

/** { enabled, everyMs, backoffMaxMs, readsPerHour } from X402_RAIL_WATCH_MS
 *  ("off" or 0 disables; at least 50) and X402_RAIL_WATCH_MAX_READS_PER_HOUR
 *  (a whole number from 1 to 60). The backoff ceiling is six rounds. */
export function railWatchSettings(env = process.env) {
  const raw = String(env.X402_RAIL_WATCH_MS ?? "").trim().toLowerCase();
  const enabled = !/^(0|off|false|no)$/.test(raw);
  const n = Number(raw);
  const everyMs = raw && Number.isFinite(n) && n >= 50 ? Math.round(n) : RAIL_WATCH_EVERY_MS;
  const r = Number(String(env.X402_RAIL_WATCH_MAX_READS_PER_HOUR ?? "").trim());
  const readsPerHour = Number.isInteger(r) && r >= 1 && r <= 60 ? r : RAIL_WATCH_READS_PER_HOUR;
  return { enabled, everyMs, backoffMaxMs: everyMs * 6, readsPerHour };
}

const exactNetworks = (supported) => {
  const kinds = supported && Array.isArray(supported.kinds) ? supported.kinds : null;
  if (!kinds) return null;
  const out = new Set();
  for (const k of kinds) {
    if (typeof k?.scheme === "string" && k.scheme.toLowerCase() === "exact" && typeof k?.network === "string" && k.network) out.add(k.network);
  }
  return out;
};

/**
 * @param {object} o
 * @param {{client:object, label:string, supported?:object|null}[]} o.facilitators  routing clients in routing order; `supported` is the boot answer, if any
 * @param {() => string[]} o.configured   CAIP-2 networks this process may offer (never one it was not configured for)
 * @param {() => Set<string>} o.offered   CAIP-2 networks offered now
 * @param {(caip2:string, by:{client:object,label:string,supported:object,listers:object[]}) => (boolean|"defer")} o.restore
 * @param {(caip2:string, word:"not-advertised"|"read-failed") => boolean} o.drop
 */
export function createRailWatch({
  facilitators = [], configured, offered, restore, drop,
  everyMs = RAIL_WATCH_EVERY_MS, backoffMaxMs = everyMs * 6, readsPerHour = RAIL_WATCH_READS_PER_HOUR,
  dropAfter = RAIL_WATCH_DROP_AFTER, failDropAfter = RAIL_WATCH_FAIL_DROP_AFTER, timeoutMs = 6000,
  now = Date.now, log = console.log, warn = console.warn, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const facs = facilitators.map((f) => ({
    client: f.client, label: f.label, supported: f.supported || null, known: exactNetworks(f.supported),
    failStreak: 0, nextAt: 0, reads: [],
  }));
  // Offered networks not confirmed in the last rounds: { rounds, answered }.
  const misses = new Map();
  // Networks a restore refused (said once each until restored or dropped again).
  const refusedSaid = new Set();
  // Networks a facilitator lists that this process cannot take back now.
  const held = new Set();
  let timer = null, running = false, stopped = false, ticks = 0, lastUnread = false;

  const readOnce = (client) => {
    let t;
    const timeout = new Promise((_, reject) => { t = setTimer(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs); t?.unref?.(); });
    const read = typeof client.__a402FreshSupported === "function" ? () => client.__a402FreshSupported() : () => client.getSupported();
    return Promise.race([Promise.resolve().then(read), timeout]).finally(() => clearTimer(t));
  };

  async function readFacilitator(f, at) {
    f.reads.push(at);
    try {
      const supported = await readOnce(f.client);
      const known = exactNetworks(supported);
      if (!known) throw new Error("no kinds in the answer");
      f.supported = supported; f.known = known; f.failStreak = 0; f.nextAt = 0;
    } catch {
      f.failStreak++;
      f.nextAt = at + Math.min(backoffMaxMs, everyMs * 2 ** (f.failStreak - 1));
    }
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    ticks++;
    try {
      const at = now();
      for (const f of facs) f.reads = f.reads.filter((r) => at - r < HOUR_MS);
      const due = facs.filter((f) => at >= f.nextAt && f.reads.length < readsPerHour);
      await Promise.all(due.map((f) => readFacilitator(f, at)));
      if (stopped) return;
      const answering = facs.filter((f) => f.failStreak === 0 && f.known);
      lastUnread = answering.length === 0;
      if (lastUnread) return; // our side may be the one that cannot reach them: change nothing
      const live = offered();
      for (const caip2 of configured()) {
        const listers = answering.filter((f) => f.known.has(caip2));
        if (!live.has(caip2)) {
          misses.delete(caip2);
          if (!listers.length) { held.delete(caip2); continue; }
          let r = false;
          try {
            r = restore(caip2, { client: listers[0].client, label: listers[0].label, supported: listers[0].supported, listers: listers.map((f) => f.client) });
          } catch (e) {
            warn(`[payments] rail watch: restoring ${caip2} failed (${String(e?.message || e).slice(0, 140)}); it is tried again next round`);
          }
          if (r === true) { refusedSaid.delete(caip2); held.delete(caip2); log(`[payments] rail watch: ${caip2} is offered again - ${listers[0].label} lists it`); }
          else if (r === false) {
            held.add(caip2);
            if (!refusedSaid.has(caip2)) { refusedSaid.add(caip2); log(`[payments] rail watch: ${listers[0].label} lists ${caip2}, but this process cannot offer it now; it is tried again next round, and it may return only at the next restart`); }
          }
          continue;
        }
        if (listers.length) { misses.delete(caip2); continue; }
        // No answering facilitator lists it. Unconfirmed, not absent, while a
        // facilitator that listed it (or that never answered) did not answer.
        const unread = facs.some((f) => f.failStreak > 0 && (!f.known || f.known.has(caip2)));
        const m = misses.get(caip2) || { rounds: 0, answered: 0 };
        m.rounds++;
        if (!unread) m.answered++;
        misses.set(caip2, m);
        const word = m.answered >= dropAfter ? "not-advertised" : m.rounds >= failDropAfter ? (m.answered ? "not-advertised" : "read-failed") : null;
        if (!word) continue;
        let dropped = false;
        try { dropped = drop(caip2, word) === true; } catch (e) {
          warn(`[payments] rail watch: dropping ${caip2} failed (${String(e?.message || e).slice(0, 140)})`);
        }
        if (dropped) {
          misses.delete(caip2);
          refusedSaid.delete(caip2);
          warn(`WARNING: rail watch: dropped ${caip2} from the offer (${word}) - ${word === "read-failed" ? `its facilitators' /supported reads failed ${m.rounds} rounds in a row` : `no facilitator that answered lists it, ${m.answered} reads in a row`}; it rejoins the offer when one lists it`);
        }
      }
    } finally {
      running = false;
    }
  }

  function schedule() {
    if (stopped || timer) return;
    timer = setTimer(() => { timer = null; tick().catch(() => {}).finally(schedule); }, everyMs);
    timer?.unref?.();
  }

  return {
    tick,
    start: () => { if (facs.length) schedule(); },
    stop: () => { stopped = true; if (timer) { clearTimer(timer); timer = null; } },
    /** ok (every configured rail is offered), dropped (a configured rail is
     *  out of the offer on its facilitators' answers, or listed again but
     *  `held`: it may return only at the next restart), unread (the last round
     *  read no facilitator; the offer was left as it was). */
    status: () => {
      if (lastUnread) return "unread";
      const live = offered();
      return configured().some((c) => !live.has(c)) ? "dropped" : "ok";
    },
    /** Networks a facilitator lists that this process could not take back. */
    held: () => [...held],
    /** Networks offered now that the last rounds did not confirm. */
    unconfirmed: () => [...misses.keys()],
    readsOf: (label) => facs.find((f) => f.label === label)?.reads.length ?? 0,
    ticks: () => ticks,
  };
}
