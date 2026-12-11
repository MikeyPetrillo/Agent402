// The Solana payment signer's RPC. Building an x402 exact payment on Solana
// reads the token mint and a recent blockhash from an RPC before anything is
// signed or sent. By default that is Solana's public RPC, which refuses a
// steady stream of reads with HTTP 429 (Too Many Requests).
//
//   AGENT402_SOLANA_RPC_URL  an https Solana mainnet RPC the payment build
//                            reads instead (anything else is ignored, with one
//                            note on stderr). The address can hold a key, so
//                            it is never printed.
//
// A build the RPC refused for rate limit is tried again, at most twice, after
// a short wait with jitter. The retry wraps the scheme's own payload build,
// which runs before the payment header exists, so a payment is never sent
// twice: the paid request goes out once, after a build that succeeded. A build
// still refused after the last try throws an error that says so and names the
// variable, never the address.
//
// Every payment library is imported where a payment is made (an
// `await import(...)`), so the start-up path loads none of them
// (./test-lazy-imports.js).

export const SOLANA_RPC_VAR = "AGENT402_SOLANA_RPC_URL";
// The waits before the second and third tries (ms); each is scaled by a
// jitter between 0.75 and 1.25.
export const RPC_RETRY_DELAYS_MS = Object.freeze([500, 1500]);
const MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const MAINNET_V1 = "solana";

/** The RPC address from the environment: an https URL, or null (unset, or
 *  anything that is not https, which is noted once through `warn` without
 *  the value). */
export function solanaRpcUrlOf(env = process.env, warn = (m) => console.error(`[agent402-mcp] ${m}`)) {
  const raw = String(env?.[SOLANA_RPC_VAR] ?? "").trim();
  if (!raw) return null;
  let u = null;
  try { u = new URL(raw); } catch { u = null; }
  if (!u || u.protocol !== "https:" || !u.hostname) {
    try { warn(`${SOLANA_RPC_VAR} is not an https address, so it is ignored and Solana payments are built from Solana's public RPC.`); } catch { /* the note is best effort */ }
    return null;
  }
  return raw;
}

/** Whether an error (or one it wraps) is an RPC refusal for rate limit. */
export function isRpcRateLimited(err) {
  let e = err;
  for (let depth = 0; e && depth < 6; depth++) {
    const status = e?.context?.statusCode ?? e?.statusCode ?? e?.status;
    if (Number(status) === 429) return true;
    const msg = typeof e?.message === "string" ? e.message : "";
    if (/HTTP error \(429\)|too many requests/i.test(msg)) return true;
    e = e?.cause;
  }
  return false;
}

/** The error a build still refused after the last try throws: it names the
 *  variable and never the address (kept short, so a caller that cuts an
 *  error's message keeps the whole sentence). */
export function rateLimitMessage(customRpc) {
  return customRpc
    ? `the Solana RPC set in ${SOLANA_RPC_VAR} refused for rate limit (429) before payment, so nothing was sent or charged; try again or use another RPC`
    : `Solana's public RPC refused for rate limit (429) before payment, so nothing was sent or charged; set ${SOLANA_RPC_VAR} to your own https Solana RPC`;
}

/** Wraps `scheme.createPaymentPayload` (in place) so a rate-limited RPC read
 *  is tried again. Only the payload build is repeated: the payment header is
 *  made from the build's result, so nothing has been sent when a try fails. */
export function withRpcRetry(scheme, { customRpc = false, delays = RPC_RETRY_DELAYS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = Math.random, onRetry = null } = {}) {
  const build = scheme.createPaymentPayload.bind(scheme);
  scheme.createPaymentPayload = async (...args) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await build(...args);
      } catch (e) {
        if (!isRpcRateLimited(e)) throw e;
        if (attempt >= delays.length) {
          const out = new Error(rateLimitMessage(customRpc));
          out.code = "SOLANA_RPC_RATE_LIMITED";
          throw out;
        }
        try { onRetry?.(attempt + 1); } catch { /* a counter only */ }
        await sleep(Math.round(delays[attempt] * (0.75 + 0.5 * random())));
      }
    }
  };
  return scheme;
}

/** Registers the x402 exact scheme on Solana for `signer`, as
 *  registerExactSvmScheme does (v2 on every `solana:*` network, v1 on every
 *  v1 Solana network), with two changes: with `rpcUrl`, Solana mainnet (v2
 *  and v1) is built from that RPC (an exact network entry is matched before
 *  the `solana:*` pattern), and every registered scheme retries a
 *  rate-limited RPC read (withRpcRetry). Returns the registered schemes. */
export async function registerSolanaExact(client, signer, { rpcUrl = null, retry = {} } = {}) {
  const { ExactSvmScheme } = await import("@x402/svm/exact/client");
  const { ExactSvmSchemeV1, NETWORKS } = await import("@x402/svm/v1");
  const wrap = (scheme, customRpc) => withRpcRetry(scheme, { ...retry, customRpc });
  const schemes = { any: wrap(new ExactSvmScheme(signer), false), v1: {}, mainnet: null, mainnetV1: null };
  client.register("solana:*", schemes.any);
  for (const network of NETWORKS) {
    schemes.v1[network] = wrap(new ExactSvmSchemeV1(signer), false);
    client.registerV1(network, schemes.v1[network]);
  }
  if (rpcUrl) {
    schemes.mainnet = wrap(new ExactSvmScheme(signer, { rpcUrl }), true);
    client.register(MAINNET_CAIP2, schemes.mainnet);
    schemes.mainnetV1 = wrap(new ExactSvmSchemeV1(signer, { rpcUrl }), true);
    client.registerV1(MAINNET_V1, schemes.mainnetV1);
  }
  return schemes;
}
