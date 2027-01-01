// agent402-action-provider (formerly agent402-agentkit): Agent402 as an action
// provider for use with AgentKit.
//
// Gives an AgentKit agent (a CDP, Privy, ZeroDev or viem-backed wallet
// provider) three actions over the Agent402 catalog: find a tool for a
// task, call it (paying under the hood), and read what Agent402 is. Payment
// is handled by agent402-client: a few seconds of proof-of-work for the free
// tier, or an x402 USDC payment on Base signed by the agent's own wallet
// provider for wallet-only tools. The signer is derived the same way
// AgentKit's own x402 action provider derives it (toSigner + readContract).
//
//   import { AgentKit, CdpEvmWalletProvider } from "@coinbase/agentkit";
//   import { agent402ActionProvider } from "agent402-action-provider";
//
//   const walletProvider = await CdpEvmWalletProvider.configureWithWallet({ networkId: "base-mainnet" });
//   const agentKit = await AgentKit.from({ walletProvider, actionProviders: [await agent402ActionProvider()] });
//
// `agent402Actions()` returns the raw { name, description, schema, invoke }
// list for hosts that wrap actions themselves; `agent402ActionProvider()`
// wraps them with AgentKit's customActionProvider.

import { Agent402, Agent402Error, errorOfAnswer, agent402ErrorOf, isNetworkFailure, noteHost, normalizeCreditsKey, creditsKeySetting, baseUrlSetting, maxPerCallSetting, creditsPayFor } from "agent402-client";
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";

// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-action-provider/0.6.0";

// Discovery reads (catalog, find, route, manifest, a proof-of-work challenge)
// settle nothing, so a 503 the server sheds under load is safe to repeat. It
// is retried only when it names its own delay (a Retry-After header or a
// retryAfterSeconds body field), at most DISCOVERY_ATTEMPTS tries in all,
// each wait capped at DISCOVERY_MAX_WAIT_MS. A paid call never goes through
// here: a repeat of one could settle twice.
const DISCOVERY_ATTEMPTS = 3;
const DISCOVERY_MAX_WAIT_MS = 5000;

// The most bytes a response from the server is read to, the ceiling
// agent402-client reads an answer under (its DEFAULT_MAX_RESPONSE_BYTES,
// 96 MB): a larger one is refused as it arrives, never held whole. Every read
// of a body goes through boundedBytesOf, a shed 503's retry hint included.
const READ_MAX_BYTES = 96 * 1024 * 1024;
async function boundedBytesOf(r) {
  const tooLarge = (n) => Object.assign(new Error(`The answer is larger than ${READ_MAX_BYTES} bytes (${n} bytes read or declared), so it was not read.`), { code: "RESPONSE_TOO_LARGE", status: r?.status });
  const declared = Number(r?.headers?.get?.("content-length"));
  // A cancel is not awaited: on a clone (a tee) it settles only once the
  // other branch is read or canceled too, and the refusal must not wait.
  const drop = (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* already gone */ } };
  if (Number.isFinite(declared) && declared > READ_MAX_BYTES) {
    try { drop(r.body?.cancel?.()); } catch { /* already gone */ }
    throw tooLarge(declared);
  }
  const reader = r?.body && typeof r.body.getReader === "function" ? r.body.getReader() : null;
  if (!reader) {
    const whole = new Uint8Array(await r.arrayBuffer());
    if (whole.length > READ_MAX_BYTES) throw tooLarge(whole.length);
    return whole;
  }
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > READ_MAX_BYTES) {
      try { drop(reader.cancel()); } catch { /* already gone */ }
      throw tooLarge(received);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(received);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return all;
}
// A JSON body parsed after a read under READ_MAX_BYTES (a response with no
// body stream and no arrayBuffer, a stub, is read with its own json()).
async function jsonOf(r) {
  if (!(r?.body && typeof r.body.getReader === "function") && typeof r?.arrayBuffer !== "function") return r.json();
  return JSON.parse(new TextDecoder().decode(await boundedBytesOf(r)));
}
// A text body (a failed answer's) read under READ_MAX_BYTES the same way (a
// stub with no body stream and no arrayBuffer is read with its own text()).
async function bodyTextOf(r) {
  if (!(r?.body && typeof r.body.getReader === "function") && typeof r?.arrayBuffer !== "function") return typeof r?.text === "function" ? String(await r.text()) : "";
  return new TextDecoder().decode(await boundedBytesOf(r));
}

async function shedRetryWaitMs(r) {
  if (!r || r.status !== 503) return null;
  const header = r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
  let seconds = header != null && String(header).trim() !== "" ? Number(header) : NaN;
  if (!Number.isFinite(seconds)) {
    try {
      const body = await jsonOf(typeof r.clone === "function" ? r.clone() : r);
      seconds = Number(body && body.retryAfterSeconds);
    } catch { seconds = NaN; }
  }
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, DISCOVERY_MAX_WAIT_MS);
}

// Resolves with the 2xx response, or throws `${label}: HTTP <status>` (plus
// "after N attempts" when it retried, and the server's `error` text) with
// `.status`, `.body` and `.attempts` set.
// `init` may be a function, so each attempt gets its own timeout signal.
async function discoveryFetch(fetchImpl, label, url, init) {
  let r;
  let attempts = 0;
  for (;;) {
    attempts++;
    const i = (typeof init === "function" ? init() : init) || {};
    r = await fetchImpl(url, { ...i, headers: { "User-Agent": USER_AGENT, ...(i.headers || {}) } });
    if (r.ok) return r;
    if (attempts >= DISCOVERY_ATTEMPTS) break;
    const wait = await shedRetryWaitMs(r);
    if (wait == null) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  const err = await responseError(`${label}: HTTP ${r.status}${attempts > 1 ? ` after ${attempts} attempts` : ""}`, r);
  err.attempts = attempts;
  throw err;
}

/** `f`, with a request that reached no server failing by the host it tried. */
const namedFetch = (f) => async (url, init) => {
  try { return await f(url, init); } catch (e) { throw isNetworkFailure(e) ? agent402ErrorOf(noteHost(e, url), { unpaid: true }) : e; }
};

// The server's own answer to a failed request, on the thrown error: its
// `error` text joins the message, and `.status` and `.body` (the parsed JSON,
// else the text, at most ERROR_BODY_MAX characters) are set, so a caller sees
// why the call failed (a refusal, a limit, a missing parameter).
const ERROR_BODY_MAX = 4000;
async function responseError(message, r) {
  let text = "";
  try { text = await bodyTextOf(r); } catch { text = ""; }
  // Parsed whole (a 402's body, with its accepts, is longer than the text
  // kept); a body that is not JSON is kept as its first characters.
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  text = text.slice(0, ERROR_BODY_MAX);
  const said = body && typeof body === "object" && typeof body.error === "string" ? body.error.slice(0, 500) : (!body ? text.trim().slice(0, 300) : "");
  const err = errorOfAnswer(said ? `${message}: ${said}` : message, { status: r?.status, body: body && typeof body === "object" ? body : null });
  if (err.body == null) err.body = body ?? (text || null);
  return err;
}

/** Default per-call ceiling in USD: it covers every fixed price in the Agent402
 *  catalog, so it protects the wallet without refusing a listed tool. */
export const DEFAULT_MAX_PER_CALL_USD = 5;
/** The per-call ceiling agent402-client gets: the default when unset, null (no
 *  ceiling) for 0 or "off", the amount for a USD number. A value that does not
 *  parse (text, negative, NaN, empty) keeps the default and is named once on
 *  stderr, so a typo never removes the ceiling. */
export function resolveMaxPerCallUsd(v, warn = (m) => console.error(m)) {
  if (v === undefined || v === null) return DEFAULT_MAX_PER_CALL_USD;
  const raw = String(v).trim().toLowerCase();
  if (raw === "off") return null;
  const n = raw === "" ? NaN : Number(raw);
  if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  const shown = String(v).length <= 16 ? JSON.stringify(String(v)) : "(a long value, not shown)";
  warn(`[agent402-action-provider] maxPerCallUsd=${shown} is not a USD amount, 0 or "off"; keeping the default $${DEFAULT_MAX_PER_CALL_USD} per-call ceiling`);
  return DEFAULT_MAX_PER_CALL_USD;
}

/**
 * The three actions, as plain AgentKit custom-action definitions.
 * @param {object} [opts]
 * @param {string} [opts.baseUrl]  the service address (default AGENT402_URL, else https://agent402.tools)
 * @param {typeof fetch} [opts.fetchImpl]  fetch used for free discovery and as the base of the paying fetch
 * @param {object} [opts.zod]              a zod module (loaded from the host when omitted)
 * @param {number|string} [opts.maxPerCallUsd=5]  ceiling on one paid call (USD); over it the call is refused before paying. left out, AGENT402_MAX_PER_CALL is read. 0 or "off" turns it off; a value that does not parse keeps the default and is named on stderr
 * @param {number} [opts.dailyLimitUsd]    ceiling on rolling-24h paid spend (USD); left out, AGENT402_MAX_USD_PER_DAY is read; null is none
 * @param {number} [opts.maxPerHostUsd]    ceiling on rolling-24h paid spend to one seller host (USD)
 * @param {string[]} [opts.payees]         only pay these payTo addresses (lowercased EVM); anything else is refused before signing
 * @param {string} [opts.creditsKey]       prepaid credits key (a402_...); pays most paid tools, those on Agent402's own services, without a wallet. Left out, AGENT402_CREDITS_KEY is read when the wallet provider can sign no payment and no mppClient is given; null reads neither
 * @param {object} [opts.mppClient]        an mppx client (Mppx.create from mppx/client) or any signer with createCredential(response); MPP charges are paid with it while a ceiling is set; with every ceiling off and a wallet set, calls are paid through the x402 wallet alone
 */
export async function agent402Actions({ baseUrl, fetchImpl = globalThis.fetch, zod, maxPerCallUsd: maxPerCallOption, dailyLimitUsd, maxPerHostUsd = null, payees = null, creditsKey, mppClient = null } = {}) {
  const maxPerCallUsd = resolveMaxPerCallUsd(maxPerCallSetting(maxPerCallOption));
  // A key passed here pays and is checked now. Left out, the environment's is
  // read once a call finds no wallet to pay from (a wallet wins).
  const passedKey = normalizeCreditsKey(creditsKey);
  const z = zod || (await loadZod());
  // ONE client per wallet provider for the life of these actions. The rolling
  // daily and per-host ceilings live in the client's ledger, so a client built
  // per invoke (as 0.1.1 did) measured every call against an empty ledger and
  // the daily ceiling bounded each call alone (found in the elizaOS plugin's
  // registry review, 2026-09-14; the same shape was here).
  const clients = new WeakMap();
  const NO_WALLET = {};
  const clientFor = async (walletProvider) => {
    const key = walletProvider && typeof walletProvider === "object" ? walletProvider : NO_WALLET;
    if (clients.has(key)) return clients.get(key);
    // The x402 client is handed to agent402-client too, which holds every
    // payment it signs to the ceilings below (guardX402Client).
    const paying = passedKey ? null : await x402For(walletProvider, fetchImpl, { payees, guarded: true });
    const key402 = passedKey ?? (creditsKey === undefined && !paying && !mppClient ? creditsKeySetting(undefined, { baseUrl }) : null);
    const client = new Agent402({ userAgent: USER_AGENT, baseUrl: base, fetch: paying?.payFetch, x402Client: paying?.client, fetchImpl, creditsKey: key402, mppClient, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd });
    clients.set(key, client);
    return client;
  };
  // Linear trailing-slash strip (a /\/+$/ regex on caller input is the
  // polynomial-ReDoS shape CodeQL flags; same fix as openclaw/models.js).
  let base = String(baseUrlSetting(baseUrl));
  while (base.endsWith("/")) base = base.slice(0, -1);

  const find = {
    name: "agent402_find",
    description:
      "Find an Agent402 tool for a task (web search, page render, PDFs, OCR, market and crypto data, SEC filings, DNS/TLS " +
      "checks), free via proof-of-work or paid by a prepaid credits key (bought by card) or in USDC over x402. Returns the best-matching tools with slug, price, " +
      "payWith (what pays for it), and a ready example. Free: no payment is made.",
    schema: z.object({
      task: z.string().min(1).describe("What you need done, in your own words, e.g. 'extract the article at a URL'"),
      k: z.number().int().min(1).max(10).optional().describe("How many matches to return (default 5)"),
    }),
    invoke: async ({ task, k = 5 }) => {
      const r = await discoveryFetch(namedFetch(fetchImpl), "agent402_find failed (GET /api/find)", `${base}/api/find?q=${encodeURIComponent(task)}&k=${k}`);
      const j = await jsonOf(r);
      const rows = (j.results || []).map((t) => ({
        slug: t.slug, name: t.name, price: t.price, route: t.route,
        payWith: !(t.computePayable === false || t.walletOnly === true) ? "proof-of-work (free)" : creditsPayFor(t) ? "a credits key (by card) or a wallet" : "a wallet",
        walletRequired: t.computePayable === false || t.walletOnly === true,
        description: t.description, example: t.example ?? t.input ?? null,
      }));
      return JSON.stringify({ query: task, results: rows });
    },
  };

  const call = {
    name: "agent402_call",
    description:
      "Call an Agent402 tool by slug (from agent402_find) with its input and return the result. Pays for the call: " +
      "proof-of-work for free-tier tools, and, for paid tools, the prepaid credits key when one is set or an x402 USDC payment on Base signed by this wallet " +
      "(prices are typically $0.001 to $0.05). The result is the tool's JSON.",
    schema: z.object({
      slug: z.string().min(1).describe("Tool slug, e.g. 'hash', 'extract', 'render'"),
      params: z.record(z.any()).optional().describe("Input matching the tool's example from agent402_find"),
    }),
    invoke: async (walletProvider, { slug, params = {} }) => {
      // Spend bounds ride with every paid call and are checked on the payment
      // that is signed: a per-call ceiling (default $5; 0 or "off" turns it
      // off), optional rolling daily and per-host ceilings and an optional
      // payee allowlist. With a per-call ceiling (the default), no single
      // payment is signed above it, whatever baseUrl is set to; set
      // dailyLimitUsd to bound the total too.
      const client = await clientFor(walletProvider);
      let out;
      try {
        out = await client.call(slug, params);
      } catch (e) {
        // A per-call refusal says how to allow it; the error keeps its type
        // and fields (SpendingLimitError, atSigning, priceUsd, cap).
        if (e?.name === "SpendingLimitError" && (e.limit === "maxPerCallUsd" || e.details?.limit === "maxPerCallUsd") && typeof e.message === "string" && !/set it to 0 or "off"/.test(e.message)) {
          e.message += `; nothing was signed. Raise maxPerCallUsd (default $${DEFAULT_MAX_PER_CALL_USD}), or set it to 0 or "off", to allow it`;
        }
        // The model holds agent402_find, not the client.
        if (e?.code === "UNKNOWN_TOOL") { e.message = `unknown tool "${slug}": use agent402_find to discover one`; e.findTool = "agent402_find"; }
        throw e;
      }
      return typeof out === "string" ? out : JSON.stringify(out);
    },
  };

  const about = {
    name: "agent402_about",
    description: "What Agent402 is, how it is paid, and how many tools it serves right now. Free.",
    schema: z.object({}),
    invoke: async () => {
      const r = await discoveryFetch(namedFetch(fetchImpl), "agent402_about failed (GET /api/pricing)", `${base}/api/pricing`);
      const p = await jsonOf(r);
      const endpoints = p.endpoints || [];
      return JSON.stringify({
        name: "Agent402",
        baseUrl: base,
        tools: endpoints.length,
        freeTier: endpoints.filter((e) => e.computePayable).length,
        pay: "a prepaid credits key (bought by card where sold) for Agent402's own services, or x402 (USDC on Base and other chains) from this wallet; proof-of-work for free-tier tools",
        discover: `${base}/api/find?q=<task>`,
        docs: `${base}/llms.txt`,
      });
    },
  };

  return [find, call, about];
}

/**
 * An AgentKit ActionProvider carrying the three actions. Requires
 * @coinbase/agentkit in the host project (it is a peer, never bundled).
 */
export async function agent402ActionProvider(opts = {}) {
  const actions = await agent402Actions(opts);
  let mod;
  try { mod = await import("@coinbase/agentkit"); }
  catch { throw new Error("agent402-action-provider requires '@coinbase/agentkit' - install it with: npm install @coinbase/agentkit"); }
  if (typeof mod.customActionProvider === "function") return mod.customActionProvider(actions);
  if (typeof mod.CustomActionProvider === "function") return new mod.CustomActionProvider(actions);
  throw new Error("@coinbase/agentkit does not expose customActionProvider - upgrade @coinbase/agentkit");
}

/**
 * Build the paying fetch from an AgentKit wallet provider. EVM providers
 * expose toSigner() (a viem account) and readContract(); the exact-EVM x402
 * scheme is registered on it exactly as AgentKit's x402 provider does. A
 * provider without toSigner() (or no provider at all) yields undefined, and
 * agent402-client then pays free-tier tools with proof-of-work only.
 */
export async function payFetchFor(walletProvider, fetchImpl = globalThis.fetch, { payees = null } = {}) {
  return (await x402For(walletProvider, fetchImpl, { payees, guarded: false }))?.payFetch;
}

/** The x402 client and its paying fetch. `guarded`: agent402-client registers
 *  its own signing guard on the client (the caller does that), which replaces
 *  the library's default spend control; unguarded (payFetchFor on its own),
 *  that default control stays on. */
async function x402For(walletProvider, fetchImpl, { payees = null, guarded = false } = {}) {
  if (!walletProvider || typeof walletProvider.toSigner !== "function") return null;
  const account = await walletProvider.toSigner();
  if (!account || typeof account.signTypedData !== "function") return null;
  const signer = typeof walletProvider.readContract === "function"
    ? { ...account, readContract: (args) => walletProvider.readContract(args) }
    : account;
  const [{ x402Client, wrapFetchWithPayment }, { registerExactEvmScheme }] = await Promise.all([
    import("@x402/fetch"), import("@x402/evm/exact/client"),
  ]);
  const client = new x402Client();
  // Guarded, agent402-client's signing guard holds each payment to this
  // package's ceilings and prices it from known assets, so the library's
  // default control (its own default assets only, a fixed $1) is replaced.
  if (guarded) client.setSpendControls?.(false);
  registerExactEvmScheme(client, { signer });
  if (Array.isArray(payees) && payees.length) {
    const { withPayeeAllowlist } = await import("agent402-client");
    withPayeeAllowlist(client, payees);
  }
  return { client, payFetch: wrapFetchWithPayment(fetchImpl, client) };
}

async function loadZod() {
  try { const m = await import("zod"); return m.z || m.default?.z || m; }
  catch { throw new Error("agent402-action-provider requires 'zod' - install it with: npm install zod"); }
}
