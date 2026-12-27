// What each of our spending wallets paid to each recipient address, per
// calendar year, read from the chains. Operator-only: the totals are private
// bookkeeping and no public surface reads this module.
//
// A wallet is { chain, family, address }: the router's EVM chains, Tempo,
// Solana and Algorand. Addresses come from the environment (an address
// variable, else derived from the wallet's key, which is never kept).
//
// A scan is a series of bounded STEPS. One step spends at most `maxCalls`
// chain reads across the wallets and saves its progress (a cursor and the
// running totals per wallet and year) in one document, so the next step
// picks up where this one stopped and a finished past year is never read
// again. A year still running is read up to the chain's tip each time.
//
// Per family:
//   evm      eth_getLogs for the token's Transfer events FROM the wallet,
//            between the year's first and last blocks (found by timestamp),
//            in block pages that halve on a range refusal and grow back.
//   solana   the wallet's signatures from the tip backwards, one transaction
//            read each; a transaction counts the stablecoin its token
//            balances show leaving the wallet for another owner.
//   algorand the indexer's asset transfers of the wallet inside the year,
//            counted where the wallet is the sender.
// Chain reads are injected (`readers`), so the scan runs against stubs in
// scripts/test-payee-totals.js and through the server's read lanes in
// production (payeeTotalsReaders).
//
// Amounts are atomic units of a six-decimal stablecoin, summed as BigInt and
// stored as strings. Attribution to a seller host comes from the router's
// own purchase record (src/router-purchases.js), which keeps 30 days: an
// address with no host there is listed with none.

import { existsSync } from "node:fs";
// The Tempo chain read only, by name (scripts/test-buyer-callers.js: no module
// outside server.js reaches the paying functions, so the buyer module is never
// imported whole).
import { tempoRpc } from "./tempo-buyer.js";
import { laneLogBlocks } from "./evm-log-ranges.js";

export const PAYEE_TOTALS_DOC = "payee-totals";
export const PAYEE_TOTALS_MAX_CALLS = 200;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ALGORAND_USDC_ASSET_ID = 31566704;
// One log read's block range: it starts at EVM_PAGE_START, doubles after each
// answered read up to EVM_PAGE_MAX and narrows on a refusal, unless the
// reader states its lane's bound (`maxLogBlocks`: the keyed lane's
// GETLOGS_MAX_BLOCKS, src/evm-log-ranges.js, set where the readers are built
// when the chain's RPC is that lane), and then no read is wider than it. A
// year is read over many steps: the cursor (`next`) is kept, each step spends
// at most its budget of calls, and `complete` stays false until the year's
// last block is read.
const EVM_PAGE_START = 50_000, EVM_PAGE_MAX = 2_000_000;
const pageMaxOf = (reader) => (Number.isSafeInteger(reader?.maxLogBlocks) && reader.maxLogBlocks >= 1 ? Math.min(reader.maxLogBlocks, EVM_PAGE_MAX) : EVM_PAGE_MAX);
const RANGE_RE = /too many blocks|exceeds? range|limited to a \d+ range|range too large|block range|ranges over|query returned more than|exceeds max results|retry with the range|archive|10,?000 results/i;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const pad = (a) => `0x${"0".repeat(24)}${String(a).toLowerCase().replace(/^0x/, "")}`;
const hex = (n) => `0x${Number(n).toString(16)}`;
const errText = (e) => String(e?.message || e).replace(/https?:\/\/\S+/g, "[url]").slice(0, 160);

/** [start, end) of a calendar year in epoch seconds, or null. */
export function yearBounds(year) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2020 || y > 2100) return null;
  return [Date.UTC(y, 0, 1) / 1000, Date.UTC(y + 1, 0, 1) / 1000];
}

/** "12.345678" for an atomic six-decimal amount (a string or BigInt). */
export function usdOfAtomic(atomic) {
  const n = BigInt(atomic || 0);
  const whole = n / 1_000_000n, frac = String(n % 1_000_000n).padStart(6, "0");
  return `${whole}.${frac}`;
}

function add(totals, recipient, atomic) {
  const amount = BigInt(atomic);
  if (amount <= 0n || !recipient) return;
  const cur = isObj(totals[recipient]) ? totals[recipient] : { atomic: "0", payments: 0 };
  totals[recipient] = { atomic: String(BigInt(cur.atomic || 0) + amount), payments: (Number(cur.payments) || 0) + 1 };
}

/** A budget of chain reads for one step. */
function budgetOf(maxCalls) {
  let left = Math.max(0, Math.floor(Number(maxCalls) || 0));
  return { take() { if (left <= 0) return false; left--; return true; }, get left() { return left; } };
}
const OUT_OF_BUDGET = Symbol("payee-totals.budget");
const spend = (budget) => { if (!budget.take()) throw OUT_OF_BUDGET; };

// --- EVM (and Tempo, which answers the same calls) ---------------------------

async function blockTime(reader, budget, n) {
  spend(budget);
  const b = await reader.rpc("eth_getBlockByNumber", [hex(n), false]);
  const t = parseInt(b?.timestamp, 16);
  if (!Number.isFinite(t)) throw new Error(`block ${n} has no timestamp`);
  return t;
}
/** The first block whose time is at or after `ts`, in [0, head]; head + 1
 *  when none is. The search's bounds live in `st[key]`, so a step that runs
 *  out of reads resumes the search where it stopped. */
async function firstBlockAtOrAfter(reader, budget, ts, head, st, key) {
  const s = (st[key] = isObj(st[key]) && Number.isInteger(st[key].lo) && Number.isInteger(st[key].hi) ? st[key] : { lo: 0, hi: head + 1 });
  while (s.lo < s.hi) {
    const mid = Math.floor((s.lo + s.hi) / 2);
    if ((await blockTime(reader, budget, mid)) >= ts) s.hi = mid; else s.lo = mid + 1;
  }
  delete st[key];
  return s.lo;
}

async function stepEvm({ wallet, st, reader, budget, start, end, nowSec }) {
  spend(budget);
  const head = parseInt(await reader.rpc("eth_blockNumber", []), 16);
  if (!Number.isFinite(head)) throw new Error("no chain head");
  if (!Number.isInteger(st.from)) { st.from = await firstBlockAtOrAfter(reader, budget, start, head, st, "findFrom"); st.next = st.from; }
  const over = nowSec >= end;
  if (over && !Number.isInteger(st.last)) st.last = (await firstBlockAtOrAfter(reader, budget, end, head, st, "findLast")) - 1;
  const to = over ? st.last : head;
  const pageMax = pageMaxOf(reader);
  st.page = Math.min(pageMax, Math.max(1, Number(st.page) || EVM_PAGE_START));
  while (st.next <= to) {
    const b = Math.min(to, st.next + st.page - 1);
    spend(budget);
    let logs;
    try {
      logs = await reader.logs({ address: wallet.token, topics: [TRANSFER_TOPIC, pad(wallet.address)], fromBlock: hex(st.next), toBlock: hex(b) });
    } catch (e) {
      if (RANGE_RE.test(String(e?.message || e)) && st.page > 1) { st.page = Math.max(1, Math.floor(st.page / 2)); continue; }
      throw e;
    }
    if (!Array.isArray(logs)) throw new Error("the log read answered no list");
    for (const l of logs) {
      const from = `0x${String(l?.topics?.[1] || "").slice(-40)}`.toLowerCase();
      if (String(l?.address || "").toLowerCase() !== wallet.token || l?.topics?.[0] !== TRANSFER_TOPIC || from !== wallet.address.toLowerCase() || l.removed === true) continue;
      const toAddr = `0x${String(l.topics[2] || "").slice(-40)}`.toLowerCase();
      let amount = 0n;
      try { amount = BigInt(l.data && l.data !== "0x" ? l.data : 0); } catch { amount = 0n; }
      if (toAddr !== wallet.address.toLowerCase()) add(st.totals, toAddr, amount);
    }
    st.next = b + 1;
    st.through = b;
    st.page = Math.min(pageMax, st.page * 2);
  }
  st.complete = over && st.next > to;
}

// --- Solana ------------------------------------------------------------------

/** What a parsed transaction shows leaving `wallet` in the stablecoin: [[owner, atomic]]. */
export function solanaOutflows(tx, wallet, mint = SOLANA_USDC_MINT) {
  if (!tx || tx.meta?.err) return [];
  const by = new Map();
  const tally = (rows, sign) => {
    for (const r of Array.isArray(rows) ? rows : []) {
      if (r?.mint !== mint || typeof r.owner !== "string") continue;
      let a = 0n;
      try { a = BigInt(r.uiTokenAmount?.amount ?? 0); } catch { a = 0n; }
      by.set(r.owner, (by.get(r.owner) || 0n) + sign * a);
    }
  };
  tally(tx.meta?.preTokenBalances, -1n);
  tally(tx.meta?.postTokenBalances, 1n);
  let left = -(by.get(wallet) || 0n);
  if (left <= 0n) return [];
  const out = [];
  for (const [owner, delta] of by) {
    if (owner === wallet || delta <= 0n || left <= 0n) continue;
    const a = delta < left ? delta : left;
    out.push([owner, a]);
    left -= a;
  }
  return out;
}

async function stepSolana({ wallet, st, reader, budget, start, end, nowSec }) {
  // One pass walks from the tip back to the top of the last finished pass
  // (`doneTop`), or to the start of the year.
  for (;;) {
    spend(budget);
    const page = await reader.rpc("getSignaturesForAddress", [wallet.address, { limit: 100, ...(st.before ? { before: st.before } : {}), ...(st.doneTop ? { until: st.doneTop } : {}) }]);
    if (!Array.isArray(page)) throw new Error("the signature read answered no list");
    let reachedStart = false;
    for (const s of page) {
      if (typeof s?.signature !== "string") continue;
      const t = Number(s.blockTime);
      if (Number.isFinite(t) && t < start) { reachedStart = true; break; }
      if (!st.passTop) st.passTop = s.signature;
      if (!s.err && Number.isFinite(t) && t < end) {
        spend(budget);
        const tx = await reader.rpc("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "finalized" }]);
        if (!tx) throw new Error("a listed transaction could not be read");
        for (const [owner, a] of solanaOutflows(tx, wallet.address, wallet.token)) add(st.totals, owner, a);
      }
      st.before = s.signature;
    }
    if (reachedStart || page.length === 0) {
      if (st.passTop) st.doneTop = st.passTop;
      st.passTop = null; st.before = null;
      st.complete = nowSec >= end;
      st.through = new Date(nowSec * 1000).toISOString();
      return;
    }
  }
}

// --- Algorand ------------------------------------------------------------------

async function stepAlgorand({ wallet, st, reader, budget, start, end, nowSec }) {
  const iso = (s) => new Date(s * 1000).toISOString();
  for (;;) {
    spend(budget);
    const q = new URLSearchParams({ "asset-id": String(wallet.token), "tx-type": "axfer", "after-time": iso(start - 1), "before-time": iso(end), limit: "500" });
    if (Number.isInteger(st.minRound)) q.set("min-round", String(st.minRound));
    if (st.cursor) q.set("next", st.cursor);
    const j = await reader.getJson(`/v2/accounts/${wallet.address}/transactions?${q}`);
    if (!Array.isArray(j?.transactions)) throw new Error("the indexer read answered no list");
    for (const t of j.transactions) {
      const x = t?.["asset-transfer-transaction"];
      const round = Number(t?.["confirmed-round"]);
      if (Number.isFinite(round)) st.passMax = Math.max(Number(st.passMax) || 0, round);
      if (!x || t.sender !== wallet.address || Number(x["asset-id"]) !== Number(wallet.token) || x.receiver === wallet.address) continue;
      add(st.totals, x.receiver, BigInt(x.amount || 0));
    }
    st.cursor = typeof j["next-token"] === "string" && j.transactions.length ? j["next-token"] : null;
    if (!st.cursor) {
      if (Number(st.passMax) > 0) st.minRound = Number(st.passMax) + 1;
      st.complete = nowSec >= end;
      st.through = iso(nowSec);
      return;
    }
  }
}

const STEPPERS = { evm: stepEvm, solana: stepSolana, algorand: stepAlgorand };

/** The stored state of one wallet in one year (made on first use). */
function stateOf(body, year, wallet) {
  const y = (body.years[year] ||= {});
  const key = `${wallet.chain}:${wallet.address}`;
  const st = (y[key] ||= { chain: wallet.chain, family: wallet.family, address: wallet.address, totals: {}, complete: false });
  if (!isObj(st.totals)) st.totals = {};
  return st;
}

/**
 * One bounded step over every wallet for `year`. `store` is { load, save };
 * `readers` maps a chain name to that chain's reader. Resolves
 * { year, calls, wallets: [{ chain, state }] }, where state is "complete",
 * "caught-up" (a year still running, read to the tip), "more" (budget spent)
 * or "error" (with a redacted reason; its progress so far is kept).
 */
export async function payeeTotalsStep({ year, wallets, readers, store, maxCalls = 60, now = Date.now }) {
  const bounds = yearBounds(year);
  if (!bounds) { const e = new Error("year must be a calendar year"); e.statusCode = 400; throw e; }
  const [start, end] = bounds;
  const nowSec = Math.floor(now() / 1000);
  if (start > nowSec) { const e = new Error("that year has not started"); e.statusCode = 400; throw e; }
  const cap = Math.min(PAYEE_TOTALS_MAX_CALLS, Math.max(1, Math.floor(Number(maxCalls) || 0)));
  const budget = budgetOf(cap);
  const loaded = await store.load();
  const body = { years: isObj(loaded?.years) ? loaded.years : {} };
  const report = [];
  for (const wallet of wallets) {
    const stepper = STEPPERS[wallet.family];
    const reader = readers?.[wallet.chain];
    if (!stepper || !reader) { report.push({ chain: wallet.chain, state: "error", reason: "no reader for this chain" }); continue; }
    const st = stateOf(body, String(year), wallet);
    if (st.complete) { report.push({ chain: wallet.chain, state: "complete" }); continue; }
    if (budget.left <= 0) { report.push({ chain: wallet.chain, state: "more" }); continue; }
    // The step works on a copy: a read that fails half way leaves the stored
    // cursor and totals as they were, so nothing is counted twice.
    const work = structuredClone(st);
    try {
      await stepper({ wallet, st: work, reader, budget, start, end, nowSec });
      Object.assign(st, work, { error: null, at: new Date(now()).toISOString() });
      report.push({ chain: wallet.chain, state: st.complete ? "complete" : "caught-up" });
    } catch (e) {
      if (e === OUT_OF_BUDGET) {
        // The copy's cursor and totals moved together, so they are kept.
        Object.assign(st, work, { error: null, at: new Date(now()).toISOString() });
        report.push({ chain: wallet.chain, state: "more" });
      } else {
        st.error = errText(e);
        report.push({ chain: wallet.chain, state: "error", reason: st.error });
      }
    }
  }
  const saved = await store.save(body);
  if (saved === false) { const e = new Error("the progress could not be stored; run the step again"); e.statusCode = 503; throw e; }
  return { year: Number(year), calls: cap - budget.left, wallets: report };
}

/** recipient address -> the seller hosts the router's purchase record names for it. */
export function hostsByRecipient(purchases) {
  const out = new Map();
  if (!(purchases instanceof Map)) return out;
  for (const [origin, wallets] of purchases) {
    let host = String(origin || "");
    try { host = new URL(/^https?:/i.test(host) ? host : `https://${host}`).host; } catch { /* as recorded */ }
    for (const w of wallets instanceof Map ? wallets.keys() : []) {
      for (const k of new Set([String(w), String(w).toLowerCase()])) {
        if (!out.has(k)) out.set(k, new Set());
        out.get(k).add(host);
      }
    }
  }
  return out;
}

/**
 * The operator's view of one year: per wallet, each recipient with its total
 * and payment count, largest first, and across wallets each recipient's
 * total with a mark at `flagAtUsd` and over.
 */
export function payeeTotalsView(body, year, { purchases = null, flagAtUsd = 2000 } = {}) {
  const y = isObj(body?.years?.[String(year)]) ? body.years[String(year)] : {};
  const hosts = hostsByRecipient(purchases);
  const hostList = (a) => [...(hosts.get(a) || hosts.get(String(a).toLowerCase()) || [])].sort();
  const flag = BigInt(Math.round((Number(flagAtUsd) > 0 ? Number(flagAtUsd) : 2000) * 1e6));
  const across = new Map();
  const wallets = Object.values(y).filter(isObj).map((st) => {
    const recipients = Object.entries(isObj(st.totals) ? st.totals : {}).map(([address, t]) => {
      const atomic = BigInt(t?.atomic || 0);
      const cur = across.get(address) || { atomic: 0n, payments: 0, chains: new Set() };
      cur.atomic += atomic; cur.payments += Number(t?.payments) || 0; cur.chains.add(st.chain);
      across.set(address, cur);
      return { address, usd: usdOfAtomic(atomic), payments: Number(t?.payments) || 0, hosts: hostList(address), _a: atomic };
    }).sort((a, b) => (b._a > a._a ? 1 : b._a < a._a ? -1 : a.address.localeCompare(b.address))).map(({ _a, ...r }) => r);
    const total = Object.values(isObj(st.totals) ? st.totals : {}).reduce((n, t) => n + BigInt(t?.atomic || 0), 0n);
    return { chain: st.chain, wallet: st.address, complete: st.complete === true, through: st.through ?? null, readAt: st.at || null, error: st.error || null, totalUsd: usdOfAtomic(total), recipients };
  }).sort((a, b) => a.chain.localeCompare(b.chain));
  const recipients = [...across].map(([address, c]) => ({ address, usd: usdOfAtomic(c.atomic), payments: c.payments, chains: [...c.chains].sort(), hosts: hostList(address), atOrOverMark: c.atomic >= flag, _a: c.atomic }))
    .sort((a, b) => (b._a > a._a ? 1 : b._a < a._a ? -1 : a.address.localeCompare(b.address))).map(({ _a, ...r }) => r);
  return {
    year: Number(year),
    complete: wallets.length > 0 && wallets.every((w) => w.complete),
    markAtUsd: Number(flag) / 1e6,
    atOrOverMark: recipients.filter((r) => r.atOrOverMark).length,
    wallets, recipients,
  };
}

// --- wallets and readers from the environment ----------------------------------

/**
 * The spending wallets, from the environment: an address variable where one
 * is set, else the address of the wallet's key (the key is read to derive the
 * address and nothing else is kept). A wallet whose address cannot be read is
 * left out and named in `unread`.
 */
export async function spendingWalletsFromEnv(env = process.env) {
  const wallets = [], unread = [];
  const v = (k) => String(env[k] || "").trim();
  const evmOfKey = async (key) => { const { privateKeyToAccount } = await import("viem/accounts"); return privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`).address; };
  const tryAdd = async (chain, family, token, get) => {
    try { const a = await get(); if (a) wallets.push({ chain, family, token, address: family === "evm" ? String(a).toLowerCase() : String(a) }); }
    catch { unread.push(chain); }
  };
  const { EVM_BUYER_CHAINS, enabledEvmBuyerChains } = await import("./evm-buyer-chains.js");
  let evmAddress;
  const evm = async () => (evmAddress ??= v("X402_UPSTREAM_BUYER_ADDRESS") || (v("X402_UPSTREAM_BUYER_KEY") ? await evmOfKey(v("X402_UPSTREAM_BUYER_KEY")) : ""));
  for (const chain of enabledEvmBuyerChains(env)) await tryAdd(chain, "evm", EVM_BUYER_CHAINS[chain].asset, evm);
  const { TEMPO_USDC_E_ADDRESS } = await import("./tempo-currencies.js");
  await tryAdd("tempo", "evm", TEMPO_USDC_E_ADDRESS.toLowerCase(), async () => v("TEMPO_UPSTREAM_BUYER_ADDRESS") || (v("TEMPO_UPSTREAM_BUYER_KEY") ? evmOfKey(v("TEMPO_UPSTREAM_BUYER_KEY")) : ""));
  await tryAdd("solana", "solana", SOLANA_USDC_MINT, async () => {
    if (v("SOLANA_UPSTREAM_BUYER_ADDRESS")) return v("SOLANA_UPSTREAM_BUYER_ADDRESS");
    const raw = v("SOLANA_UPSTREAM_BUYER_KEY");
    if (!raw) return "";
    const kit = await import("@solana/kit");
    const bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : new Uint8Array(kit.getBase58Encoder().encode(raw));
    return (await kit.createKeyPairSignerFromBytes(bytes)).address;
  });
  await tryAdd("algorand", "algorand", ALGORAND_USDC_ASSET_ID, async () => {
    if (v("ALGORAND_UPSTREAM_BUYER_ADDRESS")) return v("ALGORAND_UPSTREAM_BUYER_ADDRESS");
    const m = v("ALGORAND_UPSTREAM_BUYER_MNEMONIC");
    if (!m) return "";
    const algosdk = await import("algosdk").then((x) => x.default ?? x);
    return algosdk.mnemonicToSecretKey(m).addr.toString();
  });
  return { wallets, unread };
}

/** The production readers: each chain through the read lane the server already uses. */
export async function payeeTotalsReaders(wallets, env = process.env) {
  const readers = {};
  const { rpcCall, getJsonAcross, ALGORAND_INDEXER_BASES } = await import("./revenue-live.js");
  for (const w of wallets) {
    if (readers[w.chain]) continue;
    if (w.chain === "tempo") {
      readers.tempo = { rpc: (m, p) => tempoRpc(m, p), logs: (f) => tempoRpc("eth_getLogs", [f]) };
    } else if (w.family === "evm") {
      const { evmBuyerRpc } = await import("./evm-buyer-chains.js");
      const { evmLogsRead } = await import("./evm-logs-rpc.js");
      const url = evmBuyerRpc(w.chain, env);
      if (!url) continue;
      const rpc = (m, p) => rpcCall([url], m, p, 8000);
      const bound = laneLogBlocks(url);
      readers[w.chain] = { rpc, ...(Number.isFinite(bound) ? { maxLogBlocks: bound } : {}), logs: (f) => evmLogsRead(f, { chain: w.chain, caller: "payee-totals", env, fallback: (_urls, m, p) => rpc(m, p) }) };
    } else if (w.family === "solana") {
      const { solanaHistoryRead } = await import("./solana-history-rpc.js");
      readers.solana = { rpc: (m, p) => solanaHistoryRead(m, p, { background: true, caller: "payee-totals" }) };
    } else if (w.family === "algorand") {
      readers.algorand = { getJson: async (path) => { const r = await getJsonAcross(ALGORAND_INDEXER_BASES, path, { timeoutMs: 10_000 }); if (!r?.ok) throw new Error("the indexer did not answer"); return r.json; } };
    }
  }
  return readers;
}

/** Where the progress lives without a state database: PAYEE_TOTALS_FILE or the
 *  data volume, else null (held in this process only, never a shared temp path). */
export function payeeTotalsFile(env = process.env) {
  return String(env.PAYEE_TOTALS_FILE || "").trim() || (existsSync("/data") ? "/data/payee-totals.json" : null);
}
let _memoryDoc = null;

/** The progress document: the state database when configured, the file otherwise. */
export async function payeeTotalsStore(file = payeeTotalsFile()) {
  const { createJsonDocument } = await import("./json-document.js");
  // With no file the one document is kept, so a step's progress is what the next read sees.
  const doc = file ? createJsonDocument({ name: PAYEE_TOTALS_DOC, file, log: () => {} }) : (_memoryDoc ||= createJsonDocument({ name: PAYEE_TOTALS_DOC, file: null, log: () => {} }));
  return {
    load: async () => (doc.backend === "pg" ? await doc.load(null) : doc.loadSync(null)),
    save: async (body) => { const r = await doc.update(() => body, { fallback: null }).catch(() => null); return !!r?.ok; },
  };
}
