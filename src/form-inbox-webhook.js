// Form inbox webhooks: an inbox (src/form-inbox.js) may name one https URL
// that gets a signed POST for each stored submission, beside the read API
// and the daily count by email.
//
// SIGNED THE WAY PRICE WEBHOOKS ARE (src/price-webhooks.js signatureFor):
//   X-Agent402-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
//   X-Agent402-Event: form.submitted
//   X-Agent402-Delivery: <delivery id, the same on every attempt of one submission>
// The secret is derived from the form inbox key (FORM_INBOX_KEY) and the
// inbox id, so nothing secret is stored: it is shown with the read key when
// the inbox is made, and again to the read key's holder (GET /api/form-inbox/:id).
//
// OUTBOUND RULES (.claude/rules/cdn.md). The URL is checked when the inbox is
// made (https, no credentials, at most MAX_URL_CHARS, a public address through
// the fetch guard's assertPublicUrl: a 400 before anything is charged), and
// every delivery goes through probePublicUrl: the host resolved and refused
// when private, the address re-checked at connect, no redirect followed, one
// attempt held to DELIVERY_TIMEOUT_MS. A documentation host (example.com and
// the like) is accepted and never sent to.
//
// WHAT IS SENT. The submission as stored (the masks already applied: no
// removed text ever leaves), the inbox id and name, and `untrustedContent:
// true`: the fields are what a site's visitor typed.
//
// RETRIES. The first attempt starts right after the post is stored (the
// visitor's answer never waits on it); a delivery that got no 2xx is retried
// by the inbox sweep on RETRY_DELAYS_MS, then dropped (the submission stays in
// the inbox, read with the key). A 410 turns the inbox's webhook off. Each
// inbox queues at most QUEUE_MAX deliveries (past it the oldest is dropped and
// counted); a process has at most INFLIGHT_MAX attempts in flight, and one
// past it waits for its inbox's next delivered pass or the sweep. The pool is
// shared by owner (createInflight): one owner (a credits key) holds at most
// INFLIGHT_PER_OWNER of it, and only the first half of the pool takes an
// owner's second attempt, so slow receivers of one owner never hold it all.
import { createHmac } from "node:crypto";
import { signatureFor, SIGNATURE_HEADER, SIGNATURE_SCHEME, EVENT_HEADER, DELIVERY_HEADER, isDocumentationHost } from "./price-webhooks.js";
import { probePublicUrl } from "./tools/fetch-guard.js";

export const FORM_WEBHOOK_EVENT = "form.submitted";
export const MAX_URL_CHARS = 2048;
export const DELIVERY_TIMEOUT_MS = 4_000;
/** The wait before each retry (the sweep runs every ten minutes, so each is read at the next sweep past it). */
export const RETRY_DELAYS_MS = Object.freeze([10 * 60_000, 60 * 60_000, 6 * 60 * 60_000]);
export const QUEUE_MAX = 50;
export const INFLIGHT_MAX = 16;
/** Attempts in flight one owner holds at most, whatever its inboxes. */
export const INFLIGHT_PER_OWNER = 4;
/** Owners the sweep sends for at once (one attempt each at a time). */
export const SWEEP_OWNERS = 8;
/** An attempt in flight holds its queue place this long, so a second sender does not start it again. */
export const ATTEMPT_LEASE_MS = 3 * DELIVERY_TIMEOUT_MS;
/** Deliveries one inbox sends in one pass. */
export const PER_PASS_MAX = 5;
export const DELIVERY_USER_AGENT = "agent402-form-webhook/1";
export { SIGNATURE_HEADER, SIGNATURE_SCHEME, EVENT_HEADER, DELIVERY_HEADER };

const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** The webhook URL an inbox spec names, checked with no network: { url, documentation }, null for none, or a 400. */
export function parseWebhookUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw bad('"webhookUrl" must be an https URL');
  const text = raw.trim();
  if (text.length > MAX_URL_CHARS) throw bad(`"webhookUrl" is longer than ${MAX_URL_CHARS} characters`);
  let u;
  try { u = new URL(text); } catch { throw bad('"webhookUrl" must be an https URL'); }
  if (u.protocol !== "https:") throw bad('"webhookUrl" must be an https URL');
  if (u.username || u.password) throw bad('"webhookUrl" must not carry credentials (user:pass@host); check each delivery by its signature');
  if (u.hash) throw bad('"webhookUrl" must not carry a #fragment');
  return { url: u.href, documentation: isDocumentationHost(u.hostname) };
}

/** The inbox's webhook secret: derived from the form inbox key, never stored. */
export function webhookSecretFor(key, inboxId) {
  return `a402whsec_${createHmac("sha256", key).update(`form-inbox-webhook|${inboxId}`).digest("hex")}`;
}

/** What the inbox's owner is told about its webhook (the secret only where `key` is given). */
export function webhookShown(rec, { key = null } = {}) {
  const w = rec?.webhook;
  if (!w || typeof w !== "object") return null;
  return {
    url: w.url,
    event: FORM_WEBHOOK_EVENT,
    status: w.off ? "off" : w.failing ? "failing" : "on",
    ...(w.off ? { offReason: w.off } : {}),
    queued: Array.isArray(rec.hookQueue) ? rec.hookQueue.length : 0,
    dropped: Number(w.dropped) || 0,
    ...(key ? { secret: webhookSecretFor(key, rec.id) } : {}),
    signature: { header: SIGNATURE_HEADER, scheme: SIGNATURE_SCHEME },
    retries: `a delivery with no 2xx answer is retried ${RETRY_DELAYS_MS.length} times (about ${RETRY_DELAYS_MS.map((ms) => (ms >= 3_600_000 ? `${ms / 3_600_000} h` : `${ms / 60_000} min`)).join(", ")} apart), then dropped; a 410 answer turns the webhook off`,
  };
}

/** The request one delivery sends: { body, headers }. */
export function buildDelivery({ rec, sub, removed = [], key, at, attempt }) {
  const deliveryId = `fwd_${sub.id}`;
  const payload = {
    type: FORM_WEBHOOK_EVENT,
    inbox: rec.id,
    name: rec.name || null,
    deliveryId,
    attempt,
    sentAt: new Date(at).toISOString(),
    submission: { id: sub.id, at: new Date(sub.at).toISOString(), fields: sub.fields },
    ...(removed.length ? { masked: true, removed } : {}),
    untrustedContent: true,
  };
  const body = JSON.stringify(payload);
  const t = Math.floor(at / 1000);
  return {
    body,
    headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: signatureFor(webhookSecretFor(key, rec.id), t, body), [EVENT_HEADER]: FORM_WEBHOOK_EVENT, [DELIVERY_HEADER]: deliveryId },
  };
}

/** The default sender: the fetch guard, no redirect, one bounded attempt. Resolves { status }. */
export async function sendDelivery(url, { body, headers }) {
  const res = await probePublicUrl(url, { method: "POST", headers, body, timeoutMs: DELIVERY_TIMEOUT_MS, userAgent: DELIVERY_USER_AGENT });
  try { await res.body?.cancel?.(); } catch { /* nothing to release */ }
  return { status: res.status };
}

/** A process-wide count of attempts in flight, shared out by owner: an
 *  owner with none in flight takes any free place; one with some takes
 *  another only below its own cap and while half the pool is free. */
export function createInflight(max = INFLIGHT_MAX, perOwner = INFLIGHT_PER_OWNER) {
  let n = 0;
  const held = new Map(); // owner -> attempts in flight (a key only while it holds one)
  return {
    take(owner = "") {
      const mine = held.get(owner) || 0;
      if (n >= max || (mine > 0 && (mine >= perOwner || n >= max / 2))) return false;
      n++; held.set(owner, mine + 1);
      return true;
    },
    give(owner = "") {
      const mine = held.get(owner) || 0;
      if (!mine) return;
      n--;
      if (mine > 1) held.set(owner, mine - 1); else held.delete(owner);
    },
    get count() { return n; },
  };
}
