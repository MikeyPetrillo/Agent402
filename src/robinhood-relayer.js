// Our own settler for Robinhood Chain (eip155:4663) and Ink (eip155:57073),
// the last settle fallback after the facilitators ROBINHOOD_FACILITATOR_URL
// (or INK_FACILITATOR_URL) lists. Each chain has its own key
// (ROBINHOOD_RELAYER_KEY, INK_RELAYER_KEY), its own minimum, its own caps and
// its own lease (OWN_RELAYER_NETWORKS below); one client settles one chain.
//
// A buyer's payment on 4663 (or 57073) is a signed EIP-3009 transferWithAuthorization for
// USDG (Ink: USDC): anyone may submit it, and the submitter pays the gas. The listed
// facilitators submit it for free from their own gas wallets; when they cannot
// (a wallet run dry answers a revert for every payment), this client submits
// the same authorization from our relayer wallet (ROBINHOOD_RELAYER_KEY; key
// present = on). It settles our own sales only: the network, the token and the
// recipient (our treasury) are fixed at boot and anything else is
// refused before any read or write. It pays the gas of every sale it settles,
// so a sale whose price is under ROBINHOOD_RELAYER_MIN_PRICE_USD
// (src/network-floors.js; its default is the constant there) is refused the same way, nothing
// sent: the listed facilitators' answer then stands (covers() lets the
// settle order and the outage read skip it before asking).
//
// Verify and settle are the package's own exact EVM facilitator scheme
// (@x402/evm/exact/facilitator): signature against the token's EIP-712 domain,
// recipient, amount, time window, and an on-chain simulation (simulateInSettle)
// that refuses a used nonce or a short balance. This module supplies the
// signer it runs on, which adds what a shared relayer key needs:
//   - one submission at a time per relayer key across every replica (an
//     in-process queue plus a state-database lease), the nonce read from the
//     chain under it, and the lock held until the transaction is mined (or the
//     wait runs out), so two replicas never sign the same nonce;
//   - EIP-1559 fees with a cap, a gas limit cap, and a refusal before signing
//     when the relayer's balance cannot pay the worst case;
//   - the transaction hash computed before it is sent, so a send that may have
//     reached the node (a transport failure) still answers with the hash. The
//     package then reports a missing receipt as settlement_pending WITH that
//     hash, which the fallback chain treats as possibly on-chain and stops.
//     The EIP-3009 nonce also means at most one transfer can ever land.
// Success is only a mined receipt with status 1 and the token Transfer the
// authorization names (the package checks the event).
//
// PERMIT2 TOKENS (Robinhood Chain only, `permit2Tokens`; CASHCAT while
// ROBINHOOD_CASHCAT_ACCEPT is on, src/cashcat-accept.js). A token with no
// EIP-3009 is paid through Permit2: the buyer's PermitWitnessTransferFrom names
// the x402 exact Permit2 proxy as spender and our treasury in its witness, and
// the one call this client then submits is that proxy's settle() with exactly
// the token, owner, nonce and amount the requirements and payload name, the
// witness recipient our treasury. settleWithPermit, any other function, any
// other contract, token, recipient or amount is refused with nothing sent; a
// Permit2 nonce already used is read under the lock and refused the same way.
// Success is a receipt with status 1 that carries the token's Transfer of
// exactly that amount from the owner to the treasury; a mined receipt without
// it answers failed WITH the transaction, so nothing is served.
// A Permit2 sale whose amount is under `permit2MinUnits()` (the CASHCAT gas
// floor at the current quote, src/cashcat-accept.js cashcatSettleFloorUnits;
// null when it cannot be judged) is refused with nothing sent. A Permit2
// settle that is mined and does not sell (a revert, or no Transfer to the
// treasury) reports its gas through `onPermit2GasLost` (the CASHCAT gas
// breaker, src/cashcat-gas-breaker.js).

import { AsyncLocalStorage } from "node:async_hooks";
import { createPublicClient, http, keccak256, encodeFunctionData, getAddress, isAddressEqual, parseAbi, serializeTransaction, verifyTypedData as verifyTypedDataLocal } from "viem";
import { paysL1DataFee, readL1Fee } from "./op-stack-l1-fee.js";
const AUTH_STATE_ABI = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);
const PERMIT2_NONCE_ABI = parseAbi(["function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)"]);
// Permit2 and the x402 exact Permit2 proxy (@x402/evm's addresses).
export const RELAYER_PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const RELAYER_PERMIT2_PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topicAddr = (t) => `0x${String(t || "").slice(-40)}`.toLowerCase();
import { privateKeyToAccount } from "viem/accounts";
import { signingHalted } from "./signing-halt.js";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import { positiveNum as num } from "./env-num.js";
import { robinhoodRelayerMinUnits, inkRelayerMinUnits } from "./network-floors.js";
import { OWN_SETTLER_SCREEN_REFUSED, OWN_SETTLER_SCREEN_REFUSED_TEXT, noteComplianceRefusal } from "./settle-compliance.js";

export const OWN_RELAYER_NAME = "own relayer";

/**
 * The chains our own relayer settles, each with what is its own: the token's
 * label in refusals, the variable that names its minimum, the lease prefix
 * (Robinhood keeps the name it always had, so a deploy overlap shares one
 * lease) and the minimum in base units.
 */
export const OWN_RELAYER_NETWORKS = Object.freeze({
  "eip155:4663": Object.freeze({ chain: "Robinhood Chain", token: "USDG", minVar: "ROBINHOOD_RELAYER_MIN_PRICE_USD", leasePrefix: "rh-relayer", minUnits: () => robinhoodRelayerMinUnits() }),
  "eip155:57073": Object.freeze({ chain: "Ink", token: "USDC", minVar: "INK_RELAYER_MIN_PRICE_USD", leasePrefix: "ink-relayer", minUnits: () => inkRelayerMinUnits() }),
});

/** Caps, env-tunable per chain: the fee per gas (gwei), the gas limit, the
 *  receipt wait, and how long a submission waits for the relayer lock. */
export function relayerSettings(env = process.env, network = "eip155:4663") {
  if (network === "eip155:57073") {
    return {
      maxFeeGwei: num(env.INK_RELAYER_MAX_GWEI, 5),
      gasLimitCap: Math.round(num(env.INK_RELAYER_GAS_CAP, 200_000)),
      receiptTimeoutMs: num(env.INK_RELAYER_RECEIPT_MS, 30_000),
      lockWaitMs: num(env.INK_RELAYER_LOCK_WAIT_MS, 15_000),
    };
  }
  return {
    maxFeeGwei: num(env.ROBINHOOD_RELAYER_MAX_GWEI, 5),
    gasLimitCap: Math.round(num(env.ROBINHOOD_RELAYER_GAS_CAP, 200_000)),
    receiptTimeoutMs: num(env.ROBINHOOD_RELAYER_RECEIPT_MS, 30_000),
    lockWaitMs: num(env.ROBINHOOD_RELAYER_LOCK_WAIT_MS, 15_000),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One submission at a time per relayer address and chain in this process; the
// lease serializes the replicas. withLease answers "held" while another
// container has the row, so the acquire is retried until it is ours or the
// wait ends. The account nonce is per chain, so each chain has its own lock.
const localQueues = new Map();
async function withRelayerLock(address, { lockWaitMs, leaseImpl, leasePrefix = "rh-relayer" }, fn) {
  const key = `${leasePrefix}-${String(address).toLowerCase()}`;
  const prev = localQueues.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = prev.then(() => mine);
  localQueues.set(key, tail);
  try {
    await prev;
    const withLease = leaseImpl || (await import("./state-db.js")).withLease;
    const deadline = Date.now() + lockWaitMs;
    for (;;) {
      const r = await withLease(key, { ttlMs: 120_000, failOpen: false, log: () => {} }, async (ctx) => fn(ctx));
      if (r.ran) return r.result;
      if (r.reason !== "held" || Date.now() >= deadline) throw Object.assign(new Error(`relayer lock not available (${r.reason})`), { relayerRefusal: true });
      await sleep(150);
    }
  } finally {
    release();
    if (localQueues.get(key) === tail) localQueues.delete(key);
  }
}

// Only a refusal the node states about THIS transaction proves it was not
// taken. A JSON-RPC error code alone does not: a proxy can forward the raw
// transaction and then answer an internal error (-32603 "upstream timeout"),
// so any other error may have reached the chain and answers the hash.
const DEFINITE_REFUSAL = /nonce too low|nonce has already been used|replacement (transaction )?underpriced|transaction underpriced|insufficient funds|intrinsic gas too low|gas limit reached|exceeds block gas limit|gas limit exceeded|invalid sender|invalid signature|transaction type not supported|tx type not supported|invalid chain ?id|chain ?id mismatch|wrong chain ?id|max fee per gas less than block base fee|fee cap less than block base fee/i;
export function sendRefusedByNode(e) {
  for (let c = e; c; c = c.cause) {
    const text = `${c.message || ""} ${c.details || ""} ${c.shortMessage || ""}`;
    if (/already known|known transaction|already imported/i.test(text)) return false;
    if (DEFINITE_REFUSAL.test(text)) return true;
  }
  return false;
}
const alreadyKnown = (e) => /already known|known transaction|already imported/i.test(String(e?.details || e?.shortMessage || e?.message || ""));

/** The refusal while SIGNING_HALTED is set: nothing was read, signed or sent,
 *  so the settle chain may hand the payment to another settler. */
export const OWN_RELAYER_HALTED = "own_relayer_halted";
const HALTED_TEXT = "outbound signing is halted on this server, so our own relayer settles nothing";

/**
 * The settle client for our relayer, in the shape the fallback chain calls:
 * `settle(paymentPayload, requirements) -> SettleResponse`.
 * @param {object} o
 * @param {string} o.key - the relayer private key
 * @param {string} o.network - eip155:4663 or eip155:57073 (OWN_RELAYER_NETWORKS)
 * @param {string} o.asset - the chain's token contract (USDG, or Ink's USDC)
 * @param {string} o.payTo - our treasury for this network
 * @param {string} o.rpcUrl - the chain's JSON-RPC endpoint
 * @param {bigint} [o.minUnits] - the least amount (token base units) a sale must
 *   carry for this relayer to settle it; under it nothing is sent
 */
export function createOwnRelayerClient({ key, network, asset, payTo, rpcUrl, settings = relayerSettings(process.env, network), minUnits = Object.hasOwn(OWN_RELAYER_NETWORKS, String(network)) ? OWN_RELAYER_NETWORKS[network].minUnits() : 0n, leaseImpl = null, log = console.warn, screen = null, permit2Tokens = [], publicClient = null, schemeFor = null, permit2MinUnits = null, onPermit2GasLost = null } = {}) {
  // The payer screen before any submission (src/own-settler-screen.js),
  // loaded on first use; a test passes its own.
  const ownScreen = () => import("./own-settler-screen.js");
  const screenPayer = async (a) => (screen || (await ownScreen()).screenOwnSettlerPayer)(a);
  const chain = Object.hasOwn(OWN_RELAYER_NETWORKS, String(network)) ? OWN_RELAYER_NETWORKS[network] : null;
  if (!chain) throw new Error(`the own relayer settles ${Object.keys(OWN_RELAYER_NETWORKS).join(" or ")} only`);
  if (!rpcUrl) throw new Error(`no RPC for ${network}`);
  const account = privateKeyToAccount(key);
  const chainId = Number(network.split(":")[1]);
  const token = getAddress(asset);
  const treasury = getAddress(payTo);
  const pub = publicClient || createPublicClient({ transport: http(rpcUrl, { timeout: 15_000, retryCount: 0 }) });
  const receipts = new Map(); // hash -> receipt mined under the lock
  // Permit2 tokens: Robinhood Chain only. The minimum (USDG base units) does
  // not apply to them: their amount is in the token's own units, so their
  // floor is `permit2MinUnits()`, the gas floor in the token's units.
  const p2Tokens = network === "eip155:4663" ? (permit2Tokens || []).map((t) => getAddress(t)) : [];
  const isP2Token = (t) => { try { return p2Tokens.some((x) => isAddressEqual(x, String(t || ""))); } catch { return false; } };
  const proxy = getAddress(RELAYER_PERMIT2_PROXY);
  // The one Permit2 settle a settle() call expects: { token, owner, nonce, amount }.
  const expectedP2 = new AsyncLocalStorage();
  const p2Receipts = new Map(); // hash -> receipt, for the Transfer check after the package answers
  // Authorizations (payer|nonce) this relayer refused before sending
  // anything (a relayerRefusal thrown inside writeContract): settle() marks
  // its answer `nothingSent`, so the settle chain may move on to another
  // settler (src/robinhood-order.js) knowing no transaction of ours exists.
  const refusedAuth = new Set();
  const authKey = (from, nonce) => `${String(from || "").toLowerCase()}|${String(nonce || "").toLowerCase()}`;

  async function waitReceipt(hash, timeoutMs) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      try {
        const r = await pub.getTransactionReceipt({ hash });
        if (r) return r;
      } catch (e) {
        if (!/could not be found|not found/i.test(String(e?.shortMessage || e?.message || ""))) { /* a read error: keep polling until the deadline */ }
      }
      if (Date.now() >= until) throw new Error(`no receipt for ${hash} within ${Math.round(timeoutMs / 1000)} s`);
      await sleep(250);
    }
  }

  const signer = {
    getAddresses: () => [account.address],
    readContract: (args) => pub.readContract(args),
    getCode: (args) => pub.getCode(args),
    // An EOA's signature is recovered locally; a contract wallet goes to the
    // chain (EIP-1271), as the package's own signer would.
    async verifyTypedData(args) {
      try { if (await verifyTypedDataLocal(args)) return true; } catch { /* not an EOA signature */ }
      const code = await pub.getCode({ address: args.address }).catch(() => undefined);
      if (!code || code === "0x") return false;
      return pub.verifyTypedData(args);
    },
    async writeContract(call) {
      try { return await writeContractInner(call); } catch (e) {
        if (e?.relayerRefusal) {
          const want = expectedP2.getStore();
          refusedAuth.add(want ? authKey(want.owner, want.nonce) : authKey(call?.args?.[0], call?.args?.[5]));
        }
        throw e;
      }
    },
    async sendTransaction() { throw Object.assign(new Error("own relayer sends no other transaction"), { relayerRefusal: true }); },
    async waitForTransactionReceipt({ hash }) {
      const done = receipts.get(hash);
      if (done) { receipts.delete(hash); return done; }
      return waitReceipt(hash, Math.min(5_000, settings.receiptTimeoutMs));
    },
  };

  const refusal = (m, extra = {}) => Object.assign(new Error(m), { relayerRefusal: true, ...extra });
  /** The Permit2 settle call checked against what this settle() expects;
   *  throws a refusal (nothing sent) for anything else. Pure apart from the store. */
  function checkPermit2Call({ address, functionName, args }) {
    const want = expectedP2.getStore();
    if (!want) throw refusal("own relayer refuses a Permit2 call it was not asked to settle");
    if (!isAddressEqual(String(address || ""), proxy) || functionName !== "settle") throw refusal("own relayer refuses any Permit2 call but the x402 exact proxy's settle");
    const [permit, owner, witness] = Array.isArray(args) ? args : [];
    const t = String(permit?.permitted?.token || "");
    if (!isP2Token(t) || !isAddressEqual(t, want.token)) throw refusal("own relayer refuses a Permit2 transfer of any token but the one this sale names");
    if (!isAddressEqual(String(witness?.to || "0x0000000000000000000000000000000000000000"), treasury)) throw refusal("own relayer refuses a transfer to any recipient but our treasury");
    if (!isAddressEqual(String(owner || "0x0000000000000000000000000000000000000000"), want.owner)) throw refusal("own relayer refuses a Permit2 transfer from any owner but the payer");
    let amount, nonce;
    try { amount = BigInt(permit?.permitted?.amount); nonce = BigInt(permit?.nonce); } catch { throw refusal("own relayer refuses an unreadable Permit2 amount or nonce"); }
    if (amount <= 0n || amount !== want.amount) throw refusal("own relayer refuses a Permit2 amount other than the sale's");
    if (nonce !== want.nonce) throw refusal("own relayer refuses a Permit2 nonce other than the payment's");
    return { owner: getAddress(owner), nonce };
  }

  async function writeContractInner({ address, abi, functionName, args, dataSuffix }) {
      // Our sales only: the token, the call and the recipient are fixed.
      let p2 = null;
      if (expectedP2.getStore() || (p2Tokens.length && isAddressEqual(String(address || "0x0000000000000000000000000000000000000000"), proxy))) p2 = checkPermit2Call({ address, functionName, args });
      else {
        if (!isAddressEqual(address, token) || functionName !== "transferWithAuthorization") throw Object.assign(new Error(`own relayer refuses any call but ${chain.token} transferWithAuthorization`), { relayerRefusal: true });
        if (!isAddressEqual(String(args?.[1] || "0x0000000000000000000000000000000000000000"), treasury)) throw Object.assign(new Error("own relayer refuses a transfer to any recipient but our treasury"), { relayerRefusal: true });
      }
      const target = p2 ? proxy : token;
      let data = encodeFunctionData({ abi, functionName, args });
      if (dataSuffix && /^0x[0-9a-fA-F]*$/.test(dataSuffix)) data = `${data}${dataSuffix.slice(2)}`;
      return withRelayerLock(account.address, { lockWaitMs: settings.lockWaitMs, leaseImpl, leasePrefix: chain.leasePrefix }, async (ctx) => {
        // A used authorization is refused here, not broadcast: the token may
        // treat a replayed nonce as a successful no-op (no revert in the
        // simulation), which would spend our gas for nothing. Read under the
        // lock, so a submission this relayer just mined is seen.
        if (p2) {
          // Permit2's unordered nonces: bit (nonce & 255) of word (nonce >> 8).
          const word = await pub.readContract({ address: RELAYER_PERMIT2, abi: PERMIT2_NONCE_ABI, functionName: "nonceBitmap", args: [p2.owner, p2.nonce >> 8n] });
          if ((BigInt(word) >> (p2.nonce & 255n)) & 1n) throw refusal("Permit2 nonce already used on chain; nothing sent", { authorizationUsed: true });
        } else {
          const used = await pub.readContract({ address: token, abi: AUTH_STATE_ABI, functionName: "authorizationState", args: [args[0], args[5]] });
          if (used === true) throw Object.assign(new Error("authorization already used on chain; nothing sent"), { relayerRefusal: true, authorizationUsed: true });
        }
        const [nonce, gasPrice, balance, estimate] = await Promise.all([
          pub.getTransactionCount({ address: account.address, blockTag: "pending" }),
          pub.getGasPrice(),
          pub.getBalance({ address: account.address }),
          pub.estimateGas({ account: account.address, to: target, data }),
        ]);
        const cap = BigInt(Math.round(settings.maxFeeGwei * 1e9));
        if (gasPrice > cap) throw Object.assign(new Error(`gas price ${gasPrice} wei is over the relayer cap (${settings.maxFeeGwei} gwei)`), { relayerRefusal: true });
        const gas = (estimate * 5n) / 4n;
        if (gas > BigInt(settings.gasLimitCap)) throw Object.assign(new Error(`gas ${gas} is over the relayer cap ${settings.gasLimitCap}`), { relayerRefusal: true });
        const maxFeePerGas = gasPrice * 2n < cap ? gasPrice * 2n : cap;
        const tip = gasPrice / 10n;
        const maxPriorityFeePerGas = tip < maxFeePerGas ? tip : maxFeePerGas;
        // On an OP Stack chain (Ink) the sender also pays the transaction's
        // L1 data fee from its balance, priced by the chain's GasPriceOracle
        // on the unsigned transaction; a fee that cannot be read sends nothing.
        let l1Fee = 0n;
        if (paysL1DataFee(network)) {
          try { l1Fee = await readL1Fee(pub, serializeTransaction({ type: "eip1559", chainId, to: target, data, value: 0n, nonce, gas, maxFeePerGas, maxPriorityFeePerGas })); } catch (e) { throw Object.assign(new Error(`the L1 data fee could not be read (${String(e?.shortMessage || e?.message || e).slice(0, 80)}); nothing sent`), { relayerRefusal: true }); }
        }
        if (balance < gas * maxFeePerGas + l1Fee) throw Object.assign(new Error("own relayer balance cannot pay this settlement's gas"), { relayerRefusal: true, relayerFunds: true });
        if (!ctx.stillHeld()) throw Object.assign(new Error("relayer lock lost before signing"), { relayerRefusal: true });
        // Read again after the waits above: a halt set meanwhile signs nothing.
        if (signingHalted()) throw refusal("outbound signing is halted; nothing sent");
        const raw = await account.signTransaction({ type: "eip1559", chainId, to: target, data, value: 0n, nonce, gas, maxFeePerGas, maxPriorityFeePerGas });
        const hash = keccak256(raw);
        try {
          await pub.request({ method: "eth_sendRawTransaction", params: [raw] });
        } catch (e) {
          // The node said no: nothing was taken, nothing can land.
          if (!alreadyKnown(e) && sendRefusedByNode(e)) throw Object.assign(e, { relayerRefusal: true });
          // Otherwise it may be in the node's pool: answer the hash, so the
          // chain treats the payment as possibly on-chain and stops.
          log(`[own-relayer] send of ${hash} did not answer (${String(e?.shortMessage || e?.message || e).slice(0, 100)}); waiting on its receipt`);
        }
        // Hold the lock until the transaction is mined (or the wait runs out),
        // so the next submission reads the next nonce.
        try { const rc = await waitReceipt(hash, settings.receiptTimeoutMs); receipts.set(hash, rc); if (p2) p2Receipts.set(hash, rc); } catch { /* the package's wait reports it pending, with the hash */ }
        return hash;
      });
  }

  // Only EOA signatures: no ERC-6492 factory deployments from our wallet.
  // (`schemeFor`: a test's own scheme over this signer, to drive its guards.)
  const scheme = typeof schemeFor === "function" ? schemeFor(signer) : new ExactEvmScheme(signer, { simulateInSettle: true, eip6492AllowedFactories: [] });
  const refuse = (reason, message, payer) => ({ success: false, errorReason: reason, errorMessage: message, transaction: "", network, payer, nothingSent: true });

  /** Our sale on this chain in its token to our treasury, or nothing. */
  function ours(requirements) {
    if (requirements?.network !== network || requirements?.scheme !== "exact") return `not an exact payment on ${network}`;
    try {
      const p2 = isP2Token(requirements.asset);
      if (p2 && requirements?.extra?.assetTransferMethod !== "permit2") return "a Permit2 token named without the Permit2 method";
      if (!p2 && !isAddressEqual(String(requirements.asset || ""), token)) return `not ${chain.token}`;
      if (!isAddressEqual(String(requirements.payTo || ""), treasury)) return "not our treasury";
    } catch { return "unreadable requirements"; }
    return null;
  }

  const minAmount = typeof minUnits === "bigint" && minUnits > 0n ? minUnits : 0n;
  /** True when the sale's amount pays for this relayer: at least the
   *  minimum. An amount that cannot be read is never covered. */
  function covers(requirements) {
    const amount = String(requirements?.amount ?? "");
    if (!/^[0-9]{1,30}$/.test(amount)) return false;
    // A Permit2 token's amount is in its own units: at least its own floor
    // (none given: any positive amount; a floor that cannot be read: none).
    if (isP2Token(requirements?.asset)) {
      if (!(BigInt(amount) > 0n)) return false;
      if (typeof permit2MinUnits !== "function") return true;
      let floor;
      try { floor = permit2MinUnits(); } catch { floor = null; }
      return typeof floor === "bigint" && BigInt(amount) >= floor;
    }
    return BigInt(amount) >= minAmount;
  }

  return {
    name: OWN_RELAYER_NAME,
    address: account.address,
    minUnits: minAmount,
    covers,
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network }], extensions: [], signers: { [network]: [account.address] } }; },
    async verify(paymentPayload, requirements) {
      // The emergency stop (src/signing-halt.js), before the buyer's run: a
      // sale only this relayer could settle is refused with nothing done.
      if (signingHalted()) return { isValid: false, invalidReason: OWN_RELAYER_HALTED, invalidMessage: HALTED_TEXT };
      const why = ours(requirements);
      if (why) return { isValid: false, invalidReason: "own_relayer_refused", invalidMessage: why };
      // A Permit2 payment's fields are checked here first, with no read: a
      // payload for another token, amount, spender or recipient, or one past
      // its deadline, costs this server no chain read (the package's verify
      // reads the token's code and simulates before it answers).
      if (isP2Token(requirements.asset)) {
        const p2why = permit2PayloadWhy(paymentPayload, requirements);
        if (p2why) return { isValid: false, invalidReason: "own_relayer_refused", invalidMessage: p2why };
      }
      return scheme.verify(paymentPayload, requirements);
    },
    async settle(paymentPayload, requirements) {
      if (signingHalted()) return refuse(OWN_RELAYER_HALTED, HALTED_TEXT);
      // Every payer the payload names (EIP-3009 and Permit2, as the x402
      // payer screen reads them); the refusal names the one that settles.
      const payers = (await ownScreen()).evmSettlePayersOf(paymentPayload);
      let payer = payers[payers.length - 1];
      const why = ours(requirements);
      if (why) return refuse("own_relayer_refused", why, payer);
      if (paymentPayload?.accepted?.network && paymentPayload.accepted.network !== network) return refuse("own_relayer_refused", "payload names another network", payer);
      // A sale under the minimum is never ours to pay gas for: nothing is
      // read or sent, and the caller's earlier refusal stands.
      if (!covers(requirements)) return refuse("own_relayer_below_minimum", "the sale's price is under the own relayer's minimum", payer);
      // A payer on the sanctions list is never submitted: nothing is read or
      // sent, and the refusal is final (src/settle-compliance.js).
      let listed = false;
      for (const a of payers.length ? payers : [undefined]) {
        let verdict = "unscreened";
        try { verdict = await screenPayer(a); } catch { verdict = "unscreened"; }
        if (verdict === "listed") { listed = true; payer = a; break; }
      }
      if (listed) {
        noteComplianceRefusal({ network, via: OWN_RELAYER_NAME, kind: "own-screen", log });
        return refuse(OWN_SETTLER_SCREEN_REFUSED, OWN_SETTLER_SCREEN_REFUSED_TEXT, payer);
      }
      // A Permit2 token: the payload must be a Permit2 one for exactly this
      // token and amount (nothing else is read or sent), and the call that
      // follows is held to it (checkPermit2Call).
      if (isP2Token(requirements.asset)) return settlePermit2(paymentPayload, requirements, payer);
      if (paymentPayload?.payload?.permit2Authorization) return refuse("own_relayer_refused", `a Permit2 payload for ${chain.token}`, payer);
      const key = authKey(paymentPayload?.payload?.authorization?.from, paymentPayload?.payload?.authorization?.nonce);
      refusedAuth.delete(key);
      const result = await scheme.settle(paymentPayload, requirements);
      // A refusal raised before anything was signed or accepted by the node:
      // marked, so the settle chain knows no transaction of ours exists.
      if (refusedAuth.delete(key) && result?.success !== true && !String(result?.transaction || "")) return { ...result, nothingSent: true };
      return result;
    },
  };

  /** Why a Permit2 payload is not exactly this sale's (token, amount,
   *  spender, recipient, an open window, the network), or null. Pure. */
  function permit2PayloadWhy(paymentPayload, requirements, nowSec = Math.floor(Date.now() / 1000)) {
    const p2 = paymentPayload?.payload?.permit2Authorization;
    if (!p2 || typeof p2 !== "object" || paymentPayload?.payload?.authorization) return "not a Permit2 payload";
    if (paymentPayload?.accepted?.network && paymentPayload.accepted.network !== network) return "payload names another network";
    try {
      const amount = BigInt(String(requirements.amount));
      if (amount <= 0n) return "a Permit2 amount that is not positive";
      getAddress(String(p2.from)); BigInt(p2.nonce);
      if (!isAddressEqual(String(p2.permitted?.token || ""), getAddress(String(requirements.asset))) || BigInt(p2.permitted?.amount) !== amount) return "the Permit2 payload names another token or amount";
      if (!isAddressEqual(String(p2.spender || ""), proxy) || !isAddressEqual(String(p2.witness?.to || ""), treasury)) return "the Permit2 payload names another spender or recipient";
      // The package refuses a deadline under now + 6 s and a validAfter ahead.
      if (BigInt(p2.deadline) < BigInt(nowSec + 6)) return "the Permit2 deadline has passed";
      if (BigInt(p2.witness?.validAfter ?? 0) > BigInt(nowSec)) return "the Permit2 payment is not valid yet";
    } catch { return "unreadable Permit2 payload"; }
    return null;
  }

  async function settlePermit2(paymentPayload, requirements, payer) {
    const p2 = paymentPayload?.payload?.permit2Authorization;
    if (!p2 || typeof p2 !== "object" || paymentPayload?.payload?.authorization) return refuse("own_relayer_refused", "not a Permit2 payload", payer);
    let want;
    try {
      want = { token: getAddress(String(requirements.asset)), owner: getAddress(String(p2.from)), nonce: BigInt(p2.nonce), amount: BigInt(String(requirements.amount)) };
    } catch { return refuse("own_relayer_refused", "unreadable Permit2 payload", payer); }
    if (want.amount <= 0n) return refuse("own_relayer_refused", "a Permit2 amount that is not positive", payer);
    try {
      if (!isAddressEqual(String(p2.permitted?.token || ""), want.token) || BigInt(p2.permitted?.amount) !== want.amount) return refuse("own_relayer_refused", "the Permit2 payload names another token or amount", payer);
      if (!isAddressEqual(String(p2.spender || ""), proxy) || !isAddressEqual(String(p2.witness?.to || ""), treasury)) return refuse("own_relayer_refused", "the Permit2 payload names another spender or recipient", payer);
    } catch { return refuse("own_relayer_refused", "unreadable Permit2 payload", payer); }
    const key = authKey(want.owner, want.nonce);
    refusedAuth.delete(key);
    const result = await expectedP2.run(want, () => scheme.settle(paymentPayload, requirements));
    if (refusedAuth.delete(key) && result?.success !== true && !String(result?.transaction || "")) return { ...result, nothingSent: true };
    const tx = String(result?.transaction || "");
    let rc = tx ? p2Receipts.get(tx) : null;
    if (tx) p2Receipts.delete(tx);
    if (result?.success !== true) {
      // Sent and mined without selling: the gas it spent is booked.
      if (tx) {
        if (!rc) { try { rc = await pub.getTransactionReceipt({ hash: tx }); } catch { rc = null; } }
        if (rc && !receiptSucceeded(rc)) noteGasLost(rc, tx, want.owner);
      }
      return result;
    }
    // Paid means the token moved: the receipt this relayer mined must carry
    // the token's Transfer of exactly the amount from the owner to the treasury.
    if (!rc) { try { rc = await pub.getTransactionReceipt({ hash: tx }); } catch { rc = null; } }
    if (!permit2TransferProven(rc, want, treasury)) {
      if (rc) noteGasLost(rc, tx, want.owner);
      return { success: false, errorReason: "own_relayer_transfer_unproven", errorMessage: "the settlement receipt does not show the token moving to our treasury", transaction: tx, network, payer: want.owner };
    }
    return result;
  }

  /** Hand a mined, unsold Permit2 settle's gas to the breaker (never throws). */
  function noteGasLost(rc, transaction, payer) {
    if (typeof onPermit2GasLost !== "function") return;
    let wei = 0n;
    try { wei = BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice ?? 0); } catch { wei = 0n; }
    if (!(wei > 0n)) return;
    try { Promise.resolve(onPermit2GasLost({ payer, wei, transaction })).catch(() => {}); } catch { /* the breaker is advisory */ }
  }
}

/** True when a receipt's status reads success. */
function receiptSucceeded(rc) { return rc?.status === "success" || rc?.status === 1 || rc?.status === "0x1"; }

/** True when a mined receipt (status success) carries `token`'s Transfer of
 *  exactly `amount` from `owner` to `treasury`. Pure; exported for the test. */
export function permit2TransferProven(receipt, { token, owner, amount }, treasury) {
  if (!receipt || (receipt.status !== "success" && receipt.status !== 1 && receipt.status !== "0x1")) return false;
  for (const l of receipt.logs || []) {
    try {
      if (!isAddressEqual(String(l.address || ""), token)) continue;
      const t = l.topics || [];
      if (String(t[0] || "").toLowerCase() !== TRANSFER_TOPIC || t.length !== 3) continue;
      if (topicAddr(t[1]) !== String(owner).toLowerCase() || topicAddr(t[2]) !== String(treasury).toLowerCase()) continue;
      if (BigInt(l.data) === BigInt(amount)) return true;
    } catch { /* a malformed log proves nothing */ }
  }
  return false;
}
