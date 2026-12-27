// x402 payments kit — NON-CUSTODIAL, multi-chain tooling for agents that move
// their own money with their own key. These tools never hold, receive, or
// transfer funds: they decode 402 quotes, read public on-chain state,
// and BUILD (never sign) an EIP-3009 transfer authorization. Keyless public RPC.
//
//   x402-quote             fetch a URL's HTTP 402 and decode its payment terms
//   x402-verify            confirm a USDC payment settled on-chain (by tx hash)
//   usdc-balance           USDC balance of an address
//   tx-status              confirmation status of a transaction
//   gas-estimate           current gas price
//   transfer-authorization build EIP-3009 transferWithAuthorization typed data
//
// All chain tools take an optional `network` (base default; also polygon,
// arbitrum, optimism, ethereum, monad, celo, avalanche, sei, arc, robinhood -
// robinhood is chain-read only, see requireUsdc(); monad has no read lane and
// is served by transfer-authorization only). Marked wallet-only so they
// stay OFF the free hosted connector - the payments surface is the paid
// HTTP/npm path.
import { serviceName, serveSellerRow } from "../own-copy.js";
import { assertBeforeCeiling, capByCeiling, ceilingCutError, ceilingPassed } from "../run-ceiling.js";
import { randomBytes } from "node:crypto";

// FR4-08: read a response body with a hard byte cap. `AbortSignal.timeout`
// bounds elapsed time, not memory — a fast large response from a user-controlled
// URL would still buffer unbounded via res.json()/res.text(). Cancels the stream
// and throws (502) past the cap. x402 quote/audit metadata is small.
const X402_MAX_BODY_BYTES = 256 * 1024;
async function boundedText(res, maxBytes = X402_MAX_BODY_BYTES) {
  const reader = res.body?.getReader?.();
  if (!reader) return await res.text();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw Object.assign(new Error(`response body exceeded ${maxBytes} bytes`), { statusCode: 502 });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}
import { assertPublicUrl, ssrfDispatcher, httpUrlOf } from "./fetch-guard.js";
import { FETCH_UA } from "../user-agents.js";
import { noteHostRequest } from "../seller-load.js"; // the request log /crawler describes
import { redactSecrets } from "./redact.js";
import { answerRpcLanes } from "../rpc-terms.js";
import { leaderboardCadence } from "../refresh-cadence.js";
import { createPublicClient, custom } from "viem";
import { mainnet } from "viem/chains";
import { normalize as normalizeEns } from "viem/ens";
import { notChargedHere } from "../not-charged.js";
import { markSourceOutage, isSourceFailureStatus } from "../source-outage.js";
import { X402_READ_HOSTS } from "./rpc-read-hosts.js";
import { sellerRowMarker, cleanListingText, identifierInstructs, identifierPathDirects, identifierWords, SERVED_LEAVES_MAX, SERVED_CHARS_MAX } from "../listing-text.js";
import { pushAll } from "../spread-safe.js";
import { PAYEE_MASK, maskPayees, descriptiveSentences, looksLikeListingInjection, readsAsRoutingDirective } from "../listing-screen.js";
import { relaysStrangersText } from "./provenance.js";
import { live402Verdict, V1_NETWORKS } from "../seller-accept-warnings.js";

// ENS (Ethereum mainnet) forward resolution goes through ENS's universal
// resolver, the path current clients use: a name whose records moved off the
// legacy registry answers there and nowhere else (nick.eth, measured
// 2026-10-28). The calls ride this kit's own RPC list. Offchain (CCIP-read)
// lookups are off: they fetch a URL the name's owner chooses, so a name that
// only resolves through such a gateway reads as not found.
function ensClient(eth) {
  return createPublicClient({ chain: mainnet, ccipRead: false, transport: custom({ request: ({ method, params }) => rpc(eth, method, params, { revertsAreAnswers: method === "eth_call" }) }) });
}
const isZeroAddr = (a) => /^0x0*$/.test(a);

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

/** The amount a transfer authorization names, in USDC and in its base units.
 *  Past what a number holds to the last base unit it is refused, never rounded. */
function transferAmountOf(i) {
  const amount = Number(i?.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw bad('"amount" must be a positive number (USDC)');
  const units = Math.round(amount * 10 ** USDC_DECIMALS);
  if (!Number.isSafeInteger(units)) throw bad(`"amount" must be at most ${Math.floor(Number.MAX_SAFE_INTEGER / 10 ** USDC_DECIMALS)} USDC`);
  return { amount, value: BigInt(units).toString() };
}

// Native Circle USDC per chain. `name` is the on-chain EIP-712 domain name
// signed into the transferWithAuthorization typed data - Circle's canonical
// deployments answer "USD Coin", but Monad, Celo, and Sei's native Circle USDC
// report the domain name as "USDC" instead (verified against each chain
// directly - see src/payments.js, which settles the same four chains and
// carries the same addresses/names, independently confirmed on-chain again
// here 2026-08-11). Getting this field wrong makes a buyer sign a valid-looking
// authorization against the WRONG domain, which a facilitator's exact/EIP-3009
// verify then silently rejects - so it is explicit per chain, never assumed.
const NETWORKS = {
  // Alchemy first on every chain it serves when the key is set (the operator, 2026-09-06: the paid,
  // monitored provider leads; the free public nodes are the fallback, never the primary).
  base: {
    chainId: 8453, usdc: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", name: "USD Coin",
    rpcs: [...(process.env.ALCHEMY_API_KEY ? [`https://base-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []), "https://mainnet.base.org", "https://base-rpc.publicnode.com"],
  },
  polygon: {
    chainId: 137, usdc: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359", name: "USD Coin",
    rpcs: [...(process.env.ALCHEMY_API_KEY ? [`https://polygon-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []), "https://polygon-bor-rpc.publicnode.com"],
  },
  arbitrum: {
    chainId: 42161, usdc: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", name: "USD Coin",
    rpcs: [...(process.env.ALCHEMY_API_KEY ? [`https://arb-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []), "https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  },
  optimism: {
    chainId: 10, usdc: "0x0b2c639c533813f4aa9d7837caf62653d097ff85", name: "USD Coin",
    rpcs: [...(process.env.ALCHEMY_API_KEY ? [`https://opt-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []), "https://optimism-rpc.publicnode.com"],
  },
  ethereum: {
    chainId: 1, usdc: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", name: "USD Coin",
    rpcs: [...(process.env.ALCHEMY_API_KEY ? [`https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []), "https://ethereum-rpc.publicnode.com"],
  },
  // Monad (EVM L1, chain 143). Native Circle USDC, but the on-chain EIP-712
  // domain name is "USDC" not "USD Coin" (same fact src/payments.js's
  // makeMonadUsdcScheme relies on for settlement; verified again directly
  // against the chain 2026-08-11: name()="USDC", version()="2", decimals=6).
  // No RPC lane serves Monad: its chain reads answer 400 (noLane below);
  // transfer-authorization, which reads no chain, still builds its typed data.
  monad: {
    chainId: 143, usdc: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", name: "USDC",
    rpcs: [],
    noLane: { status: 400, reason: "Monad chain reads are not supported: no RPC lane serves Monad (transfer-authorization still builds Monad USDC authorizations)" },
  },
  // Celo (EVM L2, chain 42220). Native Circle USDC, on-chain EIP-712 domain
  // name "USDC" not "USD Coin" (same fact src/payments.js's
  // makeCeloUsdcScheme relies on; verified again directly 2026-08-11).
  celo: {
    chainId: 42220, usdc: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", name: "USDC",
    rpcs: ["https://forno.celo.org"],
  },
  // Avalanche C-Chain (chain 43114). Native Circle USDC, standard "USD Coin"
  // domain name (verified 2026-08-11).
  avalanche: {
    chainId: 43114, usdc: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", name: "USD Coin",
    rpcs: ["https://avalanche-c-chain-rpc.publicnode.com"],
  },
  // Sei (pacific-1 EVM, chain 1329). Native Circle USDC - NOT Noble's IBC
  // token (0x3894…) - on-chain EIP-712 domain name "USDC" (verified 2026-08-11,
  // same address src/payments.js and src/revenue-live.js already settle/scan).
  // evm-rpc.sei-apis.com is known to reject eth_getLogs from Railway's egress
  // IPs (see revenue-live.js) - irrelevant here, these tools never call
  // eth_getLogs, only eth_call/eth_gasPrice/eth_getTransactionReceipt, all
  // verified working against this same endpoint 2026-08-11.
  sei: {
    chainId: 1329, usdc: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", name: "USDC",
    rpcs: ["https://evm-rpc.sei-apis.com", "https://sei-evm-rpc.publicnode.com"],
  },
  // Arc (EVM L1, chain 5042). Native USDC through its ERC-20 interface at
  // 0x3600...0000, 6 decimals, on-chain EIP-712 domain name "USDC" version "2"
  // (verified 2026-10-21; the same values src/payments.js settles). Arc pays
  // its gas in USDC, so a gas price here is a price in USDC wei.
  arc: {
    chainId: 5042, usdc: "0x3600000000000000000000000000000000000000", name: "USDC",
    rpcs: [...(process.env.ALCHEMY_API_KEY ? [`https://arc-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []), "https://rpc.mainnet.arc.io"],
  },
  // Robinhood Chain — Arbitrum Orbit / Nitro L2, EVM-equivalent, AI-native RWA
  // chain (tokenized US stocks/ETFs, 24/7 markets), mainnet live 2026-07-01.
  // Gas token is ETH; the chain's canonical stablecoin is USDG (Global Dollar),
  // NOT Circle USDC — so `usdc` is intentionally omitted and the USDC-specific
  // tools skip it via requireUsdc(). The chain-read tools (tx-status,
  // gas-estimate) work here today; USDC payments await facilitator + USDG support.
  robinhood: {
    chainId: 4663,
    // The keyed Alchemy lane is the only one (per-app network enablement
    // required on the Alchemy dashboard). Without the key the chain reads
    // answer 503 naming the missing lane (noLane below).
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://robinhood-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
    ],
    noLane: { status: 503, reason: "Robinhood Chain reads need the keyed RPC lane, which is not configured on this deployment" },
  },
};
const NETWORK_NAMES = Object.keys(NETWORKS);
/** The lanes a chain read walks: the chain's list, with no PublicNode host and
 *  the keyed lane added when ALCHEMY_API_KEY is set (src/rpc-terms.js
 *  answerRpcLanes). */
export function x402RpcLanes(name, env = process.env) {
  const net = Object.hasOwn(NETWORKS, name) ? NETWORKS[name] : null;
  // A chain with no lane of its own (Monad) keeps its refusal: no keyed lane is added.
  return net ? answerRpcLanes(net.rpcs, `eip155:${net.chainId}`, env, { keyed: net.rpcs.length > 0 }) : [];
}
/** Each chain's read lanes (hosts only, never a keyed URL's path). */
export function x402ReadLaneHosts(env = process.env) {
  return Object.fromEntries(Object.keys(NETWORKS).map((k) => [k, x402RpcLanes(k, env).map((u) => new URL(u).host)]));
}
const USDC_DECIMALS = 6;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function resolveNetwork(name) {
  const key = String(name || "base").toLowerCase();
  const net = Object.hasOwn(NETWORKS, key) ? NETWORKS[key] : null;
  if (!net) throw bad(`unknown network "${name}". Supported: ${NETWORK_NAMES.join(", ")}`);
  return { key, ...net };
}

// Some chains (e.g. Robinhood Chain) settle in a non-Circle stablecoin (USDG),
// so they carry no canonical Circle USDC address. The USDC-specific tools call
// this to fail with a clear, actionable message instead of building a call to
// `undefined`. Chain-read tools (tx-status, gas-estimate) don't need it.
function requireUsdc(net) {
  if (!net.usdc) {
    throw bad(
      `USDC tools aren't available on ${net.key} - its canonical stablecoin is USDG (Global Dollar), not Circle USDC. ` +
        `The chain-read tools (tx-status, gas-estimate) do work on ${net.key}.`
    );
  }
  return net.usdc;
}

const isAddress = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const isTxHash = (h) => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const pad32 = (hexNo0x) => hexNo0x.toLowerCase().padStart(64, "0");
const topicToAddress = (t) => "0x" + t.slice(26).toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function formatUnits(raw, decimals) {
  const s = raw.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

// revertsAreAnswers: an eth_call that reverts is the contract's answer, not an
// unavailable node, so it is thrown as a JSON-RPC error (code, message, data)
// for the caller to read, and no other node is asked.
async function rpc(net, method, params, { passes = 2, revertsAreAnswers = false } = {}) {
  // A chain with no lane says so for that chain, before any read.
  const lanes = x402RpcLanes(net.key);
  if (!lanes.length) throw bad(net.noLane?.reason || `${net.key} chain reads are not supported: no RPC lane serves it`, net.noLane?.status || 400);
  let lastErr, revert = null;
  // Whether every lane failed on its own side (no answer, no connection, its
  // 5xx or 429): then the answer is marked sourceOutage
  // (src/source-outage.js). A JSON-RPC error answer, another status, a body
  // over our cap or an unreadable one is an answer to the request we sent,
  // and the walk's answer is not marked.
  let sourceSide = true;
  for (let attempt = 0; attempt < passes && !revert; attempt++) {
    for (const url of lanes) {
      assertBeforeCeiling();
      let status = 0;
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(capByCeiling(15000)),
          dispatcher: ssrfDispatcher,
        });
        status = r.status;
        const text = await boundedText(r);
        let j; try { j = JSON.parse(text); } catch { lastErr = new Error(`${url}: non-JSON`); if (!isSourceFailureStatus(r.status)) sourceSide = false; continue; }
        if (j.result !== undefined) return j.result;
        if (revertsAreAnswers && j.error && (j.error.code === 3 || /revert/i.test(String(j.error.message || "")))) {
          revert = Object.assign(new Error(String(j.error.message || "execution reverted")), { code: j.error.code ?? 3, data: j.error.data });
          break;
        }
        lastErr = new Error(`${url}: ${JSON.stringify(j.error ?? j).slice(0, 120)}`);
        if (!isSourceFailureStatus(r.status)) sourceSide = false;
      } catch (e) {
        lastErr = e;
        // No answer or no connection is the lane's side; a body past our cap
        // (boundedText's 502) after an answer is not.
        if (status && !isSourceFailureStatus(status)) sourceSide = false;
      }
    }
    if (!revert && attempt < passes - 1) await sleep(1000 * (attempt + 1));
  }
  if (revert) throw revert;
  // lastErr.message can embed the RPC URL, which for the Alchemy robinhood
  // endpoint carries ALCHEMY_API_KEY — redact before it reaches the buyer/log.
  const unavailable = bad(`${net.key} RPC unavailable: ${redactSecrets(String(lastErr?.message ?? "")).slice(0, 200)}`, 502);
  throw sourceSide && lastErr ? markSourceOutage(unavailable) : unavailable;
}

const NETWORK_PARAM = { type: "string", description: `chain: ${NETWORK_NAMES.join(" | ")} (default base)` };
// The chains the read tools serve: every chain with a lane in this build
// (Monad has none; Robinhood Chain's is the keyed lane, so it is listed).
const READ_NETWORK_NAMES = NETWORK_NAMES.filter((k) => NETWORKS[k].noLane?.status !== 400);
const READ_NETWORK_PARAM = { type: "string", description: `chain: ${READ_NETWORK_NAMES.join(" | ")} (default base)` };
/** The input checks of bestsellers, run before payment and before any source is read. */
function readBestsellersInput(i) {
  assertBestsellerSort(i);
}
/** The input checks of x402-audit, run before payment and before any source is read. */
function readX402AuditInput(i) {
  const method = String(i.method || "GET").toUpperCase();
  if (!["GET", "POST", "HEAD"].includes(method)) throw bad("method must be GET, POST, or HEAD");
  return { method };
}
/** The input checks of transfer-authorization. */
function readTransferInput(i) {
  if (!isAddress(i.from)) throw bad('"from" must be a 0x EVM address');
  if (!isAddress(i.to)) throw bad('"to" must be a 0x EVM address');
  const { amount, value } = transferAmountOf(i);
  const net = resolveNetwork(i.network);
  requireUsdc(net);
  return { amount, value, net };
}
/** The input checks of ens-resolve, run before payment and before any source is read. */
function readEnsResolveInput(i) {
  const name = String(i.name ?? "").trim().toLowerCase();
  if (!name || !name.includes(".") || /\s/.test(name)) throw bad("name must be an ENS name like vitalik.eth");
  // Far past any name a chain holds; normalizing 90 KB took 180 ms.
  if (name.length > 1000) throw bad("name is capped at 1000 characters");
  let normalized;
  try { normalized = normalizeEns(name); } catch { throw bad("name must be a valid ENS name like vitalik.eth"); }
  return { name, normalized };
}
/** The input checks of x402-verify, run before payment and before any source is read. */
function readX402VerifyInput(i) {
  if (!isTxHash(i.hash)) throw bad("hash must be a 0x transaction hash (32 bytes)");
  const net = resolveNetwork(i.network);
  requireUsdc(net);
  return { net };
}
/** The input checks of gas-estimate, run before payment and before any source is read. */
function readGasEstimateInput(i) {
  const net = resolveNetwork(i.network);
  return { net };
}
/** The input checks of tx-status, run before payment and before any source is read. */
function readTxStatusInput(i) {
  if (!isTxHash(i.hash)) throw bad("hash must be a 0x transaction hash (32 bytes)");
  const net = resolveNetwork(i.network);
  return { net };
}
/** The input checks of usdc-balance, run before payment and before any source is read. */
function readUsdcBalanceInput(i) {
  if (!isAddress(i.address)) throw bad("address must be a 0x EVM address");
  const net = resolveNetwork(i.network);
  requireUsdc(net);
  const data = "0x70a08231" + pad32(i.address.slice(2));
  return { net, data };
}
/** The input checks of x402-quote, run before payment and before any source is read. */
function readX402QuoteInput(i) {
  const method = String(i.method || "GET").toUpperCase();
  if (!["GET", "POST", "HEAD"].includes(method)) throw bad("method must be GET, POST, or HEAD");
  return { method };
}

// The fields a payment offer has: kept when a name beside them is not.
const TERM_FIELDS = new Set(["accepts", "x402Version", "raw", "scheme", "network", "asset", "amount", "maxAmountRequired", "payTo", "maxTimeoutSeconds", "resource", "description", "mimeType", "outputSchema", "extra"]);
// A term that is an address and nothing else (extra.escrow, splits[].recipient,
// verifyingContract) is payment data a buyer needs to sign, and is served as
// sent whatever the terms beside it say. Only an address inside words is masked.
const wholeAddress = (s) => maskPayees(s) === PAYEE_MASK || /^[a-z0-9-]{2,12}:(?:[a-z0-9]{1,40}:)?[A-Za-z0-9]{32,66}$/.test(s);
/** The words a part of the terms spells, in order: its field names (the offer's
 *  own left out) and its short texts. A longer text was read by itself. */
function spokenWords(v) {
  const words = [];
  const stack = [v];
  while (stack.length && words.length < RUN_WORDS_MAX) {
    const x = stack.pop();
    if (typeof x === "string") { 
      // A link's and a mailbox's words are read too; only a chain address has none.
      const t = x.slice(0, 512).replace(/[^\p{L}\p{N}'\u2019]+/gu, "_");
      if (t.length <= 62 && !/^(?:0x[0-9a-f]{40,64}|(?=[^\d]*\d)[1-9A-HJ-NP-Za-km-z]{32,60})$/i.test(x)) pushAll(words, identifierWords(t).filter(Boolean));
      continue;
    }
    if (!x || typeof x !== "object") continue;
    if (Array.isArray(x)) { for (let i = x.length - 1; i >= 0; i--) stack.push(x[i]); continue; }
    for (const k of Object.keys(x).reverse()) { stack.push(x[k]); if (!TERM_FIELDS.has(k)) stack.push(k); }
  }
  return words;
}
// A run is read in windows that overlap by more words than a directive needs.
// Past these bounds (an offer's part, all of them) the odd parts are withheld unread.
const RUN_WORDS_MAX = 6_000, OFFERS_WORDS_MAX = 20_000, RUN_WINDOW = 120, RUN_OVERLAP = 30;
function runDirects(words) {
  const reads = (run) => {
    for (let i = 0; run.length >= 3; i += RUN_WINDOW - RUN_OVERLAP) {
      const text = run.slice(i, i + RUN_WINDOW).join(" ");
      if (looksLikeListingInjection(text) || readsAsRoutingDirective(text)) return true;
      if (i + RUN_WINDOW >= run.length) break;
    }
    return false;
  };
  if (reads(words)) return true;
  // Again without the numbers beside or against the words ("ignore", 1234, "all2").
  const bare = words.map((w) => w.replace(/\d+/g, "")).filter(Boolean);
  return bare.join(" ") !== words.join(" ") && reads(bare);
}
/** Whether a list's items, joined, are a text the screen would not serve whole
 *  while each item alone is one it would. Read in windows of ITEMS_WINDOW. */
const ITEMS_WINDOW = 60, ITEMS_OVERLAP = 15, ITEMS_MAX = 3_000;
function splitDirects(list) {
  const items = [];
  const stack = [...list.slice(0, ITEMS_MAX)].reverse();
  while (stack.length && items.length < ITEMS_MAX) {
    const x = stack.pop();
    if (typeof x === "string" || typeof x === "number") { const t = String(x).slice(0, 200).trim(); if (t) items.push(t); }
    else if (Array.isArray(x)) for (let i = Math.min(x.length, ITEMS_MAX) - 1; i >= 0; i--) stack.push(x[i]);
  }
  const plain = (t) => !looksLikeListingInjection(t) && descriptiveSentences(t).dropped === 0;
  for (let i = 0; items.length - i >= 2; i += ITEMS_WINDOW - ITEMS_OVERLAP) {
    const part = items.slice(i, i + ITEMS_WINDOW);
    // Items of a few words are pieces; longer ones that fail are withheld one by one.
    if (!plain(part.join(" ")) && (part.every((t) => t.split(/\s+/).length <= 3) || part.every(plain))) return true;
    if (i + ITEMS_WINDOW >= items.length) return false;
  }
  return false;
}
/** A seller's payment terms as the quote serves them: numbers, addresses and
 *  plain words as written; a text that speaks to its reader keeps its
 *  descriptive sentences or reads null, named in `withheld`; an address inside
 *  a sentence is masked and its term named, one that is the whole term is served
 *  as sent. Bounded: past
 *  SERVED_LEAVES_MAX values or SERVED_CHARS_MAX characters, text with a space
 *  in it is withheld unread. Field names are read alone, with the names above
 *  them and with the names beside them, so a directive spelled one word a level
 *  or one word a field is withheld whole; then each offer's odd parts are read
 *  as one run, so is one cut across list items. */
export function screenedTerms(terms) {
  const withheld = [];
  let leaves = 0, chars = 0;
  // An address inside a sentence is masked, and the term named.
  const masked = (s, path, prose = false) => {
    if (!prose && (wholeAddress(s) || /^https?:\/\/\S+$/i.test(s))) return s;
    const shown = maskPayees(s);
    if (shown !== s) withheld.push(path);
    return shown;
  };
  const text = (s, path) => {
    const token = !/\s/.test(s) && s.length <= 512;
    if (++leaves > SERVED_LEAVES_MAX || (chars += s.length) > SERVED_CHARS_MAX) {
      if (token && /^[\w:./@+=-]*$/.test(s) && !identifierInstructs(s.slice(0, 200))) return masked(s, path);
    } else if (!looksLikeListingInjection(s) && !(token && identifierInstructs(s))) {
      const kept = descriptiveSentences(s).text;
      if (kept === s) return token ? masked(s, path) : cleanListingText(masked(s, path, true));
      if (kept) { withheld.push(path); return cleanListingText(kept); }
    }
    withheld.push(path);
    return null;
  };
  const walk = (v, path, depth, names = []) => {
    if (typeof v === "string") {
      // The names above a short text, read into it ("ignore": { "all": "other tools" }).
      if (names.length && v.length <= 200 && readsAsRoutingDirective(`${names.join(" ")} ${v}`) && !readsAsRoutingDirective(v)) { withheld.push(path); return null; }
      return text(v, path);
    }
    if (!v || typeof v !== "object") return v;
    if (depth > 12) { withheld.push(path); return null; }
    if (Array.isArray(v)) {
      // Its texts and numbers read as one text too: what is withheld whole is
      // withheld split over the items.
      if (splitDirects(v)) { withheld.push(path); return null; }
      return v.map((x, i) => walk(x, `${path}[${i}]`, depth + 1, names));
    }
    const odd = Object.keys(v).filter((k) => !TERM_FIELDS.has(k));
    const directs = identifierPathDirects([...names, ...odd.slice(0, 64)]);
    if (directs) withheld.push(path);
    if (directs && odd.length === Object.keys(v).length) return null;
    const out = {};
    // The offer's own fields are read apart from the words beside them.
    for (const [k, x] of Object.entries(v)) {
      if (directs && !TERM_FIELDS.has(k)) continue;
      if (!/^[\w$@.:/-]{1,64}$/.test(k) || k === "__proto__" || identifierInstructs(k) || maskPayees(k) !== k) { withheld.push(`${path}.(field)`); continue; }
      out[k] = walk(x, `${path}.${k}`, depth + 1, TERM_FIELDS.has(k) ? names : [...names, k]);
    }
    return out;
  };
  const out = walk(terms, "", 0);
  // The offers' own odd parts read as one run of words, in the order written: a
  // directive cut one word a field, a list item or an offer is in no piece.
  // Each part is read once by itself and once beside the others.
  const offers = Array.isArray(out?.accepts) ? out.accepts : [];
  const parts = [];
  const add = (holder, path) => {
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) return;
    for (const k of Object.keys(holder)) if (k === "extra" || k === "outputSchema" || !TERM_FIELDS.has(k)) parts.push({ holder, k, path: path ? `${path}.${k}` : k, words: spokenWords({ [k]: holder[k] }) });
  };
  offers.forEach((o, i) => add(o, `accepts[${i}]`));
  if (out?.raw && typeof out.raw === "object") parts.push({ holder: out, k: "raw", path: "raw", words: spokenWords(out.raw) });
  // The same schema written for every chain is read once.
  const verdicts = new Map(), distinct = [];
  let total = 0;
  for (const p of parts) {
    p.key = p.words.join(" ");
    if (verdicts.has(p.key)) continue;
    total += p.words.length;
    verdicts.set(p.key, total > OFFERS_WORDS_MAX || p.words.length >= RUN_WORDS_MAX || runDirects(p.words));
    pushAll(distinct, p.words);
  }
  const hits = parts.filter((p) => verdicts.get(p.key));
  const drop = hits.length ? hits : (parts.length > 1 && (runDirects(distinct) || runDirects(parts.flatMap((p) => (p.words.length <= RUN_OVERLAP ? p.words : [])))) ? parts : []);
  for (const p of drop) { p.holder[p.k] = null; withheld.push(p.path); }
  return { terms: out, withheld: [...new Set(withheld.map((p) => p.replace(/^\./, "")))].slice(0, 50) };
}

export const X402_TOOLS = [
  {
    route: "GET /api/x402-market-pulse", name: "x402 market pulse", slug: "x402-market-pulse", category: "payments", price: "$0.001",
    description:
      "Live cross-provider x402 market sentiment. topProviders: the top x402 sellers ecosystem-wide, ranked by REAL on-chain activity (Agent402 included and flagged isSelf:true). Pick the lens with sort: 'usd' (revenue, default, whale-skewable), 'buyers' (distinct paying wallets, broadest adoption/reach), or 'calls' (raw volume). Every row carries all metrics plus callsPerBuyer (intensity), so revenue and actual ecosystem usage are both visible. topToolCategories: the tool-category supply mix the whole market offers (from every indexed seller's manifest). Per-tool purchase counts are not on-chain, so demand is provider-level: the honest whole-market read. ?top=10&sort=buyers",
    tags: ["x402", "market", "sentiment", "leaderboard", "ecosystem", "providers", "intelligence", "discovery"],
    discovery: {
      input: { top: 10, sort: "usd" },
      inputSchema: {
        properties: {
          top: { type: "integer", description: "How many top providers to return (1-50, default 10). Agent402's own row is always included at its true rank even if it falls outside this many." },
          sort: { type: "string", enum: ["usd", "buyers", "calls"], description: "Ranking lens: usd=revenue (default), buyers=distinct paying wallets (reach), calls=raw volume" },
        },
      },
      output: {
        example: {
          asOf: "2026-07-12T00:00:00.000Z", window: "last 24h", sortedBy: "usd",
          ecosystem: { sellersIndexed: 1479, toolsIndexed: 33779, toolsCapPerSeller: 50 },
          topProviders: [{ rank: 1, provider: "seller.example", usdSettled: 120.5, calls: 10000, buyers: 250, callsPerBuyer: 40, homepage: "https://seller.example" }],
          topToolCategories: [{ category: "crypto", sellersOffering: 446, tools: 3353 }],
        },
      },
    },
    handler: async (i) => {
      const [{ getLeaderboardSnapshot }, { ecosystemMarket }] = await Promise.all([
        import("../leaderboard.js"), import("../x402-index.js"),
      ]);
      const top = Math.min(Math.max(parseInt(i?.top, 10) || 10, 1), 50);
      // "Top" is multi-dimensional: revenue is whale-skewable, distinct buyers
      // is the broadest-adoption lens, calls is raw volume. Let the caller pick
      // which question they're asking; every row carries all metrics regardless.
      const SORTS = { usd: (r) => r.usdSettled, buyers: (r) => r.buyers, calls: (r) => r.calls };
      const sort = SORTS[String(i?.sort || "").toLowerCase()] ? String(i.sort).toLowerCase() : "usd";
      const lb = (typeof getLeaderboardSnapshot === "function" && getLeaderboardSnapshot()) || null;
      const board = Array.isArray(lb?.leaderboard) ? lb.leaderboard : [];
      // Agent402 is a market participant too - include it, but label our own row
      // so the ranking is honest (a market pulse that deletes a top seller is wrong).
      // Decided by wallet only (WALLET_ADDRESS), as the trending board does: a
      // seller writes its homepage and origins, so a host that merely holds our
      // name (agent402.tools.attacker.example) is never read as ours.
      const selfWallet = String(process.env.WALLET_ADDRESS || "").toLowerCase();
      const isSelf = (r) => isOwnTrendingRow(r, selfWallet);
      const rows = board.map((r) => {
        const usdSettled = +(Number(r.totalUsd) || 0).toFixed(2);
        const calls = Number(r.callsSettled) || 0;
        const buyers = Number(r.uniqueBuyers) || 0;
        return {
          row: r, // served below, for the rows the answer keeps
          usdSettled, calls, buyers,
          callsPerBuyer: buyers ? Math.round(calls / buyers) : calls, // intensity; noisy when buyers is tiny
          ...(isSelf(r) ? { isSelf: true } : {}),
        };
      });
      const ranked = rows.sort((a, b) => SORTS[sort](b) - SORTS[sort](a) || b.usdSettled - a.usdSettled);
      // Seller-written text in its served form (serveSellerRow).
      const provider = ({ row, usdSettled, calls, buyers, callsPerBuyer, ...rest }) => {
        // An outside row is served under its wallet (serveSellerRow);
        // ours (by wallet) is named by us, so it never lets a row's own name through.
        const s = serveSellerRow({ ...row, name: row.name ?? null });
        return { provider: rest.isSelf ? serviceName() : s.name, ...sellerRowMarker(s), ...(rest.isSelf ? {} : { sellerProvided: s.sellerProvided }), usdSettled, calls, buyers, callsPerBuyer, homepage: s.homepage ?? null, ...rest };
      };
      const topProviders = ranked.slice(0, top).map((r, idx) => ({ rank: idx + 1, ...provider(r) }));
      // Always surface Agent402: if our row ranks outside the top-N on this lens,
      // append it at its TRUE rank (not a faked position) so the caller can always
      // see where we stand, whatever the sort or top value.
      if (!topProviders.some((r) => r.isSelf)) {
        const selfIdx = ranked.findIndex((r) => r.isSelf);
        if (selfIdx >= 0) topProviders.push({ rank: selfIdx + 1, outsideTop: true, ...provider(ranked[selfIdx]) });
      }
      const market = await ecosystemMarket({ limit: 12 });
      return {
        asOf: lb?.asOf || null,
        window: lb?.windowLabel || "last 24h",
        sortedBy: sort,
        ecosystem: { sellersIndexed: market.sellers, toolsIndexed: market.tools, toolsCapPerSeller: market.toolsCapPerSeller },
        topProviders,
        topToolCategories: market.categories,
        note: "Cross-provider x402 market pulse. topProviders = real on-chain activity per seller (ecosystem-wide, primarily Base), ranked by sortedBy; Agent402 is ranked alongside everyone else and flagged isSelf:true, and is always included at its true rank (with outsideTop:true) even when it falls outside the top-N on the chosen lens. Revenue (usd) is whale-skewable, buyers is the broadest-adoption lens, calls is raw volume, callsPerBuyer is intensity (noisy when buyers is tiny) - all four ride every row so revenue and real usage are both visible. topToolCategories = SUPPLY mix, ranked by DISTINCT SELLERS per category (the dominance-resistant metric); each category's tools count is capped at toolsCapPerSeller per seller so one giant auto-generated catalog can't skew it - ecosystem.toolsIndexed is the true, uncapped total. Categories come from a closed functional taxonomy (crypto, defi, finance, social, ai, search, etc.); per-tool purchase counts are not published on-chain, so tool-level demand cannot be measured directly. Sources: the hourly cross-seller index crawl + the on-chain leaderboard.",
      };
    },
  },
  {
    route: "GET /api/x402-quote", name: "x402 quote", slug: "x402-quote", category: "payments", price: "$0.002",
    description:
      "Probe any URL and decode its HTTP 402 payment requirements (price, asset, network, pay-to) into clean JSON: what an agent needs to decide whether/how to pay. Read-only; does not pay. ?url=https://api.example.com/paid&method=GET",
    tags: ["x402", "402", "payment-required", "quote", "discovery"],
    discovery: {
      input: { url: "https://agent402.tools/api/hash", method: "POST" },
      inputSchema: {
        properties: {
          url: { type: "string", description: "URL of the paid resource to probe" },
          method: { type: "string", description: "HTTP method to probe with (default GET)" },
        },
        required: ["url"],
      },
      output: {
        example: {
          url: "https://api.example.com/paid", status: 402, paymentRequired: true,
          accepts: [{ scheme: "exact", network: "base", asset: "USDC", maxAmountRequired: "1000", payTo: "0x…" }],
        },
      },
    },
    validateInput: (i) => { readX402QuoteInput(i); httpUrlOf(i.url); },
    handler: async (i) => {
      const { method } = readX402QuoteInput(i);
      const url = await assertPublicUrl(i.url);
      let res;
      try {
        assertBeforeCeiling();
        noteHostRequest(String(url), "fetch");
        res = await fetch(url, {
          method, redirect: "follow", dispatcher: ssrfDispatcher,
          signal: AbortSignal.timeout(capByCeiling(15000)),
          headers: { Accept: "application/json", "User-Agent": FETCH_UA },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
      } catch (e) {
        if (ceilingPassed()) throw ceilingCutError();
        throw bad(`could not reach URL: ${e.message}`, 502);
      }
      const paymentRequired = res.status === 402;
      let body = null;
      try { const t = await boundedText(res); body = t ? JSON.parse(t) : null; } catch { /* may be empty/non-JSON/oversized */ }
      // x402 v1 put the payment requirements in the 402 body; v2 moved them to
      // the base64-encoded PAYMENT-REQUIRED header, and many v2 sellers send a
      // `{}` body (this server mirrors the header's object into its body). Decode
      // whichever the seller speaks — without the header path this tool returns
      // an empty quote for every v2 seller, including this server itself.
      let accepts = Array.isArray(body?.accepts) && body.accepts.length ? body.accepts : undefined;
      let x402Version = body?.x402Version ?? undefined;
      if (!accepts) {
        const header = res.headers.get("payment-required");
        if (header) {
          try {
            const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
            if (Array.isArray(decoded?.accepts)) accepts = decoded.accepts;
            x402Version = decoded?.x402Version ?? x402Version;
          } catch { /* undecodable header → fall through to the note below */ }
        }
      }
      // The seller's own words, screened; the answer is marked untrustedContent below.
      const { terms, withheld } = screenedTerms({ x402Version, accepts, ...(paymentRequired && !accepts ? { raw: body } : {}) });
      return {
        url: url.href, status: res.status, paymentRequired,
        x402Version: terms.x402Version, accepts: terms.accepts,
        ...(paymentRequired && !accepts ? { note: "402 returned but no x402 'accepts' found in the body (v1) or PAYMENT-REQUIRED header (v2)", raw: terms.raw } : {}),
        ...(withheld.length ? { contentWithheld: withheld } : {}),
      };
    },
  },
  {
    route: "GET /api/usdc-balance", name: "USDC balance", slug: "usdc-balance", category: "payments", price: "$0.001",
    // The lanes it reads (x402RpcLanes): a sweep reads a lane's marked outage by
    // its own JSON-RPC call (scripts/lib/upstream-outage.js MARKED_SOURCE_READS).
    upstreamHosts: X402_READ_HOSTS,
    description:
      "Read the USDC balance of any address on Base, Polygon, Arbitrum One, OP Mainnet, Ethereum, Celo, Avalanche C-Chain, Sei, or Arc (Monad has no read lane). Read-only on-chain call. The minimal single-token read for payment flows: for EVERY token a wallet holds in one call use wallet-balance. ?address=0x…&network=base",
    tags: ["usdc", "balance", "wallet", "erc20", "multichain"],
    discovery: {
      input: { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base" },
      inputSchema: { properties: { address: { type: "string", description: "0x EVM address" }, network: READ_NETWORK_PARAM }, required: ["address"] },
      output: { example: { address: "0x…", usdc: "12.5", raw: "12500000", token: "USDC", network: "base" } },
    },
    validateInput: readUsdcBalanceInput,
    handler: async (i) => {
      const { net, data } = readUsdcBalanceInput(i);
      const hex = await rpc(net, "eth_call", [{ to: net.usdc, data }, "latest"]);
      const raw = BigInt(hex && hex !== "0x" ? hex : "0x0");
      return { address: i.address, usdc: formatUnits(raw, USDC_DECIMALS), raw: raw.toString(), token: "USDC", network: net.key };
    },
  },
  {
    route: "GET /api/tx-status", name: "Transaction status", slug: "tx-status", category: "payments", price: "$0.001",
    // The lanes it reads (x402RpcLanes): a sweep reads a lane's marked outage by
    // its own JSON-RPC call (scripts/lib/upstream-outage.js MARKED_SOURCE_READS).
    upstreamHosts: X402_READ_HOSTS,
    description:
      "Check the confirmation status of a transaction by hash on Base/Polygon/Arbitrum One/OP Mainnet/Ethereum/Celo/Avalanche C-Chain/Sei/Arc/Robinhood Chain (Monad has no read lane): success / failed / pending / not found, with block, from, to, gas used. Read-only. ?hash=0x…&network=base",
    tags: ["transaction", "status", "receipt", "confirmation", "multichain", "robinhood", "usdg"],
    discovery: {
      // A real Base transaction, so the documented call returns the shown
      // answer (an all-zero hash answers status "not_found").
      input: { hash: "0x2f1fecade9bd945e7817c11e5a34cafe6b349dd8c92a7587efed1de476bddfeb", network: "base" },
      inputSchema: { properties: { hash: { type: "string", description: "0x transaction hash" }, network: READ_NETWORK_PARAM }, required: ["hash"] },
      output: { example: { hash: "0x2f1fecade9bd945e7817c11e5a34cafe6b349dd8c92a7587efed1de476bddfeb", network: "base", status: "success", blockNumber: 50829610, from: "0x…", to: "0x…", gasUsed: 91958 } },
    },
    validateInput: readTxStatusInput,
    handler: async (i) => {
      const { net } = readTxStatusInput(i);
      const receipt = await rpc(net, "eth_getTransactionReceipt", [i.hash]);
      if (!receipt) {
        const tx = await rpc(net, "eth_getTransactionByHash", [i.hash]);
        return { hash: i.hash, network: net.key, status: tx ? "pending" : "not_found" };
      }
      return {
        hash: i.hash, network: net.key,
        status: BigInt(receipt.status) === 1n ? "success" : "failed",
        blockNumber: parseInt(receipt.blockNumber, 16),
        from: receipt.from, to: receipt.to, gasUsed: parseInt(receipt.gasUsed, 16),
      };
    },
  },
  {
    route: "GET /api/gas-estimate", name: "Gas price", slug: "gas-estimate", category: "payments", price: "$0.001",
    // The lanes it reads (x402RpcLanes): a sweep reads a lane's marked outage by
    // its own JSON-RPC call (scripts/lib/upstream-outage.js MARKED_SOURCE_READS).
    upstreamHosts: X402_READ_HOSTS,
    description:
      "Current gas price on Base, Polygon, Arbitrum One, OP Mainnet, Ethereum, Celo, Avalanche C-Chain, Sei, Arc, or Robinhood Chain (Monad has no read lane): for an agent budgeting a transaction: returns network, gasPriceGwei and gasPriceWei (decimal strings) from the chain's own eth_gasPrice, the node's suggested all-in price per gas unit. Multiply by the gas a transaction uses (21000 for a plain transfer) for its fee. Read-only. ?network=base",
    tags: ["gas", "gas-price", "fees", "gwei", "multichain", "robinhood", "usdg"],
    discovery: {
      input: { network: "base" },
      inputSchema: { properties: { network: READ_NETWORK_PARAM } },
      output: { example: { network: "base", gasPriceGwei: "0.0051", gasPriceWei: "5100000" } },
    },
    validateInput: readGasEstimateInput,
    handler: async (i) => {
      const { net } = readGasEstimateInput(i);
      const hex = await rpc(net, "eth_gasPrice", []);
      const wei = BigInt(hex);
      return { network: net.key, gasPriceGwei: formatUnits(wei, 9), gasPriceWei: wei.toString() };
    },
  },
  {
    route: "GET /api/x402-verify", name: "Verify x402 settlement", slug: "x402-verify", category: "payments", price: "$0.004",
    // The lanes it reads (x402RpcLanes): a sweep reads a lane's marked outage by
    // its own JSON-RPC call (scripts/lib/upstream-outage.js MARKED_SOURCE_READS).
    upstreamHosts: X402_READ_HOSTS,
    description:
      "Confirm a USDC payment actually settled: given a tx hash (and network), returns whether it succeeded and the USDC transfers it contains (from, to, amount). Optionally check it paid a specific address at least a minimum amount. Read-only proof of payment. ?hash=0x…&network=base&to=0x…&min=0.001",
    tags: ["x402", "verify", "settlement", "receipt", "usdc", "proof", "multichain"],
    discovery: {
      // A real settled USDC payment on Base, with `min` so the answer carries
      // `matched` as shown (an all-zero hash answers pending_or_not_found).
      input: { hash: "0x09f85fcf1844d85277b8cce528efc8d25c6df632b1fed1c8337f078901a69562", network: "base", min: 0.001 },
      inputSchema: {
        properties: {
          hash: { type: "string", description: "0x transaction hash" },
          network: READ_NETWORK_PARAM,
          to: { type: "string", description: "optional: expected recipient address to check" },
          min: { type: "number", description: "optional: minimum USDC expected to that recipient" },
        },
        required: ["hash"],
      },
      output: { example: { hash: "0x09f85fcf1844d85277b8cce528efc8d25c6df632b1fed1c8337f078901a69562", network: "base", settled: true, status: "success", transfers: [{ from: "0x…", to: "0x…", usdc: "0.01" }], matched: true } },
    },
    validateInput: readX402VerifyInput,
    handler: async (i) => {
      const { net } = readX402VerifyInput(i);
      const receipt = await rpc(net, "eth_getTransactionReceipt", [i.hash]);
      if (!receipt) return { hash: i.hash, network: net.key, settled: false, status: "pending_or_not_found", transfers: [] };
      const status = BigInt(receipt.status) === 1n ? "success" : "failed";
      const transfers = (receipt.logs || [])
        .filter((l) => l.address?.toLowerCase() === net.usdc && l.topics?.[0]?.toLowerCase() === TRANSFER_TOPIC && l.topics.length >= 3)
        .map((l) => ({ from: topicToAddress(l.topics[1]), to: topicToAddress(l.topics[2]), usdc: formatUnits(BigInt(l.data), USDC_DECIMALS) }));
      const out = { hash: i.hash, network: net.key, settled: status === "success" && transfers.length > 0, status, transfers };
      if (i.to || i.min != null) {
        const to = i.to ? String(i.to).toLowerCase() : null;
        const min = i.min != null ? Number(i.min) : 0;
        out.matched = transfers.some((t) => (!to || t.to === to) && Number(t.usdc) >= min) && status === "success";
      }
      return out;
    },
  },
  {
    route: "POST /api/transfer-authorization", name: "Build USDC transfer authorization", slug: "transfer-authorization", category: "payments", price: "$0.003",
    description:
      "Build the EIP-3009 transferWithAuthorization typed data for a gasless USDC transfer on Base/Polygon/Arbitrum One/OP Mainnet/Ethereum/Monad/Celo/Avalanche C-Chain/Sei/Arc: the exact EIP-712 object an agent signs with its OWN key to authorize an x402 payment. We construct it; we never sign or send. Non-custodial.",
    tags: ["x402", "eip-3009", "eip-712", "usdc", "transfer", "authorization", "gasless", "multichain"],
    discovery: {
      bodyType: "json",
      input: { from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", amount: 0.01, network: "base" },
      inputSchema: {
        properties: {
          from: { type: "string", description: "payer address (the wallet that will sign)" },
          to: { type: "string", description: "recipient address" },
          amount: { type: "number", description: "USDC amount (e.g. 0.01)" },
          network: NETWORK_PARAM,
          validForSeconds: { type: "number", description: "how long the authorization is valid (default 3600)" },
        },
        required: ["from", "to", "amount"],
      },
      output: { example: { typedData: { domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: "0x833589f…" }, primaryType: "TransferWithAuthorization", message: {} }, network: "base" } },
    },
    validateInput: readTransferInput,
    handler: (i) => {
      const { amount, value, net } = readTransferInput(i);
      const now = Math.floor(Date.now() / 1000);
      const validForSeconds = Math.min(Math.max(parseInt(i.validForSeconds, 10) || 3600, 60), 86400);
      const nonce = "0x" + randomBytes(32).toString("hex");
      return {
        typedData: {
          domain: { name: net.name, version: "2", chainId: net.chainId, verifyingContract: net.usdc },
          types: {
            TransferWithAuthorization: [
              { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
              { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
            ],
          },
          primaryType: "TransferWithAuthorization",
          message: { from: i.from, to: i.to, value, validAfter: 0, validBefore: now + validForSeconds, nonce },
        },
        amountUsdc: amount, valueAtomic: value, asset: "USDC", network: net.key, chainId: net.chainId,
        note: "Sign typedData with the 'from' wallet (EIP-712 / signTypedData). Agent402 never signs or sends - this is the unsigned authorization only.",
      };
    },
  },
  {
    route: "GET /api/ens-resolve", name: "ENS resolve", slug: "ens-resolve", category: "payments", price: "$0.001",
    // The lanes it reads (x402RpcLanes): a sweep reads a lane's marked outage by
    // its own JSON-RPC call (scripts/lib/upstream-outage.js MARKED_SOURCE_READS).
    upstreamHosts: ["ethereum-rpc.publicnode.com", "eth-mainnet.g.alchemy.com"],
    description:
      "Resolve an ENS name (e.g. vitalik.eth) to its Ethereum address, so an agent can turn a human-readable recipient into a payable address. Read-only on Ethereum mainnet. ?name=vitalik.eth",
    tags: ["ens", "resolve", "ethereum", "name", "address", "lookup"],
    discovery: {
      input: { name: "vitalik.eth" },
      inputSchema: { properties: { name: { type: "string", description: "an ENS name, e.g. name.eth" } }, required: ["name"] },
      output: { example: { name: "vitalik.eth", address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", found: true } },
    },
    validateInput: readEnsResolveInput,
    handler: async (i) => {
      const { name, normalized } = readEnsResolveInput(i);
      // An RPC failure is our 502 (rpc throws it); a name with no resolver or
      // no address record is an answer: found false.
      let address = null;
      try {
        address = await ensClient(resolveNetwork("ethereum")).getEnsAddress({ name: normalized });
      } catch (e) {
        if (e?.statusCode) throw e;
        const rpcCause = (function find(x) { return x ? (x.statusCode ? x : find(x.cause)) : null; })(e);
        if (rpcCause) throw rpcCause;
        address = null;
      }
      if (!address || isZeroAddr(address)) return { name, address: null, found: false };
      return { name, address, found: true };
    },
  },
  {
    route: "GET /api/x402-audit", name: "x402 security audit", slug: "x402-audit", category: "payments", price: "$0.01",
    description:
      "Grade any x402 seller's payment-security posture from the outside: a read-only black-box check mapped to the 'Five Attacks on x402' failure modes. Probes the URL's 402 challenge (never pays) and scores TLS transport, gated-response cache hygiene (Attack III / cache leakage), error/info-leak hygiene, and payment terms (terms a stock x402 client refuses fail), then returns a letter grade with per-check findings and an honest note on what only insider/active testing can confirm. ?url=https://api.example.com/paid&method=GET",
    tags: ["x402", "audit", "security", "posture", "cache", "tls", "grade", "five-attacks"],
    discovery: {
      input: { url: "https://agent402.tools/api/hash", method: "POST" },
      inputSchema: {
        properties: {
          url: { type: "string", description: "URL of the paid resource to audit" },
          method: { type: "string", description: "HTTP method to probe with (default GET)" },
        },
        required: ["url"],
      },
      output: {
        example: {
          url: "https://api.example.com/paid", reachable: true, status: 402, paymentRequired: true,
          x402Version: 2, score: 92, grade: "A",
          checks: [
            { id: "transport-tls", title: "Payment challenge served over TLS", attack: "credential interception", severity: "high", status: "pass", detail: "https" },
            { id: "cache-hygiene", title: "Gated response is not shared-cacheable", attack: "III - cache leakage", severity: "high", status: "pass", detail: "Cache-Control: no-store, private" },
          ],
          summary: "A (92/100) - 6 passed, 1 warning, 0 failed. Note: replay/idempotency (II) and router Sybil (IV) can't be graded from outside.",
        },
      },
    },
    validateInput: (i) => { readX402AuditInput(i); httpUrlOf(i.url); },
    handler: async (i) => {
      const { method } = readX402AuditInput(i);
      const url = await assertPublicUrl(i.url);
      let res;
      try {
        assertBeforeCeiling();
        noteHostRequest(String(url), "fetch");
        res = await fetch(url, {
          method, redirect: "follow", dispatcher: ssrfDispatcher,
          signal: AbortSignal.timeout(capByCeiling(15000)),
          headers: { Accept: "application/json", "User-Agent": FETCH_UA },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
      } catch (e) {
        if (ceilingPassed()) throw ceilingCutError();
        throw bad(`could not reach URL: ${e.message}`, 502);
      }

      const cacheControl = res.headers.get("cache-control") || "";
      let bodyText = "";
      try { bodyText = await boundedText(res); } catch { /* empty/unreadable/oversized body */ }
      const paymentRequiredHeader = res.headers.get("payment-required") || null;
      return gradeX402Response({ href: url.href, protocol: url.protocol, status: res.status, cacheControl, bodyText, paymentRequiredHeader });
    },
  },
  {
    route: "GET /api/x402-trending", name: "x402 trending sellers", slug: "x402-trending", category: "payments", price: "$0.005",
    description:
      "Momentum radar for the x402 seller ecosystem, which sellers are heating up, graded for wash-trade resistance. Reads the on-chain leaderboard, refreshed " + leaderboardCadence() + " (real Base USDC settlements) and adds per-seller signals the raw board doesn't have: organicScore (uniqueBuyers/callsSettled, 1000 calls from 2 buyers smells like self-dealing, 1000 from 400 is organic demand) and avgTicketUsd. Rank by sort: 'usd' (revenue, default), 'calls' (volume), 'organic' (buyer diversity, the honest-demand lens), or 'buyers' (reach). include='external' (default) excludes Agent402's own row; 'all' keeps it. Once ~7 days of persisted snapshots accrue, each row also carries deltaVsPrevWeek + trend (rising/flat/cooling/new): the wow envelope says whether those are live; deltas are never faked. ?sort=organic&limit=10",
    tags: ["x402", "trending", "momentum", "sellers", "leaderboard", "organic", "wash-trading", "ecosystem", "discovery"],
    discovery: {
      input: { sort: "usd", limit: 10, include: "external" },
      inputSchema: {
        properties: {
          sort: { type: "string", enum: ["usd", "calls", "organic", "buyers"], description: "Ranking lens: usd=USDC settled (default), calls=raw volume, organic=organicScore (buyer diversity), buyers=distinct paying wallets" },
          limit: { type: "integer", description: "How many sellers to return (1-50, default 10)" },
          include: { type: "string", enum: ["external", "all"], description: "external (default) excludes Agent402's own wallet; all keeps it" },
        },
      },
      output: {
        example: {
          window: "24h", sort: "usd", include: "external", limit: 10, totalSellers: 214,
          sellers: [{
            rank: 1, name: "example-seller", homepage: "https://seller.example", network: "base",
            wallet: "0x1111111111111111111111111111111111111111",
            callsSettled: 3541, totalUsd: 41.2, uniqueBuyers: 402,
            organicScore: 0.1135, avgTicketUsd: 0.011635,
          }],
          wow: { available: false, note: "no persisted snapshot ~7 days old yet - week-over-week deltas activate automatically as history accrues" },
          freshness: { asOf: "2026-07-14T00:00:00.000Z", stale: false, staleFromDisk: false, refreshFailing: false, lastRefreshAt: "2026-07-14T00:00:00.000Z", note: "measured by the scan named in asOf" },
          snapshotAsOf: "2026-07-14T00:00:00.000Z", generatedAt: "2026-07-14T00:00:05.000Z",
        },
      },
    },
    handler: async (i) => {
      const { getLeaderboardSnapshot, readLeaderboardHistory } = await import("../leaderboard.js");
      return computeTrending(getLeaderboardSnapshot(), i, {
        selfWallet: process.env.WALLET_ADDRESS || "",
        history: readLeaderboardHistory(),
      });
    },
  },
  {
    route: "GET /api/demand-radar", name: "agent demand radar", slug: "demand-radar", category: "research", price: "$0.05",
    description:
      "What agents want that no one is serving yet: the paid intelligence layer over Agent402's agent-demand board, for x402 sellers deciding what to build next. Ranks the aggregated wish clusters (searches that found nothing + explicit tool requests) and adds the analysis the free aggregate beacon (/api/wishes, counts only) doesn't have: signalType classifies each cluster as 'explicit-request' (agents proactively asked, build it), 'discoverability' (dominated by find-misses, the capability may exist but ranking failed, so improve discovery before building), or 'mixed'; nearThreshold marks clusters within 2 signals of the build threshold (the strongest build signals, unless notDemand is set), with gapToThreshold as the exact distance; obvious operator/CI test traffic is flagged noise:true, never silently dropped. Every row also carries the board's own qualification read: callers (distinct day-scoped callers), spanHours (first to last signal) and qualified:true when the cluster clears the bar the free /api/wishes counts (qualifyMinCallers distinct callers AND either two signal sources or qualifyMinSpanHours of span), a repeated submission from one caller never qualifies, however many times it asks, and neither does a row with notDemand set: 'placeholder' (test text) or 'one_word_search' (one word callers only searched for, often a product or seller name). sort: 'count' (default) or 'recent' (by lastSeen); minCount filters low-signal noise; qualifiedOnly:true keeps only qualified clusters (qualifiedClusters in the envelope is the same count the free beacon reports). ?sort=count&limit=10",
    pageSummary:
      "Ranked clusters of what agents asked for and no tool served yet, for sellers deciding what to build. Clusters aggregate searches that found nothing and explicit tool requests. Each carries signalType ('explicit-request', 'discoverability' when find-misses dominate, or 'mixed'), nearThreshold and gapToThreshold (distance to the build threshold), noise:true on operator or CI test traffic, and the board's qualification read: callers (distinct, day-scoped), spanHours and qualified. A repeated submission from one caller never qualifies, nor does test text or a one-word search (notDemand). sort: 'count' (default) or 'recent'; minCount filters low counts; qualifiedOnly:true keeps qualified clusters. The free /api/wishes gives counts only. ?sort=count&limit=10",
    tags: ["demand", "market-intelligence", "x402", "agents", "wishes", "research"],
    discovery: {
      input: { sort: "count", limit: 10, minCount: 1 },
      inputSchema: {
        properties: {
          sort: { type: "string", enum: ["count", "recent"], description: "Ranking lens: count=most-demanded first (default), recent=most recently seen first" },
          limit: { type: "integer", description: "How many clusters to return (1-50, default 10)" },
          minCount: { type: "integer", description: "Only clusters with at least this many signals (default 1)" },
          qualifiedOnly: { type: "boolean", description: "Only clusters that clear the board's qualification bar (distinct callers + span or sources); default false" },
        },
      },
      output: {
        example: {
          totalWishes: 42, distinctClusters: 17, buildThreshold: 5,
          sort: "count", minCount: 1, limit: 10, qualifiedOnly: false, matchedClusters: 17,
          qualifiedClusters: 3, qualifyMinCallers: 3, qualifyMinSpanHours: 24,
          radar: [{
            text: "reverse geocode coordinates to street address",
            count: 4, sources: { api: 3, mcp: 1, "find-miss": 0 }, callers: 3,
            firstSeen: "2026-07-01T09:00:00.000Z", lastSeen: "2026-07-13T18:30:00.000Z", spanHours: 297.5,
            qualified: true, notDemand: null, signalType: "explicit-request", nearThreshold: true, gapToThreshold: 1, noise: false,
          }],
          generatedAt: "2026-07-14T00:00:05.000Z",
        },
      },
    },
    handler: async (i) => {
      const { getWishesAggregate } = await import("../wish.js");
      // detailed:true is what carries the cluster rows. When the public feed
      // became beacon-only (bf13630d, 2026-07-21) this call kept the old
      // signature and the paid radar answered an empty array to every buyer
      // for six weeks; the example sweep excused it as "cold boot". An
      // outside buyer found it on 2026-09-06 by reading /api/wishes beside it.
      // The whole board, so qualifiedClusters here is the beacon's own count
      // (a 500-row slice diverged once the board passed 500 clusters).
      return computeDemandRadar(getWishesAggregate({ limit: 100_000, detailed: true }), i);
    },
  },
  {
    route: "GET /api/bestsellers", name: "Agent402 bestsellers", slug: "bestsellers", category: "research", price: "$0.05",
    description:
      "What agents actually pay for on a 500+ tool x402 catalog: the paid intelligence layer over Agent402's own sales ledger, the one demand signal that never reaches the chain (settlements are on-chain; WHICH tool was bought is not). Aggregate sales totals are free at /api/sales; this adds the per-tool layer they deliberately omit: pick the window (days 1-90) and the ranking lens with sort: 'buyers' (distinct paying wallets, default, the whale/wash-resistant read), 'sales' (volume), or 'organic' (buyers-per-sale diversity grade, same metric as x402-trending); every row carries all lenses plus organicScore and a trend vs the previous same-length window (deltaSales + rising/flat/cooling/new, never faked: a row with no prior-window sales says 'new'). Canary/burner/heartbeat traffic is excluded at the source, and if this tool ranks in its own chart the row is flagged isSelf:true rather than hidden: buying the chart puts you on the chart. Rows carry counts, never a dollar figure per tool. ?sort=buyers&days=30&limit=10",
    tags: ["bestsellers", "demand", "market-intelligence", "sales", "x402", "catalog", "trending", "discovery"],
    discovery: {
      input: { days: 30, sort: "buyers", limit: 10 },
      inputSchema: {
        properties: {
          days: { type: "integer", description: "Aggregation window in days, 1-90 (default 30). The trend compares against the same-length window immediately before it." },
          sort: { type: "string", enum: ["buyers", "sales", "organic"], description: "Ranking lens: buyers=distinct paying wallets (default, whale-resistant), sales=volume, organic=organicScore (buyer diversity)" },
          limit: { type: "integer", description: "How many tools to return (1-50, default 10)" },
        },
      },
      output: {
        example: {
          days: 30, sort: "buyers", limit: 10,
          recordingSince: "2026-07-04T00:00:00.000Z", persistent: true,
          totals: { sales: 63, distinctTools: 12 },
          bestsellers: [{
            rank: 1, slug: "vin-decode", sales: 14,
            buyers: 6, organicScore: 0.4286,
            firstAt: "2026-07-05T11:00:00.000Z", lastAt: "2026-07-14T09:30:00.000Z",
            prevSales: 3, deltaSales: 11, trend: "rising",
          }],
          note: "External paid demand only - canary/burner/heartbeat traffic excluded at the source.",
          generatedAt: "2026-07-16T00:00:05.000Z",
        },
      },
    },
    validateInput: readBestsellersInput,
    handler: async (i) => {
      readBestsellersInput(i);
      const { externalSlugWindow, firstRecordedTs, salesPersistent } = await import("../sales-ledger.js");
      const days = clampBestsellerDays(i?.days);
      const now = Date.now();
      const since = now - days * 86400000;
      return computeBestsellers(
        externalSlugWindow(since, now + 1),
        externalSlugWindow(since - days * 86400000, since),
        i,
        { recordingSince: firstRecordedTs(), persistent: salesPersistent, now }
      );
    },
  },
];

/**
 * Compute the x402-trending response from a leaderboard snapshot (and optional
 * persisted history). Pure and deterministic given its inputs — no network, no
 * env reads — so it is unit-testable in isolation (scripts/test-x402-trending.js).
 *
 * Momentum signals from a single snapshot:
 *   - organicScore = uniqueBuyers / callsSettled, clamped to [0,1] (0 when no
 *     calls). High = diverse organic demand; low = few wallets hammering one
 *     seller (wash-trade smell). This is the wash-resistance differentiator.
 *   - avgTicketUsd = totalUsd / callsSettled (0 when no calls).
 *
 * Week-over-week (honest): only computed when a persisted daily point aged
 * 6-10 days exists (closest to 7 wins). Then each row gains deltaVsPrevWeek
 * {callsSettled, totalUsd}, trend (rising/flat/cooling by a ±5%-of-prev-calls
 * band, min 1 call) and newThisWindow (true when the seller has no matching
 * wallet in the baseline). Without a baseline the envelope's `wow.available`
 * is false and NO delta fields appear — the tool never fakes a WoW number.
 */
// Whether a trending row is our own: its wallet group holds the self wallet.
const isOwnTrendingRow = (r, self) => !!self && [r?.wallet, ...(Array.isArray(r?.wallets) ? r.wallets : [])].some((w) => String(w || "").toLowerCase() === self);
export function computeTrending(snap, input = {}, { selfWallet = "", history = [] } = {}) {
  const SORTS = new Set(["usd", "calls", "organic", "buyers"]);
  const sort = SORTS.has(String(input?.sort || "").toLowerCase()) ? String(input.sort).toLowerCase() : "usd";
  const limit = Math.min(Math.max(parseInt(input?.limit, 10) || 10, 1), 50);
  const include = input?.include === "all" ? "all" : "external";
  const self = String(selfWallet || "").toLowerCase();

  let board = Array.isArray(snap?.leaderboard) ? snap.leaderboard : [];
  // Same convention as /api/leaderboard?include=external — drop our own row(s)
  // so the default view is the rest of the ecosystem. Checks the whole wallet
  // group, not just the primary, so a multi-wallet self row can't slip through.
  if (include === "external" && self) {
    board = board.filter(
      (r) => r?.wallet !== self && !(Array.isArray(r?.wallets) && r.wallets.some((w) => String(w).toLowerCase() === self))
    );
  }

  // WoW baseline: the persisted point aged 6-10 days whose age is closest to 7.
  const nowMs = Date.parse(snap?.asOf || "") || Date.now();
  let baseline = null;
  let baselineAge = Infinity;
  for (const p of history || []) {
    const t = Date.parse(p?.asOf || p?.day || "");
    if (!Number.isFinite(t)) continue;
    const ageDays = (nowMs - t) / 86400000;
    if (ageDays >= 6 && ageDays <= 10 && Math.abs(ageDays - 7) < Math.abs(baselineAge - 7)) {
      baseline = p;
      baselineAge = ageDays;
    }
  }
  const prevByWallet = new Map();
  if (baseline) {
    for (const s of baseline.sellers || []) {
      for (const w of s.wallets || []) prevByWallet.set(String(w).toLowerCase(), s);
    }
  }

  const rows = board.map((r) => {
    const calls = Number(r?.callsSettled) || 0;
    const usd = Number(r?.totalUsd) || 0;
    const buyers = Number(r?.uniqueBuyers) || 0;
    const row = {
      name: r?.name || String(r?.homepage || "").replace(/^https?:\/\//, "") || r?.wallet || "unknown",
      homepage: r?.homepage || null,
      // The hosts our crawl verified for the wallet: the only names an outside
      // row is served under (serveSellerRow).
      ...(Array.isArray(r?.verifiedOrigins) && r.verifiedOrigins.length ? { verifiedOrigins: r.verifiedOrigins } : {}),
      network: r?.network || "base",
      wallet: r?.wallet || null,
      ...(Array.isArray(r?.wallets) && r.wallets.length > 1 ? { wallets: r.wallets } : {}),
      callsSettled: calls,
      totalUsd: Number(usd.toFixed(6)),
      uniqueBuyers: buyers,
      organicScore: calls > 0 ? Number(Math.min(1, buyers / calls).toFixed(4)) : 0,
      avgTicketUsd: calls > 0 ? Number((usd / calls).toFixed(6)) : 0,
    };
    if (baseline) {
      const group = [r?.wallet, ...(Array.isArray(r?.wallets) ? r.wallets : [])].filter(Boolean);
      const prev = group.map((w) => prevByWallet.get(String(w).toLowerCase())).find(Boolean);
      if (prev) {
        const dCalls = calls - (Number(prev.callsSettled) || 0);
        row.deltaVsPrevWeek = { callsSettled: dCalls, totalUsd: Number((usd - (Number(prev.totalUsd) || 0)).toFixed(6)) };
        const band = Math.max(1, (Number(prev.callsSettled) || 0) * 0.05);
        row.trend = dCalls > band ? "rising" : dCalls < -band ? "cooling" : "flat";
        row.newThisWindow = false;
      } else {
        row.trend = "new";
        row.newThisWindow = true;
      }
    }
    return row;
  });

  const metric = { usd: (r) => r.totalUsd, calls: (r) => r.callsSettled, organic: (r) => r.organicScore, buyers: (r) => r.uniqueBuyers }[sort];
  rows.sort(
    (a, b) =>
      metric(b) - metric(a) ||
      b.callsSettled - a.callsSettled ||
      b.totalUsd - a.totalUsd ||
      String(a.name).localeCompare(String(b.name))
  );

  return {
    window: snap?.windowLabel || "-",
    sort,
    include,
    limit,
    totalSellers: rows.length,
    // Our own row (include=all) carries no seller-provided envelope: its name
    // is ours, not an outside seller's.
    sellers: rows.slice(0, limit).map((r, i2) => {
      if (!isOwnTrendingRow(r, self)) return { rank: i2 + 1, ...serveSellerRow(r) };
      const { sellerProvided: _own, self: _self, ...rest } = serveSellerRow({ ...r, self: true });
      return { rank: i2 + 1, ...rest };
    }),
    wow: baseline
      ? { available: true, comparedTo: baseline.day, note: "deltaVsPrevWeek compares this window's aggregates to the persisted snapshot from ~7 days ago" }
      : { available: false, note: "no persisted snapshot ~7 days old yet - week-over-week deltas activate automatically as history accrues" },
    snapshotAsOf: snap?.asOf || null,
    generatedAt: new Date().toISOString(),
    ...(snap?.warming ? { warming: true } : {}),
    // A DEGRADED BOARD WAS SOLD AS THE LIVE WINDOW. `warming` has always ridden
    // out (the board has no rows yet), but the two states where the board has
    // rows that are not current did not: `staleFromDisk`, set when boot serves
    // the persisted snapshot rather than a scan, and `cache.lastError`, set when
    // a refresh failed and the previous snapshot keeps serving. Both fields
    // existed on the snapshot this function reads and both were dropped here, so
    // a buyer paying for a "momentum radar" got hours-old rows labelled with the
    // live window and nothing to tell them apart from a fresh read. The rows are
    // still worth serving - refusing would be worse - but the answer has to say
    // what it is, in a field, not in the description.
    freshness: {
      asOf: snap?.asOf || null,
      // Rows exist but are not from a current scan.
      stale: !!(snap?.staleFromDisk || snap?.cache?.lastError),
      staleFromDisk: !!snap?.staleFromDisk,
      // Whether the last refresh ATTEMPT failed, not what it said: the error
      // text is a third party's words about our infrastructure and the public
      // leaderboard already redacts it for that reason.
      refreshFailing: !!snap?.cache?.lastError,
      lastRefreshAt: snap?.cache?.lastTriedAt ?? null,
      note: snap?.warming
        ? "the on-chain board has not finished its first scan on this server, so an empty list here is not a reading about the ecosystem"
        : snap?.staleFromDisk
          ? "these rows were restored from the last persisted scan at boot, not measured in this window - treat asOf as their age"
          : snap?.cache?.lastError
            ? "the last refresh of the on-chain board failed, so these rows are the previous successful scan - treat asOf as their age"
            : "measured by the scan named in asOf",
    },
  };
}

// Obvious operator/CI test traffic in the wish stream. Flagged, never dropped —
// a buyer of this report may still want to see it, but it must not read as
// organic demand. Deliberately NOT a content blocklist: only unambiguous
// test-harness markers belong here.
const NOISE_EXACT = new Set(["test"]);
const NOISE_MARKERS = ["probe-test", "launch check"];

// A cluster is "dominated" by one side when >= 2/3 of its signals come from it.
const DOMINANCE = 2 / 3;
// Clusters within this many signals of the build threshold are the strongest
// build signals — one or two more asks and the board flags them for build.
const NEAR_BAND = 2;

/**
 * Compute the demand-radar response from a wishes aggregate (getWishesAggregate
 * shape: { totalWishes, distinctClusters, threshold, clusters:[{ text, count,
 * sources:{api,mcp,"find-miss"}, firstSeen, lastSeen }] }). Pure and
 * deterministic given its inputs — no I/O, no env reads — so it is
 * unit-testable in isolation (scripts/test-demand-radar.js).
 *
 * Analysis the raw /api/wishes feed doesn't carry:
 *   - signalType: "discoverability" when find-miss dominates (>= 2/3 of the
 *     cluster's signals — agents searched and our ranking failed; the fix may
 *     be discovery, not a new tool), "explicit-request" when api/mcp dominates
 *     (agents proactively asked — a real build signal), else "mixed".
 *   - nearThreshold + gapToThreshold: proximity to the build threshold from
 *     the aggregate (count >= threshold - 2 → nearThreshold true).
 *   - noise: unambiguous test-harness clusters are flagged, never dropped.
 *
 * Never throws on an empty or missing aggregate — a fresh boot returns a
 * clean { totalWishes:0, distinctClusters:0, radar:[] } envelope.
 */
export function computeDemandRadar(agg, input = {}) {
  const SORTS = new Set(["count", "recent"]);
  const sort = SORTS.has(String(input?.sort || "").toLowerCase()) ? String(input.sort).toLowerCase() : "count";
  const limit = Math.min(Math.max(parseInt(input?.limit, 10) || 10, 1), 50);
  const minCount = Math.max(parseInt(input?.minCount, 10) || 1, 1);
  const qualifiedOnly = input?.qualifiedOnly === true || String(input?.qualifiedOnly || "").toLowerCase() === "true";
  const threshold = Number(agg?.threshold) || 0;
  const qualifyMinCallers = Number(agg?.qualifyMinCallers) || 0;
  const qualifyMinSpanHours = Number(agg?.qualifyMinSpanHours) || 0;
  // An outside buyer (2026-09-06) bought the radar beside the free beacon and
  // could not tell WHICH of the ten rows was the one qualified cluster the
  // beacon counted: the rows carried counts and timestamps, never the caller
  // count or the verdict. Pass the board's own read through, never re-derive
  // it here (the rule lives in wish.js clusterQualifies).
  let qualifiedClusters = 0;

  const rows = (Array.isArray(agg?.clusters) ? agg.clusters : [])
    .map((c) => {
      const sources = {
        api: Number(c?.sources?.api) || 0,
        mcp: Number(c?.sources?.mcp) || 0,
        "find-miss": Number(c?.sources?.["find-miss"]) || 0,
      };
      const count = Number(c?.count) || 0;
      const total = sources.api + sources.mcp + sources["find-miss"];
      const findMissShare = total > 0 ? sources["find-miss"] / total : 0;
      const signalType =
        total === 0 ? "mixed"
          : findMissShare >= DOMINANCE ? "discoverability"
            : (1 - findMissShare) >= DOMINANCE ? "explicit-request"
              : "mixed";
      const text = String(c?.text || "");
      // The board's own reason a row is not read as a request (src/wish.js notDemandReason).
      const notDemand = typeof c?.notDemand === "string" ? c.notDemand : null;
      const noise = notDemand === "placeholder" || NOISE_EXACT.has(text) || NOISE_MARKERS.some((m) => text.includes(m));
      const callers = Number(c?.callers) || 0;
      const qualified = c?.qualified === true;
      if (qualified) qualifiedClusters++;
      const first = Date.parse(c?.firstSeen || ""), last = Date.parse(c?.lastSeen || "");
      const spanHours = Number.isFinite(first) && Number.isFinite(last) && last >= first ? Math.round(((last - first) / 3_600_000) * 10) / 10 : null;
      return {
        text,
        count,
        sources,
        callers,
        firstSeen: c?.firstSeen || null,
        lastSeen: c?.lastSeen || null,
        spanHours,
        qualified,
        notDemand,
        signalType,
        nearThreshold: threshold > 0 && count >= threshold - NEAR_BAND,
        gapToThreshold: threshold > 0 ? Math.max(threshold - count, 0) : null,
        noise,
      };
    })
    .filter((r) => r.count >= minCount && (!qualifiedOnly || r.qualified));

  // THE HOLLOW ANSWER REFUSES NOW, instead of being sold. From 2026-07-21 to
  // 2026-09-06 this tool answered HTTP 200 with real totals and `radar: []` to
  // 193 settlements from 17 wallets, because the handler asked the wish board
  // for the beacon envelope (no cluster rows) while the envelope's counts came
  // from the board itself. Every guard passed: the keys were all present, and
  // an empty radar is excused as "cold boot" on a CI boot that really is cold.
  //
  // The shape is decidable here, with no knowledge of why: a cluster's count is
  // always at least 1, so at DEFAULT filters the row count equals the cluster
  // count. Reporting N clusters and returning none is therefore never an answer
  // about demand - it is this function being handed a board it cannot see. A
  // >= 400 cancels settlement, so refusing costs the buyer nothing and surfaces
  // the defect in hours rather than six weeks.
  if (!rows.length && Number(agg?.distinctClusters) > 0 && minCount <= 1 && !qualifiedOnly) {
    throw Object.assign(
      new Error(`the demand board reports ${Number(agg.distinctClusters)} clusters but returned no rows to rank, so this answer would be empty for a reason that is ours, not a reading about demand.${notChargedHere()} Please retry.`),
      { statusCode: 502 }
    );
  }

  const lastMs = (r) => Date.parse(r.lastSeen || "") || 0;
  rows.sort(
    sort === "recent"
      ? (a, b) => lastMs(b) - lastMs(a) || b.count - a.count || a.text.localeCompare(b.text)
      : (a, b) => b.count - a.count || lastMs(b) - lastMs(a) || a.text.localeCompare(b.text)
  );

  return {
    totalWishes: Number(agg?.totalWishes) || 0,
    distinctClusters: Number(agg?.distinctClusters) || 0,
    buildThreshold: threshold,
    sort,
    minCount,
    limit,
    qualifiedOnly,
    matchedClusters: rows.length,
    qualifiedClusters,
    qualifyMinCallers,
    qualifyMinSpanHours,
    radar: rows.slice(0, limit),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Grade an x402 seller's externally-observable payment-security posture from a
 * single probed response. Pure and deterministic (no network, no clock, no
 * randomness) so it is unit-testable in isolation and CI-stable. Maps each check
 * to a failure mode from the "Five Attacks on x402" analysis and returns a
 * weighted letter grade plus an honest note on what a black-box probe cannot
 * see (replay/idempotency and router Sybil resistance need insider/active tests).
 */
export function gradeX402Response({ href, protocol, status, cacheControl, bodyText, paymentRequiredHeader }) {
  const paymentRequired = status === 402;
  const cc = String(cacheControl || "").toLowerCase();
  const text = String(bodyText || "");
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON body */ }

  // Decode the payment terms (v1 body `accepts`, or v2 base64 PAYMENT-REQUIRED header).
  let accepts = Array.isArray(body?.accepts) && body.accepts.length ? body.accepts : undefined;
  let x402Version = body?.x402Version ?? undefined;
  if (!accepts && paymentRequiredHeader) {
    try {
      const decoded = JSON.parse(Buffer.from(paymentRequiredHeader, "base64").toString("utf8"));
      if (Array.isArray(decoded?.accepts)) accepts = decoded.accepts;
      x402Version = decoded?.x402Version ?? x402Version;
    } catch { /* undecodable header */ }
  }

  const checks = [];
  const add = (id, title, attack, severity, st, detail) => checks.push({ id, title, attack, severity, status: st, detail });

  // 1. Transport — the payment authorization (and any credential) must not cross
  //    the wire in the clear.
  add("transport-tls", "Payment challenge served over TLS", "credential interception", "high",
    protocol === "https:" ? "pass" : "fail",
    protocol === "https:" ? "https" : "served over http - a payment authorization would be interceptable in transit");

  if (paymentRequired) {
    // 2. Cache hygiene (Attack III) — the only externally-observable signal:
    //    does the gated response forbid shared caching? A seller that sets
    //    no-store on the 402 challenge signals it sets it on paid responses too;
    //    a publicly-cacheable gated response is the exact leak the paper
    //    validated at 100% on nginx proxy_cache.
    if (cc.includes("no-store")) {
      add("cache-hygiene", "Gated response is not shared-cacheable", "III - cache leakage", "high", "pass",
        `Cache-Control: ${cc}`);
    } else if (cc.includes("private") || cc.includes("no-cache")) {
      add("cache-hygiene", "Gated response is not shared-cacheable", "III - cache leakage", "high", "warn",
        `Cache-Control: ${cc} - private/no-cache is weaker than no-store; a paid 200 could still be revalidated-and-served`);
    } else {
      add("cache-hygiene", "Gated response is not shared-cacheable", "III - cache leakage", "high", "fail",
        cc
          ? `Cache-Control: ${cc} - no no-store directive; a shared cache/CDN could serve a paid result to a later unpaid caller`
          : "no Cache-Control on the gated response - add 'no-store, private' so a shared cache/CDN can't serve a paid result to an unpaid caller");
    }

    // 3. Payment terms present & well-formed (discoverability / correct routing).
    if (accepts && accepts.length) {
      //    Terms a stock client refuses fail, by the free seller check's own
      //    judgment (live402Verdict), so the two never disagree.
      const verdict = live402Verdict({ header: paymentRequiredHeader || undefined, body: body && typeof body === "object" ? body : undefined, headersKnown: true });
      const stops = verdict.warnings.filter((w) => w.stops).slice(0, 3).map((w) => `${w.option ? `option ${w.option}, ` : ""}${w.field} ${w.message}`);
      add("terms-present", "Payment terms are advertised and well-formed", "IV - discovery", "medium",
        verdict.canPay === false ? "fail" : "pass",
        verdict.canPay === false ? `a stock x402 client cannot pay these terms: ${stops.join("; ")}` : `${accepts.length} payment option(s) advertised`);

      // 4. payTo address shape (EVM 0x…40 or base58 for solana).
      const badPay = accepts.find((a) => {
        const written = String(a?.network || ""), net = Object.hasOwn(V1_NETWORKS, written) ? V1_NETWORKS[written] : written;
        const to = String(a?.payTo || "");
        if (net.startsWith("solana:")) return !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to);
        if (net.startsWith("stellar:")) return !/^[GCM][A-Z2-7]{55,68}$/.test(to);
        if (net.startsWith("algorand:")) return !/^[A-Z2-7]{58}$/.test(to);
        return !isAddress(to);
      });
      add("payto-format", "Pay-to addresses are well-formed", "misdirected payment", "medium",
        badPay ? "warn" : "pass",
        badPay ? `a payTo address is malformed for its network (${badPay?.network})` : "all payTo addresses parse for their network");

      // 5. Price sanity — a positive amount.
      const badPrice = accepts.find((a) => {
        const v = Number(a?.amount ?? a?.maxAmountRequired ?? a?.price); // version 2 names it amount
        return !Number.isFinite(v) || v <= 0;
      });
      add("price-sanity", "Advertised price is a positive amount", "pricing", "low",
        badPrice ? "warn" : "pass",
        badPrice ? "an accepts entry has a non-positive or unparseable amount" : "advertised amounts are positive");

      // 6. Version detectable.
      add("version", "x402 protocol version is detectable", "IV - discovery", "low",
        x402Version != null ? "pass" : "warn",
        x402Version != null ? `x402 v${x402Version}` : "no x402Version in the body or PAYMENT-REQUIRED header");
    } else {
      add("terms-present", "Payment terms are advertised and well-formed", "IV - discovery", "medium", "fail",
        "402 returned but no x402 'accepts' found in the body (v1) or PAYMENT-REQUIRED header (v2) - buyers can't learn how to pay");
    }
  } else {
    add("payment-required", "URL is a paid x402 endpoint", "n/a", "info", "info",
      `status ${status} (not 402) - this URL did not issue a payment challenge, so payment-posture checks are not applicable`);
  }

  // 7. Error / info-leak hygiene — the response body must not spill a stack
  //    trace, internal path, or exception detail.
  const leakSig = /(\bat\s+\/|node_modules|Traceback \(most recent|\bECONNREFUSED\b|\/usr\/|\/home\/|\/var\/www|SyntaxError:|ReferenceError:|TypeError:.{0,500}\n\s+at\s)/;
  const leak = leakSig.test(text.slice(0, 4000));
  add("error-hygiene", "Response does not leak internal errors", "info disclosure", "medium",
    leak ? "fail" : "pass",
    leak ? "the response body appears to contain a stack trace or internal path" : "no stack trace / internal path detected in the response body");

  // Weighted deterministic score. pass=1, warn=0.5, fail=0; info rows are
  // excluded from scoring (they carry no pass/fail signal).
  const WEIGHT = { high: 3, medium: 2, low: 1, info: 0 };
  const FRAC = { pass: 1, warn: 0.5, fail: 0 };
  let num = 0, den = 0;
  for (const c of checks) {
    const w = WEIGHT[c.severity] ?? 0;
    if (!w || !(c.status in FRAC)) continue;
    num += w * FRAC[c.status];
    den += w;
  }
  const score = den ? Math.round((num / den) * 100) : 0;
  const grade = score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
  const nPass = checks.filter((c) => c.status === "pass").length;
  const nWarn = checks.filter((c) => c.status === "warn").length;
  const nFail = checks.filter((c) => c.status === "fail").length;

  return {
    url: href, reachable: true, status, paymentRequired, x402Version,
    score, grade, checks,
    summary:
      `${grade} (${score}/100) - ${nPass} passed, ${nWarn} warning${nWarn === 1 ? "" : "s"}, ${nFail} failed. ` +
      "Note: replay/idempotency (Attack II) and router Sybil resistance (Attack IV) can't be graded from a black-box probe - they need insider or active testing.",
  };
}

// Bestsellers window: 1-90 days, default 30. Shared by the handler (which
// derives the SQL windows from it) and computeBestsellers (which echoes it) so
// the two can never disagree about what window the response describes.
export function clampBestsellerDays(v) {
  return Math.min(Math.max(parseInt(v, 10) || 30, 1), 90);
}

// The bestsellers ranking lenses. The answer carries counts only, never a
// dollar figure per tool: the former 'usd' (revenue) lens is refused with 400
// (uncharged) naming the accepted values; any other unknown value keeps its
// fallback to the default lens, answered exactly as before.
export const BESTSELLER_SORTS = Object.freeze(["buyers", "sales", "organic"]);
const REMOVED_BESTSELLER_SORTS = new Set(["usd"]);
export function assertBestsellerSort(input) {
  const raw = String(input?.sort ?? "").toLowerCase();
  if (REMOVED_BESTSELLER_SORTS.has(raw)) {
    throw bad(`"sort" accepts ${BESTSELLER_SORTS.map((v) => `"${v}"`).join(", ")} (default "buyers"); the "usd" lens is not offered: rows carry counts, never a dollar figure per tool`);
  }
}

/**
 * Compute the bestsellers response from two externalSlugWindow() row sets —
 * the current window and the same-length window immediately before it. Pure
 * and deterministic given its inputs — no I/O, no env reads — so it is
 * unit-testable in isolation (scripts/test-bestsellers.js).
 *
 * Analysis the free raw feed (/api/sales) doesn't carry:
 *   - ranking lenses: buyers (default — distinct paying wallets, the
 *     whale/wash-resistant read), sales, organic. No dollar figure per tool.
 *   - organicScore = buyers / sales clamped to [0,1] — the same buyer-diversity
 *     grade x402-trending applies to sellers, applied to our own tools. SVM/
 *     Stellar settlements carry no server-visible payer, so they count toward
 *     sales but never buyers; the score understates (never overstates) on
 *     mixed-chain rows.
 *   - trend vs the previous same-length window: deltaSales and
 *     rising/flat/cooling (±5%-of-prev band, min 1 sale — same convention as
 *     x402-trending) or "new" when the prior window had no sales. Never faked:
 *     an empty prior window is exactly what "new" says.
 *
 * Honesty: if this tool ranks in its own chart, the row is flagged isSelf:true
 * rather than hidden — buying the chart puts you on the chart.
 */
export function computeBestsellers(rows, prevRows, input = {}, { recordingSince = null, persistent = false, now = Date.now() } = {}) {
  assertBestsellerSort(input);
  const SORTS = new Set(BESTSELLER_SORTS);
  const sort = SORTS.has(String(input?.sort || "").toLowerCase()) ? String(input.sort).toLowerCase() : "buyers";
  const limit = Math.min(Math.max(parseInt(input?.limit, 10) || 10, 1), 50);
  const days = clampBestsellerDays(input?.days);

  const prevBySlug = new Map((prevRows || []).map((r) => [r?.slug, Number(r?.sales) || 0]));

  const list = (rows || []).map((r) => {
    const sales = Number(r?.sales) || 0;
    const buyers = Number(r?.buyers) || 0;
    const prevSales = prevBySlug.get(r?.slug) || 0;
    const delta = sales - prevSales;
    const band = Math.max(1, prevSales * 0.05);
    return {
      slug: String(r?.slug || "unknown"),
      sales,
      buyers,
      organicScore: sales > 0 ? Number(Math.min(1, buyers / sales).toFixed(4)) : 0,
      firstAt: r?.first_ts ? new Date(r.first_ts).toISOString() : null,
      lastAt: r?.last_ts ? new Date(r.last_ts).toISOString() : null,
      prevSales,
      deltaSales: delta,
      trend: prevSales === 0 ? "new" : delta > band ? "rising" : delta < -band ? "cooling" : "flat",
      ...(r?.slug === "bestsellers" ? { isSelf: true } : {}),
    };
  });

  const metric = { buyers: (r) => r.buyers, sales: (r) => r.sales, organic: (r) => r.organicScore }[sort];
  list.sort(
    (a, b) =>
      metric(b) - metric(a) ||
      b.sales - a.sales ||
      b.buyers - a.buyers ||
      a.slug.localeCompare(b.slug)
  );

  return {
    days,
    sort,
    limit,
    recordingSince: recordingSince ? new Date(recordingSince).toISOString() : null,
    persistent,
    totals: {
      sales: list.reduce((s, r) => s + r.sales, 0),
      distinctTools: list.length,
    },
    bestsellers: list.slice(0, limit).map((r, i2) => ({ rank: i2 + 1, ...r })),
    note:
      "External paid demand on Agent402's own catalog - canary/burner/heartbeat traffic excluded at the source (sales ledger internal=0, money rails only). buyers counts distinct verified payers; Solana/Stellar settlements carry no server-visible payer, so they count toward sales but never buyers. trend compares this window to the same-length window immediately before it. Aggregate sales totals are free at /api/sales; per-tool purchase counts are not published there and never reach the chain, so this ledger is where tool-level x402 demand lives.",
    generatedAt: new Date(now).toISOString(),
  };
}

// What others wrote (a seller's payment terms) is marked as data (provenance.js).
relaysStrangersText(X402_TOOLS, { only: ["x402-quote", "x402-audit"] });
