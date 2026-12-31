#!/usr/bin/env node
// The receipt log's daily publishing job (.github/workflows/receipt-log-publish.yml
// runs it; the server itself publishes nothing and sends no transaction).
//
// Three commands, each a step of the job, all working in a checkout of the
// data branch (--dir):
//
//   entry       For each of the last few finished UTC days with no entry
//               file yet: read the day's sealed root from the public path
//               (GET <base>/api/receipt-log/<day>), check its shape, and
//               write receipt-log/<year>/<day>.json. A file is written once:
//               one that is already there and says the same is left alone,
//               and one that says anything else stops the job with an error
//               and is never rewritten. While the log is off in production
//               (the list path answers 404) the command does nothing.
//   chain-sign  For the oldest recent day that has an entry and no chain
//               record: plan one transaction from the job's wallet, refuse
//               it unless the whole fee is under the cap, sign it, and write
//               receipt-log/<year>/<day>.chain.json holding the transaction's
//               id and its signed bytes. Nothing is sent here. The job
//               commits and pushes that file BEFORE the next step, so a run
//               that dies after sending can never lead to a second
//               transaction for the day: the record is already public.
//   chain-send  Send the signed bytes of a record that is not in a block
//               yet, and wait for it. Needs no key. A later run sends the
//               same bytes again (the same transaction, which a chain takes
//               once) or, when the wallet's nonce has passed it, reports it
//               gone and leaves the repository entry as that day's
//               publication. Nothing is ever signed twice for one day.
//
// The caps (chain-sign): the full fee, the chain's data fee included, is
// bounded by the transaction's own limits (src/receipt-log-chain.js capPlan);
// at most MAX_SIGNS_PER_UTC_DAY transactions are signed in one UTC day and
// one in one run; when nothing can be signed, the repository entry stands;
// and after a transaction that cost more than the cap nothing more is signed
// until an operator has looked.
//
// The wallet key is read by chain-sign only, from the environment, and is
// never printed.
//
//   node scripts/receipt-log-publish-job.js entry --dir <checkout> [--base <url>] [--days 7]
//   node scripts/receipt-log-publish-job.js chain-sign --dir <checkout>
//   node scripts/receipt-log-publish-job.js chain-send --dir <checkout>
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryEntry } from "../src/receipt-log-publish.js";
import { forPublicText } from "./lib/public-log.js";
import { repoEntryPath, repoChainRecordPath, RECEIPT_LOG_CHAIN } from "../src/receipt-log-switch.js";
import { commitmentText, parseCommitment, isLogDay, utcDayOf } from "../src/receipt-log-tree.js";
import { commitmentData, capPlan, planWithinCap, usdToWei, weiToUsd, CAP_ETH_USD } from "../src/receipt-log-chain.js";

export const CHAIN_RECORD_FORMAT = "agent402-receipt-log-chain/1";
export const MAX_SIGNS_PER_UTC_DAY = 3;
export const DEFAULT_TX_MAX_USD = 0.01;
/** The day's fee cap: the fee limits of every transaction signed in one UTC day add up to no more than this. Three at the default single cap. */
export const DEFAULT_DAY_MAX_USD = MAX_SIGNS_PER_UTC_DAY * DEFAULT_TX_MAX_USD;
export const FEE_ORACLE = "0x420000000000000000000000000000000000000F";
const FEE_ORACLE_ABI = [{ type: "function", name: "getL1Fee", stateMutability: "view", inputs: [{ name: "_data", type: "bytes" }], outputs: [{ type: "uint256" }] }];
const DAY_MS = 86_400_000;
const HEX64 = /^[0-9a-f]{64}$/;
const short = (e) => String(e?.shortMessage || e?.message || e).replace(/0x[0-9a-fA-F]{40,}/g, "0x..").slice(0, 200);
const num = (v, dflt, lo, hi) => { const n = Number(String(v ?? "").trim() || NaN); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };

/** The last `days` finished UTC days at `now`, oldest first. */
export function recentDays(now = Date.now(), days = 7) {
  const out = [];
  for (let i = Math.max(1, Math.min(31, Math.floor(days))); i >= 1; i--) out.push(utcDayOf(now - i * DAY_MS));
  return out;
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
/** A day's entry as the data checkout holds it: { day, root } or null (no file); throws on a file that is no entry for that day. */
export function entryOf(dir, day) {
  const file = join(dir, repoEntryPath(day));
  if (!existsSync(file)) return null;
  const j = readJson(file);
  const c = parseCommitment(j?.commitment);
  if (!c || c.day !== day || j.day !== day || j.root !== c.root) throw new Error(`${repoEntryPath(day)} is not a receipt log entry for ${day}`);
  return { day, root: c.root };
}

// ---------------------------------------------------------------- entry
/**
 * Write the entries that are missing. Answers
 * { off, wrote: [day], kept: [day], waiting: [day], refused: [{ day, why }], behind }.
 * `behind` is production's own status word: a finished day is past its grace
 * and not sealed. The run then fails, which opens the alert; a status that
 * does not read is not taken as behind.
 * `refused` is non-empty only when a file already there says something else,
 * or production answered a day in a shape that is not a sealed day.
 */
export async function runEntry({ dir, base = "https://agent402.tools", days = 7, now = Date.now(), fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const out = { off: false, wrote: [], kept: [], waiting: [], refused: [], behind: false };
  const root = String(base).replace(/\/+$/, "");
  const list = await fetchImpl(`${root}/api/receipt-log`, { headers: { accept: "application/json" } });
  if (list.status === 404) { out.off = true; log("the receipt log is off in production: nothing to publish"); return out; }
  if (!list.ok) throw new Error(`the list path answered ${list.status}`);
  for (const day of recentDays(now, days)) {
    const r = await fetchImpl(`${root}/api/receipt-log/${day}`, { headers: { accept: "application/json" } });
    if (r.status === 404) { out.waiting.push(day); continue; }
    if (!r.ok) throw new Error(`the path for ${day} answered ${r.status}`);
    const j = await r.json().catch(() => null);
    const c = parseCommitment(j?.commitment);
    if (!j || j.day !== day || !HEX64.test(String(j.root)) || !c || c.day !== day || c.root !== j.root || j.commitment !== commitmentText(day, j.root)) { out.refused.push({ day, why: "production answered a shape that is not a sealed day" }); continue; }
    const entry = repositoryEntry({ day, root: j.root });
    if (typeof j.entry === "string" && j.entry !== entry.text) { out.refused.push({ day, why: "production's own entry text differs from the one this job makes" }); continue; }
    const file = join(dir, entry.path);
    if (existsSync(file)) {
      if (readFileSync(file, "utf8") === entry.text) { out.kept.push(day); continue; }
      out.refused.push({ day, why: "an entry for this day is already in the repository with another root; it is not changed" });
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entry.text, { flag: "wx" });
    out.wrote.push(day);
    log(`${day}: entry written (${entry.path})`);
  }
  for (const r of out.refused) log(`REFUSED ${r.day}: ${r.why}`);
  try {
    const st = await fetchImpl(`${root}/api/gateway-status`, { headers: { accept: "application/json" } });
    const word = st.ok ? (await st.json())?.receiptLog?.status : null;
    if (word === "behind") { out.behind = true; log("BEHIND: production says a finished day of its receipt log is not sealed yet"); }
  } catch { /* an unreadable status is not a finding of this job */ }
  return out;
}

// ---------------------------------------------------------------- the chain
/** A node client for the job: viem's public client, or the fake one a test passes. */
export async function nodeClient(env = process.env) {
  const [{ createPublicClient, http }, { base }] = await Promise.all([import("viem"), import("viem/chains")]);
  return createPublicClient({ chain: base, transport: http(String(env.RECEIPT_LOG_RPC_URL || "").trim() || "https://mainnet.base.org", { timeout: 15_000 }) });
}
const recordOf = (dir, day) => readJson(join(dir, repoChainRecordPath(day)));
export const chainRecordPathOf = (day) => repoChainRecordPath(day);
/** Where a person commits the acknowledgement that clears an over-cap stop for `day`: { "day", "transaction" }. */
export const chainAckPath = (day) => repoChainRecordPath(day).replace(/\.chain\.json$/, ".chain.ack.json");
/** Every chain record the data checkout holds, whatever its age: [{ day, rec }]. */
function allRecords(dir) {
  const out = [], top = join(dir, "receipt-log");
  if (!existsSync(top)) return out;
  for (const year of readdirSync(top)) {
    if (!/^\d{4}$/.test(year)) continue;
    for (const f of readdirSync(join(top, year))) {
      const m = /^(\d{4}-\d{2}-\d{2})\.chain\.json$/.exec(f);
      if (!m || !m[1].startsWith(year)) continue;
      const rec = readJson(join(top, year, f));
      if (validRecord(rec, m[1])) out.push({ day: m[1], rec });
    }
  }
  return out;
}
/** The day cap in USD: the fee limits of all transactions signed in one UTC day add up to no more than this. */
export function dayCapUsd(env = process.env) { return num(env.RECEIPT_LOG_DAY_MAX_USD, DEFAULT_DAY_MAX_USD, 0.0001, 3); }
/** Has a person cleared the stop for this record? The repository variable names its transaction, or a committed file names its day and transaction. */
function stopCleared(dir, rec, env) {
  const tx = String(rec.transaction).toLowerCase();
  if (String(env.RECEIPT_LOG_CHAIN_ACK || "").trim().toLowerCase() === tx) return true;
  const ack = readJson(join(dir, chainAckPath(rec.day)));
  return !!ack && ack.day === rec.day && String(ack.transaction || "").toLowerCase() === tx;
}
const validRecord = (rec, day) => !!rec && rec.format === CHAIN_RECORD_FORMAT && rec.day === day && /^0x[0-9a-fA-F]{64}$/.test(String(rec.transaction)) && /^0x[0-9a-fA-F]{40}$/.test(String(rec.from)) && /^0x[0-9a-fA-F]+$/.test(String(rec.raw)) && Number.isSafeInteger(rec.nonce);
/** The full fee a mined transaction paid, in wei: execution plus the chain's data fee. */
export function feePaidWei(rc) { return BigInt(rc.gasUsed ?? 0n) * BigInt(rc.effectiveGasPrice ?? 0n) + BigInt(rc.l1Fee ?? 0n); }
async function receiptOf(client, hash) {
  try { return (await client.getTransactionReceipt({ hash })) || null; }
  catch (e) { if (/not found|could not be found/i.test(short(e))) return null; throw e; }
}

/**
 * Plan, cap and sign one day's transaction and write its record. Sends
 * nothing. Answers { state, day?, note?, record? } where state is
 * "signed" | "nothing" (no day needs one) | "refused" | "low_balance".
 */
export async function runChainSign({ dir, key, client, env = process.env, now = Date.now(), days = 7, log = console.log } = {}) {
  const dayCap = dayCapUsd(env);
  // One transaction's cap is never more than the day's.
  const capUsd = Math.min(num(env.RECEIPT_LOG_TX_MAX_USD, DEFAULT_TX_MAX_USD, 0.0001, 1), dayCap);
  const ethUsd = num(env.RECEIPT_LOG_ETH_USD, CAP_ETH_USD, 100, 1_000_000);
  const capWei = usdToWei(capUsd, ethUsd);
  const recent = recentDays(now, days);
  // One transaction for a day at most, a bounded number signed in one UTC day, and their fee limits under the day cap.
  // Read from every record there is, not from the recent days only: the last one signed decides whether signing is stopped.
  let signedToday = 0, limitsTodayUsd = 0, lastRecord = null;
  for (const { rec } of allRecords(dir)) {
    if (!lastRecord || Number(rec.signedAt) > Number(lastRecord.signedAt)) lastRecord = rec;
    if (utcDayOf(Number(rec.signedAt) || 0) === utcDayOf(now)) { signedToday++; limitsTodayUsd += Number(rec.maxFeeUsd) || capUsd; }
  }
  const day = recent.find((d) => { try { return entryOf(dir, d) && !existsSync(join(dir, repoChainRecordPath(d))); } catch { return false; } });
  if (!day) return { state: "nothing" };
  // The reason goes back to the caller and never to the log: a run's log is public (see PUBLIC OUTPUT below).
  const refuse = (note) => { log(NOT_SIGNED_LINE); return { state: "refused", day, note }; };
  if (signedToday >= MAX_SIGNS_PER_UTC_DAY) return refuse(`the most transactions for one UTC day (${MAX_SIGNS_PER_UTC_DAY}) are already signed`);
  const [{ serializeTransaction, keccak256 }, { privateKeyToAccount }] = await Promise.all([import("viem"), import("viem/accounts")]);
  const pk = String(key || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(pk)) return refuse("no wallet key was given");
  const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  // An earlier day's transaction that is signed and neither in a block nor passed by the nonce must go first:
  // a second one signed now would take the same nonce.
  for (const d of recent) {
    const rec = recordOf(dir, d);
    if (!rec || !validRecord(rec, d)) continue;
    if (!(await receiptOf(client, rec.transaction)) && (await client.getTransactionCount({ address: rec.from, blockTag: "latest" })) <= rec.nonce) return refuse(`the transaction recorded for ${d} is not in a block yet; it is sent first`);
  }
  // A transaction that cost more than its cap stops all signing until a person clears it. The stop has no end date:
  // nothing is signed while it holds, so that record stays the last one signed however old it gets, and it is
  // read from the whole data branch, not from the recent days. Its cap is the one written in its record when it
  // was signed, so raising the cap later does not clear it.
  if (lastRecord) {
    const rc = await receiptOf(client, lastRecord.transaction);
    const itsCapWei = usdToWei(Number(lastRecord.capUsd) > 0 ? Number(lastRecord.capUsd) : capUsd, ethUsd);
    if (rc && feePaidWei(rc) > itsCapWei && !stopCleared(dir, lastRecord, env)) {
      const stop = { day: lastRecord.day, transaction: lastRecord.transaction, ackPath: chainAckPath(lastRecord.day) };
      log(PAUSED_LINE);
      return { state: "stopped", day, note: `the transaction for ${stop.day} cost more than the cap`, stop };
    }
  }
  const floorWei = env.RECEIPT_LOG_BALANCE_FLOOR_WEI ? BigInt(String(env.RECEIPT_LOG_BALANCE_FLOOR_WEI).trim()) : capWei * 10n;
  const balance = await client.getBalance({ address: account.address });
  if (balance < floorWei) { log(NOT_SIGNED_LINE); return { state: "low_balance", day, address: account.address }; }
  const { root } = entryOf(dir, day);
  const data = commitmentData(commitmentText(day, root));
  let raw;
  try {
    const tx = { type: "eip1559", chainId: RECEIPT_LOG_CHAIN.chainId, to: account.address, value: 0n, data };
    const [nonce, latest, estimate, block, tip] = await Promise.all([
      client.getTransactionCount({ address: account.address, blockTag: "pending" }),
      client.getTransactionCount({ address: account.address, blockTag: "latest" }),
      client.estimateGas({ account: account.address, to: account.address, value: 0n, data }),
      client.getBlock(),
      client.estimateMaxPriorityFeePerGas(),
    ]);
    // Another transaction of this wallet is still waiting: signing now would race it for a nonce.
    if (nonce !== latest) return refuse("the wallet has a transaction waiting; a later run tries again");
    const gas = (BigInt(estimate) * 12n) / 10n;
    // The data fee the chain quotes for these bytes, read from the chain's own fee contract.
    const dataFeeWei = await client.readContract({ address: FEE_ORACLE, abi: FEE_ORACLE_ABI, functionName: "getL1Fee", args: [serializeTransaction({ ...tx, nonce, gas, maxFeePerGas: block.baseFeePerGas * 2n + tip, maxPriorityFeePerGas: tip })] }).catch(() => null);
    raw = { nonce, gas, baseFeeWei: block.baseFeePerGas, tipWei: tip, dataFeeWei };
    const capped = capPlan(raw, capUsd, { ethUsd });
    if (!capped.ok) return refuse(`${capped.note} (cap $${capUsd})`);
    const plan = capped.plan;
    if (limitsTodayUsd + plan.worstUsd > dayCap + 1e-9) return refuse(`with it the fee limits signed today would pass the day's fee cap ($${dayCap})`);
    if (!planWithinCap(plan)) return refuse("the plan is over the cap");
    const signed = await account.signTransaction({ ...tx, nonce: plan.nonce, gas: plan.gas, maxFeePerGas: plan.maxFeePerGas, maxPriorityFeePerGas: plan.maxPriorityFeePerGas });
    const record = {
      format: CHAIN_RECORD_FORMAT, day, root, commitment: commitmentText(day, root),
      chain: RECEIPT_LOG_CHAIN.name, network: RECEIPT_LOG_CHAIN.network, chainId: RECEIPT_LOG_CHAIN.chainId,
      from: account.address, transaction: keccak256(signed), nonce: plan.nonce, raw: signed,
      maxFeeUsd: Number(plan.worstUsd.toFixed(6)), capUsd, signedAt: now,
    };
    const file = join(dir, repoChainRecordPath(day));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    log(`${day}: one transaction signed and recorded; nothing sent yet.`);
    return { state: "signed", day, record };
  } catch (e) { return refuse(short(e)); }
}

/**
 * Send the signed bytes of each recent record that is not in a block. Needs
 * no key. Answers [{ day, state, note?, block?, feeUsd?, overCap? }] with state
 * "published" | "pending" | "gone".
 */
export async function runChainSend({ dir, client, env = process.env, now = Date.now(), days = 7, waitMs = 60_000, pollMs = 3_000, log = console.log } = {}) {
  const capUsd = num(env.RECEIPT_LOG_TX_MAX_USD, DEFAULT_TX_MAX_USD, 0.0001, 1);
  const ethUsd = num(env.RECEIPT_LOG_ETH_USD, CAP_ETH_USD, 100, 1_000_000);
  const out = [];
  for (const day of recentDays(now, days)) {
    const rec = recordOf(dir, day);
    if (!rec) continue;
    if (!validRecord(rec, day)) { out.push({ day, state: "gone", note: "the record is unreadable" }); continue; }
    let rc = await receiptOf(client, rec.transaction);
    let sentNow = false;
    if (!rc) {
      if ((await client.getTransactionCount({ address: rec.from, blockTag: "latest" })) > rec.nonce) {
        rc = await receiptOf(client, rec.transaction);
        if (!rc) { out.push({ day, state: "gone", note: "superseded" }); continue; }
      } else {
        try { await client.request({ method: "eth_sendRawTransaction", params: [rec.raw] }); sentNow = true; } catch { /* the node did not take it; the wait below and the next run decide */ }
        const until = Date.now() + waitMs;
        while (!rc && Date.now() < until) { await new Promise((r) => setTimeout(r, pollMs)); rc = await receiptOf(client, rec.transaction); }
      }
    }
    if (!rc) { out.push({ day, state: "pending", note: "sent, not in a block yet" }); continue; }
    if (rc.status !== "success") { out.push({ day, state: "gone", note: "reverted" }); continue; }
    const feeUsd = weiToUsd(feePaidWei(rc), ethUsd);
    const overCap = feePaidWei(rc) > usdToWei(capUsd, ethUsd);
    void sentNow;
    out.push({ day, state: "published", block: String(rc.blockNumber), feeUsd, overCap });
  }
  for (const x of out) log(sendSummary(x));
  return out;
}

// ---------------------------------------------------------------- PUBLIC OUTPUT
// The repository is public, so a run's log, its summary and the values its
// steps hand on are public too. Nothing printed here names the wallet, a
// transaction, a balance, a fee or a cap, or says why nothing was signed: the
// reason is in the value the functions return (and, for a person running the
// script by hand, behind --detail, which the workflow never passes). A test
// reads every line of every outcome (scripts/test-receipt-log-hardening.js).
const PAUSED_LINE = "Signing is paused. See the operator notes.";
const NOT_SIGNED_LINE = "Nothing was signed on this run. See the operator notes.";
/** The signing step's one line for the log and the run summary. */
export function signSummary(r) {
  if (r.state === "stopped") return PAUSED_LINE;
  if (r.state === "signed") return `${r.day}: one transaction signed and recorded; nothing sent yet.`;
  if (r.state === "nothing") return "No day needs a transaction.";
  return NOT_SIGNED_LINE;
}
/** What the signing step hands to the next jobs: signed (with the day), none, or review (a person should look). */
export function signOutputs(r) {
  return { state: r.state === "signed" ? "signed" : r.state === "nothing" ? "none" : "review", day: r.state === "signed" ? r.day : "" };
}
/** The sending step's line for one day. */
export function sendSummary(x) {
  if (x.state === "published") return `${x.day}: on the chain.`;
  if (x.state === "pending") return `${x.day}: sent, not in a block yet.`;
  return `${x.day}: not on the chain; the repository entry is this day's publication.`;
}
/** What the sending step hands on: counts, and review when a person should look. */
export function sendOutputs(r) {
  return { published: r.filter((x) => x.state === "published").length, pending: r.filter((x) => x.state === "pending").length, gone: r.filter((x) => x.state === "gone").length, review: r.some((x) => x.overCap === true) };
}
function summarize(text) { const f = process.env.GITHUB_STEP_SUMMARY; if (f) appendFileSync(f, forPublicText(`${text}\n\n`)); }

// ---------------------------------------------------------------- CLI
function argOf(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }
function output(pairs) {
  const file = process.env.GITHUB_OUTPUT;
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${v}`).join("\n");
  if (file) appendFileSync(file, `${lines}\n`); else console.log(lines);
}
async function main(argv) {
  const [cmd, ...rest] = argv;
  const dir = argOf(rest, "--dir");
  if (!dir || !existsSync(dir) || !["entry", "chain-sign", "chain-send"].includes(cmd)) { console.error("usage: receipt-log-publish-job.js <entry|chain-sign|chain-send> --dir <data checkout> [--base <url>] [--days <n>]"); return 2; }
  const days = Number(argOf(rest, "--days") || 7);
  // For a person running the script by hand, never the workflow: the reasons and figures the public lines leave out.
  const detail = rest.includes("--detail");
  if (cmd === "entry") {
    const r = await runEntry({ dir, base: argOf(rest, "--base") || "https://agent402.tools", days });
    output({ off: r.off, wrote: r.wrote.length, refused: r.refused.length, behind: r.behind });
    return r.refused.length || r.behind ? 1 : 0;
  }
  const client = await nodeClient();
  if (cmd === "chain-sign") {
    const r = await runChainSign({ dir, key: process.env.BURNER_KEY, client, days });
    output(signOutputs(r));
    summarize(signSummary(r));
    if (detail) console.log(JSON.stringify(r, (k, v) => (k === "raw" ? undefined : typeof v === "bigint" ? String(v) : v), 2));
    return 0;
  }
  const r = await runChainSend({ dir, client, days });
  output(sendOutputs(r));
  for (const x of r) summarize(sendSummary(x));
  if (detail) console.log(JSON.stringify(r, (k, v) => (typeof v === "bigint" ? String(v) : v), 2));
  return 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  // A chain step that throws prints no text of the node's answer (it can carry an address or a fee) unless a person asked for the detail.
  main(argv).then((code) => process.exit(code), (e) => { console.error(argv[0] === "entry" || argv.includes("--detail") ? `receipt-log-publish-job: ${short(e)}` : "receipt-log-publish-job: the step failed. See the operator notes."); process.exit(1); });
}
export { isLogDay };
