// What this computer's wallet holds, read for payment.info and before a
// proof-of-work-eligible call is paid: USDC on Base for the EVM wallet and
// USDC on Solana for the Solana wallet, each over one JSON-RPC read with a
// timeout. A read that fails is "unknown", never zero and never "ready". The
// answers are kept for a short time, so a run of calls reads each network once.
//
// Nothing here signs or sends a payment, and no RPC error's own text (which
// can quote a keyed URL) leaves this module.
import { KNOWN_ASSETS, NETWORK_NAMES, knownAsset, acceptUsd, acceptAmount, acceptValidityTooLong } from "./known-assets.js";
import { acceptSignable, exactBeforeUpto } from "./x402-schemes.js";
import { shownNetwork } from "./seller-words.js";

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

/** Base units of the token `asset` held by `address` on the EVM network the RPC
 *  serves, or null when the read fails. */
async function evmUnits(address, asset, { rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = BALANCE_TIMEOUT_MS } = {}) {
  if (!EVM_ADDRESS.test(String(address)) || !EVM_ADDRESS.test(String(asset)) || !rpcUrl) return null;
  try {
    const data = `0x70a08231${String(address).slice(2).toLowerCase().padStart(64, "0")}`; // balanceOf(address)
    const out = await rpc(rpcUrl, "eth_call", [{ to: asset, data }, "latest"], { fetchImpl, timeoutMs });
    return typeof out === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(out) ? BigInt(out) : null;
  } catch { return null; }
}

const SOLANA_TOKEN_PROGRAMS = Object.freeze(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
/** The one account a Solana payment moves `mint` from: the associated token
 *  account of `owner` (@x402/svm signs for no other). */
export async function associatedTokenAccount(owner, mint, tokenProgram = SOLANA_TOKEN_PROGRAMS[0]) {
  const { getAddressEncoder, getProgramDerivedAddress } = await import("@solana/kit");
  const enc = getAddressEncoder();
  const [account] = await getProgramDerivedAddress({ programAddress: ASSOCIATED_TOKEN_PROGRAM, seeds: [owner, tokenProgram, mint].map((a) => enc.encode(a)) });
  return account;
}

/** Base units of the token `mint` a payment from `address` on Solana could
 *  use, or null when the read fails: the balance of its associated token
 *  account. Coins in any other account of the wallet are not counted, since a
 *  payment never takes them. A wallet without that account holds 0. */
async function solanaUnits(address, mint, { rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = BALANCE_TIMEOUT_MS } = {}) {
  if (!SOLANA_ADDRESS.test(String(address)) || !SOLANA_ADDRESS.test(String(mint)) || !rpcUrl) return null;
  try {
    const out = await rpc(rpcUrl, "getTokenAccountsByOwner", [address, { mint }, { encoding: "jsonParsed" }], { fetchImpl, timeoutMs });
    if (!Array.isArray(out?.value)) return null;
    if (!out.value.length) return 0n;
    if (!out.value.every((row) => SOLANA_ADDRESS.test(String(row?.pubkey)))) return null;
    // Every account of a mint belongs to the mint's own token program.
    const program = out.value[0]?.account?.owner;
    const payer = await associatedTokenAccount(address, mint, SOLANA_TOKEN_PROGRAMS.includes(program) ? program : SOLANA_TOKEN_PROGRAMS[0]);
    const row = out.value.find((r) => r.pubkey === payer);
    if (!row) return 0n;
    const amount = row.account?.data?.parsed?.info?.tokenAmount?.amount;
    return typeof amount === "string" && /^\d{1,30}$/.test(amount) ? BigInt(amount) : null;
  } catch { return null; }
}

/** USDC on Base held by `address`, in USD, or null when the read fails. */
export async function readBaseUsdc(address, o = {}) {
  const units = await evmUnits(address, USDC_BASE.asset, o);
  return units === null ? null : Number(units) / 10 ** USDC_BASE.decimals;
}

/** USDC on Solana held by `address`, in USD, or null when the read fails. */
export async function readSolanaUsdc(address, o = {}) {
  const units = await solanaUnits(address, USDC_SOLANA.asset, o);
  return units === null ? null : Number(units) / 10 ** USDC_SOLANA.decimals;
}

// ---- which of a 402's options the wallet can cover -------------------------

const coinOf = (o) => `${o.caip} ${o.caip.startsWith("eip155:") ? String(o.asset).toLowerCase() : o.asset}`;
/** Whether the options are in more than one coin (a network and an asset). */
export const severalCoins = (options) => new Set(options.map(coinOf)).size > 1;

/**
 * A reader of what the wallets hold in the coins of a 402's options:
 * (options: [{ caip, asset }]) -> [bigint | null], one per option, in base
 * units. null is "unknown": the read failed or timed out, no RPC is named for
 * the network (`rpc(caip)` is null), or the asset is not a known one. Each
 * coin is read once, all at the same time, and nothing is kept: a balance
 * decides one payment, so it is read for that payment. The whole read ends at
 * `timeoutMs`; a coin not read by then is unknown.
 */
export function createCoinReader({ wallets, rpc: rpcOf, fetchImpl = globalThis.fetch, timeoutMs = BALANCE_TIMEOUT_MS }) {
  return async (options) => {
    const coins = new Map();
    for (const o of options) if (!coins.has(coinOf(o))) coins.set(coinOf(o), { caip: o.caip, asset: o.asset, units: null });
    const all = (async () => {
      const w = await wallets();
      await Promise.all([...coins.values()].map(async (c) => {
        const url = knownAsset(c.caip, c.asset) ? rpcOf(c.caip) : null;
        if (!url) return;
        const o = { rpcUrl: url, fetchImpl, timeoutMs };
        const units = c.caip.startsWith("solana:") ? await solanaUnits(w?.solana, c.asset, o) : c.caip.startsWith("eip155:") ? await evmUnits(w?.evm, c.asset, o) : null;
        if (typeof units === "bigint") c.units = units;
      }));
    })().catch(() => {});
    let timer;
    await Promise.race([all, new Promise((done) => { timer = setTimeout(done, timeoutMs); })]);
    clearTimeout(timer);
    return options.map((o) => coins.get(coinOf(o)).units);
  };
}

/**
 * The option to pay, from `options` cheapest first ([{ caip, asset, amount
 * (base units), usd }]) and the balances read for them (null for an unknown
 * one). An option whose balance is read as short is set aside. Of the rest the
 * cheapest is taken; at one price, an option a balance covers goes before one
 * whose balance is unknown. So a dearer option is never taken while a cheaper
 * one may be payable, and an unread balance is never taken for zero. When a
 * cheaper unknown option is taken over a covered one, `covers` is that covered
 * one: it is named if the payment is refused for funds (coveredText), never
 * paid in its place. When every balance was read and none covers its price,
 * the first option with `short: true`.
 */
export function pickCovered(options, balances) {
  const held = options.map((_, i) => (typeof balances?.[i] === "bigint" ? balances[i] : null));
  const covered = options.findIndex((o, i) => held[i] !== null && held[i] >= BigInt(o.amount));
  const unknown = held.indexOf(null);
  if (covered < 0) return { option: options[Math.max(0, unknown)], covered: false, short: unknown < 0, covers: null };
  if (unknown < 0 || options[covered].usd <= options[unknown].usd) return { option: options[covered], covered: true, short: false, covers: null };
  return { option: options[unknown], covered: false, short: false, covers: options[covered] };
}

/** `options` cheapest first. At one price: the order of `prefs` (the networks
 *  the user named, in order) when there are any, else Base first. */
export function cheapestFirst(options, prefs = []) {
  const place = prefs.length
    ? (o) => { const i = prefs.findIndex((p) => p.toLowerCase() === o.caip.toLowerCase()); return i < 0 ? prefs.length : i; }
    : (o) => (o.caip === BASE_CAIP2 ? 0 : 1);
  return [...options].sort((a, b) => a.usd - b.usd || place(a) - place(b));
}

/** A network's name for a person ("Base", "BNB Chain"), or its id when the table has none. */
export function networkName(caip) {
  const name = Object.keys(NETWORK_NAMES).find((n) => NETWORK_NAMES[n].includes(caip));
  if (!name) return shownNetwork(caip);
  if (name === "bnb") return "BNB Chain";
  if (name === "robinhood") return "Robinhood Chain";
  return name.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

/** What each coin asks, holds and lacks, for a wallet that covers none of them. */
export function shortRows(options, balances) {
  const rows = [];
  const seen = new Set();
  options.forEach((o, i) => {
    if (seen.has(coinOf(o))) return; // the cheapest option in a coin stands for it
    seen.add(coinOf(o));
    const known = knownAsset(o.caip, o.asset);
    const usdOf = (units) => Number(units) / 10 ** known.decimals;
    rows.push({ network: o.caip, asset: known.symbol, priceUsd: o.usd, balanceUsd: usdOf(balances[i]), shortUsd: usdOf(BigInt(o.amount) - balances[i]) });
  });
  return rows;
}
/** An amount with every digit that matters ("$0.00", "$0.0125", "$0.000001"). */
export const exactUsd = (usd) => { const s = usd.toFixed(6).replace(/0{1,4}$/, ""); return usd > 0 && Number(s) === 0 ? "less than $0.000001" : `$${s}`; };
export function shortText(rows) {
  return `The wallet holds too little on every network it can pay this 402 on: ${rows.map((r) => `${r.asset} on ${networkName(r.network)} asks ${exactUsd(r.priceUsd)}, holds ${exactUsd(r.balanceUsd)}, ${exactUsd(r.shortUsd)} short`).join("; ")}. No payment was signed.`;
}

/** The option a balance read showed as covered, for a result's fields. */
export const coveredOption = (o) => ({ network: o.caip, asset: knownAsset(o.caip, o.asset)?.symbol || "a token it names", priceUsd: o.usd });
/** What is said of it when the cheaper option taken is refused for funds. */
export function coveredText(o) {
  const c = coveredOption(o);
  const setting = Object.keys(NETWORK_NAMES).find((n) => NETWORK_NAMES[n].includes(o.caip)) || o.caip;
  return `The same 402 can also be paid in ${c.asset} on ${networkName(o.caip)} for ${exactUsd(o.usd)}, which a balance read showed this wallet covers. That costs more, so it was not paid instead. To pay it, set AGENT402_NETWORKS=${setting} on this MCP server, restart it and call again. Every later wallet payment then uses only that network until you change the setting.`;
}

/**
 * Make an x402 client take the cheapest option of a 402 this wallet signs
 * for, setting aside one it is known to be short for (pickCovered). `read` is
 * a createCoinReader whose `canRead(caip)` says which networks it reads. Fewer
 * than two of them in a 402 leave nothing to choose by a balance, so nothing
 * is read; nor is anything read when every option is above `allowance()`, what
 * may be signed now: the signing guard refuses those. At one price the order
 * is that of `prefs` (the networks the user named), else Base first when a
 * balance decides, else the seller's own. When every option was read and none
 * is covered, `onShort(rows)` runs and nothing is signed; else
 * `onCovers(option)` runs with the dearer option a balance covers, or null.
 */
export function withCoveredNetwork(client, { wallets, read, canRead, prefs = [], allowance = () => Infinity, onShort = null, onCovers = null }) {
  const create = client.createPaymentPayload.bind(client);
  client.createPaymentPayload = async (paymentRequired) => {
    const version = paymentRequired?.x402Version;
    const accepts = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [];
    const signable = exactBeforeUpto(version, accepts.filter((a) => acceptSignable(a, wallets)));
    const priced = signable
      .map((a) => ({ accept: a, caip: String(a.network), asset: a.asset, usd: acceptUsd(a, version), amount: acceptAmount(a, version) }))
      .filter((o) => o.usd > 0 && !acceptValidityTooLong(o.accept));
    if (!priced.length) return create(paymentRequired);
    const only = (o) => create({ ...paymentRequired, accepts: [o.accept] });
    const cap = allowance();
    if (!severalCoins(priced.filter((o) => canRead(o.caip))) || !priced.some((o) => o.usd <= cap)) {
      // No balance to choose by: the cheapest first, and at one price as listed.
      const sorted = [...priced].sort((a, b) => a.usd - b.usd).map((o) => o.accept);
      return create({ ...paymentRequired, accepts: [...sorted, ...accepts.filter((a) => !sorted.includes(a))] });
    }
    const options = cheapestFirst(priced, prefs);
    const balances = await read(options).catch(() => []);
    const picked = pickCovered(options, balances);
    if (picked.short) {
      const rows = shortRows(options, balances);
      onShort?.(rows);
      throw new Error(shortText(rows));
    }
    onCovers?.(picked.covers);
    return only(picked.option);
  };
  return client;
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
 * known(net, address, usd) -> what was read of it earlier, or null: it reads
 *                  again only when that is old and was below `usd`, so a
 *                  wallet funded since is not called short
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
    async known(network, address, usd) {
      const row = kept.get(network)?.row;
      if (!row || row.address !== address) return null;
      if (!(row.usd < usd)) return row.usd;
      return (await one(network, row.caip2, address, network === "solana" ? readSolanaUsdc : readBaseUsdc)).usd;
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
