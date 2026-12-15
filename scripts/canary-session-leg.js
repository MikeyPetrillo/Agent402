// The paid canary's MPP session leg: two calls paid over the MPP `session`
// intent on Tempo (src/mpp-sessions.js) by a canary wallet of its own
// (TEMPO_SESSION_CANARY_KEY, an Actions secret the owner funds; never
// printed), when and only when production's 402 carries a tempo/session
// challenge.
//
// The leg, in order:
//   1. The route's live 402 (SESSION_LEG_PATH, a cheap own tool). No
//      tempo/session challenge: skipped, nothing recorded (the rail is off,
//      withheld by a cap, or the route is not session-eligible).
//   2. No canary session key: skipped.
//   3. The challenge must name this server's published receiving address
//      (/.well-known/x402 payment.x402.payTo, or CANARY_TEMPO_PAYTO when the
//      owner names the Tempo one), the canonical channel escrow, Tempo
//      mainnet, a per-call amount at most SESSION_LEG_MAX_CALL_USD and a
//      suggested deposit at most SESSION_LEG_MAX_DEPOSIT_USD. Anything else
//      pages: money asked for wrongly, and nothing is signed.
//   4. A stock mppx session manager (escrow and chain pinned, deposit capped)
//      opens a channel and pays one call with a voucher: 200 with a
//      Payment-Receipt. A second call on the same channel proves the
//      cumulative voucher: 200 with a receipt and a higher cumulative.
//   5. The statement (/api/mpp/session/{channelId}) must read the two calls
//      as spent, exactly.
//   6. The channel is closed cooperatively; the close must be accepted. A
//      channel left open is closed on the way out whatever happened.
// A 402 or 5xx after the channel is open pages (an accepted voucher was
// refused its call); a failure before the open (funding, the chain) warns.
//
// Connection resets (run 49254885918, 2026-12-14): the leg's first request,
// the unpaid read of SESSION_LEG_PATH, failed 12 ms after the previous leg's
// last answer with "read ECONNRESET", and the platform's HTTP log holds no
// such request (the MPP leg's own unpaid read of the same route, 200 ms later,
// is there): the canary's kept-alive socket was reset by the edge before the
// request was forwarded, so neither our server nor the Tempo chain was
// reached. The leg's three UNPAID reads (the 402, the manifest, the
// statement) carry no payment and change nothing, so each is retried once on
// a transport reset (scripts/lib/conn-retry.js). The paid calls are never
// retried: a retry would sign a new voucher. A transport error on the second
// paid call is the leg's own warn with its words, not an escaped error.
import { Challenge, Receipt } from "mppx";
import { Session } from "mppx/tempo";
import { withConnRetry, isConnectionReset } from "./lib/conn-retry.js";

// A route the server offers sessions on (src/mpp-session-slugs.js polling list),
// priced under SESSION_LEG_MAX_CALL_USD.
export const SESSION_LEG_PATH = "/api/fx-rate?from=USD&to=EUR";
export const SESSION_LEG_MAX_CALL_USD = 0.01;
export const SESSION_LEG_MAX_DEPOSIT_USD = 1;
export const SESSION_LEG_ESCROW = Session.Precompile.Constants.tip20ChannelEscrow;
export const SESSION_LEG_CHAIN_ID = 4217;
const DECIMALS = 6;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const lower = (s) => String(s || "").toLowerCase();
const usdToAtomic = (usd) => BigInt(Math.round(usd * 10 ** DECIMALS));

/** The tempo/session challenge in a WWW-Authenticate value, or null. */
export function sessionChallengeOf(www) {
  if (!www) return null;
  try {
    return Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": String(www) })).find((c) => c.method === "tempo" && c.intent === "session") || null;
  } catch { return null; }
}

/** A decimal token amount ("0.002") in base units, or null. */
export function decimalToAtomic(v) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(v ?? ""));
  if (!m) return null;
  return BigInt(m[1]) * 10n ** BigInt(DECIMALS) + BigInt((m[2] || "").padEnd(DECIMALS, "0") || "0");
}

/** Why a session challenge is not one the canary may pay, or null. Pure. */
export function sessionChallengeRefusal(ch, { payTo, maxCallUsd = SESSION_LEG_MAX_CALL_USD, maxDepositUsd = SESSION_LEG_MAX_DEPOSIT_USD } = {}) {
  const r = ch?.request || {};
  const d = r.methodDetails || {};
  if (!ADDRESS_RE.test(String(payTo || "")) || lower(r.recipient) !== lower(payTo)) return "the session challenge's recipient is not the server's published receiving address";
  if (lower(d.escrowContract) !== lower(SESSION_LEG_ESCROW)) return "the session challenge names an escrow other than the canonical channel escrow";
  if (Number(d.chainId) !== SESSION_LEG_CHAIN_ID) return "the session challenge is not on Tempo mainnet";
  if (d.feePayer) return "the session challenge asks for fee sponsorship the server does not offer";
  if (!/^\d+$/.test(String(r.amount || "")) || BigInt(r.amount) <= 0n) return "the session challenge's amount is not a positive base-units integer";
  if (BigInt(r.amount) > usdToAtomic(maxCallUsd)) return "the session challenge asks more per call than the leg's cap";
  if (r.suggestedDeposit !== undefined && (!/^\d+$/.test(String(r.suggestedDeposit)) || BigInt(r.suggestedDeposit) > usdToAtomic(maxDepositUsd))) return "the session challenge suggests a deposit above the leg's cap";
  return null;
}

/** The canary's session account from TEMPO_SESSION_CANARY_KEY, or null
 *  (unset or not a 32-byte hex key). The key is never printed. */
export async function canarySessionAccount(env = process.env) {
  const raw = String(env.TEMPO_SESSION_CANARY_KEY || "").trim();
  if (!KEY_RE.test(raw)) return null;
  const { privateKeyToAccount } = await import("viem/accounts");
  try { return privateKeyToAccount(raw); } catch { return null; }
}

/** A stock mppx session manager, pinned to the canonical escrow and Tempo
 *  mainnet, its deposit capped at the leg's deposit cap. */
export async function defaultSessionManager({ account, fetch, maxDepositUsd = SESSION_LEG_MAX_DEPOSIT_USD }) {
  const { sessionManager } = await import("mppx/client");
  return sessionManager({ account, fetch, decimals: DECIMALS, maxDeposit: String(maxDepositUsd), escrow: SESSION_LEG_ESCROW, allowedChainIds: [SESSION_LEG_CHAIN_ID] });
}

const receiptOf = (res) => {
  if (res?.receipt) return res.receipt;
  try { const h = res?.headers?.get?.("payment-receipt"); return h ? Receipt.deserialize(h) : null; } catch { return null; }
};

/**
 * Run the leg. Returns { kind: skip|ok|warn|page, detail }.
 * `accountOf()` gives the canary's session account or null; `managerOf(o)`
 * a session manager (o: { account, fetch, maxDepositUsd }).
 */
export async function runSessionLeg({ target, fetchImpl = fetch, accountOf = () => canarySessionAccount(), managerOf = defaultSessionManager, path = SESSION_LEG_PATH, maxCallUsd = SESSION_LEG_MAX_CALL_USD, maxDepositUsd = SESSION_LEG_MAX_DEPOSIT_USD, env = process.env, log = console.warn, retryPauseMs = 500 } = {}) {
  // An unpaid read, retried once on a transport reset (never a paid call).
  const unpaidRead = (url, what) => withConnRetry(() => fetchImpl(url), {
    pauseMs: retryPauseMs,
    onRetry: (e) => log(`      mpp-session: connection reset before an answer on the ${what} (${e?.cause?.code || e?.code || e?.message}); one retry`),
  });
  const r402 = await unpaidRead(`${target}${path}`, "unpaid 402 read");
  await r402.text?.().catch(() => "");
  if (r402.status !== 402) return { kind: "warn", detail: `the unpaid call answered ${r402.status}, not 402` };
  const ch = sessionChallengeOf(r402.headers.get("www-authenticate"));
  if (!ch) {
    // Sessions switched on (the status word is present) but no offer on the
    // leg's route is a drift to see, not a quiet skip.
    let on = false;
    try { on = Boolean((await (await fetchImpl(`${target}/api/gateway-status`)).json())?.mppSessions?.status); } catch { on = false; }
    if (on) return { kind: "warn", detail: `sessions are on but ${path} carries no tempo/session challenge (route not session-eligible, or a cap withheld it)` };
    return { kind: "skip", detail: "no tempo/session challenge on the 402 (off, withheld by a cap, or the route takes no sessions)" };
  }
  const account = await accountOf();
  if (!account) return { kind: "skip", detail: "no canary session key configured" };
  let payTo = String(env.CANARY_TEMPO_PAYTO || "").trim();
  if (!payTo) {
    try {
      const m = await (await unpaidRead(`${target}/.well-known/x402`, "manifest read")).json();
      payTo = typeof m?.payment?.x402?.payTo === "string" ? m.payment.x402.payTo : "";
    } catch { payTo = ""; }
    if (!ADDRESS_RE.test(payTo)) return { kind: "warn", detail: "the server's published receiving address could not be read; nothing signed" };
  }
  const refusal = sessionChallengeRefusal(ch, { payTo, maxCallUsd, maxDepositUsd });
  if (refusal) return { kind: "page", detail: refusal };
  const price = BigInt(ch.request.amount);

  const manager = await managerOf({ account, fetch: fetchImpl, maxDepositUsd });
  let closed = false;
  const opened = () => Boolean(manager.channelId);
  try {
    let first;
    try { first = await manager.fetch(`${target}${path}`); }
    catch (e) {
      if (!opened()) return { kind: "warn", detail: `the channel did not open (funding or the chain): ${String(e?.message || e).slice(0, 120)}` };
      return { kind: "warn", detail: `the first voucher errored before an answer: ${String(e?.message || e).slice(0, 120)}` };
    }
    await first.text?.().catch(() => "");
    if (first.status !== 200) {
      if (!opened()) return { kind: "warn", detail: `the channel did not open: the call answered ${first.status}` };
      return { kind: "page", detail: `an accepted session voucher was answered ${first.status}` };
    }
    if (!receiptOf(first)) return { kind: "page", detail: "the first session call's 200 carries no Payment-Receipt" };
    const channelId = manager.channelId;
    const afterFirst = manager.cumulative;
    let second;
    try { second = await manager.fetch(`${target}${path}`); }
    catch (e) {
      const why = isConnectionReset(e) ? "the connection was reset before an answer" : String(e?.message || e).slice(0, 120);
      return { kind: "warn", detail: `the second voucher on an open session got no answer (${why}); not retried, since a retry signs a new voucher` };
    }
    await second.text?.().catch(() => "");
    if (second.status !== 200) return { kind: "page", detail: `the second voucher on an open session was answered ${second.status}` };
    if (!receiptOf(second)) return { kind: "page", detail: "the second session call's 200 carries no Payment-Receipt" };
    if (!(manager.cumulative > afterFirst)) return { kind: "page", detail: "the second call did not raise the cumulative voucher" };
    let statement = null;
    try {
      const sr = await unpaidRead(`${target}/api/mpp/session/${channelId}`, "statement read");
      statement = sr.status === 200 ? await sr.json() : null;
    } catch { statement = null; }
    if (!statement) return { kind: "page", detail: "the session statement could not be read for an open channel" };
    const spent = decimalToAtomic(statement.spent);
    if (spent !== price * 2n) return { kind: "page", detail: "the session statement does not read exactly the two calls as spent" };
    let closeReceipt;
    closed = true;
    try { closeReceipt = await manager.close(); }
    catch (e) { return { kind: "page", detail: `the cooperative close was refused: ${String(e?.message || e).slice(0, 120)}` }; }
    if (!closeReceipt) return { kind: "page", detail: "the cooperative close returned no receipt" };
    return { kind: "ok", detail: `two calls on one channel at ${price} base units each, statement exact, closed`, channelId };
  } finally {
    if (!closed && opened()) { try { await manager.close(); } catch { /* the payer's own forced close is the backstop */ } }
  }
}
