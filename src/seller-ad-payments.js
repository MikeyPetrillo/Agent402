// Payments an advertised address received, as our seller boards already read
// them: the 7-day count of the Base board (src/leaderboard.js) and of the
// Solana board (src/solana-leaderboard.js). Nothing here reads a chain; both
// boards are rebuilt twice a day whether or not an ad runs. An ad runs 7 days,
// so the count held when it starts is the 7 days before it, and the one held
// when it ends is the 7 days it ran, each off by at most the age of the board.
// A figure is given only when both are whole readings of the one address the
// endpoint names on that network; every other network has none (null), and the
// page says "not available". The payments are from anyone.
const DAY_MS = 86_400_000;
export const PAYMENTS_WINDOW_MS = 7 * DAY_MS;
/** The oldest a reading may be at the start or the end it stands for. */
export const READING_AGE_MAX_MS = DAY_MS;
/** How much two readings may overlap: the boards rebuild at the same hours each day, some minutes apart. */
const OVERLAP_MS = 3_600_000;
const BASE = "eip155:8453", SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/**
 * `(network, payTo, priceUsd) => { payments, at, maxUsd? } | null` over the boards' last readings.
 *   base()       the Base board's snapshot; baseWallets() its per-wallet counts
 *   solanaRow(payTo)   the Solana board's row of an address
 *   shared(payTo)      an address many sellers are paid at says nothing of one
 */
export function createSettledReader({ base = () => null, baseWallets = () => ({}), solanaRow = () => null, shared = () => false }) {
  return (network, payTo, priceUsd) => {
    try {
      if (typeof payTo !== "string" || !payTo || shared(payTo)) return null;
      if (network === BASE) {
        const snap = base();
        // A board with ranges missing counts too few; one of another window is not 7 days.
        if (!snap || snap.warming || snap.scanSkipped || snap.partial || snap.windowSeconds * 1000 !== PAYMENTS_WINDOW_MS) return null;
        const all = baseWallets(), w = payTo.toLowerCase(), row = Object.hasOwn(all, w) ? all[w] : null;
        // Larger transfers are left out of the board, so a dearer endpoint's payments are not in it.
        if (!row || row.carried || !(priceUsd <= snap.maxCallUsd)) return null;
        return reading(row.grossCallsSettled ?? row.callsSettled, Date.parse(snap.asOf), snap.maxCallUsd);
      }
      if (network === SOLANA) {
        const row = solanaRow(payTo), week = row?.windows?.["7d"];
        if (!week?.complete || row.unreadable || row.stale || row.truncated || row.behind > 0 || row.gaps > 0 || row.skippedTx > 0) return null;
        return reading(week.callsSettled, row.at);
      }
    } catch { /* no reading */ }
    return null;
  };
}
const reading = (payments, at, maxUsd) => (Number.isInteger(payments) && payments >= 0 && Number.isFinite(at) ? { payments, at, ...(maxUsd ? { maxUsd } : {}) } : null);

/** May a reading made at `at` stand for the 7 days before an ad that started at `startsAt`? */
export const standsBefore = (at, startsAt) => at <= startsAt && startsAt - at <= READING_AGE_MAX_MS;
/** May one made at `at` stand for the 7 days of an ad that ended at `endedAt`, beside the one before it? */
export const standsFor = (at, endedAt, before) => Math.abs(endedAt - at) <= READING_AGE_MAX_MS && at - before >= PAYMENTS_WINDOW_MS - OVERLAP_MS && at - before <= PAYMENTS_WINDOW_MS + READING_AGE_MAX_MS;
