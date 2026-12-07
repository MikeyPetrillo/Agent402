// The paid canary's Lightning leg: one call paid over the MPP `lightning`
// method by a canary wallet of its own (LIGHTNING_CANARY_MNEMONIC, an Actions
// secret the owner funds; never printed, blanked in every install step), when
// and only when production's 402 carries a lightning challenge.
//
// The leg, in order:
//   1. The route's live 402 (LEG_PATH, a priced own tool at or above the
//      Lightning floor). No lightning challenge: skipped, nothing recorded
//      (the rail is off, its rate is stale or its mint budget is spent).
//   2. The challenge's amount, in whole sats, times the canary's own reading
//      of the rate must be at most LIGHTNING_LEG_MAX_USD; the invoice must
//      decode, be for exactly that amount on the named network, and carry the
//      challenge's payment hash. Anything else pages: money asked for wrongly.
//   3. The canary wallet pays the invoice (routing fees capped at
//      LIGHTNING_LEG_MAX_FEE_SATS) and must return the preimage of that hash.
//   4. The credential is sent; the answer must be 200 with a Payment-Receipt
//      naming the payment hash. A 402 or 5xx after a paid invoice pages: the
//      payment was final, so a refused proof is a charged failure.
// The canary's wallet is its own; it never holds the receive wallet's seed.
import { Challenge, Credential, Receipt } from "mppx";
import { createHash, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decodeBolt11 } from "../src/bolt11.js";

export const LIGHTNING_LEG_PATH = "/api/x402-trending";
export const LIGHTNING_LEG_MAX_USD = 0.05;
export const LIGHTNING_LEG_MAX_FEE_SATS = 20;

/** The lightning challenge in a WWW-Authenticate value, or null. */
export function lightningChallengeOf(www) {
  for (const p of String(www || "").split(/,\s*(?=Payment\s)/)) {
    try { const c = Challenge.deserialize(p.trim()); if (c.method === "lightning") return c; } catch { /* another scheme */ }
  }
  return null;
}

/**
 * Run the leg. `walletOf()` gives the canary's payer wallet (the adapter in
 * services/lightning-wallet/spark-adapter.js over the canary's own seed) or null; `rateUsd()` the
 * canary's own BTC/USD reading or null. Returns { kind: skip|ok|warn|page, detail }.
 */
export async function runLightningLeg({ target, fetchImpl = fetch, walletOf, rateUsd, path = LIGHTNING_LEG_PATH, maxUsd = LIGHTNING_LEG_MAX_USD } = {}) {
  const r402 = await fetchImpl(`${target}${path}`);
  if (r402.status !== 402) return { kind: "warn", detail: `the unpaid call answered ${r402.status}, not 402` };
  const ch = lightningChallengeOf(r402.headers.get("www-authenticate"));
  if (!ch) return { kind: "skip", detail: "no lightning challenge on the 402 (off, rate stale or mint budget spent)" };
  const wallet = await walletOf?.();
  if (!wallet) return { kind: "skip", detail: "no canary Lightning wallet configured" };
  const sats = Number(ch.request?.amount);
  const md = ch.request?.methodDetails || {};
  const d = decodeBolt11(md.invoice);
  if (!Number.isSafeInteger(sats) || sats <= 0 || !d || d.amountMsat !== BigInt(sats) * 1000n || d.paymentHash !== md.paymentHash || ch.request?.currency !== "sat") return { kind: "page", detail: "the lightning challenge's invoice does not match its amount or payment hash" };
  const rate = await rateUsd?.();
  if (!(rate > 0)) return { kind: "skip", detail: "no BTC/USD reading for the cap check" };
  if ((sats / 1e8) * rate > maxUsd) return { kind: "page", detail: "the lightning challenge asks more than the leg's cap" };
  let paid;
  try { paid = await wallet.payInvoice({ invoice: md.invoice, maxFeeSats: LIGHTNING_LEG_MAX_FEE_SATS, idempotencyKey: `canary:${md.paymentHash}` }); }
  catch { return { kind: "warn", detail: "the canary wallet could not pay (funding or routing); nothing was delivered" }; }
  if (paid?.status !== "paid" || !paid.preimage) return { kind: "warn", detail: `the canary wallet's send is ${paid?.status || "unknown"}` };
  if (createHash("sha256").update(Buffer.from(paid.preimage, "hex")).digest("hex") !== md.paymentHash) return { kind: "page", detail: "the paid invoice's preimage does not hash to its payment hash" };
  const cred = Credential.serialize(Credential.from({ challenge: ch, payload: { preimage: paid.preimage } }));
  const res = await fetchImpl(`${target}${path}`, { headers: { Authorization: cred } });
  await res.text().catch(() => "");
  if (res.status !== 200) return { kind: "page", detail: `a paid lightning proof was answered ${res.status} (charged: the server books it owed)` };
  let ref = null;
  try { ref = Receipt.deserialize(String(res.headers.get("payment-receipt"))).reference; } catch { ref = null; }
  if (ref !== md.paymentHash) return { kind: "page", detail: "the 200 carries no receipt naming the payment hash" };
  return { kind: "ok", detail: `paid ${sats} sats, served, receipt names the payment hash`, paymentHash: md.paymentHash };
}

/** The canary's payer wallet from LIGHTNING_CANARY_MNEMONIC (its own seed),
 *  through the wallet service's own adapter (services/lightning-wallet; the
 *  SDK resolves from that package's install); null when unset or when the SDK
 *  package is not installed. The seed is never printed. */
export async function canaryLightningWallet(env = process.env) {
  const seed = String(env.LIGHTNING_CANARY_MNEMONIC || "").trim();
  if (!seed) return null;
  const network = ["mainnet", "signet", "regtest"].includes(String(env.LIGHTNING_CANARY_NETWORK || "mainnet")) ? String(env.LIGHTNING_CANARY_NETWORK || "mainnet") : "mainnet";
  const { loadSparkWallet } = await import("../services/lightning-wallet/spark-adapter.js");
  const { wallet } = await loadSparkWallet({ seed, network, log: (l) => console.warn(l.replace("[lightning-wallet]", "lightning canary:")) });
  return wallet;
}
/** The canary's own BTC/USD reading (the server's sources, read here). */
export async function canaryRateUsd() {
  const { createBtcUsdRate } = await import("../src/btc-usd-rate.js");
  const r = createBtcUsdRate({ log: () => {} });
  return (await r.refresh())?.usd ?? null;
}

// The leg runs in a child process of its own. The paid canary's environment
// holds every canary wallet key and service secret; the wallet SDK this leg
// loads is outside code, so it never runs where it could read them. The child's
// environment is built from nothing: the canary's own Lightning seed and
// network, the target, the heartbeat tokens for the minutes the leg may run
// (each one names a minute, not the secret it is made from), and what node
// needs to start. The seed travels in that environment, never on argv.
export const LIGHTNING_LEG_TIMEOUT_MS = 150_000;
export const LIGHTNING_CHILD_SCRIPT = new URL("./canary-lightning-child.js", import.meta.url);
const CHILD_RESULT = "LIGHTNING_LEG_RESULT ";
const NODE_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "SYSTEMROOT"];

/** The child's whole environment: only what the leg needs. */
export function lightningChildEnv(parentEnv = process.env, { target, heartbeatTokens = {}, reportEnv = false } = {}) {
  const env = {};
  for (const k of NODE_ENV_KEYS) if (parentEnv[k] !== undefined) env[k] = String(parentEnv[k]);
  for (const k of ["LIGHTNING_CANARY_MNEMONIC", "LIGHTNING_CANARY_NETWORK"]) if (parentEnv[k] !== undefined) env[k] = String(parentEnv[k]);
  env.LIGHTNING_LEG_TARGET = String(target || "");
  env.LIGHTNING_LEG_HEARTBEAT_TOKENS = JSON.stringify(heartbeatTokens || {});
  if (reportEnv) env.LIGHTNING_LEG_REPORT_ENV = "1";
  return env;
}

/** The heartbeat marker (src/pow.js) for each minute from now to the leg's deadline. */
export function heartbeatTokensFor(secret, timeoutMs = LIGHTNING_LEG_TIMEOUT_MS, now = Date.now()) {
  const out = {};
  if (!secret) return out;
  const first = Math.floor(now / 60_000);
  for (let m = first; m <= first + Math.ceil(timeoutMs / 60_000) + 1; m++) out[m] = createHmac("sha256", secret).update(`heartbeat:${m}`).digest("base64url").slice(0, 32);
  return out;
}

/**
 * Run the leg in its child and return its result ({ kind, detail, ... }).
 * A child that does not finish in `timeoutMs` is stopped and read as a warn;
 * one that fails or prints no result throws, as the leg's own errors do.
 */
export function runLightningLegInChild({ target, env = process.env, timeoutMs = LIGHTNING_LEG_TIMEOUT_MS, heartbeatTokens, reportEnv = false, script = LIGHTNING_CHILD_SCRIPT, onLog = (l) => process.stderr.write(l) } = {}) {
  const childEnv = lightningChildEnv(env, { target, heartbeatTokens: heartbeatTokens ?? heartbeatTokensFor(String(env.POW_SECRET || "").trim(), timeoutMs), reportEnv });
  return new Promise((resolve, reject) => {
    const scriptPath = script instanceof URL ? fileURLToPath(script) : String(script);
    const child = spawn(process.execPath, [scriptPath], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; if (out.length > 1_000_000) out = out.slice(-500_000); });
    child.stderr.on("data", (d) => onLog(String(d)));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ kind: "warn", detail: `the leg did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped (whether an invoice was paid is not known)` });
      const lines = out.split("\n");
      for (const l of lines) if (l && !l.startsWith(CHILD_RESULT)) onLog(`${l}\n`);
      const line = lines.filter((l) => l.startsWith(CHILD_RESULT)).pop();
      let res = null;
      try { res = line ? JSON.parse(line.slice(CHILD_RESULT.length)) : null; } catch { res = null; }
      if (res?.error) return reject(new Error(String(res.error)));
      if (!res || typeof res.kind !== "string") return reject(new Error(`the lightning leg's child ended (code ${code}) without a result`));
      resolve(res);
    });
  });
}

/** The child's own end of the line: prints its result for the parent and
 *  resolves once it is written (a pipe write can be asynchronous, and the
 *  child exits right after, whatever handles the wallet SDK left open). */
export function printLightningChildResult(res) {
  return new Promise((resolve) => process.stdout.write(`${CHILD_RESULT}${JSON.stringify(res)}\n`, () => resolve()));
}
