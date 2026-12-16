// A per-address failure budget that holds across replicas and restarts.
//
// src/rate-limit.js keeps its buckets in this process: a second replica starts
// its own count, and a deploy starts every count again, so an address that
// spent its wrong-credential budget on one container (or before a restart)
// could start over on the next. This wraps such a limiter with the shared
// store (src/shared-limits.js, Redis): every charge the local limiter records
// is also added to a fixed per-minute and per-hour counter for the address,
// and the charge that reaches a bound sets a hold flag for that window.
//
// The local limiter keeps deciding on its own count first, exactly as before.
// The hold is read into a bounded map here, by `refresh(ip)` before a gate
// runs (an async read, bounded by the store's own deadline) and by the answer
// of each counter write, so `peek` and `check` stay synchronous. A store that
// does not answer leaves the map as it stands and the local count decides
// (the one-replica behavior); nothing here throws or waits forever.
//
// `reset(ip)` clears the address here and in the store, and leaves a reset
// mark (kept an hour, the longest window) that `refresh` reads on every other
// container, which then clears its own local count of the address once: a
// stronger proof (a correct sign-in) clears it on every container. Charges
// recorded after the reset are in the store's counters again, so a container
// that clears its local count loses none of them. No value stored is a
// credential: the key is a digest of the limiter's name and the address
// (an IPv6 address by its /64, as limiterKey folds it).
import { createHash } from "node:crypto";
import { limiterKey } from "./rate-limit.js";
import { maxOf } from "./spread-safe.js";
import { shared as sharedLimits, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";

const WINDOWS = [["m", 60_000], ["h", 3_600_000]];
const MIRROR_CAP = 20_000;

/**
 * @param {string} name  the store's name for this budget (keys are `<name>-c<m|h>`, `<name>-hold<m|h>`)
 * @param {{peek:Function, check:Function, reset:Function}} local  a src/rate-limit.js limiter
 * @param {{perMin:number, perHour:number, store?:object, enabled?:boolean, control?:string}} opts
 *   perMin and perHour are the service-wide figures (not divided per replica).
 */
export function createSharedFailureBudget(name, local, { perMin, perHour, store = sharedLimits, enabled = sharedLimitsEnabled(), control = name } = {}) {
  const max = { m: perMin, h: perHour };
  const holds = new Map(); // digest -> until (ms)
  const applied = new Map(); // digest -> the reset (ms) this process's local count already took
  const RESET_KEEP_MS = WINDOWS[WINDOWS.length - 1][1];
  const remember = (map, tag, v) => { map.delete(tag); map.set(tag, v); while (map.size > MIRROR_CAP) map.delete(map.keys().next().value); };
  const tagOf = (ip) => createHash("sha256").update(`${name}\0${limiterKey(String(ip ?? "?"))}`).digest("hex").slice(0, 32);
  const heldUntil = (tag, now) => {
    const u = holds.get(tag) || 0;
    if (u && u <= now) holds.delete(tag);
    return u > now ? u : 0;
  };
  const hold = (tag, until) => remember(holds, tag, Math.max(holds.get(tag) || 0, until));
  const heldAnswer = (until, now) => ({ limited: true, name, shared: true, retryAfterSeconds: Math.max(1, Math.ceil((until - now) / 1000)) });
  function peek(ip) {
    const p = local.peek(ip);
    if (p.limited || !enabled) return p;
    const now = Date.now();
    const u = heldUntil(tagOf(ip), now);
    return u ? heldAnswer(u, now) : p;
  }
  function check(ip) {
    if (!enabled) return local.check(ip);
    const now = Date.now();
    const tag = tagOf(ip);
    // Held by the store: nothing more is charged, here or there.
    const u = heldUntil(tag, now);
    if (u) return heldAnswer(u, now);
    const r = local.check(ip);
    if (r.limited) return r;
    for (const [w, ms] of WINDOWS) {
      void sharedWrite(control, store.counterAdd(`${name}-c${w}`, tag, 1, ms, { now })).then((c) => {
        if (!c?.ok || !(Number(c.value) >= max[w])) return;
        // The fixed window that filled ends at most one window from now.
        hold(tag, now + ms);
        return sharedWrite(control, store.flagSet(`${name}-hold${w}`, tag, now + ms, { now }));
      });
    }
    return r;
  }
  function reset(ip) {
    local.reset(ip);
    if (!enabled) return;
    const tag = tagOf(ip);
    const now = Date.now();
    holds.delete(tag);
    remember(applied, tag, now);
    for (const [w] of WINDOWS) {
      void sharedWrite(control, store.counterClear(`${name}-c${w}`, tag));
      void sharedWrite(control, store.flagSet(`${name}-hold${w}`, tag, 0));
    }
    void sharedWrite(control, store.flagSet(`${name}-reset`, tag, now + RESET_KEEP_MS, { now }));
  }
  /** Read the address's holds from the store into this process. Never rejects. */
  async function refresh(ip) {
    if (!enabled) return;
    const tag = tagOf(ip);
    const now = Date.now();
    let rs;
    try { rs = await Promise.all([...WINDOWS.map(([w]) => store.flagGet(`${name}-hold${w}`, tag, { now })), store.flagGet(`${name}-reset`, tag, { now })]); }
    catch (e) { noteSharedLimitsDegraded(control, { error: e?.message }); return; }
    const miss = rs.find((r) => !r?.ok);
    if (miss) { noteSharedLimitsDegraded(control, miss); return; }
    const reset = rs.pop();
    // A reset made on another container (or before a restart) that this
    // process's local count has not taken yet: clear the local count once.
    const resetAt = Number(reset.until) > now ? Number(reset.until) - RESET_KEEP_MS : 0;
    if (resetAt && resetAt > (applied.get(tag) || 0)) { local.reset(ip); remember(applied, tag, resetAt); }
    const until = Math.max(0, maxOf(rs.map((r) => Number(r.until) || 0)));
    if (until > now) hold(tag, until);
    else holds.delete(tag);
  }
  return { peek, check, reset, refresh, shared: enabled, size: () => holds.size };
}
