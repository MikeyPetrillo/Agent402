// Refund lookup: "did Agent402 refund this payment?", answerable by anyone who
// holds the settlement transaction.
//
// Why it exists (2026-09-29): a Base refund is a USDC transfer from one of our
// sending wallets, and a wallet app shows it with no memo, so a buyer who
// receives one cannot tell it came from us or which payment it repays.
// (Stellar and Algorand refunds carry an "agent402 refund" memo; since
// 2026-09-30 an EVM refund carries "agent402 refund for <settlement tx>" as a
// UTF-8 suffix on its input data, readable on an explorer, not in wallets.)
//
// What it may say. The caller presents a transaction hash, which is already
// public on chain, and learns only facts about THAT payment that the chain
// shows or that repay it: the refund status, the amount, the network it
// settled on, and our refund transaction (itself public) once sent. Never the
// payer address, never the tool bought, never the ledger's notes, never
// another row. Exact match only: the input must look like one transaction
// hash, so there is no prefix search and nothing to enumerate, and an unknown
// transaction answers in exactly the same shape as a known one with no refund
// ("none"), so the answer does not say whether we ever saw that payment.
//
// One transaction can hold several payments (a rail that settles more than
// one authorization in a transaction keys each debt `<tx>#<nonce>`), so the
// answer lists every refund of that transaction in `refunds`, each with its
// own status and amount, and leads with the one furthest from repaid. The
// nonce is never shown and is never a lookup key: the buyer holds the tx.
import { isHostedService, operatorContactText } from "./operator-identity.js";
import { refundsByTransaction } from "./refund-ledger.js";
import { publicRefundStatus, publicRefundStatusOf, REFUND_LEAD_ORDER, PUBLIC_REFUND_STATUSES } from "./refund-status-word.js";

// The large crawl's rows keyed `<tx>#unread` and `<tx>#undelivered` name their settlement too.
const KEYED_EVIDENCE = /^(0x[0-9a-fA-F]{64})#(?:0x[0-9a-fA-F]{64}|unread|undelivered)$/;
/** The settlement transaction a ledger row's evidence names: the evidence
 *  itself, or the part before `#` of a per-payment key or a crawl row's key. */
export function evidenceTx(evidence) {
  const e = String(evidence || "").trim();
  const m = KEYED_EVIDENCE.exec(e);
  return m ? m[1] : e;
}

const CAIP_TO_CHAIN = {
  "eip155:8453": "base", "eip155:137": "polygon", "eip155:42161": "arbitrum", "eip155:10": "optimism",
  "eip155:43114": "avalanche", "eip155:42220": "celo", "eip155:143": "monad", "eip155:1329": "sei",
  "eip155:4663": "robinhood", "eip155:4217": "tempo", "eip155:5042": "arc",
  "eip155:57073": "ink", "eip155:56": "bnb",
};
const EXPLORER = {
  base: (h) => `https://basescan.org/tx/${h}`,
  polygon: (h) => `https://polygonscan.com/tx/${h}`,
  arbitrum: (h) => `https://arbiscan.io/tx/${h}`,
  optimism: (h) => `https://optimistic.etherscan.io/tx/${h}`,
  avalanche: (h) => `https://snowtrace.io/tx/${h}`,
  celo: (h) => `https://celoscan.io/tx/${h}`,
  monad: (h) => `https://monadscan.com/tx/${h}`,
  sei: (h) => `https://seiscan.io/tx/${h}`,
  arc: (h) => `https://explorer.arc.io/tx/${h}`,
  ink: (h) => `https://explorer.inkonchain.com/tx/${h}`,
  bnb: (h) => `https://bscscan.com/tx/${h}`,
  robinhood: (h) => `https://robinhoodchain.blockscout.com/tx/${h}`,
  tempo: (h) => `https://explore.tempo.xyz/tx/${h}`,
  solana: (h) => `https://solscan.io/tx/${h}`,
  stellar: (h) => `https://stellar.expert/explorer/public/tx/${h}`,
  algorand: (h) => `https://allo.info/tx/${h}`,
};

/** The friendly chain name for a network as the ledger recorded it (CAIP-2 or
 *  a rail name). null when unrecognised. */
export function chainOf(network) {
  const n = String(network || "").trim();
  if (!n) return null;
  const lower = n.toLowerCase();
  if (CAIP_TO_CHAIN[lower]) return CAIP_TO_CHAIN[lower];
  if (lower.startsWith("solana:")) return "solana";
  if (lower.startsWith("stellar:")) return "stellar";
  if (lower.startsWith("algorand:")) return "algorand";
  return EXPLORER[lower] ? lower : null;
}

export function explorerTxUrl(network, tx) {
  const c = chainOf(network);
  return c && tx ? EXPLORER[c](tx) : null;
}

// One transaction hash, nothing else: 0x + 64 hex (EVM, Tempo), 64 hex
// (Stellar), base58 of a Solana signature, base32 of an Algorand txid.
const HEX64 = /^(0x)?[0-9a-fA-F]{64}$/;
const BASE58_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const BASE32_TXID = /^[A-Z2-7]{52}$/;

/** The candidate ledger keys for one presented hash, or null when the input
 *  is not shaped like exactly one transaction hash. Hex is case-insensitive
 *  by definition, so a hex hash is tried as given and lowercased; base58 and
 *  base32 are exact. */
export function lookupKeys(input) {
  const t = typeof input === "string" ? input.trim() : "";
  if (!t || t.length > 100) return null;
  if (HEX64.test(t)) return [...new Set([t, t.toLowerCase()])];
  if (BASE58_SIG.test(t) || BASE32_TXID.test(t)) return [t];
  return null;
}

const NOTES = {
  none: "No refund is recorded for this transaction. A payment is refunded only when it settled and the call failed to deliver; a call that returned an error before its x402 settlement was never charged.",
  owed: "A refund is recorded and owed. It is sent to the paying wallet on the same network after the payment is re-verified on chain.",
  sending: "The refund is being sent now.",
  paid: "Refunded. refundTx is our transfer back to the paying wallet on the same network.",
  void: "This payment was reviewed and no refund is due (for example, the call was delivered after all).",
  held: "A refund is recorded and held for review; it has not been paid.",
  remitted: isHostedService()
    ? "The refund went unclaimed for three years and was reported and paid to the North Carolina Department of State Treasurer as unclaimed property; the owner can claim it there, and can write to us at help@agent402.tools for the report reference."
    : `The refund went unclaimed for three years and was reported and paid to a state's unclaimed property program; the owner can claim it there, and can write to ${operatorContactText()} for the report reference.`,
};
// A ledger row as the public answer names it: a row held as blocked reads
// `held` (recorded, under review, not paid), never `none`; so does an owed row
// of the class its writer holds for review (a kept answer that was lost),
// whose 409 promised no payment (src/refund-status-word.js). The row's class
// decides it (its `hangupReason`); its note is never read here.
const publicStatusOf = publicRefundStatusOf;

/** The public answer for one row (or null = none). Same key set always.
 *  `found` is true exactly when status is not "none" (so it says no more than
 *  status does); `priceUsd` is the price of the call that payment bought, the
 *  amount a refund repays (`amountUsd`, kept for earlier readers); `txUrl`
 *  is the payment itself on its explorer. */
export function publicRefundView(tx, row, rows = row ? [row] : []) {
  const status = row && NOTES[publicStatusOf(row)] ? publicStatusOf(row) : "none";
  const has = status !== "none";
  const refundTx = has && status === "paid" && row.paidTx ? String(row.paidTx) : null;
  const price = has ? Number(Number(row.priceUsd || 0).toFixed(6)) : null;
  return {
    tx,
    found: has,
    status,
    priceUsd: price,
    amountUsd: price,
    network: has ? (row.network || null) : null,
    chain: has ? chainOf(row.network) : null,
    // Only a real transaction hash links out (a fallback ledger key is not one).
    txUrl: has && lookupKeys(tx) ? explorerTxUrl(row.network, tx) : null,
    refundTx,
    refundTxUrl: refundTx ? explorerTxUrl(row.network, refundTx) : null,
    refundedAt: refundTx && row.resolvedAt ? new Date(row.resolvedAt).toISOString() : null,
    note: NOTES[status],
    // Every refund recorded for this transaction (one, except where several
    // payments settled in it), oldest first; empty when there is none.
    refunds: rows.filter((r) => r && NOTES[publicStatusOf(r)] && r.status !== "none").map((r) => {
      const sent = r.status === "paid" && r.paidTx ? String(r.paidTx) : null;
      const p = Number(Number(r.priceUsd || 0).toFixed(6));
      return { status: publicStatusOf(r), priceUsd: p, amountUsd: p, refundTx: sent, refundTxUrl: sent ? explorerTxUrl(r.network, sent) : null, refundedAt: sent && r.resolvedAt ? new Date(r.resolvedAt).toISOString() : null };
    }),
  };
}

// The row an answer leads with, and the public status list, live in
// src/refund-status-word.js (an import-free leaf the FAQ page reads too).
const LEAD_ORDER = REFUND_LEAD_ORDER;
export { PUBLIC_REFUND_STATUSES };

const STATUS_WORDS = { none: "No refund recorded", owed: "Owed", sending: "Being sent", paid: "Refunded", void: "No refund due", held: "Under review", remitted: "Paid to the state as unclaimed property" };
/** The same answer as words for the form on /refunds. `view` is refundLookup's
 *  answer, or { error } when the lookup could not be made. */
export function refundAnswerHtml(view, esc) {
  const box = (h, body) => `<div class="hp-answer" role="status" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);padding:var(--sp-4) var(--sp-4h);margin:0 0 var(--sp-4);max-width:var(--measure);"><strong>${esc(h)}</strong>${body}</div>`;
  const p = (html) => `<p style="font-size:var(--fs-base);line-height:1.6;margin:var(--sp-2) 0 0;overflow-wrap:anywhere;">${html}</p>`;
  if (view.error) return box("Not looked up", p(esc(view.error)));
  const link = (href, t) => (href ? `<a href="${esc(href)}" rel="noopener">${esc(t)}</a>` : esc(t));
  const each = view.refunds.length > 1 ? view.refunds.map((r) => p(`${esc(STATUS_WORDS[r.status])}: $${esc(String(r.priceUsd))}${r.refundTx ? `, ${link(r.refundTxUrl, "our transfer back")}` : ""}`)).join("") : "";
  return box(STATUS_WORDS[view.status], p(esc(view.note)) + p(`Payment: ${link(view.txUrl, view.tx)}${view.found && !each ? `, $${esc(String(view.priceUsd))}` : ""}`) + each + (!each && view.refundTx ? p(`Our transfer back: ${link(view.refundTxUrl, view.refundTx)}`) : ""));
}

/** Look one presented transaction up. Throws a 400 for input that is not one
 *  transaction hash; otherwise always answers the same shape. */
export function refundLookup(input, { byTransaction = refundsByTransaction } = {}) {
  const keys = lookupKeys(input);
  if (!keys) {
    const e = new Error("\"tx\" must be one settlement transaction hash (0x-prefixed hex on EVM chains, a signature on Solana, a transaction id on Stellar or Algorand).");
    e.statusCode = 400;
    throw e;
  }
  const seen = new Map();
  for (const k of keys) for (const r of byTransaction(k) || []) if (r && !seen.has(r.evidence)) seen.set(r.evidence, r);
  const rows = [...seen.values()];
  const lead = LEAD_ORDER.map((s) => rows.find((r) => publicStatusOf(r) === publicRefundStatus(s))).find(Boolean) || null;
  return publicRefundView(keys[0], lead, rows);
}

/** A caller's own refunds, for identity-bound surfaces (my-usage).
 *  The settlement tx is included here: the caller proved the wallet. */
export function ownRefundsView(rows) {
  const list = (Array.isArray(rows) ? rows : []).map((r) => ({
    ...publicRefundView(evidenceTx(r.evidence), r),
    recordedAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
  })).map(({ note, refunds, ...rest }) => rest);
  // A row keyed on the payer|slug|minute fallback has no settlement tx to show.
  for (const r of list) if (!lookupKeys(r.tx)) r.tx = null;
  const sum = (s) => Number(list.filter((r) => r.status === s).reduce((a, r) => a + (r.amountUsd || 0), 0).toFixed(6));
  return { count: list.length, owedUsd: Number((sum("owed") + sum("sending")).toFixed(6)), paidUsd: sum("paid"), rows: list };
}
