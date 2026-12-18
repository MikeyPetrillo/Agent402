// Self-hostable x402 facilitator for Stellar.
//
// Wires the official @x402/core orchestration (x402Facilitator) to the
// official @x402/stellar facilitator-side scheme (ExactStellarScheme), which
// already implements Soroban simulation/auth-entry validation and on-chain
// settlement confirmation internally - this file is glue, not a payment
// protocol reimplementation. Testnet by default; mainnet is an explicit
// opt-in via FACILITATOR_NETWORK=pubnet (see signer.js).
//
//   node index.js          (reads FACILITATOR_STELLAR_SECRET, PORT from env)
import express from "express";
import { x402Facilitator } from "@x402/core/facilitator";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { getHorizonClient, DEFAULT_TESTNET_RPC_URL } from "@x402/stellar";
import { loadSigner, NETWORK, RPC_CONFIG } from "./signer.js";
import { invalidVerify, invalidSettle, normalizeVerify, normalizeSettle } from "./shape.js";
import { createSerialQueue, holdMaxFrom } from "./queue.js";
import { withTimeout } from "./timeout.js";
import { installRpcDiagnostics } from "./rpc-diagnostics.js";
import { installRpcRequestTimeout } from "./rpc-timeout.js";
import { installRpcFailover, resolveFallbackUrls, checkRpcVersions, resolveMinRpcMajor } from "./rpc-failover.js";
import { installSignerReread } from "./signer-reread.js";
import { installSettleDeadline, newSettleContext, payerOfPayload, settleJob } from "./settle-deadline.js";
import { installPollClamp } from "./settle-poll.js";
import { installFeeBid, resolveBidStroops, assertFeeBumpUnpatched } from "./fee-bid.js";
import { AsyncLocalStorage } from "node:async_hooks";
import tls from "node:tls";
import https from "node:https";
import { createHash, X509Certificate } from "node:crypto";
import { openFacilitatorRefusal, tokenMatches, relayOnlyRefusal, relayOnlySwitch, addressList, signingHalted } from "./access-policy.js";

// Distrusted intermediate CAs: refuse any TLS chain (Soroban RPC, Horizon,
// anything this process connects to) that passes through one of these keys.
// Their private keys are recoverable (Mozilla bug 2083449) and a cross-signed
// path to "emSign ECC Root CA - G3" makes them validate in Node's bundled
// store, which checks no revocation. Keyed on the SubjectPublicKeyInfo sha256.
// The same list as src/tls-distrust.js (scripts/test-tls-distrust.js holds
// the copies equal); it lives here because Dockerfile.facilitator copies an
// explicit file list. Node's TLS client reads tls.checkServerIdentity at
// connect time, so replacing it covers node:https, fetch and the SDKs' HTTP
// clients. REMOVAL: drop it once the pinned node:24-slim base image ships a
// CA store that no longer builds this path.
const DISTRUSTED_SPKI_SHA256 = new Map([
  ["ebed6475c2c2d80fcb199f3fe8dd6e6b3ce60b77eb15d4e42c3dec0c6f5b5105", "EM DV TLS CA - G3B"],
  ["43bffa19d6ef651451f6841e019931e96f6f2eaeff28ab4b6f1ce4576de2717b", "EM OV TLS CA - G3B"],
  ["e0254c7fcdc265e2f0f8a428dabb75ab4ae039b4872d62f5ee57f0877d5a8a41", "EM EV TLS CA - G3B"],
  ["49dd353dc2b919a3770645117d0e60c16115e7d1bc259eefe734b00ea434fe5f", "EM DV TLS CA - G3C"],
  ["63ecefee431d49523bc1136c4e72d0206a477086caf606cd5cf025686c109cf8", "EM OV TLS CA - G3C"],
  ["5c0660a2b164910d8ff589c18e14552e9e0ec237dcefe2cb736d41a4811f81a0", "EM EV TLS CA - G3C"],
  ["ec4ffa1ad0ac88081314b7aaffef6a91f97cd57291bb5ba686c5415f5eb4f6b6", "EM OV CS CA - G3B"],
  ["92c063d67e8f14db71d288e11266ffdaf69cbf115f7bab14f3bc2f68d25e0e30", "EM OV CS CA - G3C"],
]);
const nodeCheckServerIdentity = tls.checkServerIdentity;
function distrustCheckServerIdentity(host, cert) {
  const seen = [];
  for (let c = cert; c && typeof c === "object" && !seen.includes(c) && seen.length < 16; c = c.issuerCertificate === c ? null : c.issuerCertificate) {
    seen.push(c);
    if (!c.raw) continue;
    let spki;
    try {
      spki = createHash("sha256").update(new X509Certificate(c.raw).publicKey.export({ type: "spki", format: "der" })).digest("hex");
    } catch {
      return Object.assign(new Error(`Refusing the TLS certificate for ${host}: distrusted intermediate check could not read the certificate chain`), { code: "ERR_TLS_DISTRUSTED_INTERMEDIATE" });
    }
    const name = DISTRUSTED_SPKI_SHA256.get(spki);
    if (name) return Object.assign(new Error(`Refusing the TLS certificate for ${host}: distrusted intermediate (${name}) in the certificate chain`), { code: "ERR_TLS_DISTRUSTED_INTERMEDIATE" });
  }
  return nodeCheckServerIdentity(host, cert);
}
tls.checkServerIdentity = distrustCheckServerIdentity;
https.globalAgent.options.checkServerIdentity = distrustCheckServerIdentity;

// The running settle's context (deadline, submitted hash), read by the RPC
// patches below and the poll clamp.
const settleContext = new AsyncLocalStorage();

// Must install before ExactStellarScheme ever calls getRpcClient() /
// sendTransaction() - a patch applied after the first real request would
// simply miss it. The request timeout goes FIRST so the diagnostics wrapper
// sits outermost and still sees every sendTransaction result.
// 10s per RPC round-trip: a stalled provider surfaces well inside the
// caller's 30s settle budget WITH an error body (and payer), instead of the
// caller giving up blind at 30s and this side hitting its 60s guard alone
// (2026-08-14 and 2026-08-19, both pre-submission stalls).
installRpcRequestTimeout(process.env.FACILITATOR_RPC_TIMEOUT_MS === undefined ? 10_000 : Number(process.env.FACILITATOR_RPC_TIMEOUT_MS));
installRpcDiagnostics();
// Before the failover, so its attempts and hedged reads are checked too: past
// a settle's deadline no pre-submit step runs and nothing is submitted.
console.log(`[startup] settle deadline guard installed (${installSettleDeadline(() => settleContext.getStore())} pre-submit rpc.Server methods refuse once a settle's deadline has passed)`);
// Installed LAST so it wraps the timeout + diagnostics and sees their errors.
// Reads that stay silent past FACILITATOR_RPC_HEDGE_MS (default 3 s) are also
// sent to the first fallback; first answer wins (2026-08-28: a slow-but-
// answering primary spent the whole settle budget without one error).
installRpcFailover(resolveFallbackUrls(NETWORK, process.env.FACILITATOR_RPC_FALLBACK_URLS), {
  hedgeMs: process.env.FACILITATOR_RPC_HEDGE_MS === undefined ? 3_000 : Number(process.env.FACILITATOR_RPC_HEDGE_MS),
});

// The settlement transaction's inclusion-fee bid. @x402/stellar hardcodes the
// network minimum (100 stroops), which loses Stellar's fee auction whenever
// the ledger is busy - measured 2026-08-31 as a 37.5% Stellar rail failure
// rate over 30 days, in two shapes (txInsufficientFee at submission, or
// PENDING then dropped). Stellar charges the clearing price rather than the
// bid, so raising it is a ceiling, not a cost. See fee-bid.js.
const FEE_BID_STROOPS = resolveBidStroops(process.env.FACILITATOR_INCLUSION_FEE_STROOPS);
if (!installFeeBid({ bidStroops: FEE_BID_STROOPS })) {
  console.warn(`[startup] Stellar inclusion-fee bid NOT installed (FACILITATOR_INCLUSION_FEE_STROOPS=${FEE_BID_STROOPS}) - settlements bid the network minimum and will lose the fee auction on busy ledgers.`);
}

const PORT = Number(process.env.PORT) || 4021;
const AUTH_TOKEN = (process.env.FACILITATOR_AUTH_TOKEN || "").trim();
const ALLOWED_PAYTO = (process.env.FACILITATOR_ALLOWED_PAYTO || "")
  .split(",").map((s) => s.trim()).filter(Boolean);
// Relay-only mode (access-policy.js relayOnlyRefusal): off unless set. Each
// /verify and /settle then admits only a buyer-signed transfer to the
// requested payTo whose parties are neither this signer, a listed own wallet
// (FACILITATOR_OWN_WALLETS) nor a screened address
// (FACILITATOR_SCREENED_ADDRESSES); a settle is verified first to name its payer.
const RELAY_ONLY = relayOnlySwitch(process.env.FACILITATOR_RELAY_ONLY);
const OWN_WALLETS = addressList(process.env.FACILITATOR_OWN_WALLETS);
const SCREENED = addressList(process.env.FACILITATOR_SCREENED_ADDRESSES);
// 1 XLM, not 5. At the observed per-settlement fee, 1 XLM is hundreds of
// settlements and 5 XLM was thousands - a threshold that pages while years of
// runway remain is an alarm nobody reads. Raised bids do not change this much.
const LOW_BALANCE_XLM = Number(process.env.FACILITATOR_LOW_BALANCE_XLM) || 1;
// Found live in production (2026-08-14, first full day on mainnet): a
// /settle call hung for 300s straight - no timeout, no error, nothing on
// Horizon either (verified after the fact: neither the payer nor this
// facilitator's own signer account shows any transaction from that window,
// so the underlying RPC call stalled before ever submitting anything). The
// calling side eventually gave up and closed the connection; Railway logged
// it as a 499 with an empty body, which surfaced upstream as an opaque 502.
// @x402/stellar's own documented worst case is a 15-attempt x 1s poll
// (~15s) AFTER submission - these bounds exist to fail fast and loud well
// before that, not to fit real-world settlement time exactly.
// 25 s (was 60 s): the CALLER gives up at 30 s, so a 60 s bound here meant
// every slow settle reached the caller as a bodiless timeout with no payer
// and no hash. Now this side answers first, with both. The post-submit poll
// is capped separately (FACILITATOR_MAX_POLL_ATTEMPTS, settle-poll.js).
const SETTLE_TIMEOUT_MS = Number(process.env.FACILITATOR_SETTLE_TIMEOUT_MS) || 25_000;
// How long the queue slot stays held for a timed-out settle's work after the
// answer went out (queue.js). Past the deadline nothing new is submitted, so
// this only waits for a submission already sent, or its poll, to finish.
const SETTLE_HOLD_MAX_MS = holdMaxFrom(process.env.FACILITATOR_SETTLE_HOLD_MAX_MS, SETTLE_TIMEOUT_MS + 60_000);
const MAX_POLL_ATTEMPTS = Number(process.env.FACILITATOR_MAX_POLL_ATTEMPTS) || 8;
const VERIFY_TIMEOUT_MS = Number(process.env.FACILITATOR_VERIFY_TIMEOUT_MS) || 30_000;
const HEALTH_TIMEOUT_MS = Number(process.env.FACILITATOR_HEALTH_TIMEOUT_MS) || 10_000;

// Open on mainnet (no token, no payTo allowlist): refuse to start unless the
// operator opted in with FACILITATOR_ALLOW_OPEN=1 (access-policy.js).
const openRefusal = openFacilitatorRefusal({
  network: NETWORK, authToken: AUTH_TOKEN, allowedPayTo: ALLOWED_PAYTO,
  allowOpen: process.env.FACILITATOR_ALLOW_OPEN === "1",
  relayOnly: RELAY_ONLY,
});
if (openRefusal) {
  console.error(openRefusal);
  process.exit(1);
}
if (!AUTH_TOKEN) {
  console.warn("[startup] FACILITATOR_AUTH_TOKEN is not set - /verify, /settle, and /supported are UNAUTHENTICATED.");
}
if (!ALLOWED_PAYTO.length) {
  console.warn("[startup] FACILITATOR_ALLOWED_PAYTO is not set - this facilitator will settle to ANY payTo, which lets unrelated parties use it as a free gas sponsor.");
}

const signer = loadSigner();
/** The relay rule's refusal reason for this payer and requirement, or null (relay-only mode). */
const relayRefusalOf = (payer, requirements) => relayOnlyRefusal({ payer, payTo: requirements?.payTo, signerAddress: signer.address, ownWallets: OWN_WALLETS, screened: SCREENED });
if (RELAY_ONLY) console.log(`[startup] relay-only: buyer-signed transfers to the requested payTo only; ${OWN_WALLETS.length} own wallet(s) and ${SCREENED.length} screened address(es) refused besides the signer.`);
// Outermost on getAccount, so each reread goes through failover and timeout.
installSignerReread(signer.address);
const horizon = getHorizonClient(NETWORK);

// areFeesSponsored: true is not a preference - it's the only value the
// current x402 Stellar spec/client support (the scheme's own source comment
// says so directly), and the facilitator's signer account pays the
// transaction fee on every settlement regardless of this flag's value.
const stellarScheme = new ExactStellarScheme([signer], {
  areFeesSponsored: true,
  ...(RPC_CONFIG ? { rpcConfig: RPC_CONFIG } : {}),
});

const facilitator = new x402Facilitator().register(NETWORK, stellarScheme);
installPollClamp(Object.getPrototypeOf(stellarScheme), {
  maxAttempts: MAX_POLL_ATTEMPTS,
  onHash: (h) => { const c = settleContext.getStore(); if (c) c.txHash = String(h || ""); },
});
// We configure no feeBumpSigner, so build() (which the fee bid patches) makes
// the transaction we submit. If one is ever added, the fee bump is built with
// the vendor's own hardcoded BASE_FEE and the bid silently reverts - this says
// so at startup rather than letting it return as a mystery failure rate.
assertFeeBumpUnpatched(stellarScheme);

// Settlement is serialized through this queue - see queue.js. Only settle()
// touches the signer's Stellar sequence number; verify() is read-only
// simulation and stays fully concurrent.
const enqueueSettle = createSerialQueue({ holdMaxMs: SETTLE_HOLD_MAX_MS });

const app = express();

function isPlausiblePaymentRequirements(r) {
  return !!r && typeof r === "object"
    && typeof r.scheme === "string"
    && typeof r.network === "string"
    && typeof r.asset === "string"
    && typeof r.amount === "string"
    && typeof r.payTo === "string";
}

function isPlausiblePaymentPayload(p) {
  return !!p && typeof p === "object"
    && typeof p.x402Version === "number"
    && !!p.accepted && typeof p.accepted === "object"
    && !!p.payload && typeof p.payload === "object";
}

function bestEffortNetwork(body) {
  return body?.paymentRequirements?.network || body?.paymentPayload?.accepted?.network || undefined;
}

function safeMessage(err) {
  return (err?.message || String(err)).slice(0, 300);
}

// Best-effort payer recovery for a /settle call that never returned a
// vendor result at all (threw, or hit our own timeout above). A normal
// vendor-reported failure already carries `payer` on every branch of its
// result object (verified against @x402/stellar's own source - it resolves
// `payer` once, early, from the verify step, and threads it through every
// return path); it's only the "we never got a result back" case that has
// nothing. Without this, src/stellar-confirm.js's settlePayerOf(res) reads
// undefined and its whole "ask the chain before believing a failure" check
// silently no-ops - exactly the class of quietly-dead safety net this
// codebase has hit before (see its own header comment). The payer is read
// from the payload's envelope (payerOfPayload, the field verify reports)
// with no RPC call, so this answer never waits on a node past the settle
// deadline: the whole /settle answer stays inside SETTLE_TIMEOUT_MS.
function bestEffortPayer(paymentPayload, paymentRequirements) {
  return payerOfPayload(paymentPayload, paymentRequirements);
}

// Auth failure is an access-control rejection, not a business outcome, so it
// is NOT held to the "always 200" rule below - a 401 is exactly what
// @x402/core's HTTPFacilitatorClient already treats any non-2xx as (a
// rejection), so this reads correctly to any x402-compliant caller.
function requireAuth(req, res, next) {
  if (!AUTH_TOKEN) return next();
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!tokenMatches(token, AUTH_TOKEN)) return res.status(401).json({ error: "unauthorized" });
  next();
}

// Placed immediately after express.json() so a malformed body never even
// reaches a route handler - it's still answered in schema-shaped JSON with
// HTTP 200, matching every other "we could classify this as invalid" path.
app.use(express.json({ limit: "256kb" }));
app.use((err, req, res, next) => {
  if (err?.type !== "entity.parse.failed") return next(err);
  if (req.path === "/settle") {
    return res.status(200).json(invalidSettle("invalid_request_malformed_body"));
  }
  return res.status(200).json(invalidVerify("invalid_request_malformed_body"));
});

app.get("/supported", requireAuth, (req, res) => {
  try {
    res.status(200).json(facilitator.getSupported());
  } catch (err) {
    console.error("[/supported] unexpected error:", err);
    res.status(200).json({ kinds: [], extensions: [], signers: {} });
  }
});

app.post("/verify", requireAuth, async (req, res) => {
  const { paymentPayload, paymentRequirements } = req.body ?? {};
  if (!isPlausiblePaymentPayload(paymentPayload) || !isPlausiblePaymentRequirements(paymentRequirements)) {
    return res.status(200).json(invalidVerify("invalid_request_malformed_body"));
  }
  if (ALLOWED_PAYTO.length && !ALLOWED_PAYTO.includes(paymentRequirements.payTo)) {
    return res.status(200).json(invalidVerify("payto_not_allowed"));
  }
  if (signingHalted()) return res.status(200).json(invalidVerify("signing_halted"));
  try {
    const result = await withTimeout(facilitator.verify(paymentPayload, paymentRequirements), VERIFY_TIMEOUT_MS, "verify");
    const relayRefused = RELAY_ONLY && result?.isValid ? relayRefusalOf(result.payer, paymentRequirements) : null;
    if (relayRefused) return res.status(200).json(invalidVerify(relayRefused, result.payer));
    res.status(200).json(normalizeVerify(result));
  } catch (err) {
    console.error("[/verify] dispatch error:", err);
    const reason = err?.code === "FACILITATOR_TIMEOUT" ? "verify_timed_out" : "facilitator_dispatch_error";
    res.status(200).json(invalidVerify(reason, undefined, safeMessage(err)));
  }
});

app.post("/settle", requireAuth, async (req, res) => {
  const { paymentPayload, paymentRequirements } = req.body ?? {};
  if (!isPlausiblePaymentPayload(paymentPayload) || !isPlausiblePaymentRequirements(paymentRequirements)) {
    return res.status(200).json(invalidSettle("invalid_request_malformed_body", bestEffortNetwork(req.body)));
  }
  if (ALLOWED_PAYTO.length && !ALLOWED_PAYTO.includes(paymentRequirements.payTo)) {
    return res.status(200).json(invalidSettle("payto_not_allowed", paymentRequirements.network));
  }
  // The emergency stop, read from this service's own environment at call time
  // (the main server does not ask while its own is set): nothing is signed.
  if (signingHalted()) return res.status(200).json(invalidSettle("signing_halted", paymentRequirements.network));
  // Relay-only: verified first, so the relay rule reads the payer before
  // anything is submitted; a refused or invalid payment submits nothing.
  if (RELAY_ONLY) {
    let v = null;
    try { v = await withTimeout(facilitator.verify(paymentPayload, paymentRequirements), VERIFY_TIMEOUT_MS, "verify"); } catch { v = null; }
    const refused = !v?.isValid ? (v?.invalidReason || "relay_verify_failed") : relayRefusalOf(v.payer, paymentRequirements);
    if (refused) return res.status(200).json(invalidSettle(refused, paymentRequirements.network));
  }
  // This request's settle context, kept in the request: the catch below reads
  // the hash this settle submitted, never another request's.
  const ctx = newSettleContext(SETTLE_TIMEOUT_MS);
  try {
    // The caller is answered at SETTLE_TIMEOUT_MS, but the vendor settle is
    // not cancellable and keeps running. Two things keep that from racing the
    // signer's sequence number: ctx.deadline makes settle-deadline.js refuse
    // every pre-submit step and the submission itself once it has passed, and
    // hold(work) keeps this queue slot until the work has actually stopped
    // (bounded by SETTLE_HOLD_MAX_MS), so the next settle never reads the
    // sequence while this one could still submit or is still landing.
    // The deadline runs from this request's arrival (newSettleContext), so a
    // settle that waited in the queue behind a held one gets only what is left
    // of it, and one whose caller has gone or whose time is up never starts.
    let clientGone = false;
    res.on("close", () => { if (!res.writableEnded) clientGone = true; });
    let result = await enqueueSettle(settleJob(ctx, {
      run: (c, fn) => settleContext.run(c, fn),
      clientClosed: () => clientGone || req.socket?.destroyed === true,
      settle: () => facilitator.settle(paymentPayload, paymentRequirements),
    }));
    // The deadline check and the timer can land in either order; a settle
    // that ended because a step was refused at the deadline reads as timed out.
    if (!result?.success && ctx.deadlineRefused) result = { ...result, errorReason: "settle_timed_out" };
    console.log(`[/settle] ${result?.success ? "settled" : `not settled (${result?.errorReason || "?"})`} in ${Date.now() - ctx.startedAt}ms${ctx.txHash ? ` tx ${ctx.txHash.slice(0, 12)}...` : " (nothing submitted)"}`);
    res.status(200).json(normalizeSettle(result, paymentRequirements.network));
  } catch (err) {
    const reason = err?.code === "FACILITATOR_TIMEOUT" ? "settle_timed_out" : "facilitator_dispatch_error";
    // The underlying settle may already have submitted, or may have a
    // submission still in flight (see the comment above) - either way this response is
    // reporting failure without knowing that for certain, so the calling
    // side needs `payer` to be able to check the chain itself. Best-effort:
    // if this also fails, the response is no worse than it was before this
    // fix, just still missing payer.
    const payer = bestEffortPayer(paymentPayload, paymentRequirements);
    // The hash of whatever was submitted before the RESPONSE rides along, so the
    // caller's on-chain confirmation can check that exact transaction: the
    // polled hash, or, for a submission still in flight at the deadline, the
    // hash recorded as it was sent (settle-deadline.js). That one may yet
    // land, so the caller is handed it to confirm rather than a bare failure.
    const txHash = ctx.txHash || ctx.sentHash || "";
    console.error(`[/settle] dispatch error${txHash ? ` (submitted ${txHash.slice(0, 12)}... before the response)` : " (nothing submitted before the response)"}:`, err);
    res.status(200).json({ ...invalidSettle(reason, paymentRequirements.network, safeMessage(err)), payer, ...(txHash ? { transaction: txHash } : {}) });
  }
});

// Unauthenticated by design - read-only, exposes no secret, just a public
// address and a balance number, so a future external monitor can poll it
// without needing the facilitator's own auth token.
app.get("/health", async (req, res) => {
  try {
    const account = await withTimeout(horizon.loadAccount(signer.address), HEALTH_TIMEOUT_MS, "health");
    const native = account.balances.find((b) => b.asset_type === "native");
    const xlmBalance = native ? Number(native.balance) : 0;
    res.status(200).json({
      signerAddress: signer.address,
      xlmBalance,
      low: xlmBalance < LOW_BALANCE_XLM,
    });
  } catch (err) {
    console.error("[/health] unexpected error:", err);
    res.status(200).json({ signerAddress: signer.address, xlmBalance: null, low: null, error: safeMessage(err) });
  }
});

// Only auto-start when run directly (`node index.js`) - test.js spawns this
// same file as a child process, which is exactly that case; importing this
// module for in-process testing would not be.
if (import.meta.url === `file://${process.argv[1]}`) {
  const httpServer = app.listen(PORT, () => {
    console.log(`agent402-facilitator (Stellar, ${NETWORK}) listening on :${PORT}`);
    console.log(`facilitator address: ${signer.address}`);
    // Once, after listen, off every settle: a log line per RPC, a warning for
    // one below the network's or the next scheduled protocol.
    const minRpcMajor = resolveMinRpcMajor(process.env.FACILITATOR_RPC_MIN_VERSION);
    if (minRpcMajor !== null) {
      checkRpcVersions([RPC_CONFIG?.url || DEFAULT_TESTNET_RPC_URL, ...resolveFallbackUrls(NETWORK, process.env.FACILITATOR_RPC_FALLBACK_URLS)], { minMajor: minRpcMajor })
        .catch(() => {});
    }
  });

  // Graceful shutdown: a Railway redeploy sends SIGTERM. Stop accepting new
  // connections but let an in-flight /verify or /settle finish - these are
  // money-moving requests, and a hard kill mid-settle is the same "took the
  // work, dropped the answer" failure src/server.js's own drain logic exists
  // to prevent. Only works if the platform grants a grace period (Railway
  // defaults to 0s between SIGTERM and SIGKILL - RAILWAY_DEPLOYMENT_DRAINING_SECONDS
  // must be set on this service, same as the main app's).
  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received - draining in-flight requests`);
    httpServer.close(() => process.exit(0));
    httpServer.closeIdleConnections();
    setInterval(() => httpServer.closeIdleConnections(), 5_000).unref();
    // Must stay ABOVE SETTLE_TIMEOUT_MS (our own settle call is now bounded
    // by it, see above), or a redeploy could hard-exit while a legitimate,
    // still-within-its-own-bound settlement is in flight - the exact failure
    // this drain logic exists to prevent. Default 60s + 15s margin = 75s,
    // comfortably under production's RAILWAY_DEPLOYMENT_DRAINING_SECONDS=90
    // (the point Railway sends SIGKILL regardless, so exiting any later than
    // that achieves nothing but a worse-attributed crash). Raising
    // FACILITATOR_SETTLE_TIMEOUT_MS past ~75s means also raising
    // RAILWAY_DEPLOYMENT_DRAINING_SECONDS on the Railway service to match -
    // this only derives the floor, it cannot widen Railway's own deadline.
    setTimeout(() => process.exit(0), Math.max(SETTLE_TIMEOUT_MS + 15_000, 30_000)).unref();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

export { app };
