// One token's transfers between two addresses (or from one address to
// anyone), read by ADDRESS over any block range, on a lane that offers it.
//
// eth_getLogs on the keyed lane covers at most 10,000 blocks a call
// (src/evm-log-ranges.js), so a read of one wallet's whole history with a
// token is thousands of calls. The keyed lane also indexes transfers by
// address (`alchemy_getAssetTransfers`): the same transfers, filtered by
// sender and recipient, 1,000 to a page, with no block-range bound. This
// module is that read behind one function, so a caller states what it wants
// (token, from, to, blocks) and never the provider's parameter names.
//
// WHAT COUNTS AS READ. A read is `complete` only when every page up to the
// one with no `pageKey` was answered and every transfer on every page is one
// the filter asked for (this token, this sender, this recipient, inside the
// blocks) with a block, a log index and a raw value that parse. Anything else
// (a page cap, a call budget, an error, a transfer outside the filter, a
// field that does not parse) answers `complete: false` with the reason, and
// the transfers of an incomplete read are not returned: no caller can count
// part of a history as the whole of it.
//
// A lane that does not offer the method answers `unsupported: true` (the
// caller reads by block ranges there, under its own bound).
//
// The index trails the chain's head by a moment. A caller whose range ends at
// the head reads the last blocks by eth_getLogs and asks this read for the
// blocks before them (ADDRESS_TRANSFERS_TAIL_BLOCKS in the caller).
//
// Pure of lanes and keys: `rpc(method, params)` is the caller's.

export const ADDRESS_TRANSFERS_METHOD = "alchemy_getAssetTransfers";
/** Transfers on one page (the method's maximum). */
export const ADDRESS_TRANSFERS_PAGE = 1000;

const ADDR = /^0x[0-9a-f]{40}$/;
const lower = (a) => String(a || "").toLowerCase();
const hex = (n) => "0x" + n.toString(16);
const UNSUPPORTED = /-32601|method not found|method .{0,80}(?:not (?:supported|available|found|whitelisted|allowed)|does not exist|is unavailable)|unsupported method|unknown method|not (?:supported|available) on this (?:network|chain)|invalid method/i;

/** Did the lane answer that it does not offer the method? */
export const addressTransfersUnsupported = (msg) => UNSUPPORTED.test(String(msg || ""));

function parseTransfer(t, { token, from, to, fromBlock, toBlock }) {
  if (!t || typeof t !== "object") return null;
  const block = typeof t.blockNum === "string" && /^0x[0-9a-f]+$/i.test(t.blockNum) ? parseInt(t.blockNum, 16) : NaN;
  if (!Number.isSafeInteger(block) || block < fromBlock || block > toBlock) return null;
  const m = /:log:(0x[0-9a-f]+|\d+)$/i.exec(String(t.uniqueId || ""));
  const logIndex = m ? (m[1].toLowerCase().startsWith("0x") ? parseInt(m[1], 16) : parseInt(m[1], 10)) : NaN;
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) return null;
  const f = lower(t.from), r = lower(t.to);
  if (!ADDR.test(f) || !ADDR.test(r) || (from && f !== from) || (to && r !== to)) return null;
  if (lower(t.rawContract?.address) !== token) return null;
  let raw;
  try { raw = BigInt(t.rawContract?.value); } catch { return null; }
  if (raw < 0n) return null;
  return { block, logIndex, from: f, to: r, raw };
}

/**
 * The `token` transfers sent by `from` (to `to` when given) in
 * [fromBlock, toBlock], oldest first.
 *   rpc        (method, params) -> result; throws on a JSON-RPC error
 *   maxPages   the most pages this read takes (required: its hard cap)
 *   take       () -> boolean, called before each page: false stops the read
 *              (the caller's own call budget), true counts one call
 * At least one of `from` / `to` is required.
 *
 * @returns {{ complete: boolean, transfers: Array<{block, logIndex, from, to, raw: bigint}>,
 *   pages: number, stopReason: null|"pages"|"budget"|"unsupported"|"error"|"malformed",
 *   unsupported: boolean, error: string|null }}
 */
export async function readAddressTransfers({ rpc, token, from = null, to = null, fromBlock, toBlock, maxPages, take = () => true }) {
  if (typeof rpc !== "function") throw new TypeError("an address transfers read needs rpc(method, params)");
  if (!Number.isSafeInteger(maxPages) || maxPages < 0) throw new TypeError("an address transfers read needs maxPages: a whole number of pages, its hard cap");
  const q = { token: lower(token), from: from ? lower(from) : null, to: to ? lower(to) : null, fromBlock, toBlock };
  if (!ADDR.test(q.token) || (!q.from && !q.to) || (q.from && !ADDR.test(q.from)) || (q.to && !ADDR.test(q.to))) throw new TypeError("an address transfers read needs a token and a sender or a recipient, each a 0x address");
  const stop = (stopReason, pages, error = null) => ({ complete: false, transfers: [], pages, stopReason, unsupported: stopReason === "unsupported", error });
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < 0) return stop("malformed", 0, "the block range is not a range");
  if (toBlock < fromBlock) return { complete: true, transfers: [], pages: 0, stopReason: null, unsupported: false, error: null };
  const out = [];
  const seen = new Set();
  let pageKey = null, pages = 0;
  for (;;) {
    if (pages >= maxPages) return stop("pages", pages);
    if (!take()) return stop("budget", pages);
    let res;
    try {
      res = await rpc(ADDRESS_TRANSFERS_METHOD, [{
        fromBlock: hex(fromBlock), toBlock: hex(toBlock),
        ...(q.from ? { fromAddress: q.from } : {}), ...(q.to ? { toAddress: q.to } : {}),
        contractAddresses: [q.token], category: ["erc20"], excludeZeroValue: true, withMetadata: false,
        maxCount: hex(ADDRESS_TRANSFERS_PAGE), order: "asc", ...(pageKey ? { pageKey } : {}),
      }]);
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 200);
      pages++;
      return stop(addressTransfersUnsupported(msg) ? "unsupported" : "error", pages, msg);
    }
    pages++;
    if (!res || typeof res !== "object" || !Array.isArray(res.transfers)) return stop("malformed", pages, "the answer holds no transfer list");
    if (res.transfers.length > ADDRESS_TRANSFERS_PAGE) return stop("malformed", pages, "a page holds more than its maximum");
    for (const t of res.transfers) {
      const p = parseTransfer(t, q);
      if (!p) return stop("malformed", pages, "a transfer outside the filter, or one whose block, log index or value does not parse");
      const id = `${p.block}:${p.logIndex}`;
      if (seen.has(id)) continue; // a page boundary may repeat a row
      seen.add(id);
      out.push(p);
    }
    const next = res.pageKey;
    if (next === undefined || next === null || next === "") break;
    if (typeof next !== "string" || next === pageKey) return stop("malformed", pages, "the page key does not advance");
    pageKey = next;
  }
  out.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  return { complete: true, transfers: out, pages, stopReason: null, unsupported: false, error: null };
}
