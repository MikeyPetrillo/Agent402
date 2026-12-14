// The stop list for job-done email (src/job-notify.js): an address whose
// owner followed the "stop emails to this address" link in a notice gets no
// further job-done email, whoever asks for one.
//
// WHAT IS KEPT: never the address. The link carries a token t, a keyed hash
// of the address (HMAC-SHA256 under the server's signing key, the key the
// notices are signed with), and a signature s = HMAC(key, "stop-mac|" + t).
// A stop is recorded only when s verifies, so only a holder of the link (the
// mail's recipient) can add a token, and a made-up token is refused with no
// write at all. With no signing key there is no link, and no email is sent.
//
// WHERE: one keyed row per token, never one document holding the list: the
// state database's records table (collection STOPS_COLLECTION, id = t) when
// one is configured, else one file per token under JOB_NOTIFY_STOPS_DIR, else
// this process's memory. A write and a lookup each touch one row, and the
// list has no size cap: it grows by one row per verified stop link. A read
// that fails is treated as "stopped" by the sender: no mail goes out on an
// unread list.
import { createHmac } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { ensurePrivateDirAsync, privateReadFileAsync, privateWriteAtomicAsync } from "./private-file.js";
import { join } from "node:path";
import { records, stateDbEnabled } from "./state-db.js";
import { signingKeyOf } from "./price-webhooks.js";
import { mailboxKey } from "./mailbox-key.js";

export const STOPS_COLLECTION = "job-notify-stops";
export const STOP_PATH = "/notify/stop";
export const STOP_TOKEN_RE = /^[0-9a-f]{64}$/;

/** The stop token for an address's mailbox (src/mailbox-key.js: a "+tag" or
 *  a Gmail dotted spelling of one inbox is the same token): HMAC of that key.
 *  Null with no key. */
export function stopTokenFor(signingKey, address) {
  const key = String(signingKey || "");
  if (!key) return null;
  return createHmac("sha256", key).update(`job-notify-stop|${mailboxKey(address)}`).digest("hex");
}
/** The link's signature over a token. Null with no key. */
export function stopMacFor(signingKey, token) {
  const key = String(signingKey || "");
  if (!key) return null;
  return createHmac("sha256", key).update(`stop-mac|${String(token || "")}`).digest("hex");
}
/** The stop link's query for an address ({ t, s }), or null with no key. */
export function stopLinkParts(signingKey, address) {
  const t = stopTokenFor(signingKey, address);
  return t ? { t, s: stopMacFor(signingKey, t) } : null;
}
function macOk(signingKey, t, s) {
  const want = stopMacFor(signingKey, t);
  if (!want || typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s)) return false;
  return secretEqual(want, s);
}

/** The keyed row store: { get(t) -> bool (throws when unreadable), put(t) }. */
export function defaultStopRows(env = process.env) {
  if (stateDbEnabled(env)) {
    return {
      backend: "pg",
      async get(t) { return (await records.get(STOPS_COLLECTION, t)) != null; },
      async put(t, at) { return records.put(STOPS_COLLECTION, t, { at }); },
    };
  }
  const dir = String(env.JOB_NOTIFY_STOPS_DIR || "").trim();
  if (dir) {
    const path = (t) => join(dir, `${t}.json`);
    return {
      backend: "file",
      async get(t) {
        try { await privateReadFileAsync(path(t)); return true; } catch (e) { if (e?.code === "ENOENT") return false; throw e; }
      },
      async put(t, at) {
        await ensurePrivateDirAsync(dir);
        await privateWriteAtomicAsync(path(t), JSON.stringify({ at })); // private to this user, never through a link
        return true;
      },
    };
  }
  const mem = new Map();
  return { backend: "memory", async get(t) { return mem.has(t); }, async put(t, at) { mem.set(t, at); return true; } };
}

export function createJobNotifyStops({
  rows = defaultStopRows(),
  signingKey = signingKeyOf(),
  now = Date.now,
  log = console.warn,
} = {}) {
  /** True when the token is on the list, or when the list cannot be read. */
  async function isStopped(token) {
    if (!STOP_TOKEN_RE.test(String(token || ""))) return true;
    try { return (await rows.get(token)) !== false; } catch { return true; }
  }
  /** Record a stop from a link. Resolves { ok, reason? }: "invalid" (a
   *  malformed token or a signature that does not verify: nothing is
   *  written) or "unavailable" (the row could not be written). */
  async function stop(token, sig) {
    const t = String(token || "");
    if (!STOP_TOKEN_RE.test(t) || !macOk(signingKey, t, sig)) return { ok: false, reason: "invalid" };
    try { await rows.put(t, now()); } catch {
      log("[job-notify] a stop could not be recorded (the row could not be written)");
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true };
  }
  /** A stop link's token and signature verify (nothing is written). */
  function linkOk(token, sig) {
    const t = String(token || "");
    return STOP_TOKEN_RE.test(t) && macOk(signingKey, t, sig);
  }
  return { isStopped, stop, linkOk, backend: rows.backend };
}

let instance = null;
export function jobNotifyStops() { return (instance ||= createJobNotifyStops()); }
export function __setJobNotifyStopsForTest(s) { instance = s; }
