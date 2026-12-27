// The settings every Agent402 package reads the same way: the address of the
// service, the prepaid credits key and the spending caps. An option passed in
// code wins; one left out is read from the environment under the names below.
//
// This file has no imports and is shipped as an identical copy by each adapter
// that does not depend on agent402-client (scripts/test-client-errors.js holds
// the copies equal).

/** The names each setting is read under. The address is read from the first of
 *  its names that is set; a cap set under both of its names takes the lower one. */
export const SETTING_NAMES = Object.freeze({
  url: Object.freeze(["AGENT402_URL", "AGENT402_BASE_URL", "AGENT402_UPSTREAM"]),
  creditsKey: Object.freeze(["AGENT402_CREDITS_KEY"]),
  maxPerCall: Object.freeze(["AGENT402_MAX_PER_CALL", "AGENT402_MAX_PER_CALL_USD"]),
  dailyLimit: Object.freeze(["AGENT402_MAX_USD_PER_DAY", "AGENT402_DAILY_LIMIT_USD"]),
});

/** A process environment variable; null where there is no process (a browser). */
export const envSetting = (name) => {
  const v = globalThis.process?.env?.[name];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
};

const withoutEndSlash = (v) => { let s = String(v); while (s.endsWith("/")) s = s.slice(0, -1); return s; };
const warnedUrls = new Set();
/** The service address: `option`, else the first of SETTING_NAMES.url that is
 *  set, else `fallback`. When two of the names hold different addresses, the
 *  one used is named once through `warn`. */
export function baseUrlSetting(option, { fallback = "https://agent402.tools", read = envSetting, warn = (m) => console.warn(m) } = {}) {
  if (option != null) return option;
  const set = SETTING_NAMES.url.map((name) => [name, read(name)]).filter(([, v]) => v != null);
  if (!set.length) return fallback;
  const [name, value] = set[0];
  if (!/^https?:\/\/[^\s]+$/i.test(value)) throw new TypeError(`${name} is not an http(s) address`);
  const base = withoutEndSlash(value);
  const others = set.slice(1).filter(([, v]) => withoutEndSlash(v) !== base).map(([n]) => n);
  if (others.length && !warnedUrls.has(name + others)) {
    warnedUrls.add(name + others);
    warn(`[agent402] ${name} and ${others.join(" and ")} name different addresses; using ${name}`);
  }
  return base;
}

// "off" is no cap, and so is 0 for a per-call cap (`zeroIsOff`); a daily cap of
// 0 lets nothing be paid. null is a value that is not a USD amount.
const capOf = (raw, zeroIsOff) => {
  const v = String(raw).trim().toLowerCase();
  if (v === "off") return Infinity;
  const n = v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? (n === 0 && zeroIsOff ? Infinity : n) : null;
};
/** The lowest cap set under `names`: a USD amount, "off", or undefined when
 *  none is set. A value that is not an amount counts as `badValue` and is
 *  named once through `warn`, so a typo never removes a cap. */
export function capSetting(names, { read = envSetting, badValue, zeroIsOff = false, warn = (m) => console.warn(m) } = {}) {
  let low;
  for (const name of names) {
    const raw = read(name);
    if (raw == null) continue;
    let n = capOf(raw, zeroIsOff);
    if (n == null) {
      warn(`[agent402] ${name} is not a USD amount or "off"; using ${badValue ? `$${badValue}` : "$0 (nothing is paid)"} until it is fixed`);
      n = badValue;
    }
    low = low === undefined ? n : Math.min(low, n);
  }
  return low === Infinity ? "off" : low;
}
/** The per-call cap: `option` when passed (null included), else the environment's. */
export const maxPerCallSetting = (option, opts = {}) => (option !== undefined ? option : capSetting(SETTING_NAMES.maxPerCall, { badValue: 5, zeroIsOff: true, ...opts }));
/** The daily cap: `option` when passed (null included), else the environment's.
 *  null is no cap. 0, and a value that is not an amount, let nothing be paid. */
export function dailyLimitSetting(option, opts = {}) {
  if (option !== undefined) return option;
  const set = capSetting(SETTING_NAMES.dailyLimit, { badValue: 0, ...opts });
  return set === undefined || set === "off" ? null : set;
}

const CREDITS_KEY_RE = /^a402_[A-Za-z0-9_-]{32,64}$/;
const WRAPPING = "\\s\"'`\u201c\u201d\u2018\u2019";
const TRIM = new RegExp(`^[${WRAPPING}]+|[${WRAPPING}]+$`, "g");
/** A credits key as people paste it: the whitespace and quotes around it and
 *  a leading "Bearer" are dropped, as the service itself reads one. */
export function creditsKeyText(value) {
  if (typeof value !== "string" || value.length > 512) return value;
  return value.replace(TRIM, "").replace(/^bearer\s+/i, "").replace(TRIM, "");
}
/** A prepaid credits key read as creditsKeyText reads it, or null for none
 *  (undefined, null or blank). Anything else that is not a key throws a
 *  TypeError that names `name` and the form of a key, never the value. */
export function normalizeCreditsKey(value, name = "creditsKey") {
  const key = creditsKeyText(value);
  if (key == null || key === "") return null;
  if (typeof key !== "string" || !CREDITS_KEY_RE.test(key)) throw new TypeError(`${name} is not a prepaid credits key (a402_ followed by 32 to 64 letters, digits, - or _)${typeof key === "string" && /\s/.test(key) ? ": it has a space or a line break inside it, so copy the key again in one piece" : ""}`);
  return key;
}
const originOf = (v) => { try { const u = new URL(String(v)); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };
/** Whether a key from the environment may be used at `baseUrl` (the address as
 *  passed in code; none is always yes): only at the hosted service, or at an
 *  address the environment itself names. */
export function envKeyGoesTo(baseUrl, { read = envSetting } = {}) {
  if (baseUrl == null) return true;
  const to = originOf(baseUrl);
  return to != null && ["https://agent402.tools", ...SETTING_NAMES.url.map((name) => read(name))].some((v) => v != null && originOf(v) === to);
}
const heldText = (name, baseUrl) => `${name} is not sent to ${originOf(baseUrl) ?? "the address passed"}, because that address was passed in code. To use a key there, pass { creditsKey }, or set the address with ${SETTING_NAMES.url[0]}`;
const warnedHeld = new Set();
/** The key a package pays with: the `creditsKey` option, else
 *  AGENT402_CREDITS_KEY when no wallet option was passed (`null` reads neither).
 *  `baseUrl` is the address as passed in code: the environment's key is not
 *  used at another host than envKeyGoesTo names, which is said once by `warn`. */
export function creditsKeySetting(option, { wallet = false, baseUrl, read = envSetting, warn = (m) => console.warn(m) } = {}) {
  if (option !== undefined) return normalizeCreditsKey(option);
  const name = SETTING_NAMES.creditsKey[0];
  const raw = wallet ? null : read(name);
  if (raw == null) return null;
  if (envKeyGoesTo(baseUrl, { read })) return normalizeCreditsKey(raw, name);
  const held = heldText(name, baseUrl);
  if (!warnedHeld.has(held)) { warnedHeld.add(held); warn(`[agent402] ${held}`); }
  return null;
}

/**
 * Whether a credits key works and what is left on it. Free: it reads
 * GET /api/credits/balance and pays nothing. Resolves to
 * `{ valid, reason, balanceUsd, message, balancePage, details }`: `valid` is
 * true for a key that pays for calls, false for one that does not (`reason`
 * says why: "not-set", "malformed", "unknown", "disabled" or "refunded"). `details`
 * is the service's own answer. An answer that is neither throws an Error with
 * its `status` and `body`; a host that does not answer throws the runtime's error.
 */
export async function readCreditsBalance({ creditsKey, baseUrl, fetchImpl = globalThis.fetch, userAgent, timeoutMs = 15_000, read = envSetting } = {}) {
  let base = String(baseUrlSetting(baseUrl, { read }));
  while (base.endsWith("/")) base = base.slice(0, -1);
  const balancePage = `${base}/credits/account`;
  const no = (reason, message, details = null) => ({ valid: false, reason, balanceUsd: null, message, balancePage, details });
  let key;
  try { key = creditsKeySetting(creditsKey, { baseUrl, read, warn: () => {} }); } catch (e) { return no("malformed", e.message); }
  if (!key && read(SETTING_NAMES.creditsKey[0]) != null && !envKeyGoesTo(baseUrl, { read })) return no("not-set", `${heldText(SETTING_NAMES.creditsKey[0], baseUrl)}.`);
  if (!key) return no("not-set", `No credits key is set: pass { creditsKey } or set ${SETTING_NAMES.creditsKey[0]}. Where credits are sold, ${base}/credits sells them by card.`);
  // The key is sent to this address only: a redirect is never followed.
  const r = await fetchImpl(`${base}/api/credits/balance`, { headers: { Accept: "application/json", Authorization: `Bearer ${key}`, ...(userAgent ? { "User-Agent": userAgent } : {}) }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  if (!body || typeof body !== "object") body = null;
  if (r.status === 401) return no("unknown", `The service does not recognize this credits key: it may be cut short, or it was revoked, refunded or replaced. Copy the whole key again, or sign in at ${balancePage}.`, body);
  const left = body?.balanceUsd == null ? NaN : Number(body.balanceUsd);
  if (!r.ok || !Number.isFinite(left)) {
    const err = new Error(`could not read the credits balance: HTTP ${r.status} from /api/credits/balance${typeof body?.error === "string" ? `: ${body.error.slice(0, 300)}` : ""}`);
    err.status = r.ok ? 502 : r.status || 502;
    err.body = body;
    err.paid = false;
    throw err;
  }
  if (body.refund) return { ...no("refunded", `This balance is closed and its refund is ${body.refund.state === "refunded" ? "done" : "being sent"}, so the key pays for nothing.`, body), balanceUsd: left };
  if (body.disabled === true) return { ...no("disabled", `This credits key is switched off. Sign in at ${balancePage} to see why.`, body), balanceUsd: left };
  return { valid: true, reason: null, balanceUsd: left, message: left > 0 ? `The key works. $${left} is left.` : `The key works, and its balance is empty. Add credits at ${balancePage} where they are on sale.`, balancePage, details: body };
}
