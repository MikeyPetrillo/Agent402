// What this computer's wallet holds, read for payment.info and before a
// proof-of-work-eligible call is paid: USDC on Base for the EVM wallet and
// USDC on Solana for the Solana wallet, each over one JSON-RPC read with a
// timeout. A read that fails is "unknown", never zero and never "ready". The
// answers are kept for a short time, so a run of calls reads each network once.
//
// Nothing here signs or sends a payment, and no RPC error's own text (which
// can quote a keyed URL) leaves this module.
import { KNOWN_ASSETS } from "./known-assets.js";

export const BASE_CAIP2 = "eip155:8453";
export const SOLANA_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/** How long one read may take, and how long its answer is kept. */
export const BALANCE_TIMEOUT_MS = 2500;
export const BALANCE_TTL_MS = 30_000;
const USDC_BASE = KNOWN_ASSETS[BASE_CAIP2][0];
const USDC_SOLANA = KNOWN_ASSETS[SOLANA_CAIP2][0];
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function rpc(url, method, params, { fetchImpl, timeoutMs }) {
  const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error("rpc status");
  const body = await res.json();
  if (!body || typeof body !== "object" || body.error || body.result === undefined) throw new Error("rpc answer");
  return body.result;
}

/** USDC on Base held by `address`, in USD, or null when the read fails. */
export async function readBaseUsdc(address, { rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = BALANCE_TIMEOUT_MS } = {}) {
  if (!EVM_ADDRESS.test(String(address)) || !rpcUrl) return null;
  try {
    const data = `0x70a08231${String(address).slice(2).toLowerCase().padStart(64, "0")}`; // balanceOf(address)
    const out = await rpc(rpcUrl, "eth_call", [{ to: USDC_BASE.asset, data }, "latest"], { fetchImpl, timeoutMs });
    if (typeof out !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(out)) return null;
    return Number(BigInt(out)) / 10 ** USDC_BASE.decimals;
  } catch { return null; }
}

/** USDC on Solana held by `address` (every token account of the USDC mint), in
 *  USD, or null when the read fails. A wallet with no USDC account holds 0. */
export async function readSolanaUsdc(address, { rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = BALANCE_TIMEOUT_MS } = {}) {
  if (!SOLANA_ADDRESS.test(String(address)) || !rpcUrl) return null;
  try {
    const out = await rpc(rpcUrl, "getTokenAccountsByOwner", [address, { mint: USDC_SOLANA.asset }, { encoding: "jsonParsed" }], { fetchImpl, timeoutMs });
    if (!Array.isArray(out?.value)) return null;
    let units = 0n;
    for (const row of out.value) {
      const amount = row?.account?.data?.parsed?.info?.tokenAmount?.amount;
      if (typeof amount !== "string" || !/^\d{1,30}$/.test(amount)) return null;
      units += BigInt(amount);
    }
    return Number(units) / 10 ** USDC_SOLANA.decimals;
  } catch { return null; }
}

/**
 * A reader of the wallets set on this server. `wallets()` resolves to
 * { evm, solana } addresses (null for a wallet that is not set or whose key
 * does not parse); `rpc` names the RPC per network, or null for a network
 * that is not read here.
 *
 * read()        -> [{ network, caip2, asset, address, usd, state }] with state
 *                  "read" (usd is a number), "unknown" (the read failed) or
 *                  "not-read" (no RPC is read for it on this server)
 * note(net,usd) -> record what a seller's refusal said the wallet holds
 */
export function createBalanceReader({ wallets, rpc: rpcOf, fetchImpl = globalThis.fetch, timeoutMs = BALANCE_TIMEOUT_MS, ttlMs = BALANCE_TTL_MS, now = () => Date.now() }) {
  const kept = new Map(); // network -> { at, row }
  const inFlight = new Map();
  const one = (network, caip2, address, reader) => {
    const hit = kept.get(network);
    if (hit && hit.row.address === address && now() - hit.at < ttlMs) return Promise.resolve(hit.row);
    if (inFlight.has(network)) return inFlight.get(network);
    const base = { network, caip2, asset: "USDC", address };
    const url = rpcOf(network);
    const p = (async () => {
      if (!url) return { ...base, usd: null, state: "not-read" };
      const usd = await reader(address, { rpcUrl: url, fetchImpl, timeoutMs });
      const row = usd === null ? { ...base, usd: null, state: "unknown" } : { ...base, usd, state: "read" };
      // An unknown answer is not kept: the next call reads again.
      if (row.state === "read") kept.set(network, { at: now(), row });
      return row;
    })().finally(() => inFlight.delete(network));
    inFlight.set(network, p);
    return p;
  };
  return {
    async read() {
      const w = await wallets();
      const rows = [];
      if (w?.evm) rows.push(one("base", BASE_CAIP2, w.evm, readBaseUsdc));
      if (w?.solana) rows.push(one("solana", SOLANA_CAIP2, w.solana, readSolanaUsdc));
      return Promise.all(rows);
    },
    note(network, address, usd) {
      if (!Number.isFinite(usd) || usd < 0 || typeof address !== "string") return;
      kept.set(network, { at: now(), row: { network, caip2: network === "solana" ? SOLANA_CAIP2 : BASE_CAIP2, asset: "USDC", address, usd, state: "read" } });
    },
    forget() { kept.clear(); },
  };
}

/** "$0.00" for nothing, else up to four decimals with trailing zeros cut to two. */
export function usdLabel(usd) {
  if (!Number.isFinite(usd)) return "unknown";
  const s = usd.toFixed(4).replace(/0{1,2}$/, "");
  return `$${s}`;
}

/** One line per wallet network for a person: "USDC on Base: $0.00 (0xabc...)". */
export function balanceLine(row) {
  const where = row.network === "solana" ? "Solana" : "Base";
  if (row.state === "read") return `USDC on ${where}: ${usdLabel(row.usd)}`;
  if (row.state === "unknown") return `USDC on ${where}: balance unknown (the read failed or timed out)`;
  return `USDC on ${where}: not read on this server`;
}

/**
 * Whether the wallets are known to be unable to pay `priceUsd`: true only when
 * every wallet network was read and each holds less than the price. One
 * unknown or unread network, or no wallet row at all, is "not known" (false).
 */
export function knownShort(rows, priceUsd) {
  return Array.isArray(rows) && rows.length > 0 && rows.every((r) => r.state === "read" && r.usd < priceUsd);
}
