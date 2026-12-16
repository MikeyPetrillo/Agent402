// A read limit per proven identity, one count across replicas.
//
// The per-address limiters (src/rate-limit.js) bound one client; they do not
// bound one account read from many addresses, and they are per process. A
// bulk owner read (the spend statement: every paid call of a wallet or a
// credits key over a window) is bounded here per ACCOUNT as well: a wallet the
// request proved, or a credits key the store recognized, never a header the
// request only names. The caller decides what was proven and hands in the
// subject ("wallet:0x...", "credits:<keyId>"); this module never reads the
// request.
//
// Two fixed windows (a minute and an hour), each a counter in the shared store
// (src/shared-limits.js counterAdd) keyed by a digest of the subject and the
// window's wall-clock bucket, so every replica counts into one bucket and
// Retry-After is the time left in it. A refused read gives its units back, so
// a caller past the bound does not lengthen its own wait. When the shared
// store does not answer, this process's own counter (the same two windows)
// decides: an owner read is never refused for a store outage alone, and one
// process never serves more than the bound.
import { createHash } from "node:crypto";
import { maxOf } from "./spread-safe.js";
import { shared, createMemoryLimits } from "./shared-limits.js";
import { maxOf } from "./spread-safe.js";

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;

/** The stored key for a subject: a digest, never the subject itself. */
export const identityTag = (name, subject) => createHash("sha256").update(`${name}|${String(subject)}`).digest("hex").slice(0, 40);

/**
 * `name` names the counters; `perMin` and `perHour` the bounds per subject.
 * `store` is the shared store (src/shared-limits.js `shared` by default).
 * Resolves check(subject) to { limited, retryAfterSeconds, shared }.
 */
export function createIdentityReadLimit(name, { perMin, perHour, store = shared, now = () => Date.now() } = {}) {
  if (!(perMin > 0) || !(perHour > 0)) throw new Error("identity read limit: perMin and perHour are required");
  const local = createMemoryLimits({ keyCap: 20_000 });
  const windows = [["m", MIN_MS, perMin], ["h", HOUR_MS, perHour]];
  async function addAll(tag, delta, t) {
    const out = [];
    for (const [w, ms] of windows) {
      const bucket = Math.floor(t / ms);
      const key = `${tag}:${bucket}`;
      const ttl = (bucket + 1) * ms - t + 1_000;
      let r = null;
      try { r = await store.counterAdd(`idr-${name}-${w}`, key, delta, ttl, { now: t }); } catch { r = null; }
      let viaShared = Boolean(r?.ok);
      if (!viaShared) r = await local.counterAdd(`idr-${name}-${w}`, key, delta, ttl, { now: t });
      out.push({ value: Number(r?.value) || 0, endsAt: (bucket + 1) * ms, viaShared });
    }
    return out;
  }
  async function check(subject) {
    if (typeof subject !== "string" || !subject) return { limited: false, retryAfterSeconds: 0, shared: false };
    const t = now();
    const tag = identityTag(name, subject);
    const counts = await addAll(tag, 1, t);
    const over = counts.map((c, i) => (c.value > windows[i][2] ? c : null)).filter(Boolean);
    const viaShared = counts.every((c) => c.viaShared);
    if (!over.length) return { limited: false, retryAfterSeconds: 0, shared: viaShared };
    // Give the refused unit back in every window, so the refusal costs nothing.
    void addAll(tag, -1, t).catch(() => {});
    const endsAt = maxOf(over.map((c) => c.endsAt));
    return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil((endsAt - t) / 1000)), shared: viaShared };
  }
  return { check, perMin, perHour };
}
