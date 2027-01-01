#!/usr/bin/env node
// Repay the refund ledger - every buyer who was charged and got nothing.
//
//   DRY RUN (default):  AGENT402_OPERATOR_TOKEN=… node scripts/refund-run.js
//   LIVE:               REFUND_LIVE=true … node scripts/refund-run.js
//
// Reads owed rows from /__operator/refunds.json, pays each buyer back ON THE
// CHAIN THEY PAID ON, and marks the row paid with the outbound tx. Designed to
// run from the dispatch-only refund.yml workflow, where the spending keys live
// (Actions secrets, never Railway, never local) - the production server can
// record debts but can never send money.
//
// SAFETY MODEL - money leaves a wallet here, so every rule is explicit:
//   * DRY RUN BY DEFAULT. A live run requires REFUND_LIVE=true.
//   * recipient = the ledger row's verified payer, verbatim. Addresses are
//     never case-folded (base58/base32 rails are case-sensitive) and never
//     derived from anything but the row.
//   * amount = what the payment SETTLED, read from the sale it booked
//     (saleSettledUsd on refunds.json, src/refund-settled-amount.js): a chain's
//     premium repaid, a returning wallet's discount not overpaid. A row with no
//     settled amount repays its booked priceUsd, and the plan says so. Either
//     way the amount is proven on chain before anything is sent (at least that
//     much moved from the payer to us) and held to the caps below.
//   * the ASSET comes from our own live 402: the accepts entry for that
//     network names the exact token buyers pay with, so we refund in the same
//     token, with no hand-maintained address table to rot.
//   * caps: per-refund (REFUND_MAX_EACH_USD, default $0.25) and per-run
//     (REFUND_MAX_TOTAL_USD, default $2). Over-cap rows are HELD and listed,
//     never silently skipped.
//   * synthetic rows (canary/heartbeat self-harm) are held by default -
//     refunding our own burner is churn. REFUND_INCLUDE_SYNTHETIC=true opts in.
//   * a buyer who disconnected (http 499) on a route whose effect outlives the
//     answer (hasLastingEffect in src/hangup-forgiveness.js: the route-execute
//     tiers, memory writes, attest, feedback) is held for review by default:
//     the effect was delivered before the socket closed. A reviewer who has
//     read those rows releases them with REFUND_INCLUDE_LASTING_HANGUPS=true.
//   * a disconnect booked because the hang-up forgiveness budget was spent
//     (a repeat hang-up: payer, IP or service budget), or one recorded before
//     the reason was stored, is held the same way; REFUND_INCLUDE_REPEAT_HANGUPS
//     =true releases them.
//   * a row whose note says "held for review" (a referral payment whose
//     settle is not proven as ours, one routed to another merchant, an answer
//     partly sent or whose send was not confirmed) is held in its own bucket,
//     printed with why, and released only by REFUND_INCLUDE_REVIEW_HOLDS=true
//     (the repeat hang-up switch does not release it).
//   * a chain without an implemented sender or a configured key HOLDS its
//     rows and says so. The debt stays on the ledger; nothing is written off.
//   * marking paid requires the outbound tx hash, enforced server-side too.
//   * a row is claimed (owed -> sending) before anything is broadcast, so a
//     crash after the send leaves it in `sending`, which no later run claims:
//     a rerun never sends it again. The server refuses the claim of a row
//     that is void, or whose evidence carries a void mark (a Tempo push
//     transfer claimed for the request it paid), so a voided debt is never sent.
//   * what a send needs is read BEFORE the claim (prepare: balances, the
//     payer's token account, and on EVM chains the gas estimate against the
//     wallet's native balance), so a wallet that cannot pay leaves the row
//     owed. A send that still fails before anything is broadcast (building,
//     signing, or a node refusing the bytes for lack of funds) releases the
//     claimed row back to owed with the reason as its note; a failure after
//     the broadcast leaves it `sending` for a human, as before.
//   * Tempo and Solana repayments are also proven OUTBOUND before the row is
//     marked paid: the same on-chain check (src/payment-verify.js) is run on
//     the refund itself, from our sending wallet to the payer, for at least
//     the amount. A send that cannot be proven yet stays `sending` for a
//     human; it is never re-sent.
//
// CASHCAT (Robinhood Chain, src/cashcat-accept.js): a row whose payment the
// chain shows in CASHCAT (no USDG moved; the CASHCAT Transfer from the payer
// to our payTo in that transaction) is repaid IN CASHCAT, the exact base
// units that transaction moved, only while REFUND_CASHCAT=on and the refund
// wallet (REFUND_EVM_KEY) holds that much CASHCAT: the sale's CASHCAT is held
// by the treasury, whose key is never in this process, so a person moves
// CASHCAT to the refund wallet first. Off (the default), such a row is held
// unverified with that reason, still owed, never repaid in USDG. The caps
// read the row's priceUsd, the USD price the sale was made at.
//
// Chain support: EVM rails (one key, REFUND_EVM_KEY), Stellar
// (REFUND_STELLAR_SECRET, classic payment + "agent402 refund" memo), Algorand
// (REFUND_ALGORAND_MNEMONIC, ASA transfer + note), Tempo (REFUND_TEMPO_KEY, a
// TIP-20 transferWithMemo in the currency the buyer paid with, read from the
// payment itself and limited to the currencies our live challenge offers) and
// Solana (REFUND_SOLANA_KEY, an SPL USDC transfer + memo to the payer's
// existing USDC account).

import { pathToFileURL } from "node:url";
import { createHash, createHmac } from "node:crypto";
import { hasLastingEffect } from "../src/hangup-forgiveness.js";
import { EVM_RPCS } from "../src/evm-rpcs.js";
import { RETIRED_RAILS } from "../src/rails.js";
import { TEMPO_DOLLAR_TOKENS } from "../src/tempo-currencies.js";
import { USDC_DOMAIN_BY_NETWORK } from "../src/evm-usdc-domain.js";
import { usdToBaseUnits } from "../src/base-units.js";
import { BNB_CAIP2, BNB_TOKENS } from "../src/bnb-rail.js";
import { alchemyRpcFor } from "../src/rpc-terms.js";
import { isGatewayWire } from "../src/gateway-wire.js";
import { ALGORAND_MAINNET_CAIP2, canonicalAvmNetwork } from "../src/avm-network.js";
import { withoutUrls, rpc as verifyRpc, evmTransferredInReceipt } from "../src/payment-verify.js";
import { installPublicLog, isPublicLog } from "./lib/public-log.js";
import { listedForReport } from "../src/refund-dormancy.js";
import { isLargeCrawlUnreadRefund, CRAWL_LARGE_MAX_QUOTE_USD, LARGE_CRAWL_UNREAD, crawlRemainderBaseOf, crawlProofBaseOf, isUnreadShareSlug } from "../src/tools/crawl-large-price.js";
import { tokenAccountsByOwner } from "../src/solana-token-accounts.js";
// Under PUBLIC_LOG=1 (set by the workflow: its log is public) dollar figures print as words.
installPublicLog();

const GATEWAY_TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const UNCLAIMED_REPORT_HOLD = "listed by the unclaimed-property report for the last June 30 cutoff - paid to the state, not by us; record it with the remit action";
export const GATEWAY_NO_ID_HOLD = "Circle Gateway debt with no Gateway transfer id recorded - cannot be proven; resolve by hand from Gateway's transfer history";

// This repo is PUBLIC, so every Actions log is world-readable. The project's
// standing rule for buyer identities is "counts only, never addresses - a
// per-day roster of who pays us is a customer list", and it is enforced on
// /revenue. A refund run would otherwise print the full roster (wallet, amount,
// tool, settle evidence) on the DRY-RUN path too, since the plan is printed
// before the live check. So logs carry a stable non-reversible tag; the
// operator resolves it to the address privately via /__operator/refunds.json,
// which is already token-gated.
// KEYED, not plain sha256. Every wallet that has ever paid us is enumerable
// from the chain (~200 distinct buyers), so an unsalted digest over that set is
// trivially CONFIRMABLE: hash each candidate, match 8 hex chars, and the public
// log identifies the buyer again. Non-reversible is not the property we need -
// unconfirmable is. The operator token is already in this job's env, keeps the
// tag stable across an operator's runs, and is not something a reader has.
const TAG_KEY = (process.env.AGENT402_OPERATOR_TOKEN || "").trim();
const tag = (a) => {
  if (!a) return "?";
  const h = TAG_KEY
    ? createHmac("sha256", TAG_KEY).update(String(a)).digest("hex")
    : createHash("sha256").update(String(a)).digest("hex");
  return `payer:${h.slice(0, 8)}`;
};
/** The tag a log line prints for a payer (what REFUND_ONLY_ROWS names a payer by). */
export const payerTag = tag;

const TARGET = (process.env.TARGET_URL || "https://agent402.tools").replace(/\/+$/, "");
const TOKEN = (process.env.AGENT402_OPERATOR_TOKEN || "").trim();
const LIVE = /^(1|true|yes)$/i.test((process.env.REFUND_LIVE || "").trim());
// Caps come from free-text workflow_dispatch inputs, so they MUST be parsed
// rather than coerced. Number("$2") is NaN, and every `x > NaN` is false - so a
// malformed cap did not clamp, it DISAPPEARED. Measured: a "$2" run cap sent 40
// refunds totalling $10 where "2" sent 8 totalling $2. That fails OPEN, in the
// one direction this pipeline must never fail, on a single fat-fingered
// dispatch. Refuse to run instead.
function capUsd(raw, dflt, name) {
  const v = Number(String(raw ?? "").trim() || dflt);
  if (!Number.isFinite(v) || v < 0) {
    throw new Error(`${name} must be a non-negative number, got ${JSON.stringify(raw)} - refusing to run rather than sending with no cap`);
  }
  return v;
}
const MAX_EACH = capUsd(process.env.REFUND_MAX_EACH_USD, "0.25", "REFUND_MAX_EACH_USD");
const MAX_TOTAL = capUsd(process.env.REFUND_MAX_TOTAL_USD, "2", "REFUND_MAX_TOTAL_USD");
// One wallet's share of a run. Bounds the sponsored-gas griefing loop below.
const MAX_PER_PAYER = capUsd(process.env.REFUND_MAX_PER_PAYER_USD, "0.5", "REFUND_MAX_PER_PAYER_USD");
// Optional dust floor: refunds smaller than this cost more to send than they
// repay. Default 0 (off) - a real debt is owed however small, and holding one
// silently is exactly what this pipeline exists to prevent. Set it only when
// gas genuinely outweighs the debt, and the held rows say so out loud.
const MIN_REFUND = capUsd(process.env.REFUND_MIN_USD, "0", "REFUND_MIN_USD");
// PER-CLASS CAPS (owner decision 2026-12-05). A narrow named list: a row of a
// listed class meets its own per-refund cap instead of MAX_EACH, and one such
// row per payer per run may pass the per-payer cap up to its own amount (the
// per-payer allowance for that row is the larger of MAX_PER_PAYER and the row);
// a second row of the class for the same payer waits for the next run. The
// run total (MAX_TOTAL) binds every row. Every other row is capped exactly as
// before.
//   site-crawl-large-unread: the pages an exact payment paid for that the large
//   crawl never requested, at most the crawl's largest quote (its page cap times
//   its page price, read from the tool's own module).
//   credits-wallet-top-up: a credits pack paid from a wallet that could not be
//   credited, or its unspent share when the service stops (wire
//   mpp-tempo-credits, src/credits-purchase.js), at most the largest pack's
//   price (scripts/test-credits-purchase-refunds.js holds the figure to the
//   packs table, which this job does not load). The proof below reads the original
//   transfer on chain (sender, recipient, token, amount) before anything is
//   sent, and the refund goes back in the token that transfer moved.
export const CREDITS_TOPUP_CLASS = "credits-wallet-top-up";
export const CREDITS_TOPUP_WIRE = "mpp-tempo-credits";
export const CREDITS_TOPUP_MAX_USD = 100;
// The ledger books these rows under the short network name; the planner reads them normalized.
export const isCreditsTopupRefund = (row) => row?.wire === CREDITS_TOPUP_WIRE && ["tempo", "eip155:4217"].includes(String(row?.network || "").toLowerCase());
export const CLASS_CAPS = Object.freeze([
  Object.freeze({ name: LARGE_CRAWL_UNREAD, matches: isLargeCrawlUnreadRefund, maxEachUsd: CRAWL_LARGE_MAX_QUOTE_USD, onePerPayerPerRun: true }),
  Object.freeze({ name: CREDITS_TOPUP_CLASS, matches: isCreditsTopupRefund, maxEachUsd: CREDITS_TOPUP_MAX_USD, onePerPayerPerRun: true }),
]);
// A wind-down's row for the unspent share of one wallet payment is keyed
// `<tx>:credits-refund` (src/credits-purchase-wiring.js): its proof is that
// payment's own transaction.
export const CREDITS_WINDDOWN_SUFFIX = ":credits-refund";
const creditsProofBaseOf = (row) => {
  const ev = String(row?.evidence || "");
  return isCreditsTopupRefund(row) && ev.endsWith(CREDITS_WINDDOWN_SUFFIX) && /^0x[0-9a-fA-F]{64}$/.test(ev.slice(0, -CREDITS_WINDDOWN_SUFFIX.length)) ? ev.slice(0, -CREDITS_WINDDOWN_SUFFIX.length) : null;
};
// A crawl remainder row (`<tx>#undelivered`) is the rest of a debt whose base
// row (keyed on the settlement itself) was already paid out: it is paid only
// once that base row reads paid (baseStatus, from refunds.json), and is held by
// name otherwise, so the two are never paid in the wrong order or twice.
export const CRAWL_REMAINDER_BASE_HOLD = "crawl remainder: its settlement's first refund is not paid yet - repaid once it is";
/** The transaction a row's on-chain proof reads: a crawl remainder or
 *  unread-pages row (`<tx>#undelivered`, `<tx>#unread`) proves the settlement
 *  it names; every other row its own evidence. An unread-pages row is its own
 *  debt beside the settlement's whole-charge row (which the ledger books less
 *  it), so it waits on no other row. */
export const proofTxOf = (row) => crawlProofBaseOf(row) ?? creditsProofBaseOf(row) ?? row?.evidence;
// The key one payment's refund is planned under: an EVM hash in any spelling,
// and a crawl remainder or unread-pages row under its settlement's key plus the suffix.
// A wind-down row for a credits top-up is planned under the payment's own key:
// a payment was either credited (its unspent share is owed) or not (the whole
// payment is), never both, so two such rows are one payment.
const planKeyOf = (row) => {
  const topup = creditsProofBaseOf(row);
  if (topup) return evmEvidenceKey(topup) || topup;
  const base = crawlProofBaseOf(row);
  return base ? `${evmEvidenceKey(base) || base}${String(row.evidence).slice(base.length)}` : evmEvidenceKey(row.evidence);
};
export const ONE_CLASS_ROW_PER_PAYER_HOLD = "one refund of this class per wallet a run - repaid on the next run";
const ONLY_CHAIN = (process.env.REFUND_ONLY_CHAIN || "").trim(); // optional CAIP-2 filter
// When this process started: the time budget below is counted from here.
const STARTED_AT = Date.now();

/**
 * REFUND_ONLY_ROWS: the rows a run may send, as row ids ("12"), inclusive id
 * ranges ("40-45") and payer tags exactly as this job prints them
 * ("payer:1a2b3c4d"), separated by commas or spaces. Empty: every row. A
 * token of any other shape refuses the run, so a typo can never widen it to
 * every row; a wallet address is refused too (the job's log is public, and
 * the tag names the same payer).
 */
export function parseRowFilter(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const ids = new Set(), ranges = [], tags = new Set();
  const tokens = text.split(/[\s,]+/).filter(Boolean);
  tokens.forEach((tok, i) => {
    const range = /^(\d{1,12})-(\d{1,12})$/.exec(tok);
    if (/^\d{1,12}$/.test(tok)) ids.add(Number(tok));
    else if (range && Number(range[1]) <= Number(range[2])) ranges.push([Number(range[1]), Number(range[2])]);
    else if (/^payer:[0-9a-f]{8}$/.test(tok)) tags.add(tok);
    else throw new Error(`REFUND_ONLY_ROWS token ${i + 1} of ${tokens.length} is not a row id, an id range (40-45) or a payer tag as this job prints it (payer: and 8 hex digits) - refusing to run rather than send to rows it did not name`);
  });
  return { ids, ranges, tags };
}
/** Does `row` pass the REFUND_ONLY_ROWS filter (parseRowFilter)? */
export function rowFilterMatches(filter, row) {
  if (!filter) return true;
  const id = Number(row?.id);
  if (Number.isInteger(id) && (filter.ids.has(id) || filter.ranges.some(([a, b]) => id >= a && id <= b))) return true;
  return !!row?.payer && filter.tags.has(tag(row.payer));
}

// ONE RUN, ONE JOB. refund.yml stops its job at 15 minutes, and a job stopped
// mid-send leaves that row `sending` for a human. So a run claims no new row
// once this many seconds have passed since it started; every row left is
// deferred, still owed, to the next dispatch. The budget leaves room for the
// install before it and for the slowest single row after it (scripts/
// test-refund-run-chains.js pins the sum under the job's limit).
export const DEFAULT_TIME_BUDGET_SECONDS = 480;
const TIME_BUDGET_SECONDS = capUsd(process.env.REFUND_TIME_BUDGET_SECONDS, String(DEFAULT_TIME_BUDGET_SECONDS), "REFUND_TIME_BUDGET_SECONDS");

// Public RPCs for the EVM rails we can refund on (src/evm-rpcs.js, shared
// with the settle path), then the keyed Alchemy lane when ALCHEMY_API_KEY is
// set (src/rpc-terms.js: the only permitted lane for Monad). Overridable per
// chain via REFUND_RPC_<id> (e.g. REFUND_RPC_8453). A chain with no RPC holds
// its rows - refusing loudly beats broadcasting through a guessed endpoint.
export { EVM_RPCS };

/**
 * Where the inbound proof reads an EVM receipt, in order: the job's own host
 * for the chain (REFUND_RPC_<id>, a host that keeps receipt history, often a
 * keyed URL: it is never printed), then the public host the settle path reads.
 * A public node can keep no receipts older than a few days, or answer from a
 * backend that does not, so an empty answer is read again after each of
 * RECEIPT_RETRY_DELAYS_MS before the next host (src/payment-verify.js
 * readReceipt).
 */
export const RECEIPT_RETRY_DELAYS_MS = Object.freeze([1000, 2000, 3000, 5000, 8000]);
export function proofRpcsFor(network, env = process.env) {
  const n = String(network || "");
  if (n === TEMPO_NETWORK) return [TEMPO_RPC()];
  if (!n.startsWith("eip155:")) return [];
  const out = [];
  for (const u of [env[`REFUND_RPC_${n.split(":")[1]}`], EVM_RPCS[n], alchemyRpcFor(n, env)]) {
    const s = typeof u === "string" ? u.trim() : "";
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

// No URL in anything this job prints or writes back (withoutUrls,
// src/payment-verify.js): an RPC URL can carry a provider key, a cut-off copy
// of one is not masked by the log's own secret filter, and an SDK error can
// quote the URL it failed on.
export { withoutUrls };

// The sales ledger records SHORT chain names ("base", "solana"); settle
// receipts record CAIP-2 ("eip155:8453"). Debts minted by the charged-failure
// detector carry the receipt form; debts minted by the 2026-09-01 backfill
// carried the ledger form, and familyOf + the accepts lookup both key on
// CAIP-2 - so four provably-owed Base rows were held "unsupported network
// base". Normalize the known short names at intake. Values verified against
// our own live 402 accepts, not typed from memory.
const CAIP2_BY_SHORT_NAME = {
  base: "eip155:8453", optimism: "eip155:10", polygon: "eip155:137",
  arbitrum: "eip155:42161", celo: "eip155:42220", avalanche: "eip155:43114",
  sei: "eip155:1329", monad: "eip155:143", robinhood: "eip155:4663",
  arc: "eip155:5042", ink: "eip155:57073", bnb: "eip155:56",
  solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  // MPP on Tempo books its debts under the short name (src/server.js,
  // src/tempo-push-debts.js).
  tempo: "eip155:4217",
  stellar: "stellar:pubnet",
  algorand: ALGORAND_MAINNET_CAIP2,
};
// The ledger can also carry the display label (src/stats.js CAIP2_NAMES), which
// names the token for a non-USDC rail: "robinhood (USDG)". The suffix is not
// part of the chain's name, so it is dropped before the lookup; without this
// every Robinhood debt was held "unsupported network robinhood (USDG)". A debt
// booked under the full-hash Algorand id folds to the CAIP-2 one.
export function normalizeNetwork(network) {
  const n = String(network || "").trim();
  const short = n.replace(/\s*\([^)]*\)\s*$/, "").toLowerCase();
  return CAIP2_BY_SHORT_NAME[short] || CAIP2_BY_SHORT_NAME[n.toLowerCase()] || canonicalAvmNetwork(n);
}

export const TEMPO_NETWORK = "eip155:4217";
export const LIGHTNING_NETWORK = "lightning";
export const SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TEMPO_RPC = () => (process.env.REFUND_TEMPO_RPC || process.env.TEMPO_RPC_URL || "https://rpc.tempo.xyz").trim();
const SOLANA_RPC = () => (process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com").trim();

export function familyOf(network) {
  const n = String(network || "");
  // Repaid in sats by the server's wallet (src/lightning-refunds.js).
  if (n === LIGHTNING_NETWORK) return "lightning";
  // Tempo is an EVM chain id, but its own family: TIP-20 tokens, fees paid in
  // a stablecoin, its own sender. Never the generic EVM sender.
  if (n === TEMPO_NETWORK) return "tempo";
  if (n.startsWith("eip155:")) return "evm";
  if (n.startsWith("solana:")) return "solana";
  if (n.startsWith("stellar:")) return "stellar";
  if (n.startsWith("algorand:")) return "algorand";
  return "unknown";
}

// The status the serving code books a disconnect under (recordHangupDebt in
// src/server.js). A debt recorded on it is a buyer who left before the first
// byte; every other status is an answer that failed.
export const HANGUP_STATUS = 499;
export const LASTING_HANGUP_HOLD =
  "disconnected after a route whose effect was already delivered - review, then set include_lasting_hangups to repay";

// A disconnect that was not forgiven because a forgiveness BUDGET was spent
// (src/hangup-forgiveness.js): this wallet, this IP, or the whole service had
// already abandoned its window's worth of runs. That is what a repeat hang-up
// looks like - leave before the answer, get charged, get refunded, repeat - so
// repaying one is a reviewer's decision, the same as a lasting-effect
// disconnect. A disconnect booked before the reason was stored (hangupReason
// NULL) cannot be told apart from one, so it is held the same way; a
// disconnect whose ticket was granted but lost the race to a settle already in
// flight, or that never had a ticket, is an ordinary debt.
export const REPEAT_HANGUP_REASONS = Object.freeze(["payer budget", "ip budget", "global budget"]);
export const REPEAT_HANGUP_HOLD =
  "disconnected past the hang-up forgiveness budget (or before the reason was recorded) - review, then set include_repeat_hangups to repay";

/** An EVM transaction hash is hex, so two spellings of one hash (or of one
 *  `<tx>#<nonce>` key) are one payment; any other id is kept as given. */
const EVM_HEX_EVIDENCE = /^0[xX][0-9a-fA-F]{64}(#0[xX][0-9a-fA-F]{64})?$/;
export const evmEvidenceKey = (evidence) => {
  const t = String(evidence ?? "").trim();
  return EVM_HEX_EVIDENCE.test(t) ? t.toLowerCase() : null;
};
export const LIGHTNING_UNCLAIMED_HOLD =
  "Lightning payment not claimed yet - the buyer gives an invoice with the payment's preimage and the offerProof from its 402 (POST /api/lightning/refund-claim); stays owed until then";
export const LIGHTNING_HELD_HOLD =
  "Lightning payment held - its proof was refused by the region check; never repaid without a person's decision (GET /__operator/lightning/held.json lists it; a person decides)";
export const DUPLICATE_EVIDENCE_HOLD =
  "same payment as an earlier owed row (its transaction hash in another case) - refunded once under the earliest row; void this one with a note";

export const REVIEW_HOLD =
  "held for review by the route that recorded it (the note says why) - review each, then set include_review_holds (REFUND_INCLUDE_REVIEW_HOLDS=true) to repay";
/** A row whose own note says it is held for review (see planRefunds). */
export function isReviewHold(row) {
  return /held for review/.test(typeof row?.note === "string" ? row.note : "");
}
/** Why a review hold is held, as a fixed phrase (the note's own text stays on the ledger). */
export function reviewHoldKind(row) {
  const n = typeof row?.note === "string" ? row.note : "";
  if (/routed it to another merchant/.test(n)) return "the payment was routed to another merchant";
  if (/not proven as this route's sale/.test(n)) return "the settle is not proven as this route's sale";
  if (/partly sent/.test(n)) return "the answer was partly sent";
  if (/send was not confirmed/.test(n)) return "the answer's send was not confirmed";
  if (/kept answer lost/.test(n)) return "a kept answer was lost before its window ended";
  return "see the row's note";
}
/** A disconnect booked because a forgiveness budget was spent, or one whose
 *  reason predates the column (see planRefunds). */
export function isRepeatHangup(row) {
  if (Number(row?.httpStatus) !== HANGUP_STATUS) return false;
  const reason = typeof row?.hangupReason === "string" ? row.hangupReason.trim() : "";
  return !reason || REPEAT_HANGUP_REASONS.includes(reason);
}

/** A disconnect on a route whose effect outlives the answer (see planRefunds). */
export function isLastingEffectHangup(row) {
  return Number(row?.httpStatus) === HANGUP_STATUS && hasLastingEffect(row?.slug);
}

/** Where a row's refund amount came from (see withRefundAmount). */
export const AMOUNT_FROM_SALE = "settled";
export const AMOUNT_FROM_BOOKED = "booked";
/**
 * The row with the amount its refund repays in priceUsd: the sale's settled
 * amount (saleSettledUsd) when the server read one, else the row's booked
 * price. `bookedUsd` keeps the ledger's figure and `amountFrom` says which was
 * used. A Lightning row is repaid by the server at its own amount and is left
 * as it is. Pure.
 */
export function withRefundAmount(row) {
  if (!row || typeof row !== "object") return row;
  const booked = Number(row.priceUsd) || 0;
  const settled = Number(row.saleSettledUsd);
  if (familyOf(row.network) === "lightning") return { ...row, bookedUsd: booked, amountFrom: AMOUNT_FROM_BOOKED };
  if (row.saleSettledUsd != null && Number.isFinite(settled) && settled > 0) return { ...row, priceUsd: settled, bookedUsd: booked, amountFrom: AMOUNT_FROM_SALE };
  return { ...row, bookedUsd: booked, amountFrom: AMOUNT_FROM_BOOKED };
}
/** The plan line's words for where a row's amount came from. */
export function amountSourceText(r) {
  if (r?.amountFrom === AMOUNT_FROM_SALE) return Math.abs((Number(r.bookedUsd) || 0) - (Number(r.priceUsd) || 0)) < 1e-9 ? "[amount: settled, from the sale record]" : `[amount: settled, from the sale record; booked $${r.bookedUsd}]`;
  return "[amount: booked price, no settled amount on the sale record]";
}

/**
 * Pure planner: decide what to send and what to hold, with reasons. Exported
 * for the offline test - the dangerous mistakes (skipping caps, refunding the
 * canary, silently dropping an unsupported chain) all live here.
 */
export function planRefunds(rawRows, {
  maxEachUsd = MAX_EACH,
  maxTotalUsd = MAX_TOTAL,
  maxPerPayerUsd = MAX_PER_PAYER,
  minRefundUsd = MIN_REFUND,
  onlyChain = "",
  onlyRows = null,           // parseRowFilter(REFUND_ONLY_ROWS): null sends every row
  includeSynthetic = false,
  includeLastingHangups = false,
  includeRepeatHangups = false,
  includeReviewHolds = false,
  senders = {},              // family -> truthy when a key+implementation exists
  lightningClaimed = null,   // Set of payment hashes a buyer has claimed (null: not read, every Lightning row is planned)
  lightningHeld = null,      // Set of payment hashes the server holds (a proof the region check refused): never planned
  now = Date.now(),          // the unclaimed-property hold reads the last cutoff at this time
  classCaps = CLASS_CAPS,    // the per-class caps above
} = {}) {
  // Normalized ONCE at intake so familyOf, the accepts lookup and the row the
  // sender receives all agree on the CAIP-2 form, and the amount every step
  // reads (caps, the inbound proof, the sender, the log) is the settled one.
  const rows = (rawRows || []).map((r) => withRefundAmount({ ...r, network: normalizeNetwork(r.network) }));
  // Comparisons are written `!(x <= cap)` rather than `x > cap` so that a NaN
  // cap HOLDS the row instead of waving it through - NaN makes every `>` false.
  const send = [];
  const held = {}; // reason -> rows
  const hold = (reason, row) => { (held[reason] ||= []).push(row); };
  let total = 0;
  const perPayer = new Map();   // payer -> usd already planned this run
  const classRowFor = new Set(); // "<class>|<payer>" with a row of a one-per-payer class planned this run
  // ONE REFUND A PAYMENT. Owed rows whose evidence is one EVM hash in two
  // spellings (written before the ledger keyed such hashes in lowercase) are
  // one payment: the earliest row (lowest id, else first listed) is planned,
  // every other is held by name, before any filter or cap.
  const firstOfKey = new Map(); // lowercased EVM key -> the row planned for it
  for (const row of rows) {
    if (row.status && row.status !== "owed") continue;
    const key = planKeyOf(row);
    if (!key) continue;
    const have = firstOfKey.get(key);
    if (!have || (Number.isFinite(Number(row.id)) && Number.isFinite(Number(have.id)) && Number(row.id) < Number(have.id))) firstOfKey.set(key, row);
  }
  for (const row of rows) {
    if (row.status && row.status !== "owed") continue;
    const evmKey = planKeyOf(row);
    if (evmKey && firstOfKey.get(evmKey) !== row) { hold(DUPLICATE_EVIDENCE_HOLD, row); continue; }
    if (onlyChain && row.network !== onlyChain) { hold("filtered by chain", row); continue; }
    if (onlyRows && !rowFilterMatches(onlyRows, row)) { hold("filtered by row", row); continue; }
    if (crawlRemainderBaseOf(row) && row.baseStatus !== "paid") { hold(CRAWL_REMAINDER_BASE_HOLD, row); continue; }
    if (row.synthetic && !includeSynthetic) { hold("synthetic (our own canary - opt in to refund it)", row); continue; }
    // A debt the unclaimed-property report for the last June 30 cutoff lists
    // (src/refund-dormancy.js listedForReport): from July 1 it is reported and
    // paid to the state, where the owner claims it, so a repayment from us
    // would pay the owner twice. Held, with no switch, until the operator's
    // "remit" action records it; before the caps.
    if (listedForReport(row, now)) { hold(UNCLAIMED_REPORT_HOLD, row); continue; }
    // A disconnect on a route whose effect outlives the answer: the handler
    // had already acted (a purchase from an outside seller on our wallet, a
    // memory write, an attestation, a stored verdict) when the socket closed,
    // the same reason the serving side never forgives these hang-ups. Repaying
    // one is a reviewer's decision, so these rows stay owed, are listed in
    // their own bucket, and are repaid only when the run opts in. Held before
    // the caps, so they take no share of this run's budget.
    if (!includeLastingHangups && isLastingEffectHangup(row)) { hold(LASTING_HANGUP_HOLD, row); continue; }
    // A repeat hang-up (the forgiveness budget was spent) is held the same
    // way and for the same reason: each refund would turn the next abandoned
    // run into a free one. Also before the caps.
    // A row its writer marked "held for review" (the note says so and why):
    // never released by the repeat hang-up switch; its own switch, or held.
    if (!includeReviewHolds && isReviewHold(row)) { hold(REVIEW_HOLD, row); continue; }
    if (!includeRepeatHangups && !isLastingEffectHangup(row) && isRepeatHangup(row) && !(includeReviewHolds && isReviewHold(row))) { hold(REPEAT_HANGUP_HOLD, row); continue; }
    // A Lightning payment names no payer: the buyer's claim (an invoice given
    // with the payment's preimage) is where it is repaid, keyed on the hash.
    const lightningRow = familyOf(row.network) === "lightning";
    if (!row.payer && !lightningRow) { hold("no payer recorded - resolve manually (void with a note)", row); continue; }
    if (lightningRow && lightningHeld && lightningHeld.has(String(row.evidence || "").toLowerCase())) { hold(LIGHTNING_HELD_HOLD, row); continue; }
    if (lightningRow && lightningClaimed && !lightningClaimed.has(String(row.evidence || "").toLowerCase())) { hold(LIGHTNING_UNCLAIMED_HOLD, row); continue; }
    const usd = Number(row.priceUsd) || 0;
    if (usd <= 0) { hold("zero amount - void with a note", row); continue; }
    const cls = classCaps.find((c) => c.matches(row)) || null;
    const eachCap = cls ? cls.maxEachUsd : maxEachUsd;
    if (!(usd <= eachCap)) { hold(`over per-refund cap $${eachCap}`, row); continue; }
    const family = familyOf(row.network);
    if (family === "unknown") { hold(`unsupported network ${row.network}`, row); continue; }
    // A Circle Gateway batched debt is proven by Gateway's transfer record,
    // keyed by the transfer id the row holds (src/payment-verify.js). A row
    // without one can never be proven, so it is held here, by name, rather
    // than failing verification on every run. Repaid on chain like any EVM
    // debt: the treasury sends USDC on the network the buyer paid on.
    if (isGatewayWire(row.wire) && !GATEWAY_TRANSFER_ID.test(String(row.evidence || "").trim())) { hold(GATEWAY_NO_ID_HOLD, row); continue; }
    if (!senders[family]) { hold(`no sender/key for ${family} - debt stays on the ledger`, row); continue; }
    if (usd < minRefundUsd) { hold(`below the dust floor $${minRefundUsd} - costs more in gas than it repays; batch or void with a note`, row); continue; }
    // PER-PAYER BOUND. Gas is sponsored for buyers on the EVM rails, so a
    // griefer can pay $0.001, force a charged-failure, take the $0.001 back
    // and lose nothing - while WE pay gas on every refund. Each debt is real
    // and each refund is correct, so the answer is not to refuse them: it is
    // to bound how much one wallet can extract per run, making the loop
    // visible (rows pile up, held, under that payer) instead of draining a
    // burner one sponsored call at a time.
    const payerKey = row.payer || `lightning:${row.evidence}`;
    const already = perPayer.get(payerKey) || 0;
    const classKey = cls?.onePerPayerPerRun ? `${cls.name}|${payerKey}` : null;
    if (classKey && classRowFor.has(classKey)) { hold(ONE_CLASS_ROW_PER_PAYER_HOLD, row); continue; }
    const payerCap = classKey ? Math.max(maxPerPayerUsd, usd) : maxPerPayerUsd;
    if (!(already + usd <= payerCap)) { hold(`per-payer cap $${payerCap} reached for this wallet - review before repaying more`, row); continue; }
    if (!(total + usd <= maxTotalUsd)) { hold(`deferred - run total would exceed $${maxTotalUsd}`, row); continue; }
    perPayer.set(payerKey, already + usd);
    if (classKey) classRowFor.add(classKey);
    total += usd;
    send.push(row);
  }
  return { send, held, totalUsd: Number(total.toFixed(6)) };
}

/**
 * Our Tempo offer, read from the tempo challenges in a live 402's
 * WWW-Authenticate header: the recipient (our Tempo payTo) and every currency
 * offered. Null unless every tempo challenge names the same recipient on
 * Tempo mainnet. The accepts-shaped entry the verifier and sender read.
 */
/** The Tempo tokens a debt may be repaid in: those our live 402 offers, and
 *  every dollar token this server has ever named (src/tempo-currencies.js). A
 *  token taken off the offer leaves debts paid in it behind, and each is still
 *  proven on chain as a payment of that token to our own payTo. */
export function tempoRefundTokens(offered) {
  const out = [...(offered || [])], have = new Set(out.map((a) => String(a).toLowerCase()));
  for (const t of TEMPO_DOLLAR_TOKENS) if (!have.has(t.address.toLowerCase())) out.push(t.address);
  return out;
}
export async function parseTempoOffer(wwwAuthenticate) {
  const header = String(wwwAuthenticate || "");
  if (!/method="tempo"/.test(header)) return null;
  const { Challenge } = await import("mppx");
  const parts = header.split(/,\s*(?=Payment\s)/);
  const tempo = [];
  for (const part of parts) {
    try { const c = Challenge.deserialize(part.trim()); if (c?.method === "tempo") tempo.push(c.request || {}); } catch { /* another scheme */ }
  }
  if (!tempo.length) return null;
  const recipients = new Set(tempo.map((r) => String(r.recipient || "").toLowerCase()));
  if (recipients.size !== 1) return null;
  const payTo = tempo[0].recipient;
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(payTo))) return null;
  if (tempo.some((r) => r.methodDetails?.chainId != null && Number(r.methodDetails.chainId) !== 4217)) return null;
  const assets = [...new Set(tempo.map((r) => String(r.currency || "")).filter((c) => /^0x[0-9a-fA-F]{40}$/.test(c)))];
  if (!assets.length) return null;
  return { network: TEMPO_NETWORK, payTo, asset: assets[0], assets };
}

/** Fetch our own live 402 and index the accepts by network - the asset source. */
async function liveAcceptsByNetwork() {
  let www = "";
  const accepts402 = async (path, body) => {
    const res = await fetch(`${TARGET}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (res.status !== 402) throw new Error(`expected a 402 from ${TARGET}${path}, got ${res.status}`);
    if (!www) www = res.headers.get("www-authenticate") || "";
    const hdr = res.headers.get("payment-required");
    if (!hdr) throw new Error("402 carried no payment-required header");
    return JSON.parse(Buffer.from(hdr, "base64").toString("utf8")).accepts || [];
  };
  const byNet = {};
  for (const a of await accepts402("/api/hash", { text: "refund-run" })) if (!byNet[a.network]) byNet[a.network] = a;
  // A rail the sub-cent route does not offer right now (Algorand, while the
  // facilitator's sponsored sub-cent allowance is spent - src/avm-sponsorship.js)
  // is still read from a one-cent route, so its debts stay payable instead of
  // holding for want of an asset id. Same treasury payTo, same asset.
  try {
    for (const a of await accepts402("/api/solidity-scan", {})) if (!byNet[a.network]) byNet[a.network] = a;
  } catch { /* the sub-cent accepts above are the floor */ }
  // Tempo is offered over MPP, not in the x402 accepts: its payTo and
  // currencies come from the same 402's tempo challenges.
  try { const t = await parseTempoOffer(www); if (t && !byNet[TEMPO_NETWORK]) byNet[TEMPO_NETWORK] = { ...t, assets: tempoRefundTokens(t.assets) }; } catch { /* no Tempo offer: its rows hold unverified */ }
  return withRetiredRails(byNet);
}

/** The accepts a retired rail (src/rails.js RETIRED_RAILS: no longer offered,
 *  so absent from the live 402) had, for its past sales' refunds: the EVM
 *  rails' one receiving wallet (Base's live payTo) and the rail's USDC from
 *  the pinned domain table (src/evm-usdc-domain.js). A network the live 402
 *  carries keeps its live accept; a network that is neither live nor retired
 *  gets nothing and its rows still hold. Pure. */
export function withRetiredRails(byNet) {
  const out = { ...(byNet || {}) };
  const payTo = out["eip155:8453"]?.payTo;
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(payTo || ""))) return out;
  for (const r of RETIRED_RAILS) {
    if (out[r.caip2]) continue;
    const usdc = USDC_DOMAIN_BY_NETWORK[r.caip2];
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(usdc?.asset || ""))) continue;
    out[r.caip2] = { scheme: "exact", network: r.caip2, payTo, asset: usdc.asset, extra: { name: usdc.name, version: usdc.version }, retired: true };
  }
  return out;
}

// payTo is per-SLUG, not per-network. The self-funding routes (route-execute,
// and the explorer-data tools until their 2026-09-22 retirement) settle to the
// SPENDING wallet, not the treasury,
// so verifying every row against /api/hash's treasury payTo made those debts
// permanently unverifiable - and they are the routes most likely to
// charged-fail, since they spend upstream for the buyer's request. Probing the
// row's own route is the precise fix; accepting any wallet WE control on that
// network is the safe one, and it needs no slug->route map to drift.
export function ourPayToSet(accepts, env = process.env) {
  // CASE MATTERS ON EVERY RAIL BUT EVM. The first version lowercased every
  // address, which is correct for EVM and DESTROYS base32 (Algorand) and
  // base58 (Solana): the indexer returns
  // C7IIHG7SPLPZ...BEE2OY2XIE and a folded copy never matches it, so every
  // Algorand and Solana debt would have been held forever. Same rule the rest
  // of the codebase states repeatedly (src/payer.js, src/revenue-ledger.js):
  // lowercase EVM only, preserve everything else verbatim.
  const norm = (a) => (/^0x[0-9a-fA-F]{40}$/.test(String(a)) ? String(a).toLowerCase() : String(a));
  const set = new Map();   // network -> Set(payTo, EVM-folded only)
  for (const [net, a] of Object.entries(accepts || {})) {
    if (a?.payTo) set.set(net, new Set([norm(a.payTo)]));
  }
  for (const [key, nets] of [
    ["X402_UPSTREAM_BUYER_ADDRESS", Object.keys(accepts || {}).filter((n) => n.startsWith("eip155:"))],
    ["ALGORAND_UPSTREAM_BUYER_ADDRESS", Object.keys(accepts || {}).filter((n) => n.startsWith("algorand:"))],
  ]) {
    const v = (env[key] || "").trim();
    if (!v) continue;
    for (const n of nets) {
      if (!set.has(n)) set.set(n, new Set());
      set.get(n).add(norm(v));
    }
  }
  return set;
}

// ---- chain senders (each returns the outbound tx id) ----

// The memo an EVM refund carries. ERC-20 transfer() has no memo argument, so
// the text rides as a UTF-8 suffix after the ABI-encoded arguments: the token
// ignores trailing calldata, and explorers show it under the transaction's
// input data (Basescan decodes it as UTF-8). Names the settlement it repays
// when the row holds a real transaction hash (public on chain already).
export function refundMemo(row) {
  // A per-payment key (`<tx>#<authorization nonce>`) names its transaction.
  const ev = String(row?.evidence || "").trim().replace(/^(0x[0-9a-fA-F]{64})#(?:0x[0-9a-fA-F]{64}|unread|undelivered)$/, "$1");
  return /^0x[0-9a-fA-F]{64}$/.test(ev) ? `agent402 refund for ${ev}` : "agent402 refund";
}
export function refundMemoHex(row) {
  return "0x" + Buffer.from(refundMemo(row), "utf8").toString("hex");
}

const decimalsCache = new Map();

/**
 * A send failure that cannot have moved money: raised while the transaction
 * was being built, estimated or signed (`preBroadcast` is set on it there), or
 * a node's refusal to accept the signed transaction for lack of funds, which
 * never reaches a mempool. Only such a failure may hand a claimed row back to
 * owed (executeRefunds); anything later, a broadcast that timed out or a
 * receipt that never came, stays `sending` for a human.
 */
export function isPreBroadcastFailure(e) {
  if (!e || typeof e !== "object") return false;
  if (e.preBroadcast === true) return true;
  const texts = [];
  for (let x = e, i = 0; x && typeof x === "object" && i < 6; x = x.cause, i++) texts.push(`${x.name || ""} ${x.shortMessage || ""} ${x.message || ""}`);
  return /InsufficientFundsError|exceeds the balance of the account|insufficient funds/i.test(texts.join(" "));
}
const markPreBroadcast = (e) => { if (e && typeof e === "object") { try { e.preBroadcast = true; } catch { /* frozen */ } } return e; };

async function evmClientFor(row) {
  const { createWalletClient, http, publicActions, defineChain } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const id = Number(String(row.network).split(":")[1]);
  const rpc = (process.env[`REFUND_RPC_${id}`] || EVM_RPCS[row.network] || alchemyRpcFor(row.network) || "").trim();
  if (!rpc) throw new Error(`no RPC for ${row.network}`);
  const account = privateKeyToAccount(process.env.REFUND_EVM_KEY.trim());
  const chain = defineChain({ id, name: row.network, nativeCurrency: { name: "n", symbol: "n", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  // viem's default retry (3 tries, 150 ms) gives up inside a public RPC's 429
  // window. Re-sending the same signed raw transaction is idempotent.
  const client = createWalletClient({ account, chain, transport: http(rpc, { retryCount: 5, retryDelay: 1000 }) }).extend(publicActions);
  return { client, account };
}
const ERC20 = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
];

/** Reads before the claim for an EVM refund: the token and its decimals, the
 *  transfer data, the gas the transfer needs and the wallet's NATIVE balance
 *  to pay it. The refund wallet holds the stablecoin on every chain it refunds
 *  and the chain's own coin only where someone put it there, so a chain with
 *  no gas refused the send after the claim and left the row `sending` for a
 *  human. A refusal here leaves the row owed. */
export const CASHCAT_REFUND_ASSET = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
export const CASHCAT_REFUND_NETWORK = "eip155:4663";
/** REFUND_CASHCAT=on repays CASHCAT rows in CASHCAT; anything else holds them. */
export const cashcatRefundsEnabled = (env = process.env) => /^on$/i.test(String(env.REFUND_CASHCAT || "").trim());
export const CASHCAT_HELD_REASON = "paid in CASHCAT (the chain shows the CASHCAT transfer, no USDG); CASHCAT refunds are off: a person moves the CASHCAT to the refund wallet and sets REFUND_CASHCAT=on. Held, still owed, never repaid in USDG";

/**
 * A Robinhood Chain row the USDG check could not prove, read again for a
 * CASHCAT payment: the receipt's CASHCAT Transfer logs from the payer to our
 * payTo set, summed. { verified: true, cashcat: true, units } when it moved
 * any, else { verified: false, reason }. `receiptOf(tx)` reads the receipt.
 */
export async function verifyCashcatInbound(row, { payToSet = [], receiptOf }) {
  if (row?.network !== CASHCAT_REFUND_NETWORK) return { verified: false, reason: "not a Robinhood Chain row" };
  const tx = String(row?.evidence || "").split("#")[0];
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return { verified: false, reason: "no transaction to read" };
  let receipt;
  try { receipt = await receiptOf(tx); } catch (e) { return { verified: false, reason: `receipt unreadable (${String(e?.message || e).slice(0, 60)})` }; }
  if (!receipt || !(receipt.status === "0x1" || receipt.status === 1 || receipt.status === "success")) return { verified: false, reason: "no successful receipt" };
  const units = evmTransferredInReceipt(receipt, { token: CASHCAT_REFUND_ASSET, from: row.payer, toSet: payToSet });
  return units > 0n ? { verified: true, cashcat: true, units } : { verified: false, reason: "no CASHCAT transfer from the payer to our payTo" };
}

/**
 * A BNB Chain row's proof in the token it was paid in. The live accepts name
 * the token offered first now; the row may have been paid in another one
 * (src/bnb-rail.js), or the rail may be off. `verify(asset)` is the inbound
 * check for one token; the first that proves it is the token repaid.
 */
export async function withBnbProof(row, proof, { liveAsset = null, verify }) {
  if (row?.network !== BNB_CAIP2 || proof?.verified === true) return proof;
  for (const t of Object.values(BNB_TOKENS)) {
    if (String(liveAsset || "").toLowerCase() === t.asset.toLowerCase()) continue;
    const p = await verify(t.asset);
    if (p?.verified === true) return { ...p, bnbAsset: t.asset };
  }
  return proof;
}

export async function prepareEvm(row, accepts, { clientFor = evmClientFor, tokenUnits = null } = {}) {
  const token = tokenUnits !== null ? CASHCAT_REFUND_ASSET : accepts?.asset;
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(token))) throw new Error(`no ERC-20 asset in live accepts for ${row.network} (nothing was claimed or sent)`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(row.payer))) throw new Error(`payer is not an EVM address (${tag(row.payer)}; nothing was claimed or sent)`);
  const { client, account } = await clientFor(row);
  // Read decimals from the token itself - assuming 6 and being wrong about a
  // future asset would refund a millionth (or a million times) the debt.
  const decKey = `${row.network}:${String(token).toLowerCase()}`;
  if (!decimalsCache.has(decKey)) decimalsCache.set(decKey, await client.readContract({ address: token, abi: ERC20, functionName: "decimals" }));
  const decimals = decimalsCache.get(decKey);
  // A CASHCAT row repays the exact units its payment moved, from CASHCAT the
  // refund wallet holds; short of it, nothing is claimed or sent.
  const amount = tokenUnits !== null ? BigInt(tokenUnits) : usdToBaseUnits(row.priceUsd, Number(decimals));
  if (tokenUnits !== null) {
    if (!(amount > 0n)) throw new Error("no CASHCAT amount to repay (nothing was claimed or sent)");
    const held = await client.readContract({ address: token, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [account.address] });
    if (BigInt(held) < amount) throw new Error("the refund wallet holds too little CASHCAT for this refund (nothing was claimed or sent)");
  }
  const { encodeFunctionData, concat } = await import("viem");
  // The payer is encoded lowercased: the ledger records addresses as the
  // credential spelled them, and a mixed-case spelling that is not a checksum
  // is refused by the encoder.
  const data = concat([encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [String(row.payer).toLowerCase(), amount] }), refundMemoHex(row)]);
  const gas = await client.estimateGas({ account, to: token, data });
  const fees = await client.estimateFeesPerGas().catch(async () => ({ gasPrice: await client.getGasPrice() }));
  const perGas = BigInt(fees.maxFeePerGas ?? fees.gasPrice ?? 0n);
  const need = gas * perGas;
  const native = await client.getBalance({ address: account.address });
  if (native < need) throw new Error(`the refund wallet holds too little of the native coin on ${row.network} to pay for gas (nothing was claimed or sent)`);
  return { client, account, token, amount, data, gas, native, need };
}

export async function sendEvm(row, accepts, prep) {
  const p = prep?.client ? prep : await prepareEvm(row, accepts);
  const { client, token, data, gas } = p;
  // Build and sign first: a failure here never left this process, so it is
  // marked pre-broadcast and the executor hands the row back to owed.
  let serialized;
  try {
    const request = await client.prepareTransactionRequest({ to: token, data, gas });
    serialized = await client.signTransaction(request);
  } catch (e) { throw markPreBroadcast(e); }
  // The broadcast itself. A node that refuses the signed bytes for lack of
  // funds never admitted them to its pool, so that refusal is pre-broadcast
  // too; any other failure here may have been broadcast and is not.
  let hash;
  try { hash = await client.sendRawTransaction({ serializedTransaction: serialized }); }
  catch (e) { throw isPreBroadcastFailure(e) ? markPreBroadcast(e) : e; }
  // Wait for it to land before the next send picks a nonce (a load-balanced
  // public RPC can hand back a stale pending nonce), and before the row can be
  // marked paid: a reverted transfer, or one with no receipt in time, is not a
  // repayment. Either throws past the claim, so the row stays `sending` for a
  // human with the hash in the log, never `paid`.
  let receipt;
  try { receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 }); }
  catch (e) { throw Object.assign(new Error(`refund ${hash} sent but no receipt yet: ${(e?.message || String(e)).slice(0, 120)}`), { refundTx: hash }); }
  if (receipt?.status !== "success") throw Object.assign(new Error(`refund ${hash} reverted on chain (status ${receipt?.status ?? "unknown"})`), { refundTx: hash });
  return hash;
}

/** Reads before the claim for a Stellar refund: the sending account (its
 *  sequence number) from Horizon. A read that fails here leaves the row owed;
 *  after the claim it stranded the row in `sending`. */
export async function prepareStellar(row, { loadSdk = () => import("@stellar/stellar-sdk") } = {}) {
  const mod = await loadSdk();
  const sdk = mod.default || mod;
  const server = new sdk.Horizon.Server("https://horizon.stellar.org");
  const kp = sdk.Keypair.fromSecret(process.env.REFUND_STELLAR_SECRET.trim());
  const usdc = new sdk.Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
  const account = await server.loadAccount(kp.publicKey());
  return { sdk, server, kp, usdc, account };
}

export async function sendStellar(row, prep) {
  const p = prep?.account ? prep : await prepareStellar(row);
  const { TransactionBuilder, Networks, Operation, Memo, BASE_FEE } = p.sdk;
  // Built and signed from what prepare read: a failure here never left this
  // process, so it is marked pre-broadcast and the claim is handed back.
  let tx;
  try {
    tx = new TransactionBuilder(p.account, { fee: BASE_FEE, networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.payment({ destination: row.payer, asset: p.usdc, amount: row.priceUsd.toFixed(7) }))
      .addMemo(Memo.text("agent402 refund"))
      .setTimeout(60)
      .build();
    tx.sign(p.kp);
  } catch (e) { throw markPreBroadcast(e); }
  const res = await p.server.submitTransaction(tx);
  return res.hash;
}

/** Reads before the claim for an Algorand refund: the suggested parameters
 *  from algod. A read that fails here leaves the row owed. */
export async function prepareAlgorand(row, { loadSdk = () => import("algosdk") } = {}) {
  const mod = await loadSdk();
  const algosdk = mod.default || mod;
  const account = algosdk.mnemonicToSecretKey(process.env.REFUND_ALGORAND_MNEMONIC.trim());
  const client = new algosdk.Algodv2("", "https://mainnet-api.4160.nodely.dev", "");
  const params = await client.getTransactionParams().do();
  return { algosdk, account, client, params };
}

export async function sendAlgorand(row, prep) {
  const { algosdk, account, client, params } = prep?.params ? prep : await prepareAlgorand(row);
  // algosdk v3 field names. v2 used from/to and returned { txId }; this file
  // was written against v2 while v3.6 is installed, so the builder threw
  // "Address must not be null or undefined" on EVERY Algorand refund - and it
  // threw AFTER the row was claimed, stranding the debt in `sending` with no
  // path back. Verified against the installed SDK: from/to throws,
  // sender/receiver builds. Building and signing never leave this process.
  let signed;
  try {
    const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: account.addr, receiver: row.payer, amount: Math.round(row.priceUsd * 1e6),
      assetIndex: 31566704, // USDC ASA
      note: new TextEncoder().encode("agent402 refund"),
      suggestedParams: params,
    });
    signed = txn.signTxn(account.sk);
  } catch (e) { throw markPreBroadcast(e); }
  const res = await client.sendRawTransaction(signed).do();
  // v3 returns `txid`. Reading the v2 name gave undefined, which would have
  // been waited on and then written to the ledger as the string "undefined" -
  // a hole in the one field the ledger treats as proof of repayment.
  const txid = res?.txid || res?.txId;
  if (typeof txid !== "string" || !txid.trim()) {
    throw new Error("Algorand broadcast returned no transaction id - MONEY MAY HAVE LEFT; resolve this row by hand");
  }
  await algosdk.waitForConfirmation(client, txid, 20);
  return txid;
}

// ---- Tempo -------------------------------------------------------------------
// The bytes32 memo a Tempo refund carries (TIP-20 transferWithMemo).
export function tempoRefundMemo() {
  const b = Buffer.alloc(32);
  Buffer.from("agent402 refund", "utf8").copy(b);
  return `0x${b.toString("hex")}`;
}

/** Reads before the claim: the token is the one the payment moved (proof.token,
 *  one tempoRefundTokens lists), the amount is the debt in its decimals,
 *  and the sending wallet must hold it. A refusal here leaves the row owed. */
async function prepareTempo(row, proof, accepts) {
  const { createPublicClient, http, isAddress } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { tempo } = await import("viem/tempo/chains");
  const offered = new Set((accepts?.assets || []).map((a) => String(a).toLowerCase()));
  const token = String(proof?.token || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(token) || !offered.has(token.toLowerCase())) throw new Error("the paid Tempo token is not one this server has offered (nothing was claimed or sent)");
  if (!isAddress(String(row.payer))) throw new Error(`payer is not an EVM address (${tag(row.payer)})`);
  const decimals = Number(proof.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("token decimals unreadable (nothing was claimed or sent)");
  const amount = BigInt(Math.round(Number(row.priceUsd) * 10 ** decimals));
  if (amount <= 0n) throw new Error("zero amount (nothing was claimed or sent)");
  const key = process.env.REFUND_TEMPO_KEY.trim();
  const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  const pub = createPublicClient({ chain: tempo, transport: http(TEMPO_RPC()) });
  const bal = await pub.readContract({ address: token, abi: [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [account.address] });
  if (bal < amount) throw new Error(`the Tempo refund wallet holds too little of the paid token (nothing was claimed or sent)`);
  return { from: account.address, token, amount, asset: token, rpcUrl: TEMPO_RPC() };
}

async function sendTempo(row, prep) {
  const { createWalletClient, http, encodeFunctionData } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { tempo } = await import("viem/tempo/chains");
  const { Abis } = await import("viem/tempo");
  const { prepareTransactionRequest, signTransaction, sendRawTransaction } = await import("viem/actions");
  const key = process.env.REFUND_TEMPO_KEY.trim();
  const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  const wallet = createWalletClient({ account, chain: tempo, transport: http(prep.rpcUrl) });
  const data = encodeFunctionData({ abi: Abis.tip20, functionName: "transferWithMemo", args: [row.payer, prep.amount, tempoRefundMemo()] });
  // Prepared, not hand-rolled (scripts/fund-tempo-fee-payer.js): Tempo
  // transactions are type 0x76 with the fee paid in a stablecoin, here the
  // same token the refund is sent in.
  const prepared = await prepareTransactionRequest(wallet, { account, chainId: tempo.id, calls: [{ to: prep.token, data }], feeToken: prep.token });
  const serialized = await signTransaction(wallet, prepared);
  return sendRawTransaction(wallet, { serializedTransaction: serialized });
}

// ---- Solana ------------------------------------------------------------------
// The same discipline as scripts/solana-refund-send.js: USDC only, the
// destination must already hold a USDC account (a payer of USDC on Solana
// has one), integer base units, our own signer on the memo.
const SOLANA_MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export async function solanaRpc(method, params) {
  const r = await fetch(SOLANA_RPC(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  const j = await r.json();
  if (j.error) {
    // A sendTransaction refused in preflight (-32002: the node simulated it and
    // it failed) was never broadcast. Its program logs name the instruction.
    const logs = Array.isArray(j.error.data?.logs) ? j.error.data.logs.slice(-6).join(" | ").slice(0, 600) : "";
    const err = j.error.data?.err ? ` err=${JSON.stringify(j.error.data.err).slice(0, 200)}` : "";
    const e = new Error(`${method}: ${String(j.error.message || "error").slice(0, 120)}${err}${logs ? ` logs: ${logs}` : ""}`);
    if (method === "sendTransaction" && j.error.code === -32002) markPreBroadcast(e);
    throw e;
  }
  return j.result;
}
async function solanaSigner() {
  const kit = await import("@solana/kit");
  const raw = process.env.REFUND_SOLANA_KEY.trim();
  const bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : new Uint8Array(kit.getBase58Encoder().encode(raw));
  return { kit, signer: await kit.createKeyPairSignerFromBytes(bytes) };
}
async function prepareSolana(row, proof, accepts) {
  const mint = String(accepts?.asset || "");
  if (mint !== SOLANA_USDC_MINT) throw new Error("our live Solana accept is not USDC (nothing was claimed or sent)");
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(row.payer))) throw new Error(`payer is not a Solana address (${tag(row.payer)})`);
  const decimals = Number.isInteger(Number(proof?.decimals)) ? Number(proof.decimals) : 6;
  const amount = BigInt(Math.round(Number(row.priceUsd) * 10 ** decimals));
  if (amount <= 0n) throw new Error("zero amount (nothing was claimed or sent)");
  const { signer } = await solanaSigner();
  const from = String(signer.address);
  const accountsOf = async (owner) => (await tokenAccountsByOwner(solanaRpc, owner, { mint })).value || [];
  const [srcAccts, dstAccts] = await Promise.all([accountsOf(from), accountsOf(row.payer)]);
  if (!srcAccts.length) throw new Error("the Solana refund wallet holds no USDC account (nothing was claimed or sent)");
  if (!dstAccts.length) throw new Error(`the payer holds no USDC account (${tag(row.payer)}; nothing was claimed or sent)`);
  if (BigInt(srcAccts[0].account.data.parsed.info.tokenAmount.amount) < amount) throw new Error("the Solana refund wallet holds too little USDC (nothing was claimed or sent)");
  const lamports = await solanaRpc("getBalance", [from]);
  if (Number(lamports?.value ?? lamports) < 1_000_000) throw new Error("the Solana refund wallet holds too little SOL for the fee (nothing was claimed or sent)");
  return { from, asset: mint, amount, source: srcAccts[0].pubkey, destination: dstAccts[0].pubkey };
}
async function sendSolana(row, prep) {
  const { kit, signer } = await solanaSigner();
  const { getTransferInstruction } = await import("@solana-program/token");
  const rpcClient = kit.createSolanaRpc(SOLANA_RPC());
  const { value: blockhash } = await rpcClient.getLatestBlockhash({ commitment: "confirmed" }).send();
  const instructions = [
    getTransferInstruction({ source: kit.address(prep.source), destination: kit.address(prep.destination), authority: signer, amount: prep.amount }),
    { programAddress: kit.address(SOLANA_MEMO_PROGRAM), accounts: [{ address: signer.address, role: kit.AccountRole.READONLY_SIGNER }], data: new TextEncoder().encode("agent402 refund") },
  ];
  const message = kit.pipe(
    kit.createTransactionMessage({ version: 0 }),
    (m) => kit.setTransactionMessageFeePayerSigner(signer, m),
    (m) => kit.setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => kit.appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await kit.signTransactionMessageWithSigners(message);
  const sig = kit.getSignatureFromTransaction(signed);
  // Re-sending the same signed bytes is the same transaction: it cannot pay twice.
  await solanaRpc("sendTransaction", [kit.getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 }]);
  return String(sig);
}

// Families whose refund is proven on chain before the row is marked paid.
export const OUTBOUND_PROOF_FAMILIES = Object.freeze(["tempo", "solana"]);

/**
 * Prove a sent refund on chain with the same check the inbound proof uses,
 * reversed: from our sending wallet to the payer, at least the amount, in the
 * token sent. Polled, because a transaction can be a block behind the answer.
 */
export async function proveRefundSent(row, tx, prep, { verify, attempts = 10, delayMs = 3000, pause = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last = { verified: false, reason: "not checked" };
  for (let i = 0; i < attempts; i++) {
    last = await verify({
      network: row.network, payer: prep.from, amountUsd: row.priceUsd, tx, createdAt: Date.now(),
      acceptsFor: () => ({ payTo: row.payer, asset: prep.asset, assets: [prep.asset] }),
      payToSetFor: () => [row.payer],
      rpcFor: () => prep.rpcUrl || null,
    });
    if (last.verified) return last;
    if (i < attempts - 1) await pause(delayMs);
  }
  return last;
}

/**
 * Pay each planned row: prove the inbound payment, read what the send needs
 * (a refusal there leaves the row owed), CLAIM it, send, prove the send on
 * chain where the family requires it, then mark it paid. Every step is
 * injected so the order is tested with stubs; main() wires the real ones.
 * A claimed row whose send failed BEFORE anything was broadcast
 * (isPreBroadcastFailure) is released back to owed through `release`, with
 * the reason as its note, so the next run retries it; any other failure after
 * the claim leaves the row `sending` for a human.
 * No row is started at or past `deadlineAt` (the run's time budget): the rest
 * are deferred, still owed and unclaimed, to the next run.
 * Returns { ok, failed, unverified, stuck, released, deferred }.
 */
export async function executeRefunds(rows, {
  verifyInbound, claim, send, markPaid,
  // The recipient is screened like every payout we make; a refusal or a
  // screen that cannot run HOLDS the row (still owed, never sent).
  screen = null,
  // A payee the screen finds LISTED is not held for a human: the row is
  // moved to blocked (blocked property, never sent, never written off) and
  // the event is reported to the server's sanctions store. `block(row)`
  // resolves true when both landed; on any failure the row stays owed and held.
  block = null,
  prepare = async () => null,
  prove = async () => ({ verified: false, reason: "no outbound verifier" }),
  release = null,
  pause = (ms) => new Promise((r) => setTimeout(r, ms)),
  deadlineAt = Infinity,
  now = Date.now,
  log = console,
} = {}) {
  let ok = 0, failed = 0, unverified = 0, stuck = 0, released = 0, deferred = 0, blocked = 0;
  const list = rows || [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (!(now() < deadlineAt)) {
      deferred = list.length - i;
      log.warn(`DEFER ${deferred} row(s): this run's time budget is spent, so no further row is claimed; each stays owed for the next run (no row is cut off mid-send)`);
      break;
    }
    let claimedRow = false; // this run holds the row's claim (set once the claim succeeds)
    try {
      // PROVE THE PAYMENT BEFORE REPAYING IT. The debt was recorded on the
      // facilitator's success:true, which is unforgeable by a buyer but not
      // guaranteed true - a facilitator can be wrong, and this week it was, in
      // the opposite direction (Stellar reported failure for transfers that
      // confirmed). So the same payer, our payTo, and at least the amount must
      // be confirmed on-chain before anything leaves. Fails closed: an
      // unverifiable row is HELD, still owed, never paid and never written off.
      const proof = await verifyInbound(row);
      if (!proof?.verified) {
        await pause(1500);
        log.warn(`HOLD  #${row.id} $${row.priceUsd} -> ${tag(row.payer)}: UNVERIFIED - ${withoutUrls(proof?.reason || "no proof")}`);
        unverified++;
        continue;
      }
      log.log(`      #${row.id} inbound payment confirmed on-chain`);
      // A Lightning refund pays the buyer's own invoice: no address exists to screen.
      if (screen && familyOf(row.network) !== "lightning") {
        try { await screen(row); } catch (e) {
          // A fixed reason only: the screen's own message can name a listed
          // entity, and this log is published by the workflow run.
          const why = e?.sanctioned ? "address is listed" : e?.screenUnavailable ? "list not loaded" : e?.statusCode === 502 ? "address unreadable" : "screen did not run";
          if (e?.sanctioned && typeof block === "function") {
            let outcome = false;
            try { outcome = await block(row); } catch { outcome = false; }
            if (outcome === BLOCK_UNRECORDED) {
              log.warn(`FAIL  #${row.id} $${row.priceUsd} -> ${tag(row.payer)}: held as blocked property (never sent), but its sanctions event was not recorded; record it by hand`);
              blocked++;
              failed++;
              continue;
            }
            if (outcome === true) {
              log.warn(`BLOCK #${row.id} $${row.priceUsd} -> ${tag(row.payer)}: refused, the payee is on a sanctions list; held as blocked property (never sent) and recorded for the blocked-property report`);
              blocked++;
              continue;
            }
          }
          log.warn(`HOLD  #${row.id} $${row.priceUsd} -> ${tag(row.payer)}: payout screen refused (${why}); held for a human, still owed`);
          unverified++;
          continue;
        }
      }
      // Reads that can refuse (balances, the payer's token account) run
      // before the claim, so a refusal leaves the row owed for the next run.
      const prep = await prepare(row, proof);
      // CLAIM BEFORE SENDING. Verification proves we were paid; it can never
      // prove we have not already refunded, and it stays true forever. So the
      // row is moved to `sending` first: a crash between broadcast and
      // mark-paid leaves it stuck there for a human instead of being re-sent
      // by the next run. Losing the claim race means another runner has it,
      // or the row is no longer owed (paid, or void).
      const claimed = await claim(row.id);
      if (!claimed) {
        log.warn(`HOLD  #${row.id}: could not claim (already sending, resolved or voided, or another run has it)`);
        unverified++;
        continue;
      }
      claimedRow = true;
      const tx = await send(row, proof, prep);
      if (OUTBOUND_PROOF_FAMILIES.includes(familyOf(row.network))) {
        const out = await prove(row, tx, prep, proof);
        if (!out?.verified) {
          log.error(`STUCK #${row.id}: sent, but the refund is not proven on chain yet (${withoutUrls(out?.reason || "no proof")}) - the row stays 'sending', is never re-sent, and is resolved by hand from the sending wallet's history`);
          stuck++;
          continue;
        }
        log.log(`      #${row.id} refund confirmed on-chain`);
      }
      await markPaid(row.id, String(tx));
      log.log(`PAID  #${row.id} $${row.priceUsd} -> ${tag(row.payer)}  (tx in the ledger, not this log)`);
      ok++;
      await pause(1500);
    } catch (e) {
      // Redacted BEFORE the cut: a URL cut in half is no longer the secret
      // value the log masks.
      const msg = withoutUrls(e?.shortMessage || e?.message || String(e)).slice(0, 160);
      // A claimed row whose send failed before anything was broadcast cannot
      // have moved money, so it goes back to owed with the reason as its note
      // and the next run retries it. Only that class is released here.
      if (claimedRow && typeof release === "function" && isPreBroadcastFailure(e)) {
        let back = false;
        try { back = await release(row.id, `refund-run: released, the send failed before broadcast (${msg.slice(0, 100)})`); }
        catch (re) { log.error(`      release of #${row.id} failed: ${withoutUrls(re?.message || String(re)).slice(0, 120)}`); }
        if (back) {
          log.error(`FAIL  #${row.id}: ${msg}`);
          log.error(`      -> released back to owed: nothing was broadcast; the next run retries it once the wallet can pay`);
          failed++; released++;
          continue;
        }
      }
      // If the failure came after the claim, the row is now stuck in `sending`
      // and will NOT be retried automatically - that is deliberate. Whether the
      // money left is exactly what a human must check before releasing it.
      log.error(`FAIL  #${row.id}: ${msg}`);
      log.error(`      -> if this row is now 'sending', check the chain before resolving it; it will not auto-retry`);
      failed++;
    }
  }
  return { ok, failed, unverified, stuck, released, deferred, blocked };
}

// AGE OF OWED ROWS (dry runs only; nothing is written). A debt whose buyer
// cannot be repaid (a payer with no route back, a chain without a sender) stays
// owed; this report shows how long rows have waited, so an owner reads aging
// debts from the plan instead of from the ledger by hand. Counts always; the
// amounts only outside a public log.
const DAY_MS = 86_400_000;
export const OWED_AGE_BUCKETS = Object.freeze([
  Object.freeze({ underDays: 30, label: "under 30 days" }),
  Object.freeze({ underDays: 90, label: "30 to 89 days" }),
  Object.freeze({ underDays: 365, label: "90 to 364 days" }),
  Object.freeze({ underDays: 1095, label: "1 to 3 years" }),
  Object.freeze({ underDays: Infinity, label: "3 years or more" }),
]);
/** { buckets: [{ label, rows, usd }], undated, oldestDays } over the owed rows
 *  (a row with no status is read as owed, as the plan does). A row with no
 *  usable createdAt is counted as undated, never as new. */
export function owedAgeReport(rows, now = Date.now()) {
  const buckets = OWED_AGE_BUCKETS.map((b) => ({ label: b.label, rows: 0, usd: 0 }));
  let undated = 0, oldestDays = null;
  for (const r of rows || []) {
    if (!r || (r.status && r.status !== "owed")) continue;
    const at = Number(r.createdAt);
    if (!Number.isFinite(at) || at <= 0 || at > now) { undated++; continue; }
    const days = Math.floor((now - at) / DAY_MS);
    if (oldestDays === null || days > oldestDays) oldestDays = days;
    const i = OWED_AGE_BUCKETS.findIndex((b) => days < b.underDays);
    buckets[i].rows++;
    buckets[i].usd = Number((buckets[i].usd + (Number(r.priceUsd) || 0)).toFixed(6));
  }
  return { buckets, undated, oldestDays };
}
function printOwedAge(rows, log, now) {
  const rep = owedAgeReport(rows, now);
  const pub = isPublicLog();
  log.log("\nOWED BY AGE (read only):");
  for (const b of rep.buckets) log.log(`   ${b.label}: ${b.rows} row(s)${pub ? "" : `, $${b.usd}`}`);
  if (rep.undated) log.log(`   no usable date: ${rep.undated} row(s)`);
  if (rep.oldestDays !== null) log.log(`   oldest: ${rep.oldestDays} day(s)`);
}

/**
 * Plan, print, and (live only) execute. A dry run prints the plan and returns
 * before any step that reads a chain or touches the ledger.
 */
export async function refundRun({ rows, totals = {}, live = false, planOptions = {}, deps = {}, timeBudgetSeconds = null, log = console, now = Date.now() } = {}) {
  // A public log (PUBLIC_LOG=1, the workflow) names rows, never what they add
  // up to: the reviewer reads amounts from a dry run in an operator terminal
  // or GET /__operator/refunds.json.
  log.log(`refund-run against ${TARGET} - ledger: ${isPublicLog() ? "read (totals in an operator terminal)" : JSON.stringify(totals)}`);
  const plan = planRefunds(rows, { now, ...planOptions });
  // Each line names the response status the debt was recorded on, so a
  // reviewer reading the dry run can tell a failed answer from a buyer who
  // disconnected (499) before approving a live run.
  const what = (r) => `${r.slug}${r.httpStatus ? `, http ${r.httpStatus}` : ""}${isReviewHold(r) ? `, review: ${reviewHoldKind(r)}` : r.hangupReason ? `, ${r.hangupReason}` : ""}`;
  const amountOf = (r) => (r.amountFrom ? ` ${amountSourceText(r)}` : "");
  for (const [reason, held] of Object.entries(plan.held)) {
    log.log(`\nHELD (${reason}): ${held.length}`);
    for (const r of held) log.log(`   #${r.id} ${r.network} $${r.priceUsd} -> ${tag(r.payer)} (${what(r)})${amountOf(r)}`);
  }
  log.log(`\nTO SEND: ${plan.send.length} refund(s), $${plan.totalUsd} total`);
  for (const r of plan.send) log.log(`   #${r.id} ${r.network} $${r.priceUsd} -> ${tag(r.payer)} (${what(r)})${amountOf(r)}`);
  if (Number.isFinite(timeBudgetSeconds)) log.log(`time budget: no row is started after ${timeBudgetSeconds}s; the rows left then wait, still owed, for the next run (narrow a run with only_rows)`);
  if (!live) {
    printOwedAge(rows, log, now);
    log.log("\nDRY RUN - no money moved. Set REFUND_LIVE=true to execute.");
    if (isPublicLog()) log.log("Amounts are withheld in this public log: for the plan with amounts, run `node scripts/refund-run.js` (dry by default) with AGENT402_OPERATOR_TOKEN in an operator terminal, or read GET /__operator/refunds.json?status=owed.");
    return { plan, executed: false };
  }
  if (!plan.send.length) { log.log("nothing to send."); return { plan, executed: false }; }
  const result = await executeRefunds(plan.send, { ...(await (typeof deps === "function" ? deps(plan) : deps)), log });
  log.log(`\ndone: ${result.ok} paid, ${result.failed} failed (${result.released || 0} released back to owed), ${result.unverified} held unverified, ${result.stuck} sent and awaiting proof, ${result.deferred || 0} deferred to the next run, ${result.blocked || 0} held as blocked property (all unpaid rows remain owed or sending)`);
  return { plan, executed: true, result };
}

// A ledger write, retried only on 429. The server's limiter answers 429
// before the handler touches the ledger, so a 429 means nothing was written
// and resending is safe. Any other failure is returned as-is: a network error or a 5xx may
// have landed, and guessing there is how a row gets resolved twice.
export async function ledgerUpdate(body, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 4 } = {}) {
  for (let i = 1; ; i++) {
    const res = await fetchImpl(`${TARGET}/__operator/refunds/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });
    if (res.status !== 429 || i >= attempts) return res;
    const wait = Math.min(120, Math.max(1, Number(res.headers?.get?.("retry-after")) || 60));
    console.warn(`      ledger ${body.action} #${body.id}: HTTP 429, retrying in ${wait}s (${i}/${attempts - 1})`);
    await sleep(wait * 1000);
  }
}

// true when this run owns the row. 409 is the server's "not updated" answer:
// another runner holds it or it is resolved. Anything else is not a lost race
// and must not be logged as one.
async function claimForSend(id) {
  const res = await ledgerUpdate({ id, action: "claim", note: "refund-run: claimed before broadcast" });
  if (res.ok) return true;
  if (res.status === 409) return false;
  throw new Error(`claim failed for row ${id}: HTTP ${res.status} (nothing was sent)`);
}

async function markPaid(id, tx) {
  const res = await ledgerUpdate({ id, action: "paid", tx });
  if (!res.ok) throw new Error(`mark-paid failed for row ${id}: HTTP ${res.status}`);
}

// Hand a claimed row back to owed (the server's "release" action, note
// required). Only executeRefunds calls it, and only for a send that failed
// before anything was broadcast.
async function releaseClaim(id, note) {
  const res = await ledgerUpdate({ id, action: "release", note });
  if (res.ok) return true;
  throw new Error(`release failed for row ${id}: HTTP ${res.status} (the row stays sending)`);
}

// A refund whose payee is listed: the row is held as blocked property
// (action "block", never sent, never voided) and the event is kept in the
// server's sanctions store, which then reads `due` until the
// blocked-property report is marked filed. True only when both landed;
// false when the row was not blocked (it stays owed); BLOCK_UNRECORDED when
// the row is held blocked but the event did not land, which the run reports
// as a failure (the event must be recorded by hand).
export const BLOCK_UNRECORDED = "blocked-unrecorded";
export async function blockListedRefund(row, { fetchImpl = fetch } = {}) {
  const res = await ledgerUpdate({ id: row.id, action: "block", note: "refund-run: payee is on a sanctions list; held as blocked property, never sent" }, { fetchImpl });
  if (!res.ok) return false;
  let status = 0;
  try {
    const ev = await fetchImpl(`${TARGET}/__operator/sanctions-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ kind: "blocked-refund", address: row.payer, network: row.network, amountUsd: row.priceUsd, refundId: row.id, route: row.slug ? `refund of ${row.slug}` : null, rail: "refund" }),
    });
    status = ev.status;
    if (ev.ok) return true;
  } catch { status = 0; }
  console.warn(`      #${row.id}: held as blocked, but the sanctions event was not recorded (HTTP ${status || "unreachable"}); record it by hand`);
  return BLOCK_UNRECORDED;
}

/** A Lightning row's proof: the server holds an invoice it issued under this
 *  payment hash, spent or paid, and the buyer's refund claim on it. */
export async function verifyLightningClaim(row, { fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`${TARGET}/api/lightning/refund-claim?paymentHash=${encodeURIComponent(String(row.evidence || "").toLowerCase())}`);
    const j = await r.json();
    return j?.claimed === true && j?.refund === "owed" ? { verified: true } : { verified: false, reason: "no buyer claim on file" };
  } catch { return { verified: false, reason: "the claim could not be read" }; }
}
/** Send one claimed Lightning refund from the server's receive wallet (the
 *  run already moved the row to sending). Returns the send's proof. */
export async function sendLightningThroughServer(row, { fetchImpl = fetch } = {}) {
  const r = await fetchImpl(`${TARGET}/__operator/lightning/refund-send`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ id: row.id, claimed: true }) });
  let j = {};
  try { j = await r.json(); } catch { /* read below */ }
  if (r.ok && j.paid === true && j.proof) return String(j.proof);
  const e = new Error(`lightning refund send: HTTP ${r.status}${j.error ? ` (${String(j.error).slice(0, 80)})` : ""}`);
  if (j.nothingSent === true || r.status === 404 || r.status === 409 || r.status === 503) markPreBroadcast(e);
  throw e;
}

/**
 * The inbound proof for a row: the rail's own check, and on Robinhood Chain a
 * row it could not prove read again for a CASHCAT payment. A CASHCAT payment
 * is repaid only with REFUND_CASHCAT=on; otherwise it is held with the reason.
 */
export async function withCashcatProof(row, proof, { payToSet, receiptOf, env = process.env } = {}) {
  if (proof?.verified || row?.network !== CASHCAT_REFUND_NETWORK) return proof;
  const c = await verifyCashcatInbound(row, { payToSet, receiptOf });
  if (!c.verified) return proof;
  if (!cashcatRefundsEnabled(env)) return { verified: false, reason: CASHCAT_HELD_REASON };
  const units = cashcatShareUnits(row, c.units);
  return units === null ? { verified: false, reason: CASHCAT_PART_HELD_REASON } : { ...c, units };
}

export const CASHCAT_PART_HELD_REASON = "paid in CASHCAT, and this row is a part of its charge whose share of the payment cannot be read (no settled amount on the sale record). Held, still owed: a person repays the share";
/**
 * The CASHCAT units a row repays: the payment's units scaled to the row's
 * share of the sale (its amount over the whole sale, at most all of it), so
 * a part of a charge (an unread-pages row, a settlement's own row lowered by
 * it) never repays the whole payment. A row that is a part of its charge with
 * no whole-sale amount to scale by is null (held). Pure.
 */
export function cashcatShareUnits(row, units) {
  const all = BigInt(units);
  const evidence = String(row?.evidence || "");
  const part = evidence.includes("#") || isUnreadShareSlug(row?.slug);
  const charge = Number(row?.chargeSettledUsd);
  const share = Number(row?.priceUsd);
  if (!(row?.chargeSettledUsd != null && Number.isFinite(charge) && charge > 0)) return part ? null : all;
  if (!(Number.isFinite(share) && share > 0)) return null;
  const num = BigInt(Math.round(share * 1e6)), den = BigInt(Math.round(charge * 1e6));
  if (den <= 0n) return null;
  return num >= den ? all : (all * num) / den;
}

async function main() {
  if (!TOKEN) { console.error("AGENT402_OPERATOR_TOKEN is required"); process.exit(2); }
  // Parsed before anything is read: a malformed filter refuses the run.
  const onlyRows = parseRowFilter(process.env.REFUND_ONLY_ROWS);
  const senders = {
    evm: !!(process.env.REFUND_EVM_KEY || "").trim(),
    stellar: !!(process.env.REFUND_STELLAR_SECRET || "").trim(),
    algorand: !!(process.env.REFUND_ALGORAND_MNEMONIC || "").trim(),
    tempo: !!(process.env.REFUND_TEMPO_KEY || "").trim(),
    solana: !!(process.env.REFUND_SOLANA_KEY || "").trim(),
    // The server's receive wallet sends; the run needs only its operator token.
    lightning: true,
  };
  const res = await fetch(`${TARGET}/__operator/refunds.json?status=owed`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!res.ok) { console.error(`refunds.json HTTP ${res.status}`); process.exit(2); }
  const { refunds, totals } = await res.json();
  // Which Lightning debts a buyer has claimed (an unclaimed one is held), and
  // which the server holds (a proof the region check refused: never planned).
  const lightningClaimed = new Set();
  const lightningHeld = new Set();
  for (const r of (refunds || []).filter((x) => familyOf(normalizeNetwork(x.network)) === "lightning")) {
    try {
      const c = await (await fetch(`${TARGET}/api/lightning/refund-claim?paymentHash=${encodeURIComponent(String(r.evidence || "").toLowerCase())}`)).json();
      if (c?.held === true || c?.refund === "held") lightningHeld.add(String(r.evidence).toLowerCase());
      else if (c?.claimed === true) lightningClaimed.add(String(r.evidence).toLowerCase());
    } catch { /* held as unclaimed */ }
  }

  // The real steps, built only for a live run with something to send.
  const deps = async () => {
    const accepts = await liveAcceptsByNetwork();
    const payToSets = ourPayToSet(accepts);
    const { verifyInboundPayment } = await import("../src/payment-verify.js");
    const { confirmStellarTransfer } = await import("../src/stellar-confirm.js");
    const rpcFor = (n) => proofRpcsFor(n);
    return {
      deadlineAt: STARTED_AT + TIME_BUDGET_SECONDS * 1000,
      verifyInbound: async (row) => {
        const inbound = (over = {}) => verifyInboundPayment({
        network: row.network, payer: row.payer, amountUsd: row.priceUsd,
        tx: proofTxOf(row), createdAt: row.createdAt,
        // gateway-batched rows are proven by Gateway's transfer record.
        wire: row.wire,
        acceptsFor: (n) => accepts[n],
        payToSetFor: (n) => payToSets.get(n) || [],
        // A referral-rail row paid the referral network's split contract.
        // and counts only when that contract routed it to our merchant.
        referralPayTo: (process.env.REFERRAL_PAY_TO || "").trim() || null,
        referralMerchantId: (process.env.REFERRAL_MERCHANT_ID || "").trim() || null,
        referralPayout: (process.env.REFERRAL_PAYOUT_ADDRESS || "").trim() || null,
        referralRoutedTopic: (process.env.REFERRAL_ROUTED_TOPIC || "").trim() || null,
        rpcFor,
        receiptRetryDelaysMs: RECEIPT_RETRY_DELAYS_MS,
        stellarConfirm: confirmStellarTransfer, ...over,
        });
        if (familyOf(row.network) === "lightning") return verifyLightningClaim(row);
        // The EVM rails share one receiving wallet, so Base's payTo set stands in while BNB Chain is off.
        const bnbPayTo = payToSets.get(BNB_CAIP2) || payToSets.get("eip155:8453") || [];
        const first = await withBnbProof(row, await inbound(), { liveAsset: accepts[BNB_CAIP2]?.asset, verify: (asset) => inbound({ acceptsFor: () => ({ ...(accepts[BNB_CAIP2] || {}), asset, payTo: [...bnbPayTo][0] }), payToSetFor: () => bnbPayTo }) });
        return withCashcatProof(row, first, { payToSet: payToSets.get(row.network) || [], receiptOf: async (tx) => {
        let last = null;
        for (const url of [rpcFor(row.network)].flat().filter(Boolean)) { try { return await verifyRpc(url, "eth_getTransactionReceipt", [tx], fetch, 10_000); } catch (e) { last = e; } }
        throw last || new Error("no RPC");
      } });
      },
      claim: claimForSend,
      release: releaseClaim,
      // record: false - this process holds no store; a listed payee is
      // reported to the server by `block` below.
      screen: async (row) => {
        const { loadSanctions, assertPayoutScreened } = await import("../src/tools/sanctions-kit.js");
        await loadSanctions();
        await assertPayoutScreened(row.payer, { label: tag(row.payer), record: false });
      },
      block: (row) => blockListedRefund(row),
      prepare: (row, proof) => {
        const family = familyOf(row.network);
        if (family === "tempo") return prepareTempo(row, proof, accepts[row.network]);
        if (family === "solana") return prepareSolana(row, proof, accepts[row.network]);
        if (proof?.bnbAsset) return prepareEvm(row, { ...(accepts[row.network] || {}), asset: proof.bnbAsset });
        if (family === "evm") return prepareEvm(row, accepts[row.network], proof?.cashcat ? { tokenUnits: proof.units } : {});
        if (family === "stellar") return prepareStellar(row);
        if (family === "algorand") return prepareAlgorand(row);
        return null;
      },
      send: (row, proof, prep) => {
        const family = familyOf(row.network);
        if (family === "evm") return sendEvm(row, accepts[row.network], prep);
        if (family === "stellar") return sendStellar(row, prep);
        if (family === "algorand") return sendAlgorand(row, prep);
        if (family === "tempo") return sendTempo(row, prep);
        if (family === "solana") return sendSolana(row, prep);
        if (family === "lightning") return sendLightningThroughServer(row);
        throw new Error(`no sender for ${family}`);
      },
      prove: (row, tx, prep) => proveRefundSent(row, tx, { ...prep, rpcUrl: prep?.rpcUrl || rpcFor(row.network) }, { verify: verifyInboundPayment }),
      markPaid,
    };
  };

  const out = await refundRun({
    rows: refunds, totals, live: LIVE, deps, timeBudgetSeconds: TIME_BUDGET_SECONDS,
    planOptions: {
      onlyChain: ONLY_CHAIN,
      onlyRows,
      maxPerPayerUsd: MAX_PER_PAYER,
      minRefundUsd: MIN_REFUND,
      includeSynthetic: /^(1|true|yes)$/i.test(process.env.REFUND_INCLUDE_SYNTHETIC || ""),
      includeLastingHangups: /^(1|true|yes)$/i.test((process.env.REFUND_INCLUDE_LASTING_HANGUPS || "").trim()),
      includeRepeatHangups: /^(1|true|yes)$/i.test((process.env.REFUND_INCLUDE_REPEAT_HANGUPS || "").trim()),
      includeReviewHolds: /^(1|true|yes)$/i.test((process.env.REFUND_INCLUDE_REVIEW_HOLDS || "").trim()),
      senders,
      lightningClaimed,
      lightningHeld,
    },
  });
  if (!out.executed) return;
  const { failed, unverified, stuck } = out.result;
  // A run where everything was HELD used to exit 0 and read as green. A whole
  // class being systematically unverifiable is exactly what that hides.
  process.exit(failed || unverified || stuck ? 1 : 0);
}

// Importing for tests must not run the CLI.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(withoutUrls(e?.stack || e)); process.exit(1); });
}
