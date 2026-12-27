// The optional push channel: one JSON POST to an address the owner supplies,
// for the few alarms that should reach a person in minutes (production not
// answering, and the checks about money). Off unless ALERT_WEBHOOK_URL is set
// on this Worker (a secret: such an address usually carries its own key).
//
// What is sent is built here from fixed words only: which check, whether its
// issue opened or closed, and when. Never a reading's detail, an amount, an
// address, a buyer, a token or anything read from production: the detail stays
// in the Worker's own log and on the operator surfaces. The receiver gets the
// same thing a reader of the public issue list sees, sooner.
//
// One POST per run at most, whatever the number of alarms (an invocation may
// make 50 subrequests; the run gives up one issue write for it, so the worst
// case does not grow). A POST that fails is logged by status only and changes
// nothing else: the issue is still the record.

import { TITLE_PREFIX } from "./previous-issue-titles.js";

export const PUSH_SOURCE = "agent402-status-probe";
export const DOWN_CHECK = "availability";

/** The money checks that are pushed, by check name (the part of the issue
 *  title after the prefix). scripts/test-push-alert.js holds every name here
 *  to an alarm the Worker has. */
export const MONEY_CHECKS = Object.freeze([
  // owed to a buyer, or charged without an answer
  "refunds", "credits-refund", "credits-top-up", "charged-failure", "payment-call-outcome",
  // the chain and the books
  "payment-reconciliation", "payment-reconciliation-window", "late-settlements", "arc-settlements", "gateway-settlements",
  "settle-failures", "unsettled-reports", "unpaid-batches", "settlement-age", "ledger-rows",
  // money going out
  "outbound-payments", "router-spend", "external-spend", "upstream-ceiling", "direct-upstream-spend",
  // wallets and accounts that stop a rail when they run dry
  "buyer-wallet", "evm-buyer-wallets", "solana-buyer-wallet", "algorand-buyer-wallet", "tempo-buyer-wallet",
  "subscription-gas-sponsor", "stellar-fee-account", "facilitator-funds", "facilitator-funds (b)", "facilitator-funds (c)",
  "facilitator-funds (d)", "lightning-balance", "robinhood-settler", "gateway-credits",
]);
const MONEY = new Set(MONEY_CHECKS);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const MAX_PUSH_EVENTS = 20;
const PUSH_TIMEOUT_MS = 5000;

/** The address to post to, or null (off): an https URL, or plain http to a
 *  loopback host (a local stub). Unset, empty, or anything else is off. */
export function pushAlertUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol === "https:") return u.href;
  if (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname)) return u.href;
  return null;
}

/** The kind a title is pushed as: "production-down", "money", or null (not pushed). */
export function pushKind(title) {
  const t = String(title || "");
  if (!t.startsWith(TITLE_PREFIX)) return null;
  const check = t.slice(TITLE_PREFIX.length);
  return check === DOWN_CHECK ? "production-down" : MONEY.has(check) ? "money" : null;
}

/** What one run's results push: [{ event: "opened"|"closed", check, kind }].
 *  outage is syncOutage's answer, alarms is syncAlarms's. */
export function pushEvents({ outage = null, alarms = null, downTitle = `${TITLE_PREFIX}${DOWN_CHECK}` } = {}) {
  const out = [];
  const add = (event, title) => {
    const kind = pushKind(title);
    if (kind && out.length < MAX_PUSH_EVENTS) out.push({ event, check: String(title).slice(TITLE_PREFIX.length), kind });
  };
  if (["opened", "reopened", "commented"].includes(outage?.action)) add("opened", downTitle);
  if (outage?.action === "closed") add("closed", downTitle);
  for (const t of [...(alarms?.opened || []), ...(alarms?.commented || [])]) add("opened", t);
  for (const t of alarms?.closed || []) add("closed", t);
  return out;
}

const sentence = (e) => (e.kind === "production-down"
  ? (e.event === "opened" ? "production is not answering" : "production is answering again")
  : (e.event === "opened" ? `the money check "${e.check}" needs review` : `the money check "${e.check}" passed again`));

/** The JSON body: fixed words, the events, the time, and where the issues are. */
export function pushPayload(events, { now = new Date().toISOString(), repo = "" } = {}) {
  const list = events.slice(0, MAX_PUSH_EVENTS).map((e) => ({ event: e.event, check: e.check, kind: e.kind }));
  const text = `Agent402: ${list.map(sentence).join("; ")}.`;
  return {
    source: PUSH_SOURCE,
    at: now,
    // Two names for the same line: receivers that show a message read one or the other.
    text,
    content: text,
    events: list,
    ...(repo ? { issues: `https://github.com/${repo}/issues` } : {}),
  };
}

/**
 * Send one run's events. Never throws.
 * @returns {Promise<{sent:boolean, status?:number, events:number, error?:string}>}
 */
export async function sendPushAlert(url, events, { now, repo, fetchImpl = fetch, timeoutMs = PUSH_TIMEOUT_MS } = {}) {
  if (!url || !Array.isArray(events) || events.length === 0) return { sent: false, events: 0 };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    // A redirect is not followed: the body goes to the address the owner set and nowhere else.
    const r = await fetchImpl(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/json", "User-Agent": PUSH_SOURCE }, body: JSON.stringify(pushPayload(events, { now, repo })), signal: ctl.signal });
    try { await r.body?.cancel(); } catch { /* nothing to release */ }
    return { sent: r.status >= 200 && r.status < 300, status: r.status, events: events.length };
  } catch (e) {
    // The error's name only: a fetch error's message can quote the address.
    return { sent: false, events: events.length, error: e?.name === "AbortError" ? "timeout" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}
