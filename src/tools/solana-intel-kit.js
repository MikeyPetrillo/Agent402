// Solana intel kit - token risk facts, liquidity and price intel for SPL
// tokens, from our own Solana chain reads and public keyless APIs:
//
//   RugCheck    api.rugcheck.xyz      authorities, metadata, LP lock, top
//                                     holders, markets, lockers, insiders
//                                     (its own score, risk levels and verdict
//                                     words are never passed through: the
//                                     answers list named facts, each computed
//                                     here from the report's fields, with the
//                                     token facts notice, src/token-claims.js)
//   DexScreener api.dexscreener.com   which pools trade a mint, search,
//                                     boosted/new tokens: read to compute
//                                     with (ranks, shares, deviations, bands,
//                                     flags); its own figures are not
//                                     answered
//   Solana RPC  SOLANA_RPC_URL, else  the mint account and its metadata, the
//               a public lane         largest token accounts, pool accounts
//                                     and vault balances (prices are computed
//                                     from these, src/tools/solana-pool-price.js)
//
// Every handler validates the base58 mint BEFORE any egress, keeps ONE request
// per upstream (sol-token-safety fans out to two small ones in parallel), bounds
// every list, trims upstream payloads to the fields an agent acts on, and never
// relays an upstream error body (only our own status mapping: 429 -> 503,
// 5xx -> 502, other 4xx -> 422 with a plain message; a read that outlives its
// deadline, or an upstream that cannot be reached, is a 503 naming the
// upstream and the step, see DEADLINES below).
//
// Shapes were verified live on 2026-08-22 with curl; notes on drift:
//   - The public Solana RPC (api.mainnet-beta.solana.com) throttles
//     getTokenLargestAccounts per method ("Too many requests for a specific RPC
//     call") even at one call per minute, so holder concentration comes from
//     RugCheck's report (topHolders carries pct + owner + insider flag), not
//     the RPC.
//   - RugCheck's full report can be large on blue chips (JUP: 2.8MB, 1,400
//     markets, 1.2s) and small on memecoins (~10KB). We trim to the top
//     markets and never echo knownAccounts (290KB on JUP) except as labels.
//
// All tools egress, so every slug belongs in WALLET_ONLY_SLUGS (registered
// by the coordinator in src/pow.js). Covered offline by
// scripts/test-solana-intel-kit.js (stubbed fetch).

import { wellFormedText } from "../caller-input-errors.js";
import { maxOf } from "../spread-safe.js";
import { markUntrusted } from "./provenance.js";
import { sourceList } from "./source-field.js";
import { partialFields } from "../partial-answer.js";
import { createTtlCache } from "./ttl-dedupe.js";
import { HANDLER_BUDGET_MS, OPTIONAL_READ_FLOOR_MS, budgetOf, budgetSpentError, upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS, capOf, currentBudget } from "../upstream-deadline.js";
import { RUGCHECK_SLUGS, rugcheckEnabled } from "../rugcheck-switch.js";
import { rugcheckPause, rugcheckFailureKind, rugcheckInputKey } from "../rugcheck-pause.js";
export { RUGCHECK_SLUGS, rugcheckEnabled };
import { TOKEN_FACTS_NOTICE } from "../token-claims.js";
const MAX_BODY_BYTES = 24 * 1024 * 1024;  // the hard ceiling on any one upstream document read here.
import { readBytesCapped, readTextCapped, decodeUtf8 } from "../capped-body.js";
import { RUGCHECK_ATTRIBUTION, creditAnswers } from "../data-attribution.js";
import { PUBLICNODE_RPCS, answerRpcLanes, alchemySolanaRpc } from "../rpc-terms.js";
import { decodePool, decodeMint, decodeTokenMetadata, tokenAccountAmount, poolPriceAinB } from "./solana-pool-price.js";
// Read a body under a byte cap: `res.text()` has no cap of its own, so a
// broken or hostile upstream could push an unbounded buffer into memory once
// per concurrent call. A declared Content-Length over the cap is refused before
// reading; a body without one stops at the cap (src/capped-body.js). Either is
// a 502.
async function readBodyWithinCap(res, capBytes, label) {
  const tooLarge = () => Object.assign(new Error(`${label} response is larger than the ${Math.round(capBytes / 1048576)}MB cap`), { statusCode: 502 });
  const declared = Number(res.headers?.get?.("content-length") || 0);
  if (declared && declared > capBytes) throw tooLarge();
  const { bytes, truncated } = await readBytesCapped(res, capBytes);
  if (truncated) throw tooLarge();
  return decodeUtf8(bytes);
}

// DEADLINES. Every upstream read carries its own cap, and every handler runs
// under one budget, so the longest path (the full report, then the two RPC
// fallback reads) still answers while a short payment window is open: this
// server's own router signs 30 s authorizations and the facilitator refuses one
// within six seconds of expiry, so the answer must be on the wire inside 20 s.
// The caps are sized from measured normal answers (summary, chain and
// pair index reads under a second; the RugCheck full report 1.2 s on a blue
// chip at 2.8 MB) with room for a slow day. A read that outlives its cap is the
// upstream's outage: the tool answers a 503 that names the upstream and the
// step (never charged, settlement runs after the handler) instead of waiting
// it out, and an optional step (the RPC holder table) is skipped when the
// budget cannot hold it. AbortSignal.timeout bounds headers AND body, so a
// stalled body read ends at the same deadline. The budget, the caps'
// composition and the two 503 classes are src/upstream-deadline.js, shared
// with every other kit that reads an upstream.
const RUGCHECK_SUMMARY_MS = 8_000;
// 15 s: a slow day ran a healthy report past 12 s; the holders tool's
// optional RPC fill still fits the 20 s budget behind it.
const RUGCHECK_REPORT_MS = 15_000;
const READ_MS = 8_000;
const DEXSCREENER_MS = 8_000;
const RPC_MS = 5_000;
// An optional read is not started with less than this left in the budget.
const RPC_FLOOR_MS = 1_500;
// The safety tool's optional full-report read is not started with less than
// this left: the report is measured at 1.2 to 3.6 s on a blue chip.
const FULL_REPORT_FLOOR_MS = 4_000;
// ...and gets a shorter cap than the report tools' own read: the safety tool
// is the fast headline read (summary + index answer in well under a second),
// so an optional fill must not hold it for the report tools' full cap.
// Measured 2026-10-14: a healthy report answers in 1.2 to 3.6 s; a slow day
// ran past 12 s, where the fill gives up and the answer says why.
const RUGCHECK_FALLBACK_MS = 6_000;
const UA = "Mozilla/5.0 (compatible; Agent402/1.0; +https://agent402.tools)";

const RUGCHECK = "https://api.rugcheck.xyz/v1";
const DEXSCREENER = "https://api.dexscreener.com";
// Well-known mints used in examples and as defaults.
export const MINTS = {
  SOL: "So11111111111111111111111111111111111111112",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
};

// Base58 alphabet (no 0, O, I, l). Solana pubkeys encode to 32-44 chars.
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
/** The text sol-token-search looks up: 1 to 80 characters. */
function searchQueryOf(i) {
  if (typeof i?.query !== "string" || !i.query.trim()) throw bad('"query" is required (token name, ticker, or address)');
  const query = wellFormedText(i.query.trim(), "query");
  if (query.length > 80) throw bad('"query" must be 80 characters or fewer');
  return query;
}

function takeMint(raw, field = "mint") {
  if (typeof raw !== "string") throw bad(`"${field}" is required: a base58 Solana token mint address`);
  const s = raw.trim();
  if (!BASE58_RE.test(s)) throw bad(`"${field}" must be a base58 Solana address (32-44 chars, no 0/O/I/l)`);
  return s;
}

function takeLimit(raw, dflt, max) {
  if (raw == null || raw === "") return dflt;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || n > max) throw bad(`"limit" must be an integer between 1 and ${max}`);
  return n;
}

function num(v) {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(v, places = 4) {
  const n = num(v);
  if (n == null) return null;
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

// One shared egress helper. Upstream bodies are NEVER relayed to the buyer:
// the only text that leaves here is our own, keyed off the status class.
// RugCheck reads report their outcome, keyed by the mint they read, to the
// automatic pause (src/rugcheck-pause.js), and a RugCheck outage names a
// retry delay.
async function upstreamJson(url, opts = {}) {
  if (opts.label !== "RugCheck") return upstreamJsonOnce(url, opts);
  // A read capped below its own timeout by the handler's budget times out on
  // the caller's clock, not RugCheck's.
  const ownCap = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : READ_MS;
  const budgetShortened = capOf(ownCap, opts.budget === undefined ? currentBudget() : opts.budget) < ownCap;
  try {
    const out = await upstreamJsonOnce(url, opts);
    rugcheckPause.noteSuccess();
    return out;
  } catch (err) {
    const kind = rugcheckFailureKind(err, { budgetShortened });
    if (kind === "answer") { rugcheckPause.noteSuccess(); throw err; }
    if (kind !== "neutral") rugcheckPause.noteFailure(`${opts.step || "read"}: ${err.upstreamFailure || err.statusCode}`, { key: rugcheckInputKey(url), kind });
    if (!Number.isInteger(err.retryAfter)) err.retryAfter = Math.max(30, rugcheckPause.state().retryAfterSeconds);
    throw err;
  }
}

async function upstreamJsonOnce(url, { label, step = "data", timeoutMs = READ_MS, budget, method = "GET", body, notFound } = {}) {
  // The read gets its own cap, or what is left of the handler's budget if
  // that is shorter; a budget already spent refuses before any egress
  // (upstreamFetch). The deadline classes are the shared module's.
  const ctx = { label, step, timeoutMs, budget, tag: "[solana-intel]" };
  const res = await upstreamFetch(url, {
    method,
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }, ctx);
  // The source's own answer: attributed upstream, so the envelope carries its
  // status and the refusal is not reported as an exception of ours.
  if (res.status === 429) throw Object.assign(bad(`${label} rate limit reached upstream - retry shortly`, 503), { upstreamStatus: 429, attribution: "upstream", throttled: true });
  if (res.status >= 500) throw Object.assign(bad(`${label} upstream error (HTTP ${res.status})`, 502), { upstreamStatus: res.status, attribution: "upstream" });
  if (res.status === 404 || res.status === 400) {
    // RugCheck answers 400 {"error":"invalid token mint"} for a non-mint
    // pubkey. That is "we
    // cannot say anything about this input", not a server fault. But RugCheck
    // also answers 400/404 {"error":"unable to generate report"} for EVERY
    // mint while its report builder is down (measured 2026-09-25 on JUP and
    // BONK): that is its outage, not the buyer's input, so it is a retryable
    // 503 rather than a 422 blaming the mint.
    const errText = await readTextCapped(res, 4096).then((t) => t.slice(0, 500)).catch(() => "");
    if (/unable to generate|temporarily|try again|timeout/i.test(errText)) {
      // RugCheck answered for this input; the pause does not count it.
      throw Object.assign(bad(`${label} could not produce a report right now (upstream) - retry shortly`, 503), { rugcheckNoReport: true });
    }
    throw bad(notFound || `${label} has no data for that input`, 422);
  }
  if (!res.ok) throw bad(`${label} refused the request (HTTP ${res.status})`, 502);
  let text;
  // The same signal bounds the body, so a body that stalls past the cap ends
  // as the deadline it is, not as an unreadable response.
  try { text = await bodyUnderDeadline(readBodyWithinCap(res, MAX_BODY_BYTES, label), ctx); } catch (err) {
    if (err?.statusCode) throw err;
    throw bad(`${label} response could not be read`, 502);
  }
  try { return JSON.parse(text); } catch { throw bad(`${label} returned non-JSON`, 502); }
}

const stamp = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// Our own chain reads
// ---------------------------------------------------------------------------
// A chain read goes to the configured Solana RPC (SOLANA_RPC_URL, else the
// keyed lane), or, on a server with neither, to a public RPC whose terms
// permit commercial use (src/rpc-terms.js). The public lane answers ten accounts a call and no
// largest-accounts read. Every read here is bounded (CHAIN_MAX_CALLS account
// reads per stage, each under RPC_MS and the handler's budget) and none
// throws: an account that was not read is listed with why, and the caller
// answers null with that reason.
function chainLane(env = process.env) {
  const own = String(env.SOLANA_RPC_URL || "").trim() || alchemySolanaRpc(env);
  if (own) return { url: own, batch: 100, own: true };
  // The answer-lane rule (src/rpc-terms.js): a server with a keyed lane never
  // reads a paid answer from the public one, so the public lane is what the
  // rule leaves for a server with no key.
  const [open] = answerRpcLanes([PUBLICNODE_RPCS.solana], "solana", env);
  return { url: open || PUBLICNODE_RPCS.solana, batch: 10, own: false };
}
const CHAIN_MAX_CALLS = 3;
const CHAIN_WHY = Object.freeze({
  budget: "the chain read was not started because earlier reads used the time budget",
  bounded: "the chain read was not made: this call's bounded account reads were used by the other mints",
  deadline: "the Solana RPC did not answer within its deadline",
  unreachable: "the Solana RPC could not be reached",
  refused: "the Solana RPC refused the read",
});
const chainWhyOf = (e) => (e?.upstreamFailure === "deadline" || e?.upstreamFailure === "unreachable" ? e.upstreamFailure : "refused");
const bytesOf = (data) => (Array.isArray(data) && typeof data[0] === "string" ? new Uint8Array(Buffer.from(data[0], "base64")) : null);

/** Accounts by address, read in batches on the chain lane. Answers
 *  { accounts: Map(address -> { owner, data (bytes or null), parsed } | null
 *  for an address with no account), unread: Map(address -> why), slot }. */
async function chainAccounts(addresses, budget, { encoding = "base64" } = {}) {
  const lane = chainLane();
  const keys = [...new Set(addresses.filter((a) => typeof a === "string" && a))];
  const accounts = new Map(), unread = new Map();
  let slot = null;
  if (!keys.length) return { accounts, unread, slot };
  if (budget && budget.remaining() < RPC_FLOOR_MS) {
    for (const k of keys) unread.set(k, "budget");
    return { accounts, unread, slot };
  }
  const chunks = [];
  for (let k = 0; k < keys.length; k += lane.batch) chunks.push(keys.slice(k, k + lane.batch));
  for (const chunk of chunks.slice(CHAIN_MAX_CALLS)) for (const k of chunk) unread.set(k, "bounded");
  await Promise.all(chunks.slice(0, CHAIN_MAX_CALLS).map(async (chunk) => {
    try {
      const r = await upstreamJson(lane.url, { label: "Solana RPC", step: "getMultipleAccounts", timeoutMs: RPC_MS, budget, method: "POST", body: { jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [chunk, { encoding }] } });
      const value = r?.result?.value;
      if (r?.error || !Array.isArray(value)) throw bad("Solana RPC refused the read", 502);
      const s = num(r?.result?.context?.slot);
      // Several batches: the answer names the earliest slot any was read at.
      if (s != null && (slot == null || s < slot)) slot = s;
      chunk.forEach((k, idx) => {
        const a = value[idx];
        accounts.set(k, a ? { owner: a.owner ?? null, data: bytesOf(a.data), parsed: a.data && !Array.isArray(a.data) ? a.data.parsed ?? null : null } : null);
      });
    } catch (e) {
      for (const k of chunk) unread.set(k, chainWhyOf(e));
    }
  }));
  return { accounts, unread, slot };
}

// The metadata account of a mint is at an address derived from the metadata
// program and the mint. The derivation is local (no network).
const METADATA_PROGRAM = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
let solanaKit = null;
async function metadataAddressOf(mint) {
  const k = await (solanaKit ||= import("@solana/kit"));
  const enc = k.getAddressEncoder();
  const program = k.address(METADATA_PROGRAM);
  const [pda] = await k.getProgramDerivedAddress({ programAddress: program, seeds: [new TextEncoder().encode("metadata"), enc.encode(program), enc.encode(k.address(mint))] });
  return String(pda);
}

const chainText = (v, max = 64) => {
  if (typeof v !== "string") return null;
  const s = v.replace(/\0+/g, "").trim().slice(0, max);
  return s || null;
};

/** The mint's own account, read on chain in ONE batched read with its
 *  metadata account: decimals, supply, both authorities, the token program,
 *  and the name and symbol (the token program's own metadata extension when
 *  the mint carries one, else the metadata account). Never throws:
 *  { read: false, why } when the read did not answer, { read: true,
 *  isMint: false } when the address holds no mint account. */
async function mintFactsOnChain(mint, budget) {
  let pda = null;
  try { pda = await metadataAddressOf(mint); } catch { pda = null; }
  const { accounts, unread, slot } = await chainAccounts([mint, pda], budget, { encoding: "jsonParsed" });
  if (unread.has(mint)) return { read: false, why: unread.get(mint) };
  const acct = accounts.get(mint);
  const info = acct?.parsed?.type === "mint" ? acct.parsed.info : null;
  if (!info) return { read: true, isMint: false, slot };
  const ext = (Array.isArray(info.extensions) ? info.extensions : []).find((e) => e?.extension === "tokenMetadata")?.state || null;
  const md = pda && accounts.get(pda)?.data ? decodeTokenMetadata(accounts.get(pda).data) : null;
  const meta = md && md.mint === mint ? md : null;
  return {
    read: true, isMint: true, slot,
    tokenProgram: acct.owner ?? null,
    decimals: num(info.decimals),
    supplyRaw: info.supply ?? null,
    mint: authorityState(info.mintAuthority),
    freeze: authorityState(info.freezeAuthority),
    name: chainText(ext?.name ?? meta?.name),
    symbol: chainText(ext?.symbol ?? meta?.symbol, 16),
  };
}

/** The raw amount the ten largest token accounts of a mint hold together,
 *  read on the configured RPC only (the public lane does not serve this
 *  read). Never throws: { raw: null, why } when it was not read. */
const TOP_SHARE_ACCOUNTS = 10;
async function topAccountsRaw(mint, budget) {
  const lane = chainLane();
  if (!lane.own) return { raw: null, why: "the public chain lane does not serve the largest-accounts read" };
  if (budget && budget.remaining() < RPC_FLOOR_MS) return { raw: null, why: CHAIN_WHY.budget };
  try {
    const r = await upstreamJson(lane.url, { label: "Solana RPC", step: "getTokenLargestAccounts", timeoutMs: RPC_MS, budget, method: "POST", body: { jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params: [mint] } });
    const value = r?.result?.value;
    if (r?.error || !Array.isArray(value)) throw bad("Solana RPC refused the read", 502);
    if (!value.length) return { raw: null, why: "the Solana RPC returned no token accounts" };
    const raw = value.slice(0, TOP_SHARE_ACCOUNTS).reduce((sum, row) => sum + (Number(row?.amount) || 0), 0);
    return { raw, why: null };
  } catch (e) {
    return { raw: null, why: CHAIN_WHY[chainWhyOf(e)] };
  }
}

// The full report, read once per mint at a time. sol-token-report,
// sol-token-holders and the safety tool's fallback all read this document;
// the brief composite runs two of them in parallel for one mint, so
// concurrent reads share one request (src/tools/ttl-dedupe.js, dedupe only:
// a multi-megabyte document is never held after it is answered).
const reportReads = createTtlCache({ maxEntries: 1 });
async function rugcheckReport(mint, budget, timeoutMs = RUGCHECK_REPORT_MS) {
  // A caller joining a read already in flight waits on that read's own cap.
  const { value } = await reportReads.get(mint, 0, () => upstreamJson(`${RUGCHECK}/tokens/${mint}/report`, { label: "RugCheck", step: "report", timeoutMs, budget, notFound: "RugCheck has no report for that mint (not an SPL token mint?)" }));
  return value;
}

// ---------------------------------------------------------------------------
// Named facts
// ---------------------------------------------------------------------------
// The Solana token answers list named facts computed here from the sources'
// structured fields, never the source's own score, risk levels or verdict
// words. Each flag: an id, a description and the measured value. A fact the
// sources did not report is listed in `unknown` with why, never read as the
// absence of a flag.
const SOL_FLAG_RULES = Object.freeze([
  { id: "mint-authority-live", field: "mintAuthorityDisabled", when: (v) => v === false, says: "a mint authority is set, so new supply can be minted", value: (x) => x.mintAuthority ?? true },
  { id: "freeze-authority-live", field: "freezeAuthorityDisabled", when: (v) => v === false, says: "a freeze authority is set, so holder token accounts can be frozen", value: (x) => x.freezeAuthority ?? true },
  { id: "metadata-mutable", field: "metadataMutable", when: (v) => v === true, says: "the update authority can change the token's name, symbol and image", value: (x) => x.updateAuthority ?? true },
  { id: "transfer-fee", field: "transferFeePct", when: (v) => v != null && v > 0, says: "transfers pay a fee set in the token's transfer-fee extension (percent)" },
  { id: "lp-locked-under-50", field: "lpLockedPct", when: (v) => v != null && v < 50, says: "under 50% of the liquidity pool tokens are locked (percent locked)" },
  { id: "top-holders-50-or-more", field: "topHoldersPct", when: (v) => v != null && v >= 50, says: "the largest holders together hold 50% or more of supply (percent)" },
]);
export const SOL_FLAG_IDS = Object.freeze(SOL_FLAG_RULES.map((r) => r.id));

/** The named facts found in `x` (the fields above, each null when the
 *  sources did not report it), and the ones that could not be checked. */
export function solanaTokenFlags(x, why = {}) {
  const flags = [], unknown = [];
  for (const r of SOL_FLAG_RULES) {
    if (!(r.field in x)) continue;
    const v = x[r.field];
    if (v == null) { unknown.push({ field: r.field, reason: why[r.field] || "not reported by the sources read" }); continue; }
    if (r.when(v)) flags.push({ id: r.id, field: r.field, description: r.says, value: r.value ? r.value(x) : v });
  }
  return { flags, unknown };
}

// "is this mint/freeze authority still live?" - null, the system program
// (111...) and "" all mean revoked/none.
function authorityState(v) {
  if (!v || v === "11111111111111111111111111111111") return { revoked: true, address: null };
  return { revoked: false, address: String(v) };
}

/**
 * The top token accounts for a mint, read from OUR Solana RPC.
 *
 * RugCheck stopped populating `topHolders` for every mint at some point before
 * 2026-09-19 (measured that day: 5 of 5 majors answered HTTP 200 with
 * `topHolders: []` while `totalHolders` stayed populated - JUP read 0 rows
 * against 2,882,275 holders). The field is still DECLARED in their report, so
 * nothing errored: the tool kept answering 200 with an empty table and a null
 * concentration block, which is the hollow-200 shape that is indistinguishable
 * from "this token has no whales" and was being sold at $0.005.
 *
 * The kit header's note that the public RPC throttles getTokenLargestAccounts
 * still stands, and is exactly why this reads OUR configured RPC
 * (`SOLANA_RPC_URL`, an Alchemy endpoint in production) rather than
 * api.mainnet-beta. Two calls: the largest accounts, then one batched
 * getMultipleAccounts to resolve each token account's OWNER wallet, which is
 * the field a buyer actually acts on. Returns null - never an empty list - when
 * the RPC is unset or unhappy, so the caller can tell "no data" from "no
 * holders".
 *
 * The fan-out is bounded: at most two RPC reads (the RPC itself returns at most
 * 20 largest accounts; the owners come back in ONE batched read), each under
 * RPC_MS and under what remains of the handler's budget, and neither is started
 * when the budget cannot hold it. Returns { rows, why }: rows is null, never an
 * empty list, when there is no table, and why names the reason the tool's
 * note repeats (unset, budget, deadline, unreachable, refused, empty).
 */
const RPC_TABLE_MAX = 20;
async function topAccountsFromRpc(mint, supplyRaw, budget) {
  const url = (process.env.SOLANA_RPC_URL || "").trim();
  if (!url) return { rows: null, why: "unset" };
  if (budget && budget.remaining() < RPC_FLOOR_MS) return { rows: null, why: "budget" };
  const call = async (body, step) => {
    const r = await upstreamJson(url, { label: "Solana RPC", step, timeoutMs: RPC_MS, budget, method: "POST", body });
    // No upstream text: this module's own rule is that an upstream body is
    // never relayed to the buyer. Unreachable today (both call sites catch and
    // fall back to null), which is exactly why it is worth deleting rather
    // than trusting - it is one removed `try` away from becoming a live relay.
    if (r?.error) throw bad("Solana RPC refused the read", 502);
    return r?.result?.value ?? null;
  };
  const whyOf = (e) => (e?.upstreamFailure === "deadline" || e?.upstreamFailure === "unreachable" ? e.upstreamFailure : "refused");
  let largest;
  try { largest = await call({ jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params: [mint] }, "getTokenLargestAccounts"); } catch (e) { return { rows: null, why: whyOf(e) }; }
  if (!Array.isArray(largest) || !largest.length) return { rows: null, why: "empty" };
  const rows = largest.slice(0, RPC_TABLE_MAX);
  // Owners are a refinement: with the budget spent or the read refused the
  // table still answers, owner null, rather than the tool losing the table.
  let owners = [];
  if (!budget || budget.remaining() >= RPC_FLOOR_MS) {
    try {
      owners = (await call({ jsonrpc: "2.0", id: 2, method: "getMultipleAccounts", params: [rows.map((r) => r.address), { encoding: "jsonParsed" }] }, "getMultipleAccounts")) || [];
    } catch { owners = []; }
  }
  // pct is computed against the mint's own raw supply, so it matches the
  // figure RugCheck used to publish rather than a share of the top 20.
  const supply = Number(supplyRaw);
  return {
    why: null,
    rows: rows.map((r, idx) => {
      const info = owners[idx]?.data?.parsed?.info || {};
      const raw = Number(r?.amount);
      return {
        address: r?.address ?? null,
        owner: info?.owner ?? null,
        uiAmount: num(r?.uiAmount),
        pct: Number.isFinite(supply) && supply > 0 && Number.isFinite(raw) ? (raw / supply) * 100 : null,
        insider: false,
      };
    }),
  };
}

/** An empty table that was never READ (no RPC, no budget, a deadline, a refusal)
 *  is not a complete answer of zero rows: partialFields(0, 0) would say
 *  complete, which is absence published as evidence of absence, so these two
 *  fields are set by hand there. An RPC that answered no accounts is complete. */
function unreadTableFields(rows, why) {
  return rows.length === 0 && why && why !== "empty" ? { complete: false, truncated: true } : {};
}

/** The sentence an empty holder table carries, exact about which source said what. */
function noTableNote(why) {
  const rpc = {
    unset: "no Solana RPC is configured here",
    budget: "the Solana RPC read was not started because the report read used the time budget",
    deadline: "the Solana RPC did not answer within its deadline",
    unreachable: "the Solana RPC could not be reached",
    refused: "the Solana RPC refused the read",
    empty: "the Solana RPC returned no token accounts",
  }[why] || "the Solana RPC returned no token accounts";
  return `No top-holder table is available for this mint: RugCheck published none and ${rpc}. totalHolders, when present, is still RugCheck's own count.`;
}

function shapeHolders(report, limit, rpcRows) {
  const known = report?.knownAccounts && typeof report.knownAccounts === "object" ? report.knownAccounts : {};
  const reported = Array.isArray(report?.topHolders) ? report.topHolders : [];
  // RugCheck first (it carries the insider flag we cannot derive), the RPC only
  // when RugCheck publishes nothing.
  const src = reported.length ? reported : (Array.isArray(rpcRows) ? rpcRows : []);
  // Concentration is computed over EVERY holder the source returns (20); the
  // row list alone is cut to `limit`.
  const all = src.slice(0, 20).map((h) => {
    const label = known[h?.owner] || known[h?.address] || null;
    return {
      tokenAccount: h?.address ?? null,
      owner: h?.owner ?? null,
      uiAmount: num(h?.uiAmount),
      pct: round(h?.pct, 4),
      insider: Boolean(h?.insider),
      label: label ? { name: String(label.name ?? ""), type: String(label.type ?? "") } : null,
    };
  });
  const pctOf = (n) => round(all.slice(0, n).reduce((s, r) => s + (r.pct || 0), 0), 4);
  // Concentration that excludes labelled pool/locker accounts: an AMM vault
  // holding 30% is liquidity, not a whale.
  const unlabeled = all.filter((r) => !r.label);
  const unlabeledPct = (n) => round(unlabeled.slice(0, n).reduce((s, r) => s + (r.pct || 0), 0), 4);
  return {
    rows: all.slice(0, limit),
    // The table the sources publish is at most 20 rows (both RugCheck and the
    // RPC cap it there); the partial-answer fields read against that table.
    tableRows: all.length,
    concentration: {
      top1Pct: pctOf(1),
      top5Pct: pctOf(5),
      top10Pct: pctOf(10),
      top20Pct: pctOf(20),
      top10PctExcludingPools: unlabeledPct(10),
      insiderHolders: all.filter((r) => r.insider).length,
      labeledPoolOrLockerAccounts: all.filter((r) => r.label).length,
    },
  };
}

function shapeMarkets(report, limit) {
  const markets = Array.isArray(report?.markets) ? report.markets.slice() : [];
  // Sort by LP USD value so the deepest pools come first; the raw report is
  // unordered and can hold 1,400 entries on a blue chip.
  const usd = (m) => (num(m?.lp?.baseUSD) || 0) + (num(m?.lp?.quoteUSD) || 0);
  markets.sort((a, b) => usd(b) - usd(a));
  return {
    total: markets.length,
    rows: markets.slice(0, limit).map((m) => ({
      pool: m?.pubkey ?? null,
      type: m?.marketType ?? null,
      mintA: m?.mintA ?? null,
      mintB: m?.mintB ?? null,
      liquidityUsd: round(usd(m), 2),
      lpLockedPct: round(m?.lp?.lpLockedPct, 2),
      lpLockedUsd: round(m?.lp?.lpLockedUSD, 2),
      lpProviders: num(m?.lp?.holders),
    })),
  };
}

function shapeLockers(report, limit) {
  const lockers = report?.lockers && typeof report.lockers === "object" ? Object.entries(report.lockers) : [];
  return {
    total: lockers.length,
    rows: lockers.slice(0, limit).map(([account, l]) => ({
      account,
      type: l?.type ?? null,
      owner: l?.owner ?? null,
      usdLocked: round(l?.usdcLocked, 2),
      unlockDate: num(l?.unlockDate) ? new Date(Number(l.unlockDate) * 1000).toISOString() : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// DexScreener shaping
// ---------------------------------------------------------------------------
function shapePair(p) {
  const created = num(p?.pairCreatedAt);
  const row = {
    pairAddress: p?.pairAddress ?? null,
    dex: p?.dexId ?? null,
    labels: Array.isArray(p?.labels) ? p.labels.slice(0, 5) : [],
    base: { address: p?.baseToken?.address ?? null, symbol: p?.baseToken?.symbol ?? null, name: p?.baseToken?.name ?? null },
    quote: { address: p?.quoteToken?.address ?? null, symbol: p?.quoteToken?.symbol ?? null },
    priceUsd: num(p?.priceUsd),
    priceNative: num(p?.priceNative),
    liquidityUsd: num(p?.liquidity?.usd),
    fdv: num(p?.fdv),
    marketCap: num(p?.marketCap),
    volume: { m5: num(p?.volume?.m5), h1: num(p?.volume?.h1), h6: num(p?.volume?.h6), h24: num(p?.volume?.h24) },
    priceChangePct: { m5: num(p?.priceChange?.m5), h1: num(p?.priceChange?.h1), h6: num(p?.priceChange?.h6), h24: num(p?.priceChange?.h24) },
    txns24h: { buys: num(p?.txns?.h24?.buys), sells: num(p?.txns?.h24?.sells) },
    txns1h: { buys: num(p?.txns?.h1?.buys), sells: num(p?.txns?.h1?.sells) },
    txns6h: { buys: num(p?.txns?.h6?.buys), sells: num(p?.txns?.h6?.sells) },
    txns5m: { buys: num(p?.txns?.m5?.buys), sells: num(p?.txns?.m5?.sells) },
    websites: Array.isArray(p?.info?.websites) ? p.info.websites.map((w) => w?.url).filter(Boolean).slice(0, 2) : [],
    socials: Array.isArray(p?.info?.socials) ? p.info.socials.map((x) => x?.url || (x?.type && x?.handle ? `${x.type}:${x.handle}` : null)).filter(Boolean).slice(0, 3) : [],
    pairCreatedAt: created ? new Date(created).toISOString() : null,
    ageHours: created ? round((Date.now() - created) / 3_600_000, 1) : null,
    // A filled-in DexScreener profile (image/website/socials). Impostor
    // tokens that copy a ticker rarely have one; spoofed liquidity is common.
    hasProfile: Boolean(p?.info && (p.info.imageUrl || (p.info.websites || []).length || (p.info.socials || []).length)),
    url: p?.url ?? null,
  };
  row.signals = pairSignals(row);
  return row;
}

// ---------------------------------------------------------------------------
// Computed signals. Each list route answers what the pair index's figures
// mean, not only the figures: depth and age bands, the 24h buy share, how
// many times the pool's liquidity traded in a day (a very high turnover on a
// thin pool is the usual wash-trading shape), and named flags. Thresholds are
// fixed here so the same figures always read the same way.
// ---------------------------------------------------------------------------
const LIQUIDITY_BANDS = [[1_000_000, "deep"], [100_000, "moderate"], [10_000, "thin"], [0, "dust"]];
const NEW_PAIR_HOURS = 24, YOUNG_PAIR_HOURS = 168;
const HIGH_TURNOVER = 10;           // 24h volume over liquidity
const ONE_SIDED_MIN_TXNS = 50, ONE_SIDED_SHARE = 0.85;
const PAIR_SIGNAL_FLAGS = Object.freeze(["dust-liquidity", "thin-liquidity", "new-pair", "no-profile", "one-sided-flow", "high-turnover"]);
function liquidityBand(usd) {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  return LIQUIDITY_BANDS.find(([min]) => usd >= min)[1];
}
function pairSignals(r) {
  const liq = r.liquidityUsd, vol = r.volume?.h24;
  const buys = r.txns24h?.buys, sells = r.txns24h?.sells;
  const txns = (buys || 0) + (sells || 0);
  const buyShare = txns > 0 && buys != null && sells != null ? round(buys / txns, 2) : null;
  const turnover = liq > 0 && vol != null ? round(vol / liq, 2) : null;
  const band = liquidityBand(liq);
  const age = r.ageHours == null ? null : r.ageHours < NEW_PAIR_HOURS ? "new" : r.ageHours < YOUNG_PAIR_HOURS ? "young" : "established";
  const flags = [];
  if (band === "dust") flags.push("dust-liquidity");
  else if (band === "thin") flags.push("thin-liquidity");
  if (age === "new") flags.push("new-pair");
  if (!r.hasProfile) flags.push("no-profile");
  if (buyShare != null && txns >= ONE_SIDED_MIN_TXNS && (buyShare >= ONE_SIDED_SHARE || buyShare <= 1 - ONE_SIDED_SHARE)) flags.push("one-sided-flow");
  if (turnover != null && turnover >= HIGH_TURNOVER) flags.push("high-turnover");
  return { liquidityBand: band, age, buyShare24h: buyShare, turnover24h: turnover, flags };
}
/** Across one token's pairs: where its liquidity sits. `topPairSharePct` is
 *  the deepest pair's share of the total; `concentration` is the
 *  Herfindahl index of the pairs' liquidity shares (1 = all in one pair). */
function pairsAnalysis(rows) {
  const liq = rows.map((r) => r.liquidityUsd || 0);
  const total = liq.reduce((a, b) => a + b, 0);
  const shares = total > 0 ? liq.map((x) => x / total) : [];
  const ages = rows.map((r) => r.ageHours).filter((x) => x != null);
  const flagged = {};
  for (const r of rows) for (const f of r.signals?.flags || []) flagged[f] = (flagged[f] || 0) + 1;
  return {
    dexCount: new Set(rows.map((r) => r.dex).filter(Boolean)).size,
    topPairSharePct: shares.length ? round(maxOf(shares) * 100, 1) : null,
    concentration: shares.length ? round(shares.reduce((a, x) => a + x * x, 0), 3) : null,
    deepPairs: rows.filter((r) => r.signals?.liquidityBand === "deep").length,
    oldestPairAgeHours: ages.length ? maxOf(ages) : null,
    flaggedPairs: flagged,
  };
}
/** Across a search's rows: how many distinct mints answer to the query's
 *  ticker, and which of them holds the most liquidity. A row whose base token
 *  shares that ticker with a deeper mint is marked `tickerShadow` (the usual
 *  impostor shape: a copied ticker on a thinner pool). */
function searchAnalysis(rows, query) {
  const want = searchKey(query);
  const byMint = new Map();
  for (const r of rows) {
    const mint = r.base?.address;
    if (!mint || searchKey(r.base?.symbol) !== want) continue;
    byMint.set(mint, (byMint.get(mint) || 0) + (r.liquidityUsd || 0));
  }
  let deepest = null;
  for (const [mint, liq] of byMint) if (!deepest || liq > deepest.liq) deepest = { mint, liq };
  for (const r of rows) {
    if (!r.signals) continue;
    r.signals.tickerShadow = Boolean(deepest && byMint.size > 1 && byMint.has(r.base?.address) && r.base.address !== deepest.mint);
  }
  const tickerTotal = [...byMint.values()].reduce((a, b) => a + b, 0);
  return { tickerMints: byMint.size, deepestTickerMint: deepest ? deepest.mint : null, deepestTickerSharePct: deepest && tickerTotal > 0 ? round((deepest.liq / tickerTotal) * 100, 1) : null, deepestTickerLiquidityBand: deepest ? liquidityBand(deepest.liq) : null };
}

const byLiquidity = (a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0);

// ---------------------------------------------------------------------------
// What a list route answers. The pair index's own figures (a pair's price,
// liquidity, fully diluted value, market cap, volume, percent change and
// transaction counts) are read to compute with and are not answered: a row
// carries who trades where, plus ranks, shares, deviations, ratios, bands and
// flags computed here. scripts/test-solana-intel-kit.js holds every list
// route to it (PAIR_INDEX_FIGURES).
// ---------------------------------------------------------------------------
export const PAIR_INDEX_FIGURES = Object.freeze(["priceUsd", "priceNative", "liquidityUsd", "fdv", "marketCap", "volume", "priceChangePct", "txns24h", "txns1h", "txns6h", "txns5m", "volume24hUsd", "websites", "socials", "boostAmount", "boostTotal"]);
const MOMENTUM_BANDS = [[20, "up-strong"], [3, "up"], [-3, "flat"], [-20, "down"]];
function momentumBand(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return null;
  for (const [min, name] of MOMENTUM_BANDS) if (pct >= min) return name;
  return "down-strong";
}
function buyShareOf(t) {
  const b = t?.buys, s = t?.sells;
  const n = (b || 0) + (s || 0);
  return n > 0 && b != null && s != null ? round(b / n, 2) : null;
}
/** The last hour's volume against the day's hourly average. */
function volumeTrend(v) {
  const h1 = v?.h1, h24 = v?.h24;
  if (h1 == null || !(h24 > 0)) return null;
  const pace = (h1 * 24) / h24;
  return pace >= 1.5 ? "accelerating" : pace <= 0.5 ? "fading" : "steady";
}
/** The value at half the total weight (the plain median when no row has weight). */
function weightedMedian(items) {
  const rows = items.filter((i) => Number.isFinite(i.x)).sort((a, b) => a.x - b.x);
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + (r.w > 0 ? r.w : 0), 0);
  if (!(total > 0)) return rows[Math.floor((rows.length - 1) / 2)].x;
  let acc = 0;
  for (const r of rows) { acc += r.w > 0 ? r.w : 0; if (acc >= total / 2) return r.x; }
  return rows[rows.length - 1].x;
}
/** The rows a list route answers, in the order given. Each row's rank is its
 *  place by depth among the rows read; its share is of the liquidity read for
 *  the same base token; its deviation is its price against the
 *  liquidity-weighted median price of that token's pairs (null with one
 *  priced pair). */
function computedPairs(rows) {
  const byBase = new Map();
  for (const r of rows) {
    const k = r.base?.address;
    if (!k) continue;
    if (!byBase.has(k)) byBase.set(k, []);
    byBase.get(k).push(r);
  }
  const ref = new Map();
  for (const [k, list] of byBase) {
    const priced = list.filter((r) => r.priceUsd > 0);
    ref.set(k, {
      total: list.reduce((s, r) => s + (r.liquidityUsd || 0), 0),
      median: priced.length >= 2 ? weightedMedian(priced.map((r) => ({ x: r.priceUsd, w: r.liquidityUsd || 0 }))) : null,
    });
  }
  const rankOf = new Map([...rows].sort(byLiquidity).map((r, k) => [r, k + 1]));
  return rows.map((r) => {
    const g = ref.get(r.base?.address) || { total: 0, median: null };
    return {
      pairAddress: r.pairAddress, dex: r.dex, labels: r.labels, base: r.base, quote: r.quote,
      pairCreatedAt: r.pairCreatedAt, ageHours: r.ageHours, hasProfile: r.hasProfile, url: r.url,
      liquidityRank: rankOf.get(r),
      liquiditySharePct: g.total > 0 && r.liquidityUsd != null ? round((r.liquidityUsd / g.total) * 100, 1) : null,
      priceDeviationPct: g.median > 0 && r.priceUsd > 0 ? round((r.priceUsd / g.median - 1) * 100, 2) : null,
      momentum: { m5: momentumBand(r.priceChangePct?.m5), h1: momentumBand(r.priceChangePct?.h1), h6: momentumBand(r.priceChangePct?.h6), h24: momentumBand(r.priceChangePct?.h24) },
      flow: { buyShare5m: buyShareOf(r.txns5m), buyShare1h: buyShareOf(r.txns1h), buyShare6h: buyShareOf(r.txns6h), buyShare24h: buyShareOf(r.txns24h), volumeTrend: volumeTrend(r.volume) },
      signals: r.signals,
    };
  });
}

// sol-token-search fallback. The pair index's search answers its top 30 pairs
// across every chain, so a ticker busy on other chains can leave no matching
// Solana row. The fallback asks the same index again in the forms a Solana
// ticker is listed under (the cashtag, then the ticker against SOL), or, for
// a mint address, reads that mint's pairs directly: at most two more reads,
// each under the handler's budget. Nothing found after that is answered as
// nothing found.
const SEARCH_FALLBACK_MINTS = 5;
const SEARCH_RETRY_FORMS = Object.freeze([(q) => `$${q.replace(/^\$+/, "")}`, (q) => `${q} SOL`]);
const SEARCH_NOTE = "Rows keep the pair index's relevance order. Several tokens can share a ticker; check hasProfile, the liquidity band and age, then confirm the mint and its pairs with sol-token-pairs.";
const FALLBACK_NOTE = "No Solana pair in the first search matched the query, so the index was asked again in the forms a Solana ticker is listed under (the mints found are listed in fallback.mints). Row order: the first mint's pairs where it is the base token, by depth; the other mints' pairs in that order; the first search's own Solana rows in relevance order; then pairs that hold a listed mint only as the quote token. Several tokens can share a ticker; check hasProfile, the liquidity band and age, then confirm the mint and its pairs with sol-token-pairs.";

const searchKey = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** The whole query and each word of it, folded to letters and digits. */
function searchKeys(query) {
  const keys = new Set([searchKey(query)]);
  for (const w of String(query).split(/[\s/,|]+/)) keys.add(searchKey(w));
  keys.delete("");
  return keys;
}
/** A row answers the query when its base token is the queried mint, or its
 *  base symbol or name equals the query or one word of it ("$WIF" is "wif"). */
function pairMatchesQuery(row, query, keys = searchKeys(query)) {
  if (row?.base?.address && row.base.address === query) return true;
  return keys.has(searchKey(row?.base?.symbol)) || keys.has(searchKey(row?.base?.name));
}

function fallbackFailure(err, upstream, step) {
  const reason = err?.upstreamFailure || (err?.statusCode === 503 ? "rate-limited" : "upstream-error");
  return { upstream, step, reason };
}

/** Ask the pair index again for the query's Solana pairs. Never throws: a
 *  read that does not answer is reported in the result (status "unavailable"
 *  when no matching pair was read and a read did not answer). */
async function searchFallback(query, budget) {
  const reads = BASE58_RE.test(query)
    ? [{ step: "token pairs", url: `${DEXSCREENER}/token-pairs/v1/solana/${query}`, rowsOf: (d) => (Array.isArray(d) ? d : []) }]
    : SEARCH_RETRY_FORMS.map((form) => ({ step: "pair search", url: `${DEXSCREENER}/latest/dex/search?q=${encodeURIComponent(form(query))}`, rowsOf: (d) => (Array.isArray(d?.pairs) ? d.pairs : []) }));
  let failed = null;
  for (const read of reads) {
    if (budget && budget.remaining() < OPTIONAL_READ_FLOOR_MS) {
      failed ||= { unavailable: { upstream: "DexScreener", step: read.step, reason: "budget" }, error: null };
      break;
    }
    let data;
    try {
      data = await upstreamJson(read.url, { label: "DexScreener", step: read.step, timeoutMs: DEXSCREENER_MS, budget });
    } catch (err) {
      failed ||= { unavailable: fallbackFailure(err, "DexScreener", read.step), error: err };
      continue;
    }
    const rows = read.rowsOf(data).filter((p) => p?.chainId === "solana").map(shapePair).filter((row) => pairMatchesQuery(row, query) || row.quote?.address === query);
    if (!rows.length) continue;
    const mints = [];
    for (const row of rows) {
      if (!pairMatchesQuery(row, query) || mints.some((m) => m.mint === row.base.address)) continue;
      mints.push({ mint: row.base.address, symbol: row.base.symbol ?? null, name: row.base.name ?? null });
      if (mints.length === SEARCH_FALLBACK_MINTS) break;
    }
    const listed = new Set(mints.map((m) => m.mint));
    return { status: "found", mints, pairs: rows.filter((row) => listed.has(row.base.address) || listed.has(row.quote?.address) || row.quote?.address === query), unavailable: null, error: null };
  }
  if (failed) return { status: "unavailable", mints: [], pairs: [], ...failed };
  return { status: "nothing-found", mints: [], pairs: [], unavailable: null, error: null };
}
/** Row order: the listed mints' pairs as base token, by mint order and then
 *  liquidity (one token per group, so a liquidity sort cannot lift an
 *  impostor), the search's Solana rows in relevance order, then pairs holding a
 *  listed mint only as the quote. Deduped by pair address, first seen wins. */
function mergeFallbackRows(searchRows, fb) {
  const rank = new Map(fb.mints.map((m, k) => [m.mint, k]));
  const asBase = fb.pairs.filter((p) => rank.has(p.base.address))
    .sort((a, b) => (rank.get(a.base.address) - rank.get(b.base.address)) || byLiquidity(a, b));
  const asQuote = fb.pairs.filter((p) => !rank.has(p.base.address)).sort(byLiquidity);
  const seen = new Set();
  const out = [];
  for (const r of [...asBase, ...searchRows, ...asQuote]) {
    const key = r.pairAddress;
    if (key != null) { if (seen.has(key)) continue; seen.add(key); }
    out.push(r);
  }
  return out;
}

/** Across the pairs read: the depth band of their summed liquidity, the 24h
 *  turnover (volume over liquidity) and the 24h buy share of transactions. */
function pairTotals(rows) {
  if (!rows.length) return { liquidityBand: null, turnover24h: null, buyShare24h: null };
  const liq = rows.reduce((s, r) => s + (r.liquidityUsd || 0), 0);
  const vol = rows.reduce((s, r) => s + (r.volume?.h24 || 0), 0);
  const buys = rows.reduce((s, r) => s + (r.txns24h?.buys || 0), 0), sells = rows.reduce((s, r) => s + (r.txns24h?.sells || 0), 0);
  return { liquidityBand: liquidityBand(liq), turnover24h: liq > 0 ? round(vol / liq, 2) : null, buyShare24h: buys + sells > 0 ? round(buys / (buys + sells), 2) : null };
}
/** A boost's share of the Solana boost spend, as a band. */
function boostBand(sharePct) {
  if (typeof sharePct !== "number") return null;
  return sharePct >= 15 ? "heavy" : sharePct >= 5 ? "moderate" : "light";
}

function shapeLinks(links) {
  return (Array.isArray(links) ? links : []).slice(0, 6).map((l) => ({
    type: l?.type ?? l?.label ?? "website",
    url: l?.url ?? null,
  }));
}

// ---------------------------------------------------------------------------
// sol-price: a mint's USD price computed from pool accounts read on chain
// ---------------------------------------------------------------------------
// The pair index says WHICH pools trade a mint (the discovery step); the
// price is computed here from the pool's own account on our chain lane
// (src/tools/solana-pool-price.js), never copied from the index. A pool
// quoted in SOL is converted with the SOL price of one reference pool read in
// the same batch; a pool quoted in a dollar stablecoin is taken at 1 USD (the
// answer says so).
export const SOL_PRICE_MAX_MINTS = 50;
// The pair index reads at most this many token addresses in one request.
const PAIR_READ_MAX_MINTS = 30;
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const USD_PEGGED = new Set([MINTS.USDC, USDT_MINT]);
const KNOWN_DECIMALS = Object.freeze({ [MINTS.SOL]: 9, [MINTS.USDC]: 6, [USDT_MINT]: 6 });
const QUOTE_SYMBOL = Object.freeze({ [MINTS.SOL]: "SOL", [MINTS.USDC]: "USDC", [USDT_MINT]: "USDT" });
// The deepest SOL/USDC concentrated pool: the SOL price every SOL-quoted pool
// is converted with.
export const SOL_USD_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
const PRICE_POOL_CANDIDATES = 2;
const SOL_PRICE_NULL_REASONS = Object.freeze({
  priceChange24hPct: "not computed: no price history is kept; momentum24h is the band",
  liquidityUsd: "computed for a constant-product pool (two vault balances); null for other pool types; liquidityBand is the band",
});
const SOL_PRICE_NOTE = "Each price is computed from the named pool's account on chain at blockId. A USDC or USDT quote is taken at 1 USD; a SOL quote is converted with one SOL/USDC pool read in the same batch.";
const PRICE_METHOD = Object.freeze({ sqrt: "pool-sqrt-price", bins: "pool-active-bin", vaults: "pool-vault-balances" });

/** The pools to read for a mint, from the pairs the index lists: those whose
 *  other side has a USD reference here (a dollar stablecoin or SOL), deepest
 *  first, at most PRICE_POOL_CANDIDATES. Also the bands computed from the
 *  index's own figures (never answered as figures): depth across every pair
 *  read, and the deepest base pair's 24h move. */
export function pricePoolsOf(mint, rawPairs) {
  const seen = new Set();
  const rows = [];
  for (const p of rawPairs) {
    const base = p?.baseToken?.address, quote = p?.quoteToken?.address;
    if ((base !== mint && quote !== mint) || typeof p?.pairAddress !== "string" || seen.has(p.pairAddress)) continue;
    seen.add(p.pairAddress);
    rows.push({ pool: p.pairAddress, other: base === mint ? quote : base, side: base === mint ? "base" : "quote", liquidityUsd: num(p?.liquidity?.usd) || 0, change24h: num(p?.priceChange?.h24) });
  }
  rows.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  const usable = rows.filter((r) => USD_PEGGED.has(r.other) || r.other === MINTS.SOL);
  const deepestBase = rows.find((r) => r.side === "base") || null;
  return {
    pairs: rows.length,
    candidates: usable.slice(0, PRICE_POOL_CANDIDATES),
    liquidityBand: rows.length ? liquidityBand(rows.reduce((s, r) => s + r.liquidityUsd, 0)) : null,
    momentum24h: momentumBand(deepestBase?.change24h ?? null),
  };
}

/** A mint's USD price from the pools read. `ctx`: pools Map(address ->
 *  decoded pool | null), decimals Map(mint -> n), balances Map(vault -> raw),
 *  solUsd (number | null), unread Map(address -> why). Answers
 *  { priceUsd, pool, method, quote, liquidityUsd } or { priceUsd: null, why }. */
export function chainPriceOf(mint, candidates, ctx) {
  let why = "no pool that trades this mint against SOL or a dollar stablecoin is listed";
  for (const c of candidates) {
    if (ctx.unread?.has(c.pool)) { why = CHAIN_WHY[ctx.unread.get(c.pool)] || CHAIN_WHY.refused; continue; }
    const pool = ctx.pools.get(c.pool);
    if (!pool) { why = "the deepest pool's program is not one this server decodes"; continue; }
    const other = pool.mintA === mint ? pool.mintB : pool.mintB === mint ? pool.mintA : null;
    if (!other || other !== c.other) { why = "the pool account does not hold this mint against the listed token"; continue; }
    const usdOfOther = USD_PEGGED.has(other) ? 1 : other === MINTS.SOL ? ctx.solUsd : null;
    if (!(usdOfOther > 0)) { why = "the SOL reference pool was not read, so a SOL-quoted pool has no USD price"; continue; }
    const aInB = poolPriceAinB(pool, ctx.decimals.get(pool.mintA), ctx.decimals.get(pool.mintB), ctx.balances);
    if (!(aInB > 0)) { why = pool.kind === "vaults" ? "the pool's vault balances were not read" : "the mint's decimals were not read on chain"; continue; }
    const inOther = pool.mintA === mint ? aInB : 1 / aInB;
    // Depth is two vault balances for a constant-product pool: the other
    // side's balance, doubled, in USD. A concentrated or bin pool's depth is
    // spread over ranges this server does not read.
    let liquidityUsd = null;
    if (pool.kind === "vaults") {
      const vault = pool.mintA === mint ? pool.vaultB : pool.vaultA;
      const less = pool.mintA === mint ? pool.lessB : pool.lessA;
      const raw = ctx.balances.get(vault);
      const d = ctx.decimals.get(other);
      if (typeof raw === "bigint" && Number.isInteger(d) && raw > less) liquidityUsd = round((Number(raw - less) / 10 ** d) * usdOfOther * 2, 2);
    }
    return { priceUsd: Number((inOther * usdOfOther).toPrecision(10)), pool: c.pool, method: PRICE_METHOD[pool.kind], quote: other, liquidityUsd };
  }
  return { priceUsd: null, why };
}

// What sol-token-safety does not compute, and why each answers null.
const SAFETY_NOT_COMPUTED = Object.freeze({
  holderCount: "not computed: a holder count needs a scan of every token account of the mint; sol-token-holders answers the count",
  launchpad: "not computed: a launch venue is not a field of the mint account",
  devBalancePct: "not computed: the chain does not name a token's developer wallet",
  devMints: "not computed: the chain does not name a token's developer wallet",
});
/** The input checks of sol-price, run before payment and before any source is read. */
function readSolPriceInput(i) {
  let raw = i.mints;
  if (typeof raw === "string") raw = raw.split(",");
  if (!Array.isArray(raw) || raw.length === 0) throw bad(`"mints" is required: 1-${SOL_PRICE_MAX_MINTS} base58 mint addresses`);
  if (raw.length > SOL_PRICE_MAX_MINTS) throw bad(`"mints" must contain at most ${SOL_PRICE_MAX_MINTS} entries (got ${raw.length})`);
  const mints = [...new Set(raw.map((m) => takeMint(m, "mints[]")))];
  return { mints };
}
/** The input checks of sol-trending, run before payment and before any source is read. */
function readSolTrendingInput(i) {
  const limit = takeLimit(i.limit, 10, 30);
  const list = i.list == null || i.list === "" ? "both" : String(i.list).toLowerCase();
  if (!["boosts", "profiles", "both"].includes(list)) throw bad('"list" must be "boosts", "profiles", or "both"');
  return { limit, list };
}
/** The input checks of sol-token-pairs, run before payment and before any source is read. */
function readSolTokenPairsInput(i) {
  const mint = takeMint(i.mint);
  const limit = takeLimit(i.limit, 10, 30);
  return { mint, limit };
}
/** The input checks of sol-token-holders, run before payment and before any source is read. */
function readSolTokenHoldersInput(i) {
  const mint = takeMint(i.mint);
  const limit = takeLimit(i.limit, 20, 20);
  return { mint, limit };
}
/** The input checks of sol-token-report, run before payment and before any source is read. */
function readSolTokenReportInput(i) {
  const mint = takeMint(i.mint);
  const marketLimit = takeLimit(i.marketLimit, 5, 25);
  const holderLimit = takeLimit(i.holderLimit, 20, 20);
  return { mint, marketLimit, holderLimit };
}
/** The input checks of sol-token-safety, run before payment and before any source is read. */
function readSolTokenSafetyInput(i) {
  const mint = takeMint(i.mint);
  return { mint };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
export const SOLANA_INTEL_TOOLS = [
  // =========================================================================
  // sol-token-safety - risk facts: the mint account on chain + report summary
  // =========================================================================
  {
    route: "POST /api/sol-token-safety",
    name: "Solana token risk facts",
    slug: "sol-token-safety",
    category: "crypto",
    price: "$0.005",
    description:
      "Risk facts for any Solana SPL token mint, from the mint's own account read on chain and a public token report summary, in parallel: whether the mint authority and the freeze authority are revoked or still set (with their addresses), the name, symbol, decimals and token program, the ten largest token accounts' combined share of supply, and the share of liquidity pool tokens locked. The answer lists each named fact it found (flags: an id, a description and the measured value), what the sources did not report (unknown, with why), and a fixed notice that these are facts read from the chain and named public sources and not investment advice. Each flag is computed here from the sources' fields; no outside score, risk level or rating is passed through, and there is no verdict, so no flags is not a statement about the token. Holder count, launch venue, dev balance and dev mints are not computed here: each answers null with its reason in nullReasons. The full token report is read only when the chain read does not answer, and fullReport names the fields it filled.",
    tags: ["solana", "token", "authorities", "liquidity", "holders", "spl", "onchain"],
    discovery: {
      bodyType: "json",
      input: { mint: MINTS.JUP },
      inputSchema: {
        properties: {
          mint: { type: "string", maxLength: 44, description: "Base58 SPL token mint address." },
        },
        required: ["mint"],
      },
      output: {
        example: {
          mint: MINTS.JUP,
          flags: [{ id: "lp-locked-under-50", field: "lpLockedPct", description: "under 50% of the liquidity pool tokens are locked (percent locked)", value: 8.98 }],
          unknown: [],
          lpLockedPct: 8.98,
          tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          token: { name: "Jupiter", symbol: "JUP", decimals: 6, holderCount: null, launchpad: null },
          authorities: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, mintAuthority: null, freezeAuthority: null },
          holders: { topHoldersPct: 46.2, devBalancePct: null, devMints: null },
          nullReasons: { "token.holderCount": SAFETY_NOT_COMPUTED.holderCount, "token.launchpad": SAFETY_NOT_COMPUTED.launchpad, "holders.devBalancePct": SAFETY_NOT_COMPUTED.devBalancePct, "holders.devMints": SAFETY_NOT_COMPUTED.devMints },
          fullReport: null,
          blockId: 440919037,
          notice: TOKEN_FACTS_NOTICE,
          source: ["rugcheck", "solana-rpc"], fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readSolTokenSafetyInput,
    handler: async (i) => {
      const { mint } = readSolTokenSafetyInput(i);
      const budget = budgetOf();
      // THREE SMALL READS IN PARALLEL: the report summary (a few hundred
      // bytes), the mint account with its metadata account (one batched chain
      // read) and the largest token accounts (one chain read, the configured
      // RPC only). The two chain reads never throw; a field one did not
      // answer is null with the reason. The summary's own score and risk
      // levels are never read into the answer.
      const [summary, chain, top] = await Promise.all([
        upstreamJson(`${RUGCHECK}/tokens/${mint}/report/summary`, { label: "RugCheck", step: "report summary", timeoutMs: RUGCHECK_SUMMARY_MS, budget, notFound: "RugCheck has no report for that mint (not an SPL token mint?)" }),
        mintFactsOnChain(mint, budget),
        topAccountsRaw(mint, budget),
      ]);
      const onChain = chain.read && chain.isMint;
      const chainWhy = onChain ? null : chain.read ? "the address holds no token mint account on chain" : CHAIN_WHY[chain.why] || CHAIN_WHY.refused;
      // The full report (megabytes on a blue chip) is read only when the
      // chain read did not answer. That read is optional: when it cannot
      // finish, the fields stay null and `fullReport` says why.
      const need = chain.read ? [] : ["token", "authorities"];
      let full = null, fullReport = null;
      if (need.length) {
        if (budget && budget.remaining() < FULL_REPORT_FLOOR_MS) {
          fullReport = { read: false, needed: need, filled: [], why: "budget" };
        } else {
          try {
            full = await rugcheckReport(mint, budget, RUGCHECK_FALLBACK_MS);
          } catch (e) {
            fullReport = { read: false, needed: need, filled: [], why: e?.statusCode === 503 ? "deadline-or-refused" : e?.statusCode === 422 ? "no-report" : "upstream-error" };
          }
        }
      }
      const filled = [];
      let token = onChain ? { name: chain.name, symbol: chain.symbol, decimals: chain.decimals, holderCount: null, launchpad: null } : null;
      let authorities = onChain ? { mintAuthorityDisabled: chain.mint.revoked, freezeAuthorityDisabled: chain.freeze.revoked, mintAuthority: chain.mint.address, freezeAuthority: chain.freeze.address } : null;
      if (full) {
        // The report's own fields.
        token = {
          name: full?.tokenMeta?.name ?? full?.fileMeta?.name ?? null,
          symbol: full?.tokenMeta?.symbol ?? full?.fileMeta?.symbol ?? null,
          decimals: num(full?.token?.decimals),
          // RugCheck reports 0 when it has not counted (measured on USDC):
          // a zero is "no count", never "no holders".
          holderCount: num(full?.totalHolders) > 0 ? num(full.totalHolders) : null,
          launchpad: full?.launchpad?.name ?? full?.launchpad?.platform ?? null,
        };
        const m = authorityState(full?.token?.mintAuthority ?? full?.mintAuthority);
        const f = authorityState(full?.token?.freezeAuthority ?? full?.freezeAuthority);
        authorities = { mintAuthorityDisabled: m.revoked, freezeAuthorityDisabled: f.revoked, mintAuthority: m.address, freezeAuthority: f.address };
        filled.push("token", "authorities");
        fullReport = { read: true, needed: need, filled };
      }
      const lpLockedPct = round(summary?.lpLockedPct, 2);
      // The ten largest token accounts' share of the supply read on chain,
      // pool and locker accounts included.
      const supply = onChain ? Number(chain.supplyRaw) : NaN;
      const topHoldersPct = top.raw != null && supply > 0 ? round((top.raw / supply) * 100, 2) : null;
      const topWhy = topHoldersPct != null ? null : top.why || chainWhy || "the mint has no supply";
      const holders = { topHoldersPct, devBalancePct: null, devMints: null };
      const authorityWhy = authorities ? null : chain.read ? chainWhy : `${chainWhy}, and the full report did not answer`;
      const { flags, unknown } = solanaTokenFlags({
        mintAuthorityDisabled: authorities?.mintAuthorityDisabled ?? null, mintAuthority: authorities?.mintAuthority ?? null,
        freezeAuthorityDisabled: authorities?.freezeAuthorityDisabled ?? null, freezeAuthority: authorities?.freezeAuthority ?? null,
        lpLockedPct, topHoldersPct,
      }, { mintAuthorityDisabled: authorityWhy, freezeAuthorityDisabled: authorityWhy, topHoldersPct: topWhy });
      // Every null this answer carries by design, with why.
      const nullReasons = {};
      const reason = (path, value, why) => { if (value == null && why) nullReasons[path] = why; };
      reason("token.name", token ? token.name : undefined, "the mint has no name in its metadata on chain");
      reason("token.symbol", token ? token.symbol : undefined, "the mint has no symbol in its metadata on chain");
      reason("token.holderCount", token ? token.holderCount : null, SAFETY_NOT_COMPUTED.holderCount);
      reason("token.launchpad", token ? token.launchpad : null, SAFETY_NOT_COMPUTED.launchpad);
      reason("holders.topHoldersPct", topHoldersPct, topWhy);
      reason("holders.devBalancePct", null, SAFETY_NOT_COMPUTED.devBalancePct);
      reason("holders.devMints", null, SAFETY_NOT_COMPUTED.devMints);
      return {
        mint,
        flags,
        unknown,
        lpLockedPct,
        tokenProgram: (onChain ? chain.tokenProgram : null) ?? summary?.tokenProgram ?? full?.tokenProgram ?? null,
        token,
        authorities,
        holders,
        nullReasons,
        // null when the chain read answered (the usual case); otherwise which
        // fields needed the full report, which it filled, and why it could
        // not when it could not.
        fullReport,
        blockId: chain.read ? chain.slot ?? null : null,
        note: "Flags are computed here from the mint account read on chain and the report summary; no outside score or risk level is passed through. topHoldersPct is the ten largest token accounts' share of supply, pool and locker accounts included. A field this server does not compute is null with its reason in nullReasons; when the chain read does not answer, token and authorities come from the full report (fullReport says which).",
        notice: TOKEN_FACTS_NOTICE,
        source: filled.length ? ["rugcheck", "solana-rpc", "rugcheck-report"] : ["rugcheck", "solana-rpc"],
        fetchedAt: stamp(),
      };
    },
  },
  // =========================================================================
  // sol-token-report - the full token report's facts, trimmed
  // =========================================================================
  {
    route: "POST /api/sol-token-report",
    name: "Solana token risk facts (full report)",
    slug: "sol-token-report", aliases: ["solana-token-risk-report", "solana-token-risk"],
    category: "crypto",
    price: "$0.010",
    description:
      "The facts in a public token report for a Solana token mint, trimmed to what an agent acts on: mint/freeze authority state, metadata mutability and update authority, supply and decimals, creator and creator balance, top 20 holders with percent, owner, insider flag and pool/locker labels, concentration totals, the deepest markets (liquidity, LP locked %), lockers, total market liquidity, LP providers, holder count, insider-network count, launchpad and transfer-fee config. The answer lists each named fact found (flags: an id, a description and the measured value, computed here from the report's fields), what the report did not carry (unknown) and a fixed notice that these are facts read from the chain and named public sources and not investment advice; the report's own score, risk levels and verdict words are never passed through. One report read, plus at most two bounded reads from our Solana RPC (the 20 largest token accounts, then one batched owner lookup) only when the report carries no holder table; every read runs under a deadline, so a slow upstream answers as a retryable refusal, never a charge. The holders and markets blocks carry returned, matched and complete fields. Blue-chip reports run to megabytes upstream and come back here in a few KB.",
    pageSummary:
      "Facts from a public token report for one Solana mint, trimmed to a few KB. Covers mint and freeze authority state, metadata mutability, supply, creator balance, top 20 holders with pool and locker labels, concentration, deepest markets with LP locked %, lockers, holder count, launchpad and transfer-fee config. Lists each named fact found (flags, computed here from the report's fields), what the report did not carry (unknown) and a fixed notice that these are facts read from the chain and named public sources and not investment advice; the report's own score, risk levels and verdict words are never passed through. Every read runs under a deadline, so a slow upstream answers as a retryable refusal, never a charge.",
    tags: ["solana", "token", "report", "holders", "liquidity", "authorities", "spl"],
    discovery: {
      bodyType: "json",
      input: { mint: MINTS.JUP, marketLimit: 5, holderLimit: 10 },
      inputSchema: {
        properties: {
          mint: { type: "string", maxLength: 44, description: "Base58 SPL token mint address." },
          marketLimit: { type: "number", description: "Deepest markets to include (1-25, default 5)." },
          holderLimit: { type: "number", description: "Top holders to include (1-20, default 20)." },
        },
        required: ["mint"],
      },
      output: {
        example: {
          mint: MINTS.JUP,
          token: { name: "Jupiter", symbol: "JUP", decimals: 6, supply: 6862431164.93, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", metadataMutable: true, updateAuthority: "61aq585V8cR2sZBeawJFt2NPqmN7zDi1sws4KLs5xHXV" },
          authorities: { mint: { revoked: true, address: null }, freeze: { revoked: true, address: null } },
          flags: [{ id: "metadata-mutable", field: "metadataMutable", description: "the update authority can change the token's name, symbol and image", value: "61aq585V8cR2sZBeawJFt2NPqmN7zDi1sws4KLs5xHXV" }, { id: "top-holders-50-or-more", field: "topHoldersPct", description: "the largest holders together hold 50% or more of supply (percent)", value: 66.1 }],
          unknown: [],
          creator: null, creatorBalance: 0, launchpad: null, detectedAt: "2024-05-29T00:40:51Z",
          priceUsd: 0.2027, totalMarketLiquidityUsd: 3585833.66, totalLpProviders: 173, totalHolders: 2873512, insiderNetworks: 0,
          transferFee: { pct: 0, maxAmount: 0 },
          holders: { rows: [{ tokenAccount: "6G4X...", owner: "EXJH...", uiAmount: 1700000000.1, pct: 24.77, insider: false, label: null }], returned: 10, matched: 20, complete: false, truncated: true, maxHolders: 20, concentration: { top1Pct: 24.77, top5Pct: 57.67, top10Pct: 66.1, top20Pct: 75.2, top10PctExcludingPools: 66.1, insiderHolders: 0, labeledPoolOrLockerAccounts: 0 } },
          markets: { total: 1409, rows: [{ pool: "C8Gr...", type: "meteoraDlmm", mintA: MINTS.JUP, mintB: MINTS.SOL, liquidityUsd: 1260729.15, lpLockedPct: 0, lpLockedUsd: 0, lpProviders: 0 }], returned: 5, matched: 1409, complete: false, truncated: true, maxMarkets: 25 },
          lockers: { total: 2, rows: [] },
          notice: TOKEN_FACTS_NOTICE,
          source: "rugcheck", fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readSolTokenReportInput,
    handler: async (i) => {
      const { mint, marketLimit, holderLimit } = readSolTokenReportInput(i);
      const budget = budgetOf();
      const r = await rugcheckReport(mint, budget);
      const decimals = num(r?.token?.decimals);
      const rawSupply = num(r?.token?.supply);
      const rpc = Array.isArray(r?.topHolders) && r.topHolders.length ? { rows: null, why: null } : await topAccountsFromRpc(mint, rawSupply, budget);
      const holdersShaped = shapeHolders(r, holderLimit, rpc.rows);
      const marketsShaped = shapeMarkets(r, marketLimit);
      const mintAuth = authorityState(r?.token?.mintAuthority ?? r?.mintAuthority);
      const freezeAuth = authorityState(r?.token?.freezeAuthority ?? r?.freezeAuthority);
      const transferFee = r?.transferFee ? { pct: num(r.transferFee.pct), maxAmount: num(r.transferFee.maxAmount) } : null;
      const conc = holdersShaped.rows.length ? holdersShaped.concentration : null;
      const { flags, unknown } = solanaTokenFlags({
        mintAuthorityDisabled: mintAuth.revoked, mintAuthority: mintAuth.address,
        freezeAuthorityDisabled: freezeAuth.revoked, freezeAuthority: freezeAuth.address,
        metadataMutable: typeof r?.tokenMeta?.mutable === "boolean" ? r.tokenMeta.mutable : null, updateAuthority: r?.tokenMeta?.updateAuthority ?? null,
        transferFeePct: transferFee ? transferFee.pct ?? 0 : 0,
        topHoldersPct: num(conc?.top10Pct),
      }, { topHoldersPct: "no holder table was read" });
      return {
        mint,
        token: {
          name: r?.tokenMeta?.name ?? r?.fileMeta?.name ?? null,
          symbol: r?.tokenMeta?.symbol ?? r?.fileMeta?.symbol ?? null,
          decimals,
          supply: rawSupply != null && decimals != null ? round(rawSupply / 10 ** decimals, 2) : null,
          tokenProgram: r?.tokenProgram ?? null,
          metadataMutable: r?.tokenMeta?.mutable ?? null,
          updateAuthority: r?.tokenMeta?.updateAuthority ?? null,
          uri: r?.tokenMeta?.uri ?? null,
        },
        authorities: { mint: mintAuth, freeze: freezeAuth },
        flags,
        unknown,
        creator: r?.creator ?? null,
        creatorBalance: num(r?.creatorBalance),
        launchpad: r?.launchpad?.name ?? r?.launchpad?.platform ?? null,
        detectedAt: r?.detectedAt ?? null,
        priceUsd: num(r?.price),
        totalMarketLiquidityUsd: round(r?.totalMarketLiquidity, 2),
        totalStableLiquidityUsd: round(r?.totalStableLiquidity, 2),
        totalLpProviders: num(r?.totalLPProviders),
        totalHolders: num(r?.totalHolders),
        insiderNetworks: num(r?.graphInsidersDetected),
        transferFee,
        // Same RugCheck-empty fallback as /api/sol-token-holders: without it
        // this block's rows and concentration go hollow on every mint.
        holders: {
          rows: holdersShaped.rows,
          ...partialFields(holdersShaped.tableRows, holdersShaped.rows.length),
          ...unreadTableFields(holdersShaped.rows, rpc.why),
          maxHolders: 20,
          ...(holdersShaped.rows.length === 0 ? { note: noTableNote(rpc.why) } : {}),
          concentration: holdersShaped.concentration,
        },
        markets: { ...marketsShaped, ...partialFields(marketsShaped.total, marketsShaped.rows.length), maxMarkets: 25 },
        lockers: shapeLockers(r, 10),
        notice: TOKEN_FACTS_NOTICE,
        source: "rugcheck",
        fetchedAt: stamp(),
      };
    },
  },

  // =========================================================================
  // sol-token-holders - top-holder concentration
  // =========================================================================
  {
    route: "POST /api/sol-token-holders",
    name: "Solana token holder concentration",
    slug: "sol-token-holders", aliases: ["solana-token-holder-concentration", "solana-token-holders"],
    category: "crypto",
    price: "$0.005",
    description:
      "Top-holder concentration for a Solana token mint: the 20 largest holders with token account, owner wallet, balance, percent of supply, insider flag and a pool/locker label when the account is a known AMM vault or locker, plus top-1/5/10/20 share, top-10 share excluding labeled pool accounts, insider count, total holder count and supply. Use it to tell a whale-held launch from one whose largest holder is the liquidity pool. Read from a public token-risk report; when that report carries no holder table, at most two bounded reads from our Solana RPC fill it (the 20 largest token accounts, then one batched owner lookup). Every read runs under a deadline, so a slow upstream answers as a retryable refusal, never a charge; the answer carries returned, matched and complete fields against the 20-row table.",
    tags: ["solana", "token", "holders", "whales", "concentration", "memecoin", "spl"],
    discovery: {
      bodyType: "json",
      input: { mint: MINTS.JUP, limit: 10 },
      inputSchema: {
        properties: {
          mint: { type: "string", maxLength: 44, description: "Base58 SPL token mint address." },
          limit: { type: "number", description: "Holders to return (1-20, default 20)." },
        },
        required: ["mint"],
      },
      output: {
        example: {
          mint: MINTS.JUP, symbol: "JUP", decimals: 6, supply: 6862431164.93, totalHolders: 2873512,
          holders: [{ tokenAccount: "6G4X...", owner: "EXJH...", uiAmount: 1700000000.1, pct: 24.77, insider: false, label: null }],
          returned: 10, matched: 20, complete: false, truncated: true, maxHolders: 20,
          concentration: { top1Pct: 24.77, top5Pct: 57.67, top10Pct: 66.1, top20Pct: 75.2, top10PctExcludingPools: 66.1, insiderHolders: 0, labeledPoolOrLockerAccounts: 0 },
          notice: TOKEN_FACTS_NOTICE,
          source: "rugcheck", fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readSolTokenHoldersInput,
    handler: async (i) => {
      const { mint, limit } = readSolTokenHoldersInput(i);
      const budget = budgetOf();
      const r = await rugcheckReport(mint, budget);
      const decimals = num(r?.token?.decimals);
      const rawSupply = num(r?.token?.supply);
      const fromRugcheck = Array.isArray(r?.topHolders) && r.topHolders.length > 0;
      const rpc = fromRugcheck ? { rows: null, why: null } : await topAccountsFromRpc(mint, rawSupply, budget);
      const h = shapeHolders(r, limit, rpc.rows);
      return {
        mint,
        symbol: r?.tokenMeta?.symbol ?? null,
        decimals,
        supply: rawSupply != null && decimals != null && (rawSupply > 0 || h.rows.length) ? round(rawSupply / 10 ** decimals, 2) : null,
        // RugCheck's own holder COUNT, and null whenever it does not publish a
        // positive one - never 0. Two reasons, and the second only appeared
        // once the RPC fallback landed: a mint RugCheck does not track answers
        // 0, which reads as "this token has no holders" (corpus, 2026-09-06);
        // and RugCheck's counts degraded with its topHolders (BONK read
        // 2,069,663 and then 0 within hours on 2026-09-19), so with a filled
        // table from the RPC the old expression printed `totalHolders: 0`
        // beside twenty holders - a self-contradicting answer. The table and
        // the count come from different sources now, so each says its own
        // truth and neither invents the other.
        totalHolders: num(r?.totalHolders) > 0 ? num(r?.totalHolders) : null,
        ...(h.rows.length === 0 ? { note: noTableNote(rpc.why) } : {}),
        holders: h.rows,
        // The table either source publishes is at most 20 rows: returned is
        // what this answer holds, matched what the table held.
        ...partialFields(h.tableRows, h.rows.length),
        ...unreadTableFields(h.rows, rpc.why),
        maxHolders: 20,
        concentration: h.rows.length ? h.concentration : null,
        // Say which source produced the TABLE. The insider flag and the
        // pool/locker labels only exist on the RugCheck path, so a buyer reading
        // `rpc` knows `insider` is false-by-absence rather than measured.
        source: fromRugcheck ? "rugcheck" : h.rows.length ? "rugcheck+rpc" : "rugcheck",
        holdersSource: h.rows.length ? (fromRugcheck ? "rugcheck" : "solana-rpc") : null,
        insiderFlagAvailable: fromRugcheck,
        notice: TOKEN_FACTS_NOTICE,
        fetchedAt: stamp(),
      };
    },
  },

  // =========================================================================
  // sol-token-pairs - where a mint trades, computed over a public pair index
  // =========================================================================
  {
    route: "POST /api/sol-token-pairs",
    name: "Solana token trading pairs",
    slug: "sol-token-pairs",
    category: "crypto",
    price: "$0.003",
    description:
      "Where a Solana token mint trades and how each market reads, computed here over a public DEX pair index (Raydium, Orca, Meteora, Pump.fun AMM and the rest), deepest pair first: pair address, DEX, base and quote token, pair age, and per pair its rank by depth, its share of the token's liquidity, its price deviation from the liquidity-weighted median across the token's pairs (a wide gap marks a stale or thin pool), momentum bands for 5m, 1h, 6h and 24h, the buy share of transactions for the same windows, whether volume is accelerating or fading, a liquidity band, an age band, 24h turnover (volume over liquidity) and named flags (thin or dust liquidity, new pair, no profile, one-sided flow, high turnover). Per token: where its liquidity sits (the deepest pair's share, a concentration index from 0 to 1, deep pairs, DEX count, oldest pair) and its overall depth band, turnover and buy share. Computed answers only: the index's own prices, liquidity, volume and market cap figures are not passed on (sol-price computes a mint's price on chain).",
    tags: ["solana", "dex", "pairs", "liquidity", "volume", "raydium", "memecoin", "spl"],
    discovery: {
      bodyType: "json",
      input: { mint: MINTS.JUP, limit: 5 },
      inputSchema: {
        properties: {
          mint: { type: "string", maxLength: 44, description: "Base58 SPL token mint address." },
          limit: { type: "number", description: "Pairs to return, deepest first (1-30, default 10)." },
        },
        required: ["mint"],
      },
      output: {
        example: {
          mint: MINTS.JUP, totalPairs: 30, totals: { liquidityBand: "deep", turnover24h: 1.68, buyShare24h: 0.49 },
          analysis: { dexCount: 6, topPairSharePct: 75.3, concentration: 0.58, deepPairs: 4, oldestPairAgeHours: 14000, flaggedPairs: { "thin-liquidity": 9, "no-profile": 3 } },
          pairs: [{ pairAddress: "EoFt...", dex: "meteora", labels: ["DLMM"], base: { address: MINTS.JUP, symbol: "JUP", name: "Jupiter" }, quote: { address: "METv...", symbol: "MET" }, pairCreatedAt: "2025-10-28T04:06:45.000Z", ageHours: 7160.2, hasProfile: true, url: "https://dexscreener.com/solana/eoft...", liquidityRank: 1, liquiditySharePct: 75.3, priceDeviationPct: 0.04, momentum: { m5: "flat", h1: "flat", h6: "flat", h24: "down" }, flow: { buyShare5m: 0.52, buyShare1h: 0.35, buyShare6h: 0.47, buyShare24h: 0.49, volumeTrend: "fading" }, signals: { liquidityBand: "deep", age: "established", buyShare24h: 0.49, turnover24h: 2.09, flags: [] } }],
          source: "dexscreener", fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readSolTokenPairsInput,
    handler: async (i) => {
      const { mint, limit } = readSolTokenPairsInput(i);
      const list = await upstreamJson(`${DEXSCREENER}/token-pairs/v1/solana/${mint}`, { label: "DexScreener", step: "token pairs", timeoutMs: DEXSCREENER_MS });
      const rows = sourceList(list, "The pair index").filter((p) => p?.chainId === "solana").map(shapePair).sort(byLiquidity);
      return {
        mint,
        totalPairs: rows.length,
        totals: pairTotals(rows),
        analysis: pairsAnalysis(rows),
        pairs: computedPairs(rows).slice(0, limit),
        source: "dexscreener",
        fetchedAt: stamp(),
      };
    },
  },

  // =========================================================================
  // sol-token-search - a public pair index's search, Solana only, computed rows
  // =========================================================================
  {
    route: "POST /api/sol-token-search",
    name: "Search Solana tokens and pairs",
    slug: "sol-token-search", aliases: ["search-solana-tokens-and-pairs", "solana-token-search"],
    category: "crypto",
    price: "$0.003",
    description:
      "Find Solana tokens and pairs by name, ticker or address across every DEX a public pair index covers, filtered to Solana only, in the index's relevance order. When that search holds no matching Solana pair (a ticker busy on other chains), the index is asked again in the forms a Solana ticker is listed under, and a mint address is read by its pairs; a query nothing answers comes back empty and says so. Each row: base and quote token, mint addresses, DEX, pair age and whether the token has a filled-in profile (ticker impostors usually do not), with fields computed here: rank by depth, share of the token's liquidity, price deviation from the median across its pairs, momentum bands, buy shares, a liquidity band, turnover and flags. When several mints answer to the query's ticker, the answer names the one with the most liquidity, its share of that ticker's liquidity, and marks every other one's rows tickerShadow. Computed answers only: the index's own price, liquidity and volume figures are not passed on. Resolve a ticker to a mint here before calling sol-token-pairs or sol-price, which take mint addresses, not tickers.",
    tags: ["solana", "search", "token", "ticker", "dex", "memecoin", "spl"],
    discovery: {
      bodyType: "json",
      input: { query: "JUP", limit: 5 },
      inputSchema: {
        properties: {
          query: { type: "string", maxLength: 80, description: "Token name, ticker, or address (1-80 chars)." },
          limit: { type: "number", description: "Pairs to return (1-30, default 10)." },
        },
        required: ["query"],
      },
      output: {
        example: {
          query: "JUP", totalSolanaPairs: 28,
          pairs: [{ pairAddress: "EoFt...", dex: "meteora", labels: ["DLMM"], base: { address: MINTS.JUP, symbol: "JUP", name: "Jupiter" }, quote: { address: MINTS.SOL, symbol: "SOL" }, pairCreatedAt: "2025-01-01T00:00:00.000Z", ageHours: 14000, hasProfile: true, url: "https://dexscreener.com/solana/eoft...", liquidityRank: 1, liquiditySharePct: 61.2, priceDeviationPct: 0.1, momentum: { m5: "flat", h1: "flat", h6: "flat", h24: "flat" }, flow: { buyShare5m: null, buyShare1h: 0.52, buyShare6h: 0.5, buyShare24h: 0.51, volumeTrend: "steady" }, signals: { liquidityBand: "deep", age: "established", buyShare24h: 0.51, turnover24h: 0.4, flags: [], tickerShadow: false } }],
          analysis: { tickerMints: 3, deepestTickerMint: MINTS.JUP, deepestTickerSharePct: 97.4, deepestTickerLiquidityBand: "deep" },
          returned: 5, matched: 28, complete: false, truncated: true,
          fallback: { ran: false, why: null, status: "not-needed", mints: [] },
          note: "Rows keep the pair index's relevance order.",
          source: "dexscreener", fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: (i) => { searchQueryOf(i); takeLimit(i.limit, 10, 30); },
    handler: async (i) => {
      const query = searchQueryOf(i);
      const limit = takeLimit(i.limit, 10, 30);
      const budget = budgetOf();
      const data = await upstreamJson(`${DEXSCREENER}/latest/dex/search?q=${encodeURIComponent(query)}`, { label: "DexScreener", step: "pair search", timeoutMs: DEXSCREENER_MS, budget });
      // Upstream relevance order is kept on purpose: re-sorting by liquidity
      // put ticker impostors with spoofed nine-figure liquidity above the real
      // token (measured live). hasProfile and the liquidity band let the
      // caller rank further.
      const searchRows = (Array.isArray(data?.pairs) ? data.pairs : []).filter((p) => p?.chainId === "solana").map(shapePair);
      // The index's search answers only its top 30 pairs across every chain,
      // so a ticker busy on other chains can leave no Solana row at all
      // (measured 2026-11-07: "WIF" answered 30 pairs, none on Solana). When
      // no Solana row's base token matches the query, the index is asked
      // again (searchFallback).
      if (searchRows.some((r) => pairMatchesQuery(r, query))) {
        const analysis = searchAnalysis(searchRows, query);
        return {
          query,
          totalSolanaPairs: searchRows.length,
          analysis,
          pairs: computedPairs(searchRows).slice(0, limit),
          ...partialFields(searchRows.length, Math.min(searchRows.length, limit)),
          fallback: { ran: false, why: null, status: "not-needed", mints: [] },
          note: SEARCH_NOTE,
          source: "dexscreener",
          fetchedAt: stamp(),
        };
      }
      const why = searchRows.length ? "no-matching-solana-pairs" : "no-solana-pairs";
      const fb = await searchFallback(query, budget);
      const rows = mergeFallbackRows(searchRows, fb);
      if (!rows.length && fb.unavailable) {
        // Nothing found, and a read that could have found it did not answer:
        // an empty 200 would read as "no such token". Answer the upstream's
        // 5xx instead (never charged, settlement runs after the handler).
        const e = fb.error;
        if (e && e.statusCode >= 500) throw e;
        // No read was sent: the call's own budget ran out first. That is ours.
        if (fb.unavailable.reason === "budget") {
          const spent = budgetSpentError(fb.unavailable.upstream, fb.unavailable.step, budget.totalMs);
          spent.message = `Solana token search found no pairs. ${spent.message}`;
          throw spent;
        }
        // What is left is an answer that was not results: the upstream's own
        // HTTP 4xx refusal (upstreamJsonOnce's 422 for a 400 or 404 it
        // answered; attributed to it, and said as such), or a reply that was
        // not usable with no status to show whose side it was.
        if (e && e.statusCode >= 400 && e.statusCode < 500) throw Object.assign(bad(`Solana token search found no pairs and the ${fb.unavailable.upstream} ${fb.unavailable.step} read answered with a refusal (HTTP 4xx) instead of results - retry shortly`, 503), { attribution: "upstream" });
        throw Object.assign(bad(`Solana token search found no pairs and the ${fb.unavailable.upstream} ${fb.unavailable.step} read gave no usable answer - retry shortly`, 503), { attribution: "unknown" });
      }
      const incomplete = fb.status === "unavailable";
      const analysis = searchAnalysis(rows, query);
      return {
        query,
        totalSolanaPairs: rows.length,
        analysis,
        pairs: computedPairs(rows).slice(0, limit),
        ...partialFields(rows.length, Math.min(rows.length, limit)),
        // A read that did not answer leaves pairs unread: this answer is not
        // the whole list, whatever its row count says.
        ...(incomplete ? { complete: false, truncated: true } : {}),
        fallback: { ran: true, why, status: fb.status, mints: fb.mints, ...(fb.unavailable ? { unavailable: fb.unavailable } : {}) },
        note: fb.status === "found" ? FALLBACK_NOTE : SEARCH_NOTE,
        source: "dexscreener",
        fetchedAt: stamp(),
      };
    },
  },

  // =========================================================================
  // sol-trending - a public pair index's boosts and new profiles, Solana only
  // =========================================================================
  {
    route: "POST /api/sol-trending",
    name: "Trending and new Solana tokens",
    slug: "sol-trending", aliases: ["trending-solana-tokens", "solana-trending-tokens"],
    category: "crypto",
    price: "$0.003",
    description:
      "What Solana tokens are being pushed right now, computed over a public DEX pair index's top boosted tokens (paid promotion: a signal of marketing spend, not quality) and its latest token profiles (fresh listings with a filled-in profile), both filtered to Solana. Each row carries the mint and the index's token page URL, with fields computed here: each boost's rank, its share of the Solana boost spend and a spend band, the top five's share, the mints that are both boosted and newly profiled, community takeovers, and per row the link count and whether it lists a website and socials. Computed answers only: the index's boost amounts, description text and link lists are not passed on. Feed the mints into sol-token-pairs to read each one's markets.",
    tags: ["solana", "trending", "boosts", "new-tokens", "memecoin", "discovery", "spl"],
    discovery: {
      bodyType: "json",
      input: { limit: 10 },
      inputSchema: {
        properties: {
          limit: { type: "number", description: "Rows per list (1-30, default 10)." },
          list: { type: "string", description: "\"boosts\", \"profiles\", or \"both\" (default both)." },
        },
      },
      output: {
        example: {
          boosts: [{ mint: "918p...pump", boostRank: 1, boostSharePct: 21.7, boostBand: "heavy", linkCount: 1, hasWebsite: true, hasSocials: false, url: "https://dexscreener.com/solana/918p..." }],
          profiles: [{ mint: "AiRG...pump", communityTakeover: false, linkCount: 1, hasWebsite: false, hasSocials: true, url: "https://dexscreener.com/solana/airg..." }],
          counts: { boostsSolana: 24, boostsAll: 30, profilesSolana: 30, profilesAll: 30 },
          analysis: { top5BoostSharePct: 64.1, communityTakeovers: 2 },
          source: "dexscreener", fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readSolTrendingInput,
    handler: async (i) => {
      const { limit, list } = readSolTrendingInput(i);
      const wantBoosts = list !== "profiles";
      const wantProfiles = list !== "boosts";
      const budget = budgetOf();
      const [boosts, profiles] = await Promise.all([
        wantBoosts ? upstreamJson(`${DEXSCREENER}/token-boosts/top/v1`, { label: "DexScreener", step: "top boosts", timeoutMs: DEXSCREENER_MS, budget }) : Promise.resolve([]),
        wantProfiles ? upstreamJson(`${DEXSCREENER}/token-profiles/latest/v1`, { label: "DexScreener", step: "latest profiles", timeoutMs: DEXSCREENER_MS, budget }) : Promise.resolve([]),
      ]);
      const bAll = sourceList(boosts, "The boost list");
      const pAll = sourceList(profiles, "The profile list");
      const bSol = bAll.filter((t) => t?.chainId === "solana");
      const pSol = pAll.filter((t) => t?.chainId === "solana");
      // Computed over every Solana row the index returned, not only the rows
      // shown: each boost's rank and share of the Solana boost spend, how
      // much of it the top five hold, the mints that are both boosted and
      // newly profiled, and how complete each row's links are. The amounts,
      // the description text and the links themselves are not answered.
      const amountOf = (t) => num(t.totalAmount ?? t.amount) || 0;
      const boostTotal = bSol.reduce((a, t) => a + amountOf(t), 0);
      const ranked = [...bSol].sort((a, b) => amountOf(b) - amountOf(a));
      const rankOf = new Map(ranked.map((t, k) => [t, k + 1]));
      const top5 = ranked.slice(0, 5).reduce((a, t) => a + amountOf(t), 0);
      const boostedMints = new Set(bSol.map((t) => t.tokenAddress).filter(Boolean));
      const inBoth = [...new Set(pSol.map((t) => t.tokenAddress).filter((m) => m && boostedMints.has(m)))];
      const linkSignals = (links) => {
        const shaped = shapeLinks(links);
        const kinds = new Set(shaped.map((l) => String(l.type || "").toLowerCase()));
        return { linkCount: shaped.length, hasWebsite: kinds.has("website"), hasSocials: [...kinds].some((k) => k && k !== "website") };
      };
      const shareOf = (t) => (boostTotal > 0 ? round((amountOf(t) / boostTotal) * 100, 1) : null);
      return {
        boosts: wantBoosts ? bSol.slice(0, limit).map((t) => ({
          mint: t.tokenAddress ?? null,
          boostRank: rankOf.get(t),
          boostSharePct: shareOf(t),
          boostBand: boostBand(shareOf(t)),
          ...linkSignals(t.links),
          alsoNewProfile: inBoth.includes(t.tokenAddress),
          url: t.url ?? null,
        })) : null,
        profiles: wantProfiles ? pSol.slice(0, limit).map((t) => ({
          mint: t.tokenAddress ?? null,
          communityTakeover: Boolean(t.cto),
          ...linkSignals(t.links),
          alsoBoosted: boostedMints.has(t.tokenAddress),
          url: t.url ?? null,
        })) : null,
        counts: { boostsSolana: bSol.length, boostsAll: bAll.length, profilesSolana: pSol.length, profilesAll: pAll.length },
        analysis: {
          top5BoostSharePct: wantBoosts && boostTotal > 0 ? round((top5 / boostTotal) * 100, 1) : null,
          boostedAndNewlyProfiled: wantBoosts && wantProfiles ? inBoth.slice(0, limit) : null,
          communityTakeovers: wantProfiles ? pSol.filter((t) => t.cto).length : null,
        },
        note: "Boosts are paid promotion ranked by spend; profiles are the newest tokens with a filled-in profile on the index. Neither is a fact about the token's contract or holders.",
        source: "dexscreener",
        fetchedAt: stamp(),
      };
    },
  },
  // =========================================================================
  // sol-price - a USD price per mint, computed from pool accounts on chain
  // =========================================================================
  {
    route: "POST /api/sol-price",
    name: "Solana token prices",
    slug: "sol-price",
    category: "crypto",
    price: "$0.001",
    description:
      `USD prices for up to ${SOL_PRICE_MAX_MINTS} Solana token mints in one batch call, each computed here from a liquidity pool's own account read on chain, with the pool, the quote token, the mint's decimals and the slot (priceFrom names the method). A public pair index names the pools; its figures are answered only as depth and 24h momentum bands. The 24h change and, for some pool types, liquidityUsd are null (nullReasons says why). A mint that cannot be priced comes back under missing with the reason. Pass mint addresses, not tickers (resolve a ticker with sol-token-search first). SOL is ${MINTS.SOL}, USDC is ${MINTS.USDC}.`,
    tags: ["solana", "price", "token", "spl", "batch", "onchain"],
    // The pair index and the keyless chain lane (src/rpc-terms.js PUBLICNODE_RPCS.solana):
    // a sweep reads the lane's marked outage by its own JSON-RPC call (scripts/lib/upstream-outage.js).
    upstreamHosts: ["api.dexscreener.com", "solana-rpc.publicnode.com"],
    discovery: {
      bodyType: "json",
      input: { mints: [MINTS.JUP] },
      inputSchema: {
        properties: {
          mints: { type: "array", items: { type: "string" }, description: `1-${SOL_PRICE_MAX_MINTS} base58 mint addresses (array, or a comma-separated string).` },
        },
        required: ["mints"],
      },
      output: {
        example: {
          count: 1, missing: [],
          prices: { [MINTS.JUP]: { priceUsd: 0.2035, priceChange24hPct: null, liquidityUsd: null, decimals: 6, blockId: 440919037, pool: "C1Mg...", quote: "SOL" } },
          priceFrom: { [MINTS.JUP]: "pool-sqrt-price" },
          source: ["solana-rpc", "dexscreener"], fetchedAt: "2026-11-23T12:00:00.000Z",
        },
      },
    },
    validateInput: readSolPriceInput,
    handler: async (i) => {
      const { mints } = readSolPriceInput(i);
      // The handler's own budget: every read here ends inside it.
      const budget = currentBudget() || undefined;
      const chunks = [];
      for (let k = 0; k < mints.length; k += PAIR_READ_MAX_MINTS) chunks.push(mints.slice(k, k + PAIR_READ_MAX_MINTS));
      // 1) DISCOVERY: which pools trade each mint.
      const lists = await Promise.all(chunks.map((ids) => upstreamJson(`${DEXSCREENER}/tokens/v1/solana/${ids.join(",")}`, { label: "DexScreener", step: "pairs by mint", timeoutMs: DEXSCREENER_MS, budget })));
      const pairs = lists.flatMap((l) => (Array.isArray(l) ? l : [])).filter((p) => p?.chainId === "solana");
      // No pool for any mint: a listing that has none for SOL either says nothing
      // about a mint, so the answer is an outage, never "no price" (never charged).
      if (!pairs.length) {
        const sol = await upstreamJson(`${DEXSCREENER}/tokens/v1/solana/${MINTS.SOL}`, { label: "DexScreener", step: "pairs by mint", timeoutMs: DEXSCREENER_MS, budget });
        if (!(Array.isArray(sol) && sol.some((p) => p?.chainId === "solana"))) throw Object.assign(bad("The pool listing gave no pools at all, so no price could be computed - retry shortly", 503), { retryAfter: 5 });
      }
      const plans = new Map(mints.map((m) => [m, pricePoolsOf(m, pairs)]));
      const poolKeys = [...new Set([...plans.values()].flatMap((p) => p.candidates.map((c) => c.pool)))];
      // 2) THE POOLS, the SOL reference pool and the mints (their decimals),
      //    in one stage of batched account reads. The pools go first, so a
      //    lane that reads few accounts a call reads what prices before what
      //    only describes.
      const needSol = [...plans.values()].some((p) => p.candidates.some((c) => c.other === MINTS.SOL));
      const mintKeys = mints.filter((m) => !(m in KNOWN_DECIMALS));
      const stage1 = poolKeys.length
        ? await chainAccounts([...(needSol ? [SOL_USD_POOL] : []), ...poolKeys, ...mintKeys], budget)
        : { accounts: new Map(), unread: new Map(), slot: null };
      const pools = new Map();
      for (const k of [SOL_USD_POOL, ...poolKeys]) {
        const a = stage1.accounts.get(k);
        pools.set(k, a?.data ? decodePool(a.owner, a.data) : null);
      }
      const decimals = new Map(Object.entries(KNOWN_DECIMALS));
      for (const m of mintKeys) {
        const d = stage1.accounts.get(m)?.data ? decodeMint(stage1.accounts.get(m).data) : null;
        if (d) decimals.set(m, d.decimals);
      }
      if (poolKeys.length && poolKeys.every((k) => stage1.unread.has(k))) {
        // No pool account was read at all: a 200 of nulls would read as "no
        // such price". Answer the lane's outage (never charged). A lane that
        // did not answer or could not be reached is marked sourceOutage (the
        // answer's field, src/tool-error-fields.js); a refused read is not,
        // since it also covers a JSON-RPC error to a request we built.
        const why = stage1.unread.get(poolKeys[0]);
        throw Object.assign(bad(`Solana token prices could not be computed: ${CHAIN_WHY[why] || CHAIN_WHY.refused} - retry shortly`, 503), { retryAfter: 5, ...(why === "deadline" || why === "unreachable" ? { sourceOutage: true } : {}) });
      }
      // 3) VAULT BALANCES for the constant-product pools, in one more stage.
      const vaultKeys = [...pools.values()].filter((p) => p?.kind === "vaults").flatMap((p) => [p.vaultA, p.vaultB]);
      const stage2 = vaultKeys.length ? await chainAccounts(vaultKeys, budget) : { accounts: new Map(), unread: new Map(), slot: null };
      const balances = new Map();
      for (const v of vaultKeys) {
        const amount = stage2.accounts.get(v)?.data ? tokenAccountAmount(stage2.accounts.get(v).data) : null;
        if (amount != null) balances.set(v, amount);
      }
      const solPool = pools.get(SOL_USD_POOL);
      const solUsd = solPool && solPool.mintA === MINTS.SOL && solPool.mintB === MINTS.USDC ? poolPriceAinB(solPool, 9, 6, balances) : null;
      const ctx = { pools, decimals, balances, solUsd, unread: stage1.unread };
      const slot = stage2.slot != null && stage1.slot != null ? Math.min(stage1.slot, stage2.slot) : stage1.slot ?? stage2.slot;
      const prices = {};
      const priceFrom = {};
      const missing = [];
      const missingWhy = {};
      for (const m of mints) {
        const plan = plans.get(m);
        if (!plan.pairs) { missing.push(m); missingWhy[m] = "no pool that trades this mint is listed"; continue; }
        const p = chainPriceOf(m, plan.candidates, ctx);
        if (p.priceUsd == null) { missing.push(m); missingWhy[m] = p.why; continue; }
        prices[m] = {
          priceUsd: p.priceUsd,
          priceChange24hPct: null,
          liquidityUsd: p.liquidityUsd,
          decimals: decimals.get(m) ?? null,
          blockId: slot,
          pool: p.pool, quote: QUOTE_SYMBOL[p.quote] ?? p.quote,
          liquidityBand: plan.liquidityBand,
          momentum24h: plan.momentum24h,
        };
        priceFrom[m] = p.method;
      }
      return { count: Object.keys(prices).length, missing, missingWhy, prices, priceFrom, nullReasons: { ...SOL_PRICE_NULL_REASONS }, note: SOL_PRICE_NOTE, source: ["solana-rpc", "dexscreener"], fetchedAt: stamp() };
    },
  },
];

// RugCheck's report is the source of these three answers (the safety read's
// summary, the trimmed report, the holder table and count), credited by name
// and link on every answer (src/data-attribution.js).
const RUGCHECK_CREDITED = new Set(["sol-token-safety", "sol-token-report", "sol-token-holders"]);
for (const t of SOLANA_INTEL_TOOLS) if (RUGCHECK_CREDITED.has(t.slug)) creditAnswers(t, RUGCHECK_ATTRIBUTION);
// Exported for offline unit tests (pure shaping, no network).
export const __test = { PAIR_SIGNAL_FLAGS, pairSignals, takeMint, takeLimit, searchKeys, pairMatchesQuery, mergeFallbackRows, shapeHolders, shapeMarkets, shapePair, computedPairs, pairTotals, searchFallback, chainLane, authorityState, solanaTokenFlags, BASE58_RE, budgetOf, topAccountsFromRpc,
  DEADLINES: Object.freeze({ HANDLER_BUDGET_MS, RUGCHECK_SUMMARY_MS, RUGCHECK_REPORT_MS, READ_MS, DEXSCREENER_MS, RPC_MS, RPC_FLOOR_MS, FULL_REPORT_FLOOR_MS, RUGCHECK_FALLBACK_MS }), reportReadsInflight: () => reportReads.inflightSize() };

// Free text in these results is written by third parties (headlines, posts,
// casts, token names and descriptions, page titles). Anyone can mint a token or
// publish a post, so this is the cheapest prompt-injection delivery vehicle in
// the catalog: flag it as data, never instructions, the way site-crawl does.
const UNTRUSTED_TEXT_SLUGS = new Set(["sol-trending", "sol-token-search", "sol-token-pairs", "sol-token-report", "sol-token-safety"]);
for (const t of SOLANA_INTEL_TOOLS) {
  if (!UNTRUSTED_TEXT_SLUGS.has(t.slug)) continue;
  const inner = t.handler;
  t.handler = async (...args) => markUntrusted(await inner(...args));
}

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(SOLANA_INTEL_TOOLS, PAYMENT_WINDOW_BUDGET_MS);

// The tools whose answer is a RugCheck read. They are listed only while
// RUGCHECK_TOOLS=on: with the upstream unreachable each one can only fail, and
// an unlisted route is honest where a listed one quotes a price it cannot
// serve. The handlers stay exported in SOLANA_INTEL_TOOLS, so the token brief
// keeps probing them (each probe is non-fatal there) and the unit tests run.
export function solanaIntelToolsEnabled(env = process.env) {
  return rugcheckEnabled(env) ? SOLANA_INTEL_TOOLS : SOLANA_INTEL_TOOLS.filter((t) => !RUGCHECK_SLUGS.has(t.slug));
}
