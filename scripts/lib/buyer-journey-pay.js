// One paid call made by a stock client, for the buyer-journey check
// (scripts/buyer-journey.js). This file is copied into the folder the stock
// clients were installed in (as bj-pay.mjs) and run there, so every package
// it imports is the fresh install a first-time buyer gets, not this
// repository's own copy.
//
// The wallet's guard is ours (scripts/lib/buyer-guard.js, imported by the
// file URL in BJ_GUARD): the x402 client signs only an exact USDC accept on
// Base at or under BJ_CAP_USD, and the mppx client is created with that
// ceiling on each method it holds, so mppx refuses a dearer challenge before
// it signs. One request, one payment at most; nothing is retried here.
//
// Env: BJ_LEG (x402 | mpp), BJ_URL, BJ_METHOD, BJ_BODY (JSON text or empty),
// BJ_CAP_USD, BJ_MPP_METHODS (comma list of tempo, evm; mpp only), BJ_GUARD,
// BJ_TLS_BOOT (optional), AGENT_KEY, POW_SECRET (optional: the heartbeat
// mark, so the ledger books the call as our own).
// Prints one JSON line: { status, text, receipt, paymentResponse,
// paymentReceipt, signedAtomic, chargedAtomic, method } or { error }.
import { createHmac } from "node:crypto";

const env = process.env;
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

try {
  if (env.BJ_TLS_BOOT) await import(env.BJ_TLS_BOOT);
  const guard = await import(env.BJ_GUARD);
  const capUsd = Number(env.BJ_CAP_USD);
  if (!(Number.isFinite(capUsd) && capUsd > 0)) throw new Error("no positive cap: nothing signed");
  const capText = String(Number(capUsd.toFixed(6)));
  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(String(env.AGENT_KEY || "").trim());
  const method = String(env.BJ_METHOD || "GET").toUpperCase();
  const init = method === "GET" ? { method } : { method, headers: { "Content-Type": "application/json" }, body: env.BJ_BODY || "{}" };
  const secret = String(env.POW_SECRET || "").trim();
  let authorization = null;
  const marked = (input, opts) => {
    const req = new Request(input, opts);
    if (secret) req.headers.set("X-Heartbeat-Token", createHmac("sha256", secret).update(`heartbeat:${Math.floor(Date.now() / 60_000)}`).digest("base64url").slice(0, 32));
    if (req.headers.get("authorization")) authorization = req.headers.get("authorization");
    return fetch(req);
  };
  let res, signedAtomic = null, chargedAtomic = null, used = null;
  if (env.BJ_LEG === "x402") {
    const [{ wrapFetchWithPayment }, { x402Client }, { registerExactEvmScheme }] = await Promise.all([
      import("@x402/fetch"), import("@x402/core/client"), import("@x402/evm/exact/client"),
    ]);
    const client = new x402Client();
    // As the published snippet does: the library's own default ceiling off, ours on.
    client.setSpendControls?.(false);
    registerExactEvmScheme(client, { signer: account });
    guard.guardCappedSigning(client, { maxUsd: capUsd, networks: ["eip155:8453"] });
    client.onAfterPaymentCreation(async ({ paymentPayload, selectedRequirements }) => {
      signedAtomic = guard.signedEvmValueOf(paymentPayload);
      used = `${selectedRequirements?.scheme}/${selectedRequirements?.network}`;
    });
    res = await wrapFetchWithPayment(marked, client)(env.BJ_URL, init);
  } else if (env.BJ_LEG === "mpp") {
    const [{ Mppx, tempo, evm }, { Credential }] = await Promise.all([import("mppx/client"), import("mppx")]);
    const methods = [];
    for (const m of String(env.BJ_MPP_METHODS || "").split(",").map((s) => s.trim()).filter(Boolean)) {
      if (m === "tempo") methods.push(tempo.charge({ account, ...guard.tempoCappedChargeOptions({ autoSwap: true, maxAmount: capText }) }));
      else if (m === "evm") methods.push(evm.charge({ account, currencies: [evm.assets.base.USDC], maxAmount: capText }));
      else throw new Error(`unknown MPP method ${m}`);
    }
    if (!methods.length) throw new Error("no MPP method");
    const mppx = Mppx.create({ methods, fetch: marked, polyfill: false });
    res = await mppx.fetch(env.BJ_URL, init);
    if (authorization && /^Payment /i.test(authorization)) {
      try {
        const cred = Credential.deserialize(authorization);
        chargedAtomic = cred?.challenge?.request?.amount != null ? String(cred.challenge.request.amount) : null;
        used = cred?.challenge?.method || null;
      } catch { /* the receipt still says what was charged */ }
    }
  } else throw new Error(`unknown leg ${env.BJ_LEG}`);
  const text = (await res.text()).slice(0, 65_536);
  say({
    status: res.status, text, method: used,
    receipt: res.headers.get("agent402-receipt"),
    paymentResponse: res.headers.get("payment-response") || res.headers.get("x-payment-response"),
    paymentReceipt: res.headers.get("payment-receipt"),
    signedAtomic, chargedAtomic,
  });
} catch (e) {
  say({ error: String(e?.message || e).slice(0, 300) });
  process.exitCode = 1;
}
