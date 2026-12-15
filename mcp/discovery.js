// Discovery reads (the catalog, /api/find, skill packs, leaderboards, a
// proof-of-work challenge) settle nothing, so a 503 the server sheds under
// load is safe to repeat. It is retried only when it names its own delay
// (a Retry-After header or a retryAfterSeconds body field), at most
// DISCOVERY_ATTEMPTS tries in all, each wait capped at DISCOVERY_MAX_WAIT_MS.
// A paid or priced call never goes through here: a repeat of one could settle
// twice.
import { distrustFetch } from "./networks.js";

export const DISCOVERY_ATTEMPTS = 3;
export const DISCOVERY_MAX_WAIT_MS = 5000;
// The most bytes a response from the server is read to, the ceiling
// agent402-client reads an answer under (its DEFAULT_MAX_RESPONSE_BYTES,
// 96 MB): a larger one is refused as it arrives, never held whole. Every read
// of a body goes through boundedBytesOf, a shed 503's retry hint included.
export const READ_MAX_BYTES = 96 * 1024 * 1024;
export async function boundedBytesOf(r) {
  const tooLarge = (n) => Object.assign(new Error(`The answer is larger than ${READ_MAX_BYTES} bytes (${n} bytes read or declared), so it was not read.`), { code: "RESPONSE_TOO_LARGE", status: r?.status });
  const declared = Number(r?.headers?.get?.("content-length"));
  // A cancel is not awaited: on a clone (a tee) it settles only once the
  // other branch is read or canceled too, and the refusal must not wait.
  const drop = (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* already gone */ } };
  if (Number.isFinite(declared) && declared > READ_MAX_BYTES) {
    try { drop(r.body?.cancel?.()); } catch { /* already gone */ }
    throw tooLarge(declared);
  }
  const reader = r?.body && typeof r.body.getReader === "function" ? r.body.getReader() : null;
  if (!reader) {
    const whole = new Uint8Array(await r.arrayBuffer());
    if (whole.length > READ_MAX_BYTES) throw tooLarge(whole.length);
    return whole;
  }
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > READ_MAX_BYTES) {
      try { drop(reader.cancel()); } catch { /* already gone */ }
      throw tooLarge(received);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(received);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return all;
}
// A JSON body parsed after a read under READ_MAX_BYTES (a response with no
// body stream and no arrayBuffer, a stub, is read with its own json()).
export async function jsonOf(r) {
  if (!(r?.body && typeof r.body.getReader === "function") && typeof r?.arrayBuffer !== "function") return r.json();
  return JSON.parse(new TextDecoder().decode(await boundedBytesOf(r)));
}
// A text body (a failed answer's) read under READ_MAX_BYTES the same way (a
// stub with no body stream and no arrayBuffer is read with its own text()).
export async function bodyTextOf(r) {
  if (!(r?.body && typeof r.body.getReader === "function") && typeof r?.arrayBuffer !== "function") return typeof r?.text === "function" ? String(await r.text()) : "";
  return new TextDecoder().decode(await boundedBytesOf(r));
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Discovery reads go through the distrusted-intermediate refusal (networks.js).
const ownFetch = distrustFetch();

/** The wait (ms) a shed 503 asks for, or null when `r` is not one. */
export async function shedRetryWaitMs(r, maxWaitMs = DISCOVERY_MAX_WAIT_MS) {
  if (!r || r.status !== 503) return null;
  const header = r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
  let seconds = header != null && String(header).trim() !== "" ? Number(header) : NaN;
  if (!Number.isFinite(seconds)) {
    try {
      const body = await jsonOf(typeof r.clone === "function" ? r.clone() : r);
      seconds = Number(body && body.retryAfterSeconds);
    } catch { seconds = NaN; }
  }
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, maxWaitMs);
}

/**
 * Fetch a discovery surface, retrying a shed 503. Resolves with the last
 * response (2xx or not) and how many attempts it took; the caller decides how
 * to report a failure, naming the surface and `res.status`.
 */
export async function fetchDiscovery(url, init, { fetchImpl = ownFetch, sleep = sleepMs, attempts: max = DISCOVERY_ATTEMPTS } = {}) {
  let res;
  let attempts = 0;
  for (;;) {
    attempts++;
    res = await fetchImpl(url, init);
    if (res.ok || attempts >= max) return { res, attempts };
    const wait = await shedRetryWaitMs(res);
    if (wait == null) return { res, attempts };
    await sleep(wait);
  }
}

/** "HTTP 503 from /api/find after 3 attempts": the tail of a discovery failure. */
export function discoveryFailure(url, res, attempts) {
  const path = (() => { try { return new URL(String(url)).pathname; } catch { return String(url).split("?")[0]; } })();
  return `HTTP ${res.status} from ${path}${attempts > 1 ? ` after ${attempts} attempts` : ""}`;
}

/** GET JSON from a discovery surface; throws `${label} failed: HTTP <status> from <path>[ after N attempts]`. */
export async function getDiscoveryJson(label, url, init, opts) {
  const { res, attempts } = await fetchDiscovery(url, init, opts);
  if (!res.ok) {
    const err = new Error(`${label} failed: ${discoveryFailure(url, res, attempts)}`);
    err.status = res.status;
    err.attempts = attempts;
    throw err;
  }
  return jsonOf(res);
}
