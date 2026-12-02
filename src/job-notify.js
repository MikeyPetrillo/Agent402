// A job-done notice: one signed POST to a URL the caller names when a long
// run (an async job, src/async-jobs.js, or an MCP task, src/mcp-tasks.js)
// reaches a final state, so a client can stop polling. Off unless
// JOB_NOTIFY=on (exactly).
//
// HOW A CALLER ASKS: an https URL in the X-Agent402-Notify-Url header beside
// Prefer: respond-async, or in _meta["org.agent402/notify-url"] on a
// tools/call the connector runs as a task. The URL is checked before the job
// is made (https, no credentials, at most MAX_URL_CHARS, a host that resolves
// to public addresses only), so a refused URL refuses the call before anything
// runs or is charged. The answer that hands back the job (the 202, or the
// CreateTaskResult's _meta) carries the secret the notice is signed with.
//
// WHAT IS SENT: { event, kind, id, status, statusUrl?, finishedAt }, never the
// result, which stays behind the job's own bearer id. Signed like a price
// webhook (src/price-webhooks.js): X-Agent402-Signature t=<unix>,v1=<HMAC>.
//
// OUTBOUND RULES: every attempt goes through the fetch guard's probePublicUrl
// (the host resolved and refused when private, the connection re-checked, no
// redirect followed: a 3xx is a failed attempt). One attempt per final state,
// retried on RETRY_DELAYS_MS on anything but a 2xx or a 410; a 410 ends it.
//
// EMAIL: a caller may ask for one email instead of (or beside) a URL:
// `notifyEmail` in the REST body or the connector's tool arguments (taken out
// before the tool sees its input), the X-Agent402-Notify-Email header, or
// _meta["org.agent402/notify-email"]. ONLY TO A PROVEN ADDRESS: the mail goes
// to the email on the card-credits balance whose key pays the call (the
// address its card checkout gave, where its receipts already go; presenting
// the key is the proof of holding that balance), and nowhere else. The caller
// asks with `true` (or "account"), or names that same mailbox; any other
// address, or a call not paid by such a key (a wallet, proof of work, an MCP
// task), is refused before anything runs, and the refusal never says which
// address is on file. Never echoed in an answer, a log or a listing. One plain message when the run
// ends (the id, the final status, the result's link when there is one; never
// the result), sent through the server's transactional mail path
// (src/email.js), retried on MAIL_RETRY_DELAYS_MS. Sending is bounded per
// address and per client address (MAIL_LIMITS; an IPv6 client by its /64, the
// key every per-address bound uses, src/rate-limit.js limiterKey) so a third
// party's inbox is not flooded: past a bound the call still runs and is never
// refused, only the mail is not sent, and the answer says so. A mail that
// fails never fails the job and charges nothing. Each mail carries a "stop
// emails to this address" link (src/job-notify-stops.js): the address's keyed
// hash goes on a stop list that is read before every send, and a list that
// cannot be read sends nothing.
//
// ONLY A RUN THAT PASSED ITS GATE: a URL or an address is held from the job's
// creation, but nothing is sent unless the run was admitted: its paid handler
// started (the payment, or the proof of work, was verified by the gate:
// src/job-progress.js reportHandlerStarted), or its loopback answered a served
// 200. A job made from a payment header that the gate then refused (a forged
// or undecodable one) ends with no notice and no mail. The runners call
// admit(id) (src/async-jobs.js, src/mcp-http.js).
//
// RETENTION: the URL (and an address) is held in this process's memory only, never in the job
// record or the state database, and is deleted when its delivery ends (sent,
// 410, or out of retries), when the job is canceled, or when the job's record
// expires, whichever comes first. A run cut off by a restart is resolved
// failed by the next boot, which holds no URL for it: no notice is sent then.
import { createHmac } from "node:crypto";
import { assertPublicUrl, probePublicUrl } from "./tools/fetch-guard.js";
import { parseTarget, signatureFor, signingKeyOf, isDocumentationHost, SIGNATURE_HEADER, SIGNATURE_SCHEME, EVENT_HEADER, DELIVERY_HEADER } from "./price-webhooks.js";
import { limiterKey } from "./rate-limit.js";
import { stopLinkParts, STOP_PATH } from "./job-notify-stops.js";
import { mailboxKey } from "./mailbox-key.js";

export const NOTIFY_HEADER = "x-agent402-notify-url";
export const NOTIFY_META = "org.agent402/notify-url";
export const NOTIFY_RESULT_META = "org.agent402/notify";
export const EVENT_JOB_FINISHED = "job.finished";
export const DELIVERY_TIMEOUT_MS = 4_000;
export const RETRY_DELAYS_MS = Object.freeze([10_000, 60_000, 5 * 60_000]);
export const MAX_PENDING = 2_000;
export const DELIVERY_USER_AGENT = "agent402-job-notify/1";
export const NOTIFY_EMAIL_HEADER = "x-agent402-notify-email";
export const NOTIFY_EMAIL_META = "org.agent402/notify-email";
export const NOTIFY_EMAIL_FIELD = "notifyEmail";
export const MAIL_RETRY_DELAYS_MS = Object.freeze([60_000, 5 * 60_000]);
/** Sends per window: per address, and per client address that asks. */
export const MAIL_LIMITS = Object.freeze({ perAddressHour: 2, perAddressDay: 5, perClientHour: 10, perClientDay: 30 });
const HOUR_MS = 60 * 60_000, DAY_MS = 24 * HOUR_MS;
const MAX_KEYS = 20_000;
// Lengths are checked before the pattern, which then reads a bounded string.
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[^\s@<>"]{2,}$/;
/** One address, syntax-checked; null when it is not one. */
export function checkedEmail(raw) {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  if (!e || e.length > 254 || /[,;\s]/.test(e)) return null;
  return EMAIL_RE.test(e) ? e : null;
}

/** The rollout switch: JOB_NOTIFY=on (exactly). */
export const jobNotifyEnabled = (env = process.env) => String(env.JOB_NOTIFY || "").trim() === "on";

export function notifySecretFor(signingKey, id) {
  return `a402jobsec_${createHmac("sha256", String(signingKey)).update(`job-notify-secret|${id}`).digest("hex")}`;
}

/** A refusal reads as one sentence: capitalized, ending in sentence
 *  punctuation, so a caller can join it to a following sentence (the
 *  "Nothing was charged." the async and task paths append). */
export function asSentence(message) {
  const text = String(message ?? "").trim();
  if (!text) return text;
  const head = text[0].toUpperCase() + text.slice(1);
  return /[.!?]$/.test(head) ? head : `${head}.`;
}

/** The refusal for an address the caller has not proven: names no address. */
export const PROVEN_ONLY = (field) => `"${field}" sends one email only to the address on the card-credits balance that pays this call: pay with that balance's key and send "${field}": true. Otherwise poll the job, or name an https notify URL`;

function refuse(message, statusCode = 400) {
  return Object.assign(new Error(asSentence(message)), { statusCode });
}

export function createJobNotices({
  env = process.env,
  signingKey = signingKeyOf(env),
  enabled = jobNotifyEnabled(env),
  send = (url, init) => probePublicUrl(url, { ...init, timeoutMs: DELIVERY_TIMEOUT_MS, userAgent: DELIVERY_USER_AGENT }),
  check = (url) => assertPublicUrl(url),
  now = () => Date.now(),
  retryDelaysMs = RETRY_DELAYS_MS,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer = (t) => clearTimeout(t),
  maxPending = MAX_PENDING,
  log = console.log,
  baseUrl = String(env.BASE_URL || "https://agent402.tools").replace(/\/+$/, ""),
  mailEnabled = async () => (await import("./email.js")).emailEnabled(),
  sendMail = async (msg) => (await import("./email.js")).sendEmail(msg),
  mailRetryDelaysMs = MAIL_RETRY_DELAYS_MS,
  mailLimits = MAIL_LIMITS,
  isStopped = async (token) => (await import("./job-notify-stops.js")).jobNotifyStops().isStopped(token),
} = {}) {
  // id -> { to, kind, statusUrl, expiresAt, timer, delivering }: the address
  // lives here only, until its one message is sent or given up.
  const mails = new Map();
  // keyed digest -> send times, for the per-address and per-client bounds.
  const sendTimes = new Map();
  const limitKey = (kind, v) => `${kind}:${createHmac("sha256", String(signingKey || "job-notify")).update(`job-notify-limit|${kind}|${v}`).digest("hex").slice(0, 32)}`;
  function recent(key) {
    const t = now();
    const list = (sendTimes.get(key) || []).filter((x) => t - x < DAY_MS);
    if (list.length) sendTimes.set(key, list); else sendTimes.delete(key);
    return { hour: list.filter((x) => t - x < HOUR_MS).length, day: list.length };
  }
  function count(key) {
    const list = sendTimes.get(key) || [];
    list.push(now());
    sendTimes.delete(key);
    sendTimes.set(key, list);
    while (sendTimes.size > MAX_KEYS) sendTimes.delete(sendTimes.keys().next().value);
  }
  // id -> { url, host, kind, statusUrl, expiresAt, timer, delivering }
  const pending = new Map();

  function sweep() {
    const t = now();
    for (const [id, e] of pending) if (t >= e.expiresAt) drop(id);
    for (const [id, m] of mails) if (t >= m.expiresAt) dropMail(id);
    // A counter lasts one day: a key with no send inside it is deleted.
    for (const [key, list] of sendTimes) if (!list.some((x) => t - x < DAY_MS)) sendTimes.delete(key);
  }
  const overLimit = (a, c) => {
    const ra = recent(a), rc = recent(c);
    return ra.hour >= mailLimits.perAddressHour || ra.day >= mailLimits.perAddressDay || rc.hour >= mailLimits.perClientHour || rc.day >= mailLimits.perClientDay;
  };
  /** The run passed its gate (its handler started, or it answered a served
   *  200). Only now does its email count against the address's and the
   *  client's send bounds, so a call the gate refuses (a forged payment
   *  header) spends nothing of either; past a bound by now, it is not sent. */
  function admit(id) {
    const e = pending.get(id); if (e) e.admitted = true;
    const m = mails.get(id);
    if (m && !m.admitted) {
      if (overLimit(m.limitKeys[0], m.limitKeys[1])) { dropMail(id); return; }
      count(m.limitKeys[0]); count(m.limitKeys[1]);
      m.admitted = true;
    }
  }
  function dropMail(id) {
    const m = mails.get(id);
    if (!m) return;
    if (m.timer) clearTimer(m.timer);
    m.to = null;
    mails.delete(id);
  }
  function drop(id) {
    const e = pending.get(id);
    if (!e) return;
    if (e.timer) clearTimer(e.timer);
    pending.delete(id);
  }

  /** Check a caller's URL before anything runs. Resolves { url, host };
   *  throws a 400 (bad or private URL) or 503 (not offered now). */
  async function validate(raw, field = "notify URL") {
    if (!enabled) throw refuse(`A ${field} was sent, but job-done notices are not offered on this server; send the call without it and poll the job instead.`);
    if (!signingKey) throw refuse("Job-done notices are not available right now; send the call without a notify URL and poll the job instead.", 503);
    let target;
    try { target = parseTarget(raw); } catch (e) { throw refuse(String(e.message || "").replace(/"url"/g, `the ${field}`)); }
    if (!isDocumentationHost(target.host)) {
      try { await check(target.url); } catch { throw refuse(`The ${field} must name a public https host (it does not resolve, or resolves to a private address).`); }
    }
    sweep();
    if (pending.size >= maxPending) throw refuse("Too many job-done notices are waiting right now; send the call without a notify URL and poll the job, or retry shortly.", 503);
    return target;
  }

  /** Hold a checked URL for a job; returns what the caller is told. */
  function register(id, target, { kind = "job", statusUrl = null, ttlMs } = {}) {
    drop(id);
    pending.set(id, { url: target.url, host: target.host, kind, statusUrl, expiresAt: now() + Math.max(0, Number(ttlMs) || 0), timer: null, delivering: false, admitted: false });
    return {
      url: target.url,
      event: EVENT_JOB_FINISHED,
      secret: notifySecretFor(signingKey, id),
      signature: { header: SIGNATURE_HEADER, scheme: SIGNATURE_SCHEME },
      note: "One signed POST when the run reaches a final state (completed, failed), sent only once the payment or proof of work is accepted; the result itself stays behind the job id.",
    };
  }

  /** Check an email request before anything runs: the proven address it
   *  sends to (`accountEmail`, the email on the credits balance paying the
   *  call), or a 400 when notices are not offered, the value is not one
   *  address, or there is no proven address it matches. Never echoes either. */
  function validateEmail(raw, field = "notifyEmail", { accountEmail = null } = {}) {
    if (!enabled) throw refuse(`"${field}" was sent, but job-done notices are not offered on this server; send the call without it and poll the job instead.`);
    const asked = raw === true || (typeof raw === "string" && /^\s*(?:account|true)\s*$/i.test(raw));
    const to = asked ? null : checkedEmail(raw);
    if (!asked && !to) throw refuse(`"${field}" must be true, or one email address.`);
    const proven = checkedEmail(accountEmail);
    if (!proven || (to && mailboxKey(to) !== mailboxKey(proven))) throw refuse(PROVEN_ONLY(field));
    return proven;
  }

  /** Hold an address for a job, inside the send bounds. Resolves what the
   *  caller is told (never the address). Past a bound, or with no mail path,
   *  nothing is held and the call goes on. */
  async function registerEmail(id, to, { kind = "job", statusUrl = null, ttlMs, client = "" } = {}) {
    dropMail(id);
    let can = false;
    try { can = Boolean(await mailEnabled()); } catch { can = false; }
    if (!can || !signingKey) return { email: "not-sent", reason: "Email notices are not available on this server right now; poll the job instead." };
    sweep();
    // The address bound counts the mailbox (a "+tag" or dotted spelling of one
    // inbox is one key); the mail still goes to the address as typed.
    const a = limitKey("address", mailboxKey(to)), c = limitKey("client", limiterKey(String(client || "").trim()));
    // The bounds count admitted runs' emails (admit() counts them).
    if (overLimit(a, c) || mails.size >= maxPending) {
      return { email: "not-sent", reason: "This address, or this client, has had as many job-done emails as it may for now; the call runs as usual, so poll the job instead." };
    }
    mails.set(id, { to, kind, statusUrl, expiresAt: now() + Math.max(0, Number(ttlMs) || 0), timer: null, delivering: false, admitted: false, limitKeys: [a, c] });
    return { email: "will-send", note: "One email when the run reaches a final state, sent only once the payment or proof of work is accepted, with its id, status and, when completed, the link to its result, and a link that stops all job-done email to the address; the address is deleted once it is sent." };
  }

  /** The run reached `status`: the email, when one was asked for. Resolves
   *  "sent" | "dropped" | "expired" | "unadmitted" | "stopped" | "none"; never rejects. */
  function finishedMail(id, status) {
    const m = mails.get(id);
    if (!m || m.delivering) return Promise.resolve("none");
    m.delivering = true;
    if (!m.admitted) { dropMail(id); return Promise.resolve("unadmitted"); }
    const parts = stopLinkParts(signingKey, m.to);
    if (!parts) { dropMail(id); return Promise.resolve("stopped"); }
    const token = parts.t;
    const stopUrl = `${baseUrl}${STOP_PATH}?t=${parts.t}&s=${parts.s}`;
    const st = String(status || "");
    const link = m.statusUrl && st === "completed" ? `${baseUrl}${m.statusUrl}` : null;
    const what = m.kind === "mcp-task" ? "task" : "job";
    const lines = [
      `Your Agent402 ${what} ${id} finished with status: ${st}.`,
      link ? `Its result: ${link}` : m.kind === "mcp-task" ? "Fetch its result from the connector with tasks/get and this task id." : `Its status: ${baseUrl}${m.statusUrl || ""}`,
      "",
      `You are receiving this one message because a call to Agent402 asked to be told at this address when this ${what} finished. No other mail will be sent about it, and the address has been deleted.`,
      `To stop all job-done email to this address: ${stopUrl}`,
    ];
    const text = lines.join("\n");
    const esc = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    const html = lines.map((l) => (l ? `<p>${esc(l)}</p>` : "")).join("");
    let attempt = 0;
    return new Promise((resolve) => {
      const end = (why) => { dropMail(id); resolve(why); };
      const tryOnce = async () => {
        m.timer = null;
        if (now() >= m.expiresAt) return end("expired");
        // The stop list is read before every attempt; an unread list sends nothing.
        let stopped = true;
        try { stopped = (await isStopped(token)) !== false; } catch { stopped = true; }
        if (stopped) return end("stopped");
        let sent = false;
        try { sent = (await sendMail({ to: m.to, subject: `Agent402 ${what} finished: ${st}`, text, html, headers: { "List-Unsubscribe": `<${stopUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } })) === true; } catch { sent = false; }
        if (sent) return end("sent");
        if (attempt >= mailRetryDelaysMs.length) {
          log(`[job-notify] a ${m.kind} email notice was dropped after ${attempt + 1} attempts`);
          return end("dropped");
        }
        const wait = mailRetryDelaysMs[attempt++];
        m.timer = setTimer(() => { void tryOnce(); }, wait);
      };
      void tryOnce();
    });
  }

  /** The run reached `status`. Resolves the delivery's outcome
   *  ("sent" | "gone" | "dropped" | "expired" | "unadmitted" | "none"); never rejects. */
  function finished(id, status) {
    const e = pending.get(id);
    if (!e || e.delivering) return Promise.resolve("none");
    e.delivering = true;
    if (!e.admitted) { drop(id); return Promise.resolve("unadmitted"); }
    const finishedAt = new Date(now()).toISOString();
    const body = JSON.stringify({ event: EVENT_JOB_FINISHED, kind: e.kind, id, status: String(status || ""), ...(e.statusUrl ? { statusUrl: e.statusUrl } : {}), finishedAt });
    const secret = notifySecretFor(signingKey, id);
    let attempt = 0;
    return new Promise((resolve) => {
      const end = (why) => { drop(id); resolve(why); };
      const tryOnce = async () => {
        e.timer = null;
        if (now() >= e.expiresAt) return end("expired");
        if (isDocumentationHost(e.host)) return end("sent");
        let code = 0;
        const t = Math.floor(now() / 1000);
        try {
          const r = await send(e.url, {
            method: "POST", body,
            headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: signatureFor(secret, t, body), [EVENT_HEADER]: EVENT_JOB_FINISHED, [DELIVERY_HEADER]: `${id}-${attempt}` },
          });
          code = r?.status | 0;
          try { await r?.body?.cancel?.(); } catch { /* nothing to drain */ }
        } catch { code = 0; }
        if (code >= 200 && code < 300) return end("sent");
        if (code === 410) return end("gone");
        if (attempt >= retryDelaysMs.length) {
          log(`[job-notify] a ${e.kind} notice was dropped after ${attempt + 1} attempts`);
          return end("dropped");
        }
        const wait = retryDelaysMs[attempt++];
        e.timer = setTimer(() => { void tryOnce(); }, wait);
      };
      void tryOnce();
    });
  }

  return {
    validate, register, finished, validateEmail, registerEmail, finishedMail, admit,
    forget: (id) => { drop(id); dropMail(id); }, sweep,
    has: (id) => { sweep(); return pending.has(id); },
    hasEmail: (id) => { sweep(); return mails.has(id); },
    size: () => { sweep(); return pending.size + mails.size; },
    /** How many keyed send counters are held (after a sweep). */
    counterKeys: () => { sweep(); return sendTimes.size; },
    enabled: () => enabled,
  };
}

let instance = null;
/** The process's notices (built on first use from the environment). */
export function jobNotices() { return (instance ||= createJobNotices()); }
export function __setJobNoticesForTest(n) { instance = n; }

/** Called by the task stores on a final transition; a no-op for a run with no URL. */
export function noticeFinished(id, status) {
  if (!instance) return Promise.resolve("none");
  void instance.finishedMail(id, status);
  return instance.finished(id, status);
}
/** Called on a cancel: the caller ended the run itself, so no notice is sent. */
export function noticeForget(id) { instance?.forget(id); }
