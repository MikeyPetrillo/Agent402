// Per-registry limits on RDAP lookups, shared by every tool that asks a
// registry's RDAP service (whois, domain-availability), so a registry sees
// one paced client however many tools ask it.
//
// Pacing: lookups to one RDAP host leave at least `paceMs` apart, queued in
// order; a lookup whose turn is further off than PACE_MAX_WAIT_MS, or past
// the run's ceiling, answers a retryable 503 instead of waiting (nothing was
// sent).
//
// Daily ceiling: at most `dailyMax` lookups to one RDAP host per UTC day
// (RDAP_REGISTRY_DAILY_MAX, default DEFAULT_REGISTRY_DAILY_MAX; `off` lifts
// it). A lookup past it answers a retryable 503 that names the time the day
// turns over; nothing is sent and, being a 503, nothing is charged. The count
// is this process's own.
//
// Caller share, only under contention (CONTENTION_SHARES): while a registry's
// day is below its contention point, no caller is refused for its share, so a
// heavy buyer is served while the day has room. Past that point the rest of
// the day is a reserve, and each caller key takes at most its fair part of
// it (registryCallerReserveMax), counted under EVERY key its call carries
// (src/dispatch-caller.js admissionCallerOf: its signed key, a credits key or
// Tempo sender, and its client address, an IPv6 one as its /64; a request that
// names no caller counts under the one anonymous key) and under each wider
// network of that address (networkGroupKeys: an IPv6 /64's /56 and /48, an
// IPv4 address's /24). So one caller, or one delegation spread over many
// addresses, never spends the whole day for every other buyer. A call that
// carries a signed key (a verified payer, a credits key, a Tempo sender) is
// judged by its signed keys, its own address and its wider networks counted
// among signed calls only ("signed-net:", SIGNED_NET_PARTS parts each): an
// unsigned neighbor's lookups never refuse it, one signed caller never shuts
// its range alone, and one address holding several keys is one caller. A
// lookup past a caller's part answers a retryable 429 (attribution ours,
// nothing sent, not charged).
//
// The last part of the day (one caller's part, registryLastPart) is held: a
// call that signs nothing takes a lookup there only when none of its keys
// (address, networks, the anonymous key) made a lookup today, and such
// newcomers take at most half of it (registryLastPartUnsigned); the rest is
// kept for signed callers. So unsigned networks that each spent their part
// (free whois 404s) cannot empty the day for every other buyer. A call our own
// code makes outside any request (the in-process key) is no caller and is held
// to the day alone.
import { capByCeiling } from "../run-ceiling.js";
import { CAP_NAMES } from "../upstream-cap-refusals.js";
import { admissionCallerOf, IN_PROCESS_CALLER, networkGroupKeys } from "../dispatch-caller.js";

export const PACE_MS = 100;
export const PACE_MAX_WAIT_MS = 3000;
export const DEFAULT_REGISTRY_DAILY_MAX = 1000;

/** The configured per-registry daily ceiling: a positive integer, or null
 *  when lifted (`off`). Anything else reads the default. */
export function registryDailyMax(env = process.env) {
  const raw = String(env.RDAP_REGISTRY_DAILY_MAX ?? "").trim().toLowerCase();
  if (raw === "off") return null;
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : DEFAULT_REGISTRY_DAILY_MAX;
}

/** When the caller share starts to bite, and how much each caller then gets.
 *  `contentionAt`: the fraction of a registry's day after which callers are
 *  held to a part of what is left (below it nobody is refused for its share).
 *  `reservePart`: the fraction of that remaining reserve one caller key may
 *  take, so the reserve is spread over at least 1 / reservePart callers. */
export const CONTENTION_SHARES = Object.freeze({ contentionAt: 0.8, reservePart: 0.1 });
/** The lookup count of a day of `dayMax` at which the share starts. */
export function registryContentionPoint(dayMax) {
  return dayMax ? Math.floor(dayMax * CONTENTION_SHARES.contentionAt) : null;
}
/** The lookups one caller may make to a registry once the day of `dayMax`
 *  passed its contention point (null: no ceiling, so no share). */
export function registryCallerReserveMax(dayMax) {
  return dayMax ? Math.max(1, Math.floor((dayMax - registryContentionPoint(dayMax)) * CONTENTION_SHARES.reservePart)) : null;
}

/** The parts of the reserve one wider network (an IPv4 /24, an IPv6 /56 or
 *  /48) takes among signed calls ("signed-net:"): several callers' parts, so
 *  one wallet or one address that spent its own part never refuses every
 *  other signed buyer in its range, while many wallets in one range still
 *  meet a bound. */
export const SIGNED_NET_PARTS = 3;
/** The most one caller key may take past the contention point: a signed
 *  network key SIGNED_NET_PARTS parts, every other key one part. */
export function registryKeyReserveMax(key, dayMax) {
  const part = registryCallerReserveMax(dayMax);
  return part && typeof key === "string" && key.startsWith("signed-net:") ? part * SIGNED_NET_PARTS : part;
}

/** The lookups at the end of a day of `dayMax` held back from callers that
 *  sign nothing and already made a lookup today: one caller's part. */
export function registryLastPart(dayMax) {
  return registryCallerReserveMax(dayMax);
}
/** Of the last part, the most that unsigned newcomers take between them (half,
 *  rounded up); the rest is kept for signed callers. */
export function registryLastPartUnsigned(dayMax) {
  return dayMax ? Math.ceil(registryLastPart(dayMax) / 2) : null;
}
/** A signed caller key: a verified payer, a credits key or a Tempo sender
 *  (src/dispatch-caller.js callerKeysOf). Never an address, a network or the
 *  anonymous key. */
export const isSignedCallerKey = (k) => typeof k === "string" && /^(?:payer|credits|tempo):/.test(k);

const DAY_MS = 86_400_000;

/**
 * Build one set of per-host limits. `now` is the clock the daily count is
 * kept on (a test seam); pacing waits on the wall clock so a test clock never
 * stalls it. `dailyMax` is a number, null (no ceiling) or a function read on
 * each lookup (the default reads the environment).
 */
export function createRegistryLimits({ paceMs = PACE_MS, dailyMax = () => registryDailyMax(), now = () => Date.now(), callerOf = () => admissionCallerOf(null) } = {}) {
  const nextSlot = new Map(); // host -> wall-clock ms its next lookup may leave
  const lastLeft = new Map(); // host -> wall-clock ms its last lookup actually left
  // host -> { day, count, callers: Map(caller key -> lookups past the contention point),
  //          seen: Map(unsigned key -> lookups today), lastUnsigned: newcomer lookups in the last part }
  const days = new Map();
  const maxNow = () => (typeof dailyMax === "function" ? dailyMax() : dailyMax);

  /** Count one lookup to `host` against its day and the caller's share.
   *  Returns the place taken (to give back when nothing is sent), or null. */
  function admitDaily(host) {
    const max = maxNow();
    if (!max) return null;
    const t = now();
    const day = Math.floor(t / DAY_MS);
    let cur = days.get(host);
    if (!cur || cur.day !== day) cur = { day, count: 0, callers: new Map(), seen: new Map(), lastUnsigned: 0 };
    const retryAfter = Math.max(1, Math.ceil(((day + 1) * DAY_MS - t) / 1000));
    if (cur.count >= max) {
      throw Object.assign(new Error(`Lookups to this registry's RDAP service (${host}) reached this service's daily limit, so this one was not sent; retry after 00:00 UTC (in ${retryAfter}s)`), { statusCode: 503, retryAfter, attribution: "ours", registryDailyLimit: true, capRefusal: CAP_NAMES.rdapRegistryDay });
    }
    // A call that carries a signed key is judged by its signed keys, the
    // address keys it carries beside them (its client address) and the wider
    // networks of that address (an IPv6 /64's /56 and /48, an IPv4 address's
    // /24) counted among signed calls only ("signed-net:"): one address
    // holding many wallets takes one part of the reserve, one delegation
    // SIGNED_NET_PARTS parts (so one caller never shuts its range alone), and
    // a signed caller behind a busy unsigned neighbor is still served (the
    // neighbor's lookups count on "net:", never on "signed-net:"). One that
    // signs nothing is judged by every key it carries and the wider networks
    // of its client address on "net:": one delegation spread over many
    // addresses takes one part of the reserve.
    const own = (callerOf() || []).filter((k) => typeof k === "string" && k && k !== IN_PROCESS_CALLER);
    const signed = own.filter(isSignedCallerKey);
    const groups = own.flatMap(networkGroupKeys);
    const keys = signed.length ? [...new Set([...own, ...groups.map((g) => `signed-${g}`)])] : [...new Set([...own, ...groups])];
    const unsigned = !signed.length && keys.length > 0;
    // Below the contention point a caller is counted but never refused for
    // its share; past it, each key is held to its part of the reserve.
    const contended = cur.count >= registryContentionPoint(max);
    let lastNewcomer = false;
    if (contended) {
      const part = registryCallerReserveMax(max);
      if (keys.some((k) => (cur.callers.get(k) || 0) >= registryKeyReserveMax(k, max))) {
        throw Object.assign(new Error(`Lookups to this registry's RDAP service (${host}) are near this service's daily limit, and this caller has used its part of what is left (${part}), so this one was not sent; retry after 00:00 UTC (in ${retryAfter}s)`), { statusCode: 429, retryAfter, attribution: "ours", registryCallerDailyLimit: true });
      }
      // The last part of the day: an unsigned call takes a lookup there only
      // as a newcomer (none of its keys looked anything up today), and
      // newcomers take at most half of it.
      if (unsigned && cur.count >= max - registryLastPart(max)) {
        const newcomer = keys.every((k) => !cur.seen.has(k));
        if (!newcomer || cur.lastUnsigned >= registryLastPartUnsigned(max)) {
          throw Object.assign(new Error(`Lookups to this registry's RDAP service (${host}) are at the end of this service's daily limit, and what is left is kept for callers with no lookup today and for signed callers, so this one was not sent; retry after 00:00 UTC (in ${retryAfter}s)`), { statusCode: 429, retryAfter, attribution: "ours", registryCallerDailyLimit: true, registryLastPart: true });
        }
        lastNewcomer = true;
      }
    }
    cur.count++;
    for (const k of (contended ? keys : [])) cur.callers.set(k, (cur.callers.get(k) || 0) + 1);
    if (unsigned) for (const k of keys) cur.seen.set(k, (cur.seen.get(k) || 0) + 1);
    if (lastNewcomer) cur.lastUnsigned++;
    days.set(host, cur);
    if (days.size > 500) for (const [h, v] of days) { if (v.day !== day) days.delete(h); }
    return { cur, keys: contended ? keys : [], seen: unsigned ? keys : [], lastNewcomer };
  }

  async function pace(host) {
    if (!(paceMs > 0)) return;
    const t = Date.now();
    const slot = Math.max(t, nextSlot.get(host) || 0);
    const wait = slot - t;
    if (wait > PACE_MAX_WAIT_MS || (wait > 0 && capByCeiling(wait) < wait)) {
      // Our own pacing, not the registry's: nothing was sent.
      const retryAfter = Math.max(1, Math.ceil(wait / 1000));
      throw Object.assign(new Error(`Lookups to this registry's RDAP service (${host}) are paced, and this one would wait ${wait > PACE_MAX_WAIT_MS ? `more than ${PACE_MAX_WAIT_MS / 1000} s` : "past this call's time limit"}, so it was not sent; retry in ${retryAfter}s`), { statusCode: 503, retryAfter, attribution: "ours" });
    }
    nextSlot.set(host, slot + paceMs);
    if (nextSlot.size > 500) for (const [h, at] of nextSlot) { if (at < t) nextSlot.delete(h); }
    if (slot > t) await new Promise((r) => setTimeout(r, slot - t));
    // A timer that fired late moved this lookup's leave time, not the next
    // one's slot: the gap is held to the time each one actually leaves, so a
    // late wake never sends two lookups closer than paceMs.
    for (let gap = (lastLeft.get(host) ?? -Infinity) + paceMs - Date.now(); gap > 0; gap = (lastLeft.get(host) ?? -Infinity) + paceMs - Date.now()) {
      await new Promise((r) => setTimeout(r, gap));
    }
    const left = Date.now();
    lastLeft.set(host, left);
    if ((nextSlot.get(host) || 0) < left + paceMs) nextSlot.set(host, left + paceMs);
    if (lastLeft.size > 500) for (const [h, at] of lastLeft) { if (at + paceMs < left) lastLeft.delete(h); }
  }

  /** Take one lookup's place for `host`: the daily ceiling first, then the
   *  pacing queue. Throws a 503 (attribution ours) when the lookup is not to
   *  be sent. */
  async function admit(host) {
    const place = admitDaily(host);
    try { await pace(host); } catch (err) {
      // Not sent: the place in the day's count and the caller's share is given back.
      if (place) {
        if (place.cur.count > 0) place.cur.count--;
        for (const k of place.keys) { const n = place.cur.callers.get(k) || 0; if (n > 1) place.cur.callers.set(k, n - 1); else place.cur.callers.delete(k); }
        for (const k of place.seen) { const n = place.cur.seen.get(k) || 0; if (n > 1) place.cur.seen.set(k, n - 1); else place.cur.seen.delete(k); }
        if (place.lastNewcomer && place.cur.lastUnsigned > 0) place.cur.lastUnsigned--;
      }
      throw err;
    }
  }

  const today = (host) => { const c = days.get(host); return c && c.day === Math.floor(now() / DAY_MS) ? c : null; };
  return { admit, _count: (host) => today(host)?.count || 0, _callerCount: (host, key) => today(host)?.callers.get(key) || 0 };
}

/** The limits every production RDAP lookup shares. */
export const registryLimits = createRegistryLimits();
