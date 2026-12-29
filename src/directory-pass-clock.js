// How long the stored tool directory has been starting, kept over restarts. A
// process that restarts before its first pass is over begins its own clock
// again, so a restart loop would read "starting" for good. This keeps, in the
// state store, when a pass last completed and since when none has:
//   passedAt  the last completed first pass, by any container
//   since     the start of the first process that has been starting since then
//   seenAt    the last time a starting process said so
// A gap of GAP_MS with no starting process ends the count: a container stopped
// before its pass was over is not the beginning of a loop a week later.
import { createJsonDocument } from "./json-document.js";

export const PASS_CLOCK_TOUCH_MS = 5 * 60_000;
export const PASS_CLOCK_GAP_MS = 30 * 60_000;

export function createPassClock({ doc = createJsonDocument({ name: "directory-pass", log: () => {} }), now = Date.now, bootAt = now() } = {}) {
  let since = bootAt, passedAt = null, touchedAt = null, passed = false, busy = null;
  const run = (mutate) => (busy ||= doc.update(mutate, { fallback: null }).then((r) => {
    if (r?.ok && !passed) { since = Number(r.body?.since) || bootAt; passedAt = Number(r.body?.passedAt) || null; }
    return Boolean(r?.ok);
  }, () => false).finally(() => { busy = null; }));
  return {
    bootAt,
    /** This process is starting: said at once, then every PASS_CLOCK_TOUCH_MS. A write that fails is made again at the next call. */
    async starting() {
      if (passed || (touchedAt !== null && now() - touchedAt < PASS_CLOCK_TOUCH_MS)) return;
      const at = now(), was = touchedAt;
      touchedAt = at;
      const ok = await run((b) => {
        const known = Number(b?.since) > 0 && at - Number(b.seenAt) < PASS_CLOCK_GAP_MS;
        return { passedAt: b?.passedAt ?? null, since: known ? Math.min(Number(b.since), bootAt) : bootAt, seenAt: at };
      });
      if (!ok) touchedAt = was;
    },
    /** This process's first pass is complete. Kept trying until it is stored. */
    async completed() {
      if (passed) return;
      if (busy) await busy;
      if (passed) return;
      const at = now();
      if (await run(() => ({ passedAt: at, since: null, seenAt: null }))) { passed = true; passedAt = at; }
    },
    /** Since when no pass has completed, or null once this process's has. */
    since: () => (passed ? null : since),
    passedAt: () => passedAt,
  };
}
