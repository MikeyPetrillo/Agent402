// The daily paid check of the repeat-use tools (src/repeat-use-tools.js):
// buy each one ONCE from production with the CI burner, on Base, and read the
// answer against its published example. A field the example carries data in
// that comes back null or missing, an array the example fills that comes back
// empty, a field whose type changed, an error status or a payment that did not
// settle is a failure, and any failure pages one fixed-text issue
// (.github/workflows/repeat-use-check.yml, scripts/check-issue.js).
//
// Spend is explicit and small: every buy is signed under its own list price
// (the chat tiers under CHAT_BUY_MAX_USD), and the run under
// REPEAT_USE_CHECK_MAX_USD in all (default RUN_MAX_USD_DEFAULT): a plan over
// it is refused whole before anything is signed, and a signature that would
// take the run past it is refused at signing. The buys carry the heartbeat
// mark, so the ledger books them as our own.
//
// Exit codes: 0 every tool answered whole; 1 one or more failed (page);
// 2 misconfiguration (no key, a plan over the cap).
//
//   BURNER_KEY=0x... POW_SECRET=... node scripts/repeat-use-check.js
import "../src/tls-distrust-boot.js"; // refuse TLS chains through a distrusted intermediate CA
import { pushAll } from "./lib/spread-safe.js";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { assertOwnPaidTarget, guardCappedSigning, capFromEnv, checkAccept } from "./lib/buyer-guard.js";
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";
import { repeatUseDefs } from "./lib/repeat-use-defs.js";
import { REPEAT_USE_RUN_MAX_USD } from "./lib/keepalive-plan.js";

// The run cap's default lives beside the burner's low-water mark, which counts it.
export const RUN_MAX_USD_DEFAULT = REPEAT_USE_RUN_MAX_USD;
export const CHAT_BUY_MAX_USD = 0.02;
const BASE = "eip155:8453";

// The chat tiers are bought with a reply budget that ends in text (a model
// that reasons first can end an answer of one token empty); a flat tier's
// price does not move with it, and the metered tier's quote for this body is
// held under CHAT_BUY_MAX_USD at signing.
const CHAT_BODY = { model: "openai/gpt-5-nano", messages: [{ role: "user", content: "Reply with exactly: OK" }], max_tokens: 64 };
export const BODY_OVERRIDES = Object.freeze({
  "v1-chat-metered": CHAT_BODY,
  "v1-chat-nano": CHAT_BODY,
  "v1-chat": { messages: [{ role: "user", content: "Reply with exactly: OK" }], max_tokens: 64 },
});
// Fields an answer may leave null where the example shows a figure: each is
// documented as optional on its tool (a reference read that did not run).
export const MAY_BE_NULL = Object.freeze({
  "crypto-price": ["divergencePct", "referenceChange24hPct", "turnoverPct", "turnoverBand"],
  "perp-signal": ["nextFundingTime"],
});

const usdOf = (p) => { const n = Number(String(p ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(n) ? n : NaN; };
const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/** The degraded fields of an answer against its example: each as
 *  "<path>: <why>". An example field that is null says nothing; one with data
 *  must come back with data of the same type. Arrays are read by their first item. */
export function degradedPaths(example, answer, { mayBeNull = [] } = {}, p = "") {
  const out = [];
  const leaf = p.split(".").pop().replace(/\[\]$/, "");
  if (example === null || example === undefined) return out;
  if (answer === undefined) return [`${p || "(answer)"}: missing`];
  if (answer === null) return mayBeNull.includes(leaf) ? out : [`${p || "(answer)"}: null`];
  if (typeOf(example) !== typeOf(answer)) return [`${p || "(answer)"}: ${typeOf(answer)} where the example has ${typeOf(example)}`];
  if (Array.isArray(example)) {
    if (example.length && !answer.length) return [`${p}: empty`];
    if (example.length && answer.length) pushAll(out, degradedPaths(example[0], answer[0], { mayBeNull }, `${p}[]`));
    return out;
  }
  if (typeof example === "object") {
    // A map keyed by the request's own ids (a coin, a mint) is read by its
    // first entry: the example's key is not the answer's.
    for (const [k, v] of Object.entries(example)) {
      const sub = p ? `${p}.${k}` : k;
      let a = answer[k];
      if (a === undefined && v && typeof v === "object" && !Array.isArray(v) && Object.keys(example).length === 1 && Object.keys(answer).length) a = Object.values(answer)[0];
      pushAll(out, degradedPaths(v, a, { mayBeNull }, sub));
    }
  }
  return out;
}

/** One buy per repeat-use tool, from the catalog definitions: method, path,
 *  body or query, and the most its signature may carry. */
export function checkPlan(defs, slugs = REPEAT_USE_SLUGS) {
  const plan = [];
  for (const slug of slugs) {
    const def = defs.find((t) => t.slug === slug);
    if (!def) { plan.push({ slug, missing: true }); continue; }
    const [method, path] = def.route.split(" ");
    const input = BODY_OVERRIDES[slug] || def.discovery?.input || {};
    const listUsd = usdOf(def.price);
    const capUsd = BODY_OVERRIDES[slug] && slug === "v1-chat-metered" ? CHAT_BUY_MAX_USD : listUsd;
    plan.push({ slug, method, path, input, capUsd, example: def.discovery?.output?.example ?? null });
  }
  return plan;
}
export const planTotalUsd = (plan) => plan.reduce((s, b) => s + (Number.isFinite(b.capUsd) ? b.capUsd : Infinity), 0);

/** The verdict of one buy: ok, or failed with the reason (paths stay in the log).
 *  A 503 with Retry-After is a refused call (never charged), named as such
 *  apart from a degraded answer; `retried` says the buy was sent again after it. */
export function verdictOf({ status, settled, body, example, slug, retryAfter = null, retried = false }) {
  if (status === 402) return { ok: false, why: "payment did not settle (402)" };
  if (status === 503 && retryAfter != null) return { ok: false, refused: true, why: `refused 503 with Retry-After${retried ? " again after a retry" : ""}${typeof body?.reason === "string" && /^[a-z_]{1,40}$/.test(body.reason) ? ` (${body.reason})` : ""}` };
  if (status !== 200) return { ok: false, why: `status ${status}` };
  if (!settled) return { ok: false, why: "200 without a settlement receipt" };
  if (!body || typeof body !== "object") return { ok: false, why: "answer is not JSON" };
  const bad = degradedPaths(example, body, { mayBeNull: MAY_BE_NULL[slug] || [] });
  return bad.length ? { ok: false, why: `degraded: ${bad.slice(0, 8).join("; ")}` } : { ok: true };
}

/**
 * The capped-signing guard plus the run's cap, on an @x402/core x402Client:
 * each buy is signed under its own cap (`buyCapUsd()`, read at every check)
 * on Base only, and a signature that would take the run's signed total past
 * `runMaxUsd` is refused before it is made. Returns the signed total so far.
 */
export function installRunCap(client, { runMaxUsd, buyCapUsd, networks = [BASE] }) {
  let spentAtomic = 0n;
  const runCapAtomic = BigInt(Math.floor(runMaxUsd * 1e6));
  guardCappedSigning(client, { maxUsd: buyCapUsd, networks });
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    const c = checkAccept(paymentRequired?.x402Version, selectedRequirements, { maxUsd: buyCapUsd, networks });
    if (!c.ok) return { abort: true, reason: c.reason };
    if (spentAtomic + c.atomic > runCapAtomic) return { abort: true, reason: "the run's cap would be passed" };
    return undefined;
  });
  client.onAfterPaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    const c = checkAccept(paymentRequired?.x402Version, selectedRequirements, { maxUsd: buyCapUsd, networks });
    if (c.ok) spentAtomic += c.atomic;
  });
  return { spentAtomic: () => spentAtomic };
}

// The listed tools' definitions, read offline (scripts/lib/repeat-use-defs.js).
async function loadDefs() {
  return repeatUseDefs(REPEAT_USE_SLUGS);
}

// How long a buy waits before its one retry after a 5xx: the answer's
// Retry-After when it names one, held between these bounds.
export const RETRY_WAIT_MIN_S = 10;
export const RETRY_WAIT_MAX_S = 30;
/** Seconds to wait before the retry, from a Retry-After header value. */
export function retryWaitSeconds(retryAfter) {
  const n = Number(retryAfter);
  return Number.isFinite(n) && n > 0 ? Math.min(RETRY_WAIT_MAX_S, Math.max(RETRY_WAIT_MIN_S, Math.ceil(n))) : RETRY_WAIT_MIN_S;
}

/** The run's exit code from its verdicts: 1 when any tool FAILed (or none
 *  was checked: a run that read nothing proves nothing), else 0. The workflow's
 *  buy step exits with it, so a FAIL line ends the job failed. */
export function exitCodeFor(results) {
  const list = Array.isArray(results) ? results : [];
  return !list.length || list.some((r) => !r || r.ok !== true) ? 1 : 0;
}

async function main() {
  const TARGET = assertOwnPaidTarget(process.env.TARGET_URL || "https://agent402.tools", "repeat-use-check");
  const RUN_MAX = capFromEnv("REPEAT_USE_CHECK_MAX_USD", RUN_MAX_USD_DEFAULT, { script: "repeat-use-check" });
  const pk = (process.env.BURNER_KEY || "").trim();
  if (!pk) { console.error("repeat-use-check: no BURNER_KEY; nothing bought"); process.exit(2); }
  const plan = checkPlan(await loadDefs());
  const missing = plan.filter((b) => b.missing).map((b) => b.slug);
  const total = planTotalUsd(plan.filter((b) => !b.missing));
  if (!(total <= RUN_MAX + 1e-9)) { console.error(`repeat-use-check: the plan's caps (${total.toFixed(3)} USD) are over REPEAT_USE_CHECK_MAX_USD (${RUN_MAX}); nothing bought`); process.exit(2); }

  const [{ privateKeyToAccount }, { x402Client }, { registerExactEvmScheme }, { wrapFetchWithPayment }] = await Promise.all([
    import("viem/accounts"), import("@x402/core/client"), import("@x402/evm/exact/client"), import("@x402/fetch"),
  ]);
  const account = privateKeyToAccount(pk);
  const client = disableVendorSpendControls(new x402Client());
  registerExactEvmScheme(client, { signer: account });
  let buyCap = 0;
  // Base only: one network, the buy's own cap, the run's cap at signing.
  const runCap = installRunCap(client, { runMaxUsd: RUN_MAX, buyCapUsd: () => buyCap });
  const secret = (process.env.POW_SECRET || "").trim();
  if (!secret) console.warn("WARN  POW_SECRET not set: these buys book as outside demand");
  const marked = !secret ? fetch : (input, init) => {
    const token = createHmac("sha256", secret).update(`heartbeat:${Math.floor(Date.now() / 60_000)}`).digest("base64url").slice(0, 32);
    const req = new Request(input, init);
    req.headers.set("X-Heartbeat-Token", token);
    return fetch(req);
  };
  const payFetch = wrapFetchWithPayment(marked, client);

  const results = [];
  for (const slug of missing) results.push({ slug, ok: false, why: "not in the catalog definitions" });
  for (const b of plan.filter((x) => !x.missing)) {
    buyCap = b.capUsd;
    const qs = b.method === "GET" ? "?" + new URLSearchParams(Object.entries(b.input).map(([k, v]) => [k, String(v)])).toString() : "";
    const init = b.method === "GET" ? { method: "GET" } : { method: b.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(b.input) };
    let r = null, status = 0, body = null, settled = false, retryAfter = null, retried = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        r = await payFetch(`${TARGET}${b.path}${qs}`, init);
        status = r.status;
        settled = Boolean(r.headers.get("payment-response") || r.headers.get("x-payment-response"));
        retryAfter = r.headers.get("retry-after");
        body = await r.json().catch(() => null);
      } catch (e) { status = 0; body = null; retryAfter = null; console.warn(`  ${b.slug}: ${String(e?.message || e).slice(0, 160)}`); }
      // One retry after a 5xx (after its Retry-After, bounded): a source's
      // one-off blip or a refused call is not a degraded tool.
      if (status >= 500 && attempt === 0) {
        if (status === 503 && retryAfter != null) console.log(`  ${b.slug}: refused 503 with Retry-After; retrying once`);
        retried = true;
        await new Promise((res) => setTimeout(res, retryWaitSeconds(retryAfter) * 1000));
        continue;
      }
      break;
    }
    const v = verdictOf({ status, settled, body, example: b.example, slug: b.slug, retryAfter, retried });
    results.push({ slug: b.slug, ...v });
    console.log(`${v.ok ? "ok  " : "FAIL"} ${b.slug}${v.ok ? "" : `: ${v.why}`}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} repeat-use tools answered whole; signed ${(Number(runCap.spentAtomic()) / 1e6).toFixed(3)} USD of a ${RUN_MAX} USD cap`);
  process.exit(exitCodeFor(results));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`repeat-use-check: ${String(e?.message || e).slice(0, 300)}`); process.exit(1); });
}
