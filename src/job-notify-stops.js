// The stop list for job-done email (src/job-notify.js): an address whose
// owner followed the "stop emails to this address" link in a notice gets no
// further job-done email, whoever asks for one.
//
// WHAT IS KEPT: never the address. The link carries a token that is a keyed
// hash of the address (HMAC-SHA256 under the server's signing key, the key the
// notices are signed with), and the list holds that token with the time it was
// added. Only a holder of the link (the mail's recipient) can add an address,
// since the token cannot be made without the key; a random token matches no
// address. With no signing key there is no token, and no email is sent.
//
// WHERE: the state database document JOB_NOTIFY_STOPS_DOC, or the file
// JOB_NOTIFY_STOPS_FILE without one (memory when neither). A read that fails
// is treated as "stopped" by the sender: no mail goes out on an unread list.
import { createHmac } from "node:crypto";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";

export const JOB_NOTIFY_STOPS_DOC = "job-notify-stops";
export const STOP_PATH = "/notify/stop";
/** Entries kept at most; past it a new stop is refused (and logged), never an old one dropped. */
export const STOPS_MAX = 200_000;
export const STOP_TOKEN_RE = /^[0-9a-f]{64}$/;
const EMPTY = Object.freeze({ stops: {} });

/** The stop token for an address: HMAC of the lowercased address. Null with no key. */
export function stopTokenFor(signingKey, address) {
  const key = String(signingKey || "");
  if (!key) return null;
  return createHmac("sha256", key).update(`job-notify-stop|${String(address || "").trim().toLowerCase()}`).digest("hex");
}

export function createJobNotifyStops({
  doc = createJsonDocument({ name: JOB_NOTIFY_STOPS_DOC, file: process.env.JOB_NOTIFY_STOPS_FILE || null, log: () => {} }),
  now = Date.now,
  log = console.warn,
  maxEntries = STOPS_MAX,
} = {}) {
  /** True when the token is on the list, or when the list cannot be read. */
  async function isStopped(token) {
    if (!STOP_TOKEN_RE.test(String(token || ""))) return true;
    let r;
    try { r = await doc.read(); } catch { return true; }
    if (!r?.ok) return true;
    return Object.hasOwn((r.body && r.body.stops) || {}, token);
  }
  /** Add a token. Resolves { ok, reason? }: "invalid" for a malformed token, "full" or "unavailable". */
  async function stop(token) {
    const t = String(token || "");
    if (!STOP_TOKEN_RE.test(t)) return { ok: false, reason: "invalid" };
    let full = false;
    let r = null;
    try {
      r = await doc.update((b) => {
        full = false;
        const stops = (b && b.stops) || {};
        if (Object.hasOwn(stops, t)) return SKIP_UPDATE;
        if (Object.keys(stops).length >= maxEntries) { full = true; return SKIP_UPDATE; }
        return { ...(b || {}), stops: { ...stops, [t]: now() } };
      }, { fallback: EMPTY });
    } catch { r = null; }
    if (!r?.ok) { log("[job-notify] a stop could not be recorded (the list could not be written)"); return { ok: false, reason: "unavailable" }; }
    if (full) { log(`[job-notify] ERROR the job-done email stop list is full (${maxEntries}); a stop was not recorded`); return { ok: false, reason: "full" }; }
    return { ok: true };
  }
  return { isStopped, stop };
}

let instance = null;
export function jobNotifyStops() { return (instance ||= createJobNotifyStops()); }
export function __setJobNotifyStopsForTest(s) { instance = s; }
