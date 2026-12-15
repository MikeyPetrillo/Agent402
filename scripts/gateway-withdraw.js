#!/usr/bin/env node
// Withdraw the seller's Circle Gateway balance to a wallet on a chain.
//
// Human-run only. Dry run by default: it prints the balance and the transfer
// it WOULD sign and submit, and stops. `--execute` signs the burn intent with
// GATEWAY_SELLER_KEY (read from the environment of the machine running this
// script, never a server variable), asks Gateway for the transfer attestation
// (POST /v1/transfer, keyless), and submits gatewayMint(attestation,
// signature) on the destination chain, which pays that chain's gas from the
// same key. The key is never printed, logged or written anywhere.
//
//   node scripts/gateway-withdraw.js                       # dry run, all Gateway domains we sell on
//   node scripts/gateway-withdraw.js --from arc --to base  # move the Arc-domain balance to Base
//   node scripts/gateway-withdraw.js --from base --amount 12.5 --recipient 0x... --execute
//   node scripts/gateway-withdraw.js --address 0x...       # read only: balances and the plan, no key
//
// Flags: --from <network> (source domain, a name GATEWAY_WITHDRAW_NETWORK_NAMES lists:
// arc, base, polygon, arbitrum, and the retired optimism, avalanche, sei; default: every
// domain with a balance, one transfer each), --to <network> (destination
// chain, the same names; default: the source chain), --amount <usd> (requires --from: an amount names one source domain,
// never every domain at once; default: the whole available balance of the
// source domain), --recipient <0x address> (default: the seller address
// itself; any other address must be one of our own wallets, src/own-wallets.js,
// unless --allow-external-recipient is given, and the dry run says which),
// --max-fee <usd> (the ceiling the burn intent carries; below),
// --expiry-blocks <n> (the burn intent's validity window, below), --execute.
//
// Read only: --address <0x address> reads that depositor's Gateway balances
// and prints the plan the dry run would, with no key at all: GATEWAY_SELLER_KEY
// is not read (set or not), and --execute is refused, since only the key signs.
//
// Fee: Gateway takes its fee from the source balance on top of the value
// withdrawn, up to the burn intent's maxFee, so a transfer of the whole
// balance would leave nothing to pay it and be refused. The value is
// therefore at most the available balance minus --max-fee: the whole-balance
// default withdraws exactly that, and an --amount above it is refused before
// anything is signed. The --max-fee default is DEFAULT_MAX_FEE_USD, 1% of the
// default withdraw alert (GATEWAY_WITHDRAW_ALERT_USD's default,
// src/gateway-nanopayments.js): a withdrawal made when the alert fires gives
// up at most 1% of it to fees. A fee above the ceiling is Gateway's refusal,
// and nothing is minted; pass a higher --max-fee to accept it.
//
// Expiry: the burn intent's maxBlockHeight is the source chain's current block
// (eth_blockNumber on its RPC, src/evm-rpcs.js) plus a window of
// DEFAULT_EXPIRY_BLOCKS (10,000 blocks: about five and a half hours on Base at
// two seconds a block, less on a faster chain), overridable with
// --expiry-blocks between MIN_EXPIRY_BLOCKS and MAX_EXPIRY_BLOCKS. A signed
// intent that is never submitted, or leaks, stops being spendable once the
// source chain passes that height. An unreadable block number refuses the
// run: an intent is never signed without an expiry.
//
// What Gateway signs against (its EVM transfer reference): a BurnIntent typed
// under the domain { name: "GatewayWallet", version: "1" } (no chainId), with
// a TransferSpec naming the source and destination domains, the GatewayWallet
// and GatewayMinter contracts, the USDC on each side, the depositor, the
// recipient and the signer, a random salt and no hook data. The attestation
// Gateway answers is submitted to GatewayMinter.gatewayMint on the destination
// chain by the recipient-side signer.
//
// Output: an RPC URL can carry a provider key (in its path, query, userinfo
// or host), so no part of one is printed. Every line this script writes, and
// every error it catches, passes through redactRpcText first.
import { pathToFileURL } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, createWalletClient, http, pad, parseUnits, formatUnits, zeroAddress, encodeFunctionData } from "viem";
import { randomBytes } from "node:crypto";
import { GATEWAY_API_BASE, GATEWAY_DOMAINS, GATEWAY_WITHDRAW_NETWORK_NAMES, GatewayNanopaymentsClient, DEFAULT_WITHDRAW_ALERT_USD } from "../src/gateway-nanopayments.js";
import { evmRpcFor } from "../src/evm-rpcs.js";
import { USDC_DOMAIN_BY_NETWORK } from "../src/evm-usdc-domain.js";
import { ownWalletMatch } from "../src/own-wallets.js";

// Mainnet Gateway contracts (Circle's published addresses; the same on every
// EVM chain Gateway serves) and the USDC each of our chains settles.
const GATEWAY_WALLET = "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE";
const GATEWAY_MINTER = "0x2222222d7164433c4C09B0b0D809a9b52C04C205";
// Derived from the Gateway networks and the chain-checked USDC table, so a
// network added there is withdrawn from and minted on with its own USDC.
export const USDC = Object.freeze(Object.fromEntries(Object.values(GATEWAY_WITHDRAW_NETWORK_NAMES).map((n) => [n, USDC_DOMAIN_BY_NETWORK[n]?.asset])));
const CHAIN_ID = Object.freeze(Object.fromEntries(Object.values(GATEWAY_WITHDRAW_NETWORK_NAMES).map((n) => [n, Number(n.split(":")[1])])));

export const DEFAULT_EXPIRY_BLOCKS = 10_000n;
/** The --max-fee default: 1% of the default withdraw alert (see Fee above). */
export const DEFAULT_MAX_FEE_USD = DEFAULT_WITHDRAW_ALERT_USD / 100;
export const MIN_EXPIRY_BLOCKS = 100n;
export const MAX_EXPIRY_BLOCKS = 1_000_000n;

const TYPES = {
  TransferSpec: [
    { name: "version", type: "uint32" }, { name: "sourceDomain", type: "uint32" }, { name: "destinationDomain", type: "uint32" },
    { name: "sourceContract", type: "bytes32" }, { name: "destinationContract", type: "bytes32" },
    { name: "sourceToken", type: "bytes32" }, { name: "destinationToken", type: "bytes32" },
    { name: "sourceDepositor", type: "bytes32" }, { name: "destinationRecipient", type: "bytes32" },
    { name: "sourceSigner", type: "bytes32" }, { name: "destinationCaller", type: "bytes32" },
    { name: "value", type: "uint256" }, { name: "salt", type: "bytes32" }, { name: "hookData", type: "bytes" },
  ],
  BurnIntent: [{ name: "maxBlockHeight", type: "uint256" }, { name: "maxFee", type: "uint256" }, { name: "spec", type: "TransferSpec" }],
};
// Any URL in a message (a client error names the endpoint it called).
const ANY_URL = /\b[a-z][a-z0-9+.-]{1,31}:\/\/[^\s"'<>]+/gi;
const URL_WITHHELD = "[rpc-url-withheld]";
// Each form a piece may be printed in. A transform that throws (a "%" that is
// not a valid escape, a lone surrogate) is skipped: the piece as written is
// still withheld.
const tryForm = (fn, v) => { try { return fn(v); } catch { return null; } };
/** Text with every RPC URL in it withheld: each configured RPC (src/evm-rpcs.js
 *  for every Gateway chain) and each piece of one that could carry a key
 *  (host, userinfo, path segments, query values), then any other URL. Never
 *  throws: should the withholding itself fail, the line is replaced whole. */
export function redactRpcText(text, env = process.env) {
  try {
    let s = String(text ?? "");
    const pieces = new Set();
    for (const net of Object.values(GATEWAY_WITHDRAW_NETWORK_NAMES)) {
      const rpc = evmRpcFor(net, env);
      if (!rpc) continue;
      pieces.add(rpc);
      let u = null;
      try { u = new URL(rpc); } catch { /* not a URL: withheld as written */ }
      if (!u) continue;
      pieces.add(u.href);
      for (const p of [u.hostname, u.username, u.password, tryForm(decodeURIComponent, u.username), tryForm(decodeURIComponent, u.password), ...u.pathname.split("/"), ...[...u.searchParams.values()]]) {
        if (p && p.length >= 6) pieces.add(p);
      }
    }
    // Longest first, so a piece inside a longer one never leaves the rest.
    for (const p of [...pieces].sort((a, b) => b.length - a.length)) {
      for (const v of new Set([p, tryForm(encodeURI, p), tryForm(encodeURIComponent, p)])) if (v) s = s.split(v).join(URL_WITHHELD);
      const lower = p.toLowerCase();
      if (lower !== p) s = s.split(lower).join(URL_WITHHELD);
    }
    return s.replace(ANY_URL, URL_WITHHELD);
  } catch {
    return "[line withheld: it could not be checked for an RPC URL]";
  }
}
const errorText = (e) => String(e?.shortMessage || e?.message || e);

const b32 = (addr) => pad(addr.toLowerCase(), { size: 32 });
const domainNames = () => Object.entries(GATEWAY_WITHDRAW_NETWORK_NAMES).map(([name, caip2]) => `${name} (Gateway domain ${GATEWAY_DOMAINS[caip2]})`).join(", ");

/** The source chain's current block number (eth_blockNumber on its RPC). Throws when unreadable. */
export async function currentBlock(network, { fetchImpl = (...a) => globalThis.fetch(...a), env = process.env, timeoutMs = 10_000 } = {}) {
  const url = evmRpcFor(network, env);
  if (!url) throw new Error(`no RPC configured for ${network}`);
  const res = await fetchImpl(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
    redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${network} RPC answered HTTP ${res.status}`);
  const out = await res.json();
  const hex = String(out?.result || "");
  if (!/^0x[0-9a-fA-F]{1,16}$/.test(hex)) throw new Error(`${network} RPC answered no block number`);
  const n = BigInt(hex);
  if (n <= 0n) throw new Error(`${network} RPC answered block 0`);
  return n;
}

/**
 * The whole run. Returns the exit code; never calls process.exit, so a test
 * can drive it with stubs (fetchImpl serves Gateway and the RPC; log/error
 * collect the output).
 */
export async function runWithdraw({ argv = process.argv.slice(2), env = process.env, fetchImpl = (...a) => globalThis.fetch(...a), log = console.log, error = console.error } = {}) {
  const say = (m) => log(redactRpcText(m, env));
  const warn = (m) => error(redactRpcText(m, env));
  try {
    return await withdraw({ argv, env, fetchImpl, log: say, error: warn });
  } catch (e) {
    warn(`gateway-withdraw stopped: ${errorText(e).slice(0, 300)}`);
    return 1;
  }
}

async function withdraw({ argv, env, fetchImpl, log, error }) {
  const flag = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? (argv[i + 1] ?? "") : dflt; };
  const has = (name) => argv.includes(`--${name}`);
  const execute = has("execute");
  const netOf = (name) => (name ? GATEWAY_WITHDRAW_NETWORK_NAMES[String(name).toLowerCase()] || null : null);
  const fromNet = netOf(flag("from"));
  const toNet = netOf(flag("to")) || fromNet;
  if (flag("from") && !fromNet) { error(`--from must be one of ${Object.keys(GATEWAY_WITHDRAW_NETWORK_NAMES).join(", ")}`); return 2; }
  if (flag("to") && !toNet) { error(`--to must be one of ${Object.keys(GATEWAY_WITHDRAW_NETWORK_NAMES).join(", ")}`); return 2; }
  const amountFlag = flag("amount");
  // An amount without a source would be spent from EVERY domain with a
  // balance, once each: refused, and the domains it would spend from named.
  if (amountFlag != null && !fromNet) {
    error(`--amount needs --from: without it the amount would be withdrawn from each of ${domainNames()}. Name one source domain with --from.`);
    return 2;
  }
  const maxFeeUsd = Number(flag("max-fee", String(DEFAULT_MAX_FEE_USD)));
  if (!Number.isFinite(maxFeeUsd) || maxFeeUsd < 0) { error("--max-fee must be a non-negative number"); return 2; }
  const expiryRaw = flag("expiry-blocks", DEFAULT_EXPIRY_BLOCKS.toString());
  const expiryBlocks = /^[0-9]{1,9}$/.test(String(expiryRaw)) ? BigInt(expiryRaw) : -1n;
  if (expiryBlocks < MIN_EXPIRY_BLOCKS || expiryBlocks > MAX_EXPIRY_BLOCKS) { error(`--expiry-blocks must be a whole number from ${MIN_EXPIRY_BLOCKS} to ${MAX_EXPIRY_BLOCKS}`); return 2; }

  // Read only (--address): a public address, no key read, nothing signed.
  const addressFlag = flag("address");
  let account = null, seller;
  if (addressFlag != null) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(addressFlag)) { error("--address must be a 0x address (the Gateway depositor to read)"); return 2; }
    if (execute) { error("--address reads balances only: --execute needs GATEWAY_SELLER_KEY to sign, so drop --address to withdraw"); return 2; }
    seller = addressFlag;
  } else {
    const key = String(env.GATEWAY_SELLER_KEY || "").trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
      error("GATEWAY_SELLER_KEY (the treasury's private key, 0x + 64 hex) must be set in this shell to withdraw, or pass --address <0x address> to read balances with no key. It is never printed.");
      return 2;
    }
    account = privateKeyToAccount(key);
    seller = account.address;
  }
  const recipient = flag("recipient") || seller;
  if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) { error("--recipient must be a 0x address"); return 2; }
  // The recipient is one of our own wallets (the seller address itself, or
  // the own-wallet list src/own-wallets.js reads), unless the operator says
  // otherwise with --allow-external-recipient. An own-wallet list that cannot
  // be read never clears an address.
  let recipientKind;
  if (recipient.toLowerCase() === seller.toLowerCase()) recipientKind = "the seller address itself";
  else {
    const own = await ownWalletMatch(recipient, { env });
    if (own === true) recipientKind = "one of our own wallets";
    else if (!has("allow-external-recipient")) {
      error(own === null
        ? "--recipient could not be checked against our own wallets (the own-wallet list did not load); nothing was signed. Pass --allow-external-recipient to send to it anyway."
        : "--recipient is not one of our own wallets (the seller address, WALLET_ADDRESS and the other own-wallet addresses, OUR_WALLETS); nothing was signed. Pass --allow-external-recipient to send to an outside address.");
      return 2;
    } else recipientKind = "an EXTERNAL address, allowed by --allow-external-recipient";
  }

  const client = new GatewayNanopaymentsClient({ fetchImpl });
  const domainsWanted = fromNet ? [GATEWAY_DOMAINS[fromNet]] : Object.values(GATEWAY_DOMAINS);
  const netByDomain = Object.fromEntries(Object.entries(GATEWAY_DOMAINS).map(([n, d]) => [String(d), n]));
  const balances = await client.balances({ depositor: seller, domains: domainsWanted });
  log(`seller ${seller}`);
  log(`Gateway USDC available: ${balances.usd} total`);
  for (const [domain, usd] of Object.entries(balances.byDomain)) log(`  domain ${domain} (${netByDomain[domain] || "?"}): ${usd}`);

  const plans = [];
  for (const [domain, usd] of Object.entries(balances.byDomain)) {
    const source = netByDomain[domain];
    if (!source) continue;
    const dest = toNet || source;
    // Room for Gateway's fee (see Fee above): the value is at most the
    // available balance less the fee ceiling, counted in USDC's 6 decimals.
    const availableAtomic = parseUnits(Number(usd).toFixed(6), 6);
    const feeAtomic = parseUnits(maxFeeUsd.toFixed(6), 6);
    const roomAtomic = availableAtomic > feeAtomic ? availableAtomic - feeAtomic : 0n;
    if (amountFlag != null) {
      const asked = Number(amountFlag);
      if (!Number.isFinite(asked) || asked <= 0) { log(`  domain ${domain}: nothing to withdraw`); continue; }
      if (parseUnits(asked.toFixed(6), 6) > roomAtomic) { error(`  domain ${domain}: --amount ${asked} leaves no room for the fee: at most ${formatUnits(roomAtomic, 6)} (the available ${usd} less --max-fee ${maxFeeUsd})`); return 2; }
    }
    if (roomAtomic <= 0n) { log(`  domain ${domain}: nothing to withdraw (the available ${usd} does not cover --max-fee ${maxFeeUsd})`); continue; }
    const amountUsd = amountFlag != null ? Number(amountFlag) : Number(formatUnits(roomAtomic, 6));
    let head;
    try { head = await currentBlock(source, { fetchImpl, env }); }
    catch (e) { error(`  domain ${domain}: could not read the current block on ${source} (${redactRpcText(errorText(e), env).slice(0, 120)}); a burn intent is never signed without an expiry`); return 1; }
    const spec = {
      version: 1, sourceDomain: Number(domain), destinationDomain: GATEWAY_DOMAINS[dest],
      sourceContract: b32(GATEWAY_WALLET), destinationContract: b32(GATEWAY_MINTER),
      sourceToken: b32(USDC[source]), destinationToken: b32(USDC[dest]),
      sourceDepositor: b32(seller), destinationRecipient: b32(recipient),
      sourceSigner: b32(seller), destinationCaller: b32(zeroAddress),
      value: parseUnits(amountUsd.toFixed(6), 6), salt: `0x${randomBytes(32).toString("hex")}`, hookData: "0x",
    };
    plans.push({ source, dest, amountUsd, head, burnIntent: { maxBlockHeight: head + expiryBlocks, maxFee: parseUnits(maxFeeUsd.toFixed(6), 6), spec } });
  }
  if (!plans.length) { log("nothing to withdraw"); return 0; }
  log(`recipient ${recipient}: ${recipientKind}`);
  for (const p of plans) log(`plan: ${p.amountUsd} USDC from the ${p.source} domain to ${recipient} on ${p.dest} (max fee ${maxFeeUsd} USDC; the intent expires at ${p.source} block ${p.burnIntent.maxBlockHeight}, ${expiryBlocks} blocks past ${p.head})`);
  if (!account) { log("read only (--address): no key was read and nothing was signed"); return 0; }
  if (!execute) { log("dry run: pass --execute to sign the burn intent, fetch the attestation and mint on the destination chain"); return 0; }

  const bigintJson = (_k, v) => (typeof v === "bigint" ? v.toString() : v);
  for (const p of plans) {
    const signature = await account.signTypedData({ domain: { name: "GatewayWallet", version: "1" }, types: TYPES, primaryType: "BurnIntent", message: p.burnIntent });
    const res = await fetchImpl(`${GATEWAY_API_BASE}/v1/transfer`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify([{ burnIntent: p.burnIntent, signature }], bigintJson),
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) { error(`Gateway /v1/transfer answered HTTP ${res.status} for the ${p.source} transfer; nothing minted`); return 1; }
    const out = await res.json();
    if (typeof out?.attestation !== "string" || typeof out?.signature !== "string") { error("Gateway answered without an attestation; nothing minted"); return 1; }
    log(`attestation for ${p.source}: transferId ${out.transferId}, fees ${out.fees?.total ?? "?"} ${out.fees?.token ?? ""}, expires at block ${out.expirationBlock ?? "?"}`);
    const rpc = evmRpcFor(p.dest, env);
    if (!rpc) { error(`no RPC configured for ${p.dest}; the attestation was not minted`); return 1; }
    const chain = { id: CHAIN_ID[p.dest], name: p.dest, nativeCurrency: { name: "gas", symbol: "GAS", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
    const transport = http(rpc, { fetchFn: fetchImpl });
    const wallet = createWalletClient({ account, chain, transport });
    const pub = createPublicClient({ chain, transport });
    const data = encodeFunctionData({
      abi: [{ type: "function", name: "gatewayMint", stateMutability: "nonpayable", inputs: [{ name: "attestationPayload", type: "bytes" }, { name: "signature", type: "bytes" }], outputs: [] }],
      functionName: "gatewayMint", args: [out.attestation, out.signature],
    });
    const hash = await wallet.sendTransaction({ to: GATEWAY_MINTER, data });
    log(`gatewayMint sent on ${p.dest}: ${hash}`);
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    log(`  ${receipt.status === "success" ? "minted" : "REVERTED"} in block ${receipt.blockNumber} (${formatUnits(p.burnIntent.spec.value, 6)} USDC before fees)`);
    if (receipt.status !== "success") return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWithdraw().then((code) => { process.exitCode = code; }, (e) => { console.error(redactRpcText(errorText(e)).slice(0, 200)); process.exitCode = 1; });
}
