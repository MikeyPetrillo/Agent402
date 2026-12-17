// Per-host facilitator API keys: FACILITATOR_HOST_KEYS, a comma list of
// `host=key`. A request this server makes to an x402 facilitator (verify,
// settle, /supported, and the health and gas reads of a facilitator) whose URL
// names a listed host carries `x-api-key: <key>`; a request to any other host
// carries nothing more. Unset or empty: nothing changes, and every client is
// built from the very config object it was given.
//
// The match is the URL's host name only (no port), compared case-insensitively
// and EXACTLY: no subdomain, suffix or prefix ever matches. A config that
// already sends its own x-api-key (a facilitator with a dedicated key setting)
// keeps it; the listed key is never added beside it.
//
// The key is a secret. Nothing here prints a host or a key: a malformed entry
// is named by its position in the list only (an entry written the wrong way
// round would otherwise print the key as a "host"), and the boot line counts
// the hosts. Any text a keyed facilitator sends back is scrubbed of every
// listed key before it can reach a log, an error or a 402
// (`redactFacilitatorHostKeys`), so a facilitator that echoes the header it
// was sent leaks nothing.
//
// Redirects: a request that carries a listed key never follows one. The stock
// client asks fetch to follow redirects with the headers it was given, so a
// guard on the global fetch (installed only while a key is listed) sends every
// request whose x-api-key is a listed key with `redirect: "manual"`: a 3xx is
// handed back as the answer, which the client reads as a facilitator failure
// and the settle fallback judges like any other HTTP error. A request with no
// listed key passes through untouched (the same arguments), and with nothing
// listed no guard is installed. The own-request readers here (gas, health,
// listings) send `redirect: "manual"` themselves with the key.
import { HTTPFacilitatorClient } from "@x402/core/server";

export const FACILITATOR_HOST_KEYS_VAR = "FACILITATOR_HOST_KEYS";
const HEADER = "x-api-key";
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_KEY = 4096;
const MIN_KEY = 8;
// A header value: visible ASCII, no space, no comma (the list's separator).
const KEY_SHAPE = /^[\x21-\x2b\x2d-\x7e]+$/;

function isHostName(h) {
  if (!h || h.length > 253) return false;
  if (h.startsWith("[")) return /^\[[0-9a-f:.]+\]$/.test(h);
  return h.split(".").every((label) => LABEL.test(label));
}

/**
 * Parse a FACILITATOR_HOST_KEYS value. Never throws.
 * @returns {{ keys: Map<string,string>, warnings: string[] }}
 *   warnings name an entry by its position only, never its text
 */
export function parseFacilitatorHostKeys(raw) {
  const keys = new Map();
  const warnings = [];
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) return { keys, warnings };
  text.split(",").forEach((part, i) => {
    const entry = part.trim();
    if (!entry) return;
    const n = i + 1;
    const eq = entry.indexOf("=");
    if (eq <= 0) { warnings.push(`WARNING: ${FACILITATOR_HOST_KEYS_VAR} entry ${n} is not host=key; ignored`); return; }
    const host = entry.slice(0, eq).trim().toLowerCase();
    const key = entry.slice(eq + 1).trim();
    if (!isHostName(host)) { warnings.push(`WARNING: ${FACILITATOR_HOST_KEYS_VAR} entry ${n} does not start with a bare host name (no scheme, port or path); ignored`); return; }
    if (key.length < MIN_KEY || key.length > MAX_KEY || !KEY_SHAPE.test(key)) { warnings.push(`WARNING: ${FACILITATOR_HOST_KEYS_VAR} entry ${n} has a key that is too short, too long or holds a character a header cannot carry; ignored`); return; }
    if (keys.has(host)) { warnings.push(`WARNING: ${FACILITATOR_HOST_KEYS_VAR} entry ${n} names a host an earlier entry names; the earlier one stays`); return; }
    keys.set(host, key);
  });
  return { keys, warnings };
}

let cached = { raw: undefined, parsed: { keys: new Map(), warnings: [] } };
function current(env = process.env) {
  const raw = env?.[FACILITATOR_HOST_KEYS_VAR];
  if (raw !== cached.raw) cached = { raw, parsed: parseFacilitatorHostKeys(raw) };
  return cached.parsed;
}

/** "set" when at least one usable entry is configured, else "unset". */
export function facilitatorHostKeysState(env = process.env) {
  return current(env).keys.size ? "set" : "unset";
}

/** Boot lines: the malformed entries (by position) and a count. Never a host or a key. */
export function facilitatorHostKeysBootLines(env = process.env) {
  const { keys, warnings } = current(env);
  const lines = [...warnings];
  if (keys.size) lines.push(`${FACILITATOR_HOST_KEYS_VAR}: a key is sent to ${keys.size} listed facilitator host${keys.size === 1 ? "" : "s"}`);
  return lines;
}

const headerValue = (headers, name) => {
  if (!headers) return null;
  if (typeof headers.get === "function") { try { return headers.get(name); } catch { return null; } }
  if (Array.isArray(headers)) { const hit = headers.find((h) => Array.isArray(h) && String(h[0]).toLowerCase() === name); return hit ? String(hit[1]) : null; }
  if (typeof headers === "object") { const k = Object.keys(headers).find((h) => h.toLowerCase() === name); return k ? String(headers[k]) : null; }
  return null;
};

/** True when a fetch's headers carry a listed key as x-api-key. */
export function carriesFacilitatorHostKey(input, init, env = process.env) {
  const { keys } = current(env);
  if (!keys.size) return false;
  const values = new Set(keys.values());
  const own = headerValue(init?.headers, HEADER);
  if (own !== null && values.has(own)) return true;
  if (input && typeof input === "object" && typeof input.headers?.get === "function") {
    const inReq = headerValue(input.headers, HEADER);
    if (inReq !== null && values.has(inReq)) return true;
  }
  return false;
}

let guardInstalled = false;
/**
 * Wrap the global fetch once so a request carrying a listed key never follows
 * a redirect. Installed only while a key is listed; idempotent.
 */
export function installFacilitatorKeyRedirectGuard(env = process.env) {
  if (guardInstalled || !current(env).keys.size || typeof globalThis.fetch !== "function") return false;
  const inner = globalThis.fetch;
  const guarded = function facilitatorKeyRedirectGuard(input, init) {
    if (init?.redirect !== "manual" && init?.redirect !== "error" && carriesFacilitatorHostKey(input, init)) {
      return inner.call(this, input, { ...(init || {}), redirect: "manual" });
    }
    return inner.call(this, input, init);
  };
  // The diagnostics wrapper installs itself once, judged by this mark on the
  // fetch it would wrap: keep it, so wrapping over it never doubles it.
  if (inner.__a402FacilitatorDiag) guarded.__a402FacilitatorDiag = true;
  globalThis.fetch = guarded;
  guardInstalled = true;
  return true;
}

/** fetch init additions for a request to `url`: the key header and manual redirects, or nothing. */
export function facilitatorHostKeyInit(url, existingHeaders = null, env = process.env) {
  const headers = facilitatorHostKeyHeaders(url, existingHeaders, env);
  return Object.keys(headers).length ? { headers, redirect: "manual" } : null;
}

/** The key for a URL whose host name is listed, else null. */
export function facilitatorHostKeyFor(url, env = process.env) {
  const { keys } = current(env);
  if (!keys.size || !url) return null;
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  return keys.get(u.hostname.toLowerCase()) || null;
}

const hasHeader = (headers, name) => !!headers && typeof headers === "object"
  && Object.keys(headers).some((k) => k.toLowerCase() === name);

/**
 * Headers to add to a request to `url`: `{ "x-api-key": key }` for a listed
 * host, `{}` otherwise or when `existing` already names an x-api-key.
 */
export function facilitatorHostKeyHeaders(url, existing = null, env = process.env) {
  const key = facilitatorHostKeyFor(url, env);
  if (!key || hasHeader(existing, HEADER)) return {};
  return { [HEADER]: key };
}

/**
 * A facilitator client config with the listed key added to its verify, settle
 * and supported headers. Unlisted host or nothing set: the same object back.
 */
export function withFacilitatorHostKey(config, env = process.env) {
  const key = facilitatorHostKeyFor(config?.url, env);
  if (!key) return config;
  const inner = typeof config.createAuthHeaders === "function" ? config.createAuthHeaders : null;
  return {
    ...config,
    createAuthHeaders: async () => {
      const base = inner ? await inner() : {};
      const out = { ...(base && typeof base === "object" ? base : {}) };
      for (const path of ["verify", "settle", "supported"]) {
        const h = out[path] && typeof out[path] === "object" && !Array.isArray(out[path]) ? out[path] : {};
        out[path] = hasHeader(h, HEADER) ? h : { ...h, [HEADER]: key };
      }
      return out;
    },
  };
}

/** `text` with every listed key replaced by "[redacted]". Not a string: returned as is. */
export function redactFacilitatorHostKeys(text, env = process.env) {
  if (typeof text !== "string" || !text) return text;
  const { keys } = current(env);
  if (!keys.size) return text;
  let out = text;
  for (const key of keys.values()) if (out.includes(key)) out = out.split(key).join("[redacted]");
  return out;
}

const SCRUB_FIELDS = ["message", "errorMessage", "errorReason", "invalidMessage", "invalidReason"];
function scrubFields(obj) {
  if (!obj || typeof obj !== "object") return obj;
  for (const f of SCRUB_FIELDS) {
    try { if (typeof obj[f] === "string") { const r = redactFacilitatorHostKeys(obj[f]); if (r !== obj[f]) obj[f] = r; } } catch { /* read-only field: left */ }
  }
  for (const nested of ["response", "data", "cause"]) {
    try { const v = obj[nested]; if (v && typeof v === "object" && v !== obj) for (const f of SCRUB_FIELDS) if (typeof v[f] === "string") { const r = redactFacilitatorHostKeys(v[f]); if (r !== v[f]) v[f] = r; } } catch { /* left */ }
  }
  return obj;
}

/**
 * The x402 facilitator client every facilitator this server settles through
 * is built from: the stock client, with the listed key for its host (if any)
 * and with any listed key scrubbed from what it answers or throws. With
 * nothing listed it is the stock client, config and answers unchanged.
 */
export class FacilitatorClient extends HTTPFacilitatorClient {
  constructor(config) {
    const keyed = withFacilitatorHostKey(config);
    super(keyed);
    if (keyed !== config) installFacilitatorKeyRedirectGuard();
  }
  async verify(...args) { return scrubbed(() => super.verify(...args)); }
  async settle(...args) { return scrubbed(() => super.settle(...args)); }
  async getSupported(...args) { return scrubbed(() => super.getSupported(...args)); }
}

async function scrubbed(run) {
  if (!current().keys.size) return run();
  try { return scrubFields(await run()); } catch (e) { throw scrubFields(e); }
}
