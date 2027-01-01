// The local record of what pay.fetch (./pay-any.js) paid outside sellers:
// receipts.jsonl (mode 0600) in the package's config folder, one JSON line
// per paid attempt. It stays on this computer: nothing in it is sent anywhere,
// and a seller that did not deliver is recorded here only (never reported).
//
// Each line: time, host, path (a query string is kept only as its sha256),
// payTo, network, amount (base units and USD), transaction, the answer's
// status and sha256, and the verdict: paid, paid-no-answer (the payment
// settled and no usable answer came back) or unconfirmed (a payment was sent
// and its settlement could not be confirmed). An MPP session also writes a
// line when its channel opens (the deposit, the channel id) and when it
// closes (the total of every voucher signed): channel-close-pending until the
// chain reads the channel closed, then channel-closed (channel-close-unconfirmed
// is an older package's word for a close not confirmed).
//
// The file is appended to and read through its descriptor only when it is a
// plain file this user owns (./staged-write.js appendOwnFile, readOwnFile): a
// link, a FIFO or a folder planted at its name is refused, never written
// through.
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ensureConfigDir } from "./config-dir.js";
import { unknownOptionText } from "./settings.js";
import { appendOwnFile, readOwnFile } from "./staged-write.js";
import { shownNetwork, shownPayee, shownTransaction, REPORTED_BY_SELLER } from "./seller-words.js";

export const RECEIPTS_FILE = "receipts.jsonl";
export const VERDICTS = Object.freeze(["paid", "paid-no-answer", "unconfirmed", "channel-opened", "channel-closed", "channel-close-pending", "channel-close-unconfirmed"]);
const sha256 = (v) => createHash("sha256").update(v).digest("hex");

/** The path with any query string kept only as its digest. */
export function loggedPath(url) {
  const u = new URL(url);
  return u.search ? `${u.pathname}?sha256:${sha256(u.search.slice(1)).slice(0, 16)}` : u.pathname;
}

/** One line's fields, each a value of its own kind and nothing a seller could
 *  word: written this way, and read back this way (an older package kept any
 *  text a seller gave as its transaction). */
function receiptLine(r) {
  const network = r.network === "stripe" ? "stripe" : r.network ? shownNetwork(r.network) : "";
  const time = new Date(r.time);
  const transaction = shownTransaction(network, r.transaction);
  // A Solana id is the seller's word unless it was checked against the transaction signed here.
  const solana = transaction && network.startsWith("solana") ? (r.transactionChecked === true ? { transactionChecked: true } : { transactionNote: REPORTED_BY_SELLER }) : {};
  return {
    time: Number.isFinite(time.getTime()) ? time.toISOString() : null,
    host: String(r.host || ""),
    path: String(r.path || ""),
    payTo: r.payTo ? shownPayee(network, r.payTo) : "",
    network,
    amount: /^\d{1,78}$/.test(String(r.amount ?? "")) ? String(r.amount) : "",
    usd: Number(r.usd) || 0,
    transaction, ...solana,
    status: Number.isInteger(r.status) ? r.status : null,
    bodySha256: /^[0-9a-f]{64}$/.test(String(r.bodySha256 || "")) ? r.bodySha256 : null,
    verdict: VERDICTS.includes(r.verdict) ? r.verdict : "unconfirmed",
  };
}

/** Append one receipt line; returns the line's object. A line that cannot be
 *  written (the file is refused or the folder cannot be written) is named on
 *  `warn` and the line is still returned: the payment it records has been
 *  made, so the call's answer still comes back. */
export function appendReceipt(dir, r, { warn = (m) => console.error(`[agent402-mcp] ${m}`) } = {}) {
  const file = join(dir, RECEIPTS_FILE);
  const line = receiptLine({ ...r, time: new Date(r.time ?? Date.now()).toISOString() });
  try {
    ensureConfigDir(dir);
    appendOwnFile(file, JSON.stringify(line) + "\n", { mode: 0o600 });
  } catch (e) { warn(`the receipt for ${line.host} (${line.verdict}) could not be written to ${file}: ${String(e?.message || e).slice(0, 200)}`); }
  return line;
}

/** The newest `limit` receipts, newest first (an unreadable line is skipped). */
export function readReceipts(dir, { limit = 50 } = {}) {
  let text = "";
  try { text = readOwnFile(join(dir, RECEIPTS_FILE)); } catch (e) { if (e?.code === "ENOENT") return []; throw e; }
  const out = [];
  for (const l of text.split("\n")) { if (!l.trim()) continue; try { const r = JSON.parse(l); if (r && typeof r === "object") out.push(receiptLine(r)); } catch { /* skipped */ } }
  const n = Math.max(1, Math.min(500, Number(limit) || 50));
  return out.slice(-n).reverse();
}

export const RECEIPTS_USAGE = `Usage: npx agent402-mcp receipts [--limit N]

Prints the local log of payments pay.fetch made to outside sellers, newest
first, one JSON object per line. The log is kept on this computer only.

Options:
  --limit N      how many receipts (default 50, at most 500)
  --help, -h     print this and read nothing`;

/** The arguments of `receipts`: { limit } or { error }. */
export function receiptsArgs(argv) {
  let limit = 50;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a !== "--limit" && !a.startsWith("--limit=")) return { error: unknownOptionText([a]) };
    const v = a === "--limit" ? argv[++i] : a.slice("--limit=".length);
    if (!/^\d{1,9}$/.test(String(v ?? "")) || Number(v) < 1) return { error: "--limit needs a whole number from 1 to 500" };
    limit = Number(v);
  }
  return { limit };
}

/** `npx agent402-mcp receipts [--limit N]`: print the newest receipts as JSON
 *  lines. An argument it does not know is named with the usage, exit 1. */
export function runReceipts({ dir, argv = [], out = process.stdout } = {}) {
  const { limit, error } = receiptsArgs(argv);
  if (error) { out.write(`${error}\n${RECEIPTS_USAGE}\n`); return 1; }
  const rows = readReceipts(dir, { limit });
  if (!rows.length) { out.write(`No outside-seller payments are recorded in ${join(dir, RECEIPTS_FILE)}.\n`); return 0; }
  for (const r of rows) out.write(JSON.stringify(r) + "\n");
  return 0;
}
