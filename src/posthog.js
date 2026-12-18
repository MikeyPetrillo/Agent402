// PostHog product analytics + error tracking — opt-in, no-op without an API key.
//
// Same pattern as cache.js / analytics-db.js: if
// POSTHOG_API_KEY is unset, every export here is a safe no-op so the server
// boots and serves identically. Set the key and the next deploy starts
// streaming error events to PostHog.
//
// Privacy posture matches the rest of the project:
//   - No caller IP, wallet address, payment, body, headers, or query values
//     are sent. A paying wallet rides only as `payerKey`, a keyed hash
//     (telemetryPayerKey below), which groups a payer's events and cannot be
//     reversed without our secret.
//   - distinctId is a fixed server-side identifier (we have no end-user — the
//     "user" of a tool error is the catalog operator, not the calling agent).
//   - shape tag is keys-only ("b:url", "q:format").
//   - Human page traffic ($pageview / $pageleave / $web_vitals) is captured
//     client-side by the cookieless posthog-js snippet in src/ledger-chrome.js,
//     ingested first-party through the /e reverse proxy in src/server.js. This
//     module stays server-only: no pageview code, no per-visitor keys here.
//
// Fire-and-forget: capture() enqueues; the SDK ships in the background, so a
// hung PostHog can never slow a tool response. Wrapped in try/catch top-to-bottom.
//
// Configure via Railway env:
//   POSTHOG_API_KEY   — your project API key (REQUIRED to enable; absence = no-op)
//   POSTHOG_HOST      — optional, defaults to "https://us.i.posthog.com"
//                       (use "https://eu.i.posthog.com" for the EU region)
import { PostHog } from "posthog-node";
// stats.js is imported LAZILY: a static import would run its /data guard in
// every context that loads posthog.js (the funnel test boots this module in a
// bare subprocess with NODE_ENV=production and no volume, and stats exits).
// The server always has stats loaded, so after the first call this is sync.
let __statsMod = null;
let __meterSink = null;
function meterSpend(source, usd) {
  try {
    if (__meterSink) { __meterSink(source, usd); return; }
    if (__statsMod) { __statsMod.recordUpstreamSpend(source, usd); return; }
    import("./stats.js").then((m) => { __statsMod = m; m.recordUpstreamSpend(source, usd); }).catch(() => {});
  } catch { /* metering must never break telemetry */ }
}
/** Record one unit of upstream spend in the server-side meter (the stats
 *  spend table behind /__operator/margin.json), by source. For a kit whose
 *  upstream bills a vendor fee rather than a model call; model-backed kits go
 *  through capturePostHogGatewayUsage so the margin event rides along. */
export function meterUpstreamSpend(source, usd) {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return false;
  meterSpend(String(source || "unknown"), usd);
  return true;
}
/** Tests only: route every metered spend to `fn(source, usd)` instead of the
 *  stats table (null restores it). */
export function setMeterSpendSinkForTest(fn) { __meterSink = typeof fn === "function" ? fn : null; }
import { isCountedRail } from "./paid-rails.js";
import { OWN_UA, indexerFor, isBrowserUa } from "./traffic-classifier.js";
import { registerObservabilitySink, captureAiGeneration, flushObservability, flushWebBotAuthRollup } from "./posthog-observability.js";
import { testSeamOn } from "./test-seams.js";

const API_KEY = process.env.POSTHOG_API_KEY || "";
const HOST = process.env.POSTHOG_HOST || "https://us.i.posthog.com";
// Fixed identifier — we don't have an end-user for a server-side error; the
// "user" of this stream is the operator. A constant distinctId keeps PostHog's
// person-count at 1 and avoids leaking any signal about the calling agent.
const DISTINCT_ID = "agent402-server";
// Every server event is ANONYMOUS: `$process_person_profile: false` tells
// PostHog not to create or update a person profile for it. Measured
// 2026-08-28: 307,424 of 311,256 events in seven days were server events on
// this one constant id, and PostHog bills an event WITH person processing at
// roughly five times the anonymous rate once the free allowance is spent. The
// profile itself was worth nothing (one row, no person properties, every
// query here reads event properties), so this is cost with no signal lost.
// Browser events from the site keep person processing - that is web analytics
// and its volume is a rounding error beside this stream.
const ANON = { $process_person_profile: false };

let client = null;
let initialized = false;
let enabled = false;

// Test sink: POSTHOG_TEST_CAPTURE=1 makes every capture append to an
// in-memory array AND print a single `[posthog-test] {json}` line instead of
// touching the network. This is how the funnel CI test asserts the exact
// events + properties the server would have sent, fully offline — same
// pattern as the wallet E2E's leak audit reading the server log.
const TEST_MODE = testSeamOn("POSTHOG_TEST_CAPTURE"); // never on a production boot (src/test-seams.js)
const testEvents = [];
export function _testEventsForTest() {
  return testEvents;
}

// Single choke point for every event this module emits. All properties are
// operator-authored aggregates (slugs, counts, rails) — the privacy posture
// in the header comment is enforced by what the callers pass, and this
// function adds nothing (no IP, no UA, no timestamps beyond PostHog's own).
function capture(event, properties, distinctId = DISTINCT_ID) {
  // One shape for both sinks, so the test sees exactly what PostHog would.
  properties = { ...properties, ...ANON };
  if (TEST_MODE) {
    const e = { event, properties, distinctId };
    testEvents.push(e);
    // The printed copy (CI logs are public) drops money fields derived from
    // upstream cost; the in-memory event keeps them for the tests.
    const shown = { ...e, properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, /upstream|margin|cost/i.test(k) ? "[redacted]" : v])) };
    console.log(`[posthog-test] ${JSON.stringify(shown)}`);
    return;
  }
  if (!enabled || !client) return;
  try {
    // posthog-node 6 sends `$ai_` events on their own lane (captureAi, the
    // AI endpoint); every other event goes through capture as before.
    if (String(event).startsWith("$ai_") && typeof client.captureAi === "function") client.captureAi({ distinctId, event, properties });
    else client.capture({ distinctId, event, properties });
  } catch { /* never throw from telemetry */ }
}

// True when captures should be built at all — real client or the test sink.
const active = () => TEST_MODE || (enabled && client);
// LLM analytics, error tracking and the verified-agent rollup
// (src/posthog-observability.js) send through this same capture.
registerObservabilitySink((event, props) => capture(event, props), () => !!active());

/** The release every event is stamped with ($release_id): POSTHOG_RELEASE_ID
 *  when the host sets one, else the build this process runs, in the short form
 *  /health reports (RAILWAY_GIT_COMMIT_SHA, or GIT_COMMIT_SHA off-platform), so
 *  errors and model-call events break down by deploy. Empty when neither is
 *  known. posthog-node reads POSTHOG_RELEASE_ID when its client is built. */
export function posthogReleaseId(env = process.env) {
  const set = String(env.POSTHOG_RELEASE_ID || "").trim();
  if (set) return set;
  return String(env.RAILWAY_GIT_COMMIT_SHA || env.GIT_COMMIT_SHA || "").trim().slice(0, 7);
}

export function initPostHog() {
  if (initialized) return { ok: enabled, reason: enabled ? undefined : "no-key" };
  initialized = true;
  if (!API_KEY) return { ok: false, reason: "no-key" };
  // A dev/test boot with a copied .env must not stream into the production
  // project (2026-07-13: a local sweep against an unconfigured instance put a
  // burst of 503 "not configured" tool_errors in prod telemetry). Docker sets
  // NODE_ENV=production (Dockerfile line 4), so every real deployment passes;
  // POSTHOG_FORCE=true is the escape hatch for bare-metal prod runs.
  if (process.env.NODE_ENV !== "production" && process.env.POSTHOG_FORCE !== "true") {
    return { ok: false, reason: "non-production (NODE_ENV != production; set POSTHOG_FORCE=true to override)" };
  }
  try {
    const release = posthogReleaseId();
    if (release) process.env.POSTHOG_RELEASE_ID = release;
    client = new PostHog(API_KEY, {
      host: HOST,
      // Modest batching — small bursts ship quickly without DDoSing PostHog
      // and without holding events in memory across deploys.
      flushAt: 20,
      flushInterval: 10_000,
    });
    enabled = true;
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/** The release id the client stamps on events (a test reads it). */
export function _posthogClientReleaseIdForTest() {
  return client?._releaseId ?? null;
}

export function posthogEnabled() {
  return enabled;
}

// Capture a tool-handler error as a PostHog event (slug, status, errorClass,
// keys-only shape). Never blocks, never throws.
export function capturePostHogToolError({ slug, status, message, shape, synthetic, probe, prePayment = false }) {
  if (!active()) return;
  // Probe calls (a 4xx where the caller sent zero meaningful input keys) are
  // scanners/agents poking endpoints without arguments — discovery behavior,
  // not real errors. We deliberately keep them OFF the tool_error stream so
  // they never pollute error-tracking views/insights. The volume signal isn't
  // lost: capturePostHogToolCall still records every probe as a tool_call with
  // errored=true + probe=true, so "how much scanning is happening" stays
  // queryable without inflating the error rate.
  if (probe) return;
  capture("tool_error", {
    slug,
    status: Number(status) || 0,
    errorClass: Number(status) >= 500 ? "5xx" : "4xx",
    shape: Array.isArray(shape) && shape.length ? shape.join(",") : "",
    // Bounded — message text is never PII (we author all error messages
    // in the kits) but truncating is cheap defense in depth.
    message: String(message || "").slice(0, 200),
    // `synthetic` is true iff the caller proved knowledge of POW_SECRET
    // via an HMAC-signed X-Heartbeat-Token (see src/pow.js). Trusted
    // internal traffic only — CI canaries, the heartbeat probe, operator
    // smoke tests. PostHog dashboards can filter on this property to
    // exclude rehearsal traffic from real-user error rates.
    synthetic: !!synthetic,
    // `probe` is true when the caller sent a completely empty input and
    // the handler rejected it with 4xx. These are discovery/scanning
    // calls — not real schema mismatches — and inflate the error rate
    // if counted alongside genuine caller mistakes.
    probe: !!probe,
    // Answered before any payment gate: the buyer was never asked to pay.
    ...(prePayment ? { prePayment: true } : {}),
  });
}

// Capture every tool call (success AND failure) as a PostHog event. Fires
// from the `finally` block of the tool handler, so it covers the full picture:
// total volume, latency, cache hits, and success rates per slug. Errors are
// also captured separately via capturePostHogToolError with richer detail;
// this event is the volume/latency layer.
// Discovery pseudo-slugs ("_find", "_route": the free /api/find + /api/route
// resolvers) are ROLLED UP, not per-event. Measured 2026-08-25: one scanner
// hit /api/find twice a second for twelve hours (57,277 calls, 61% cache
// hits) and every hit was an ingested event - a single free caller became
// 52% of the day's PostHog volume, and nothing about a discovery call is
// per-event interesting. Real tool calls stay per-event.
const ROLLED_UP_SLUG_RE = /^_/;
let discoveryCallCounts = new Map(); // "slug|synthetic|cached|errored|status" -> { ..., count, latencySum }

// Keyed hash of a tool's declared repeat key (tool.telemetryKey(input)):
// stable across restarts when POW_SECRET is set, so a week of events groups by
// the same symbol; 12 hex chars is plenty for grouping and nothing to reverse.
import { createHmac, randomBytes } from "node:crypto";
const TELEMETRY_SALT = process.env.POW_SECRET || randomBytes(32).toString("hex");
export function telemetryKeyOf(tool, input) {
  try {
    const fn = tool?.telemetryKey;
    if (typeof fn !== "function") return null;
    const v = fn(input);
    if (v == null || v === "") return null;
    return createHmac("sha256", TELEMETRY_SALT).update(String(v)).digest("hex").slice(0, 12);
  } catch { return null; }
}

// The paying wallet as analytics sees it: a KEYED hash, never the address
// (privacy, 2026-11-25). Same construction as verify_failed's payerKey
// (src/payments.js verifyFailurePayerKey: `a402:` + HMAC-SHA256 under the
// telemetry id secret, 32 hex; an EVM address folded to lower case, base58
// and other spellings kept exactly), so the two group together and an erasure
// request never has to reach the analytics store. No secret configured: no
// property at all, never a reversible one.
export function telemetryPayerKey(payer, { idSecret } = {}) {
  try {
    if (typeof payer !== "string" || !payer) return null;
    const secret = typeof idSecret === "string" ? idSecret : process.env.TELEMETRY_ID_SECRET || process.env.POW_SECRET || process.env.MPP_SECRET_KEY || "";
    if (!secret) return null;
    const basis = /^0x[0-9a-fA-F]{40}$/.test(payer) ? `payer:${payer.toLowerCase()}` : `payer:${payer}`;
    return `a402:${createHmac("sha256", secret).update(basis).digest("hex").slice(0, 32)}`;
  } catch { return null; }
}
function payerKeyProp(payer) {
  const k = telemetryPayerKey(payer);
  return k ? { payerKey: k } : {};
}

export function capturePostHogToolCall({ slug, latencyMs, cached, errored, status, synthetic, probe, payer, refusalReason, rail, inputKey, prePayment = false }) {
  if (!active()) return;
  if (ROLLED_UP_SLUG_RE.test(String(slug || ""))) {
    try {
      const st = Number(status) || 200;
      const key = `${slug}|${synthetic ? 1 : 0}|${cached ? 1 : 0}|${errored ? 1 : 0}|${st}`;
      const cur = discoveryCallCounts.get(key) || { slug: String(slug), synthetic: !!synthetic, cached: !!cached, errored: !!errored, status: st, count: 0, latencySum: 0 };
      cur.count++;
      cur.latencySum += Number(latencyMs) || 0;
      discoveryCallCounts.set(key, cur);
      ensureFunnelTimer();
    } catch { /* never throw from telemetry */ }
    return;
  }
  capture("tool_call", {
    slug,
    latencyMs: Number(latencyMs) || 0,
    cached: !!cached,
    errored: !!errored,
    status: Number(status) || 200,
    synthetic: !!synthetic,
    probe: !!probe,
    // The CLASS of a 4xx, never the words (src/refusal-reason.js): a scanner
    // and a mistyped field were indistinguishable here, which made one burst
    // read as the metered tier refusing 89% of its buyers. A closed vocabulary
    // is groupable; the caller's message and values never leave the process.
    ...(refusalReason ? { refusalReason } : {}),
    ...payerKeyProp(payer),
    // A keyed hash of the ONE input field a tool declares as its repeat key
    // (telemetryKey on the tool def, e.g. the equity symbol), so repeat share
    // is measurable without the value itself ever leaving the process.
    ...(inputKey ? { inputKey } : {}),
    // The payment rail the request presented (src/payment-rail.js), so error
    // rate and latency split by x402 / MPP / credits / proof-of-work.
    ...(rail ? { rail } : {}),
    ...(prePayment ? { prePayment: true } : {}),
  });
}

// Capture one internal skill-pack step — a tool handler invoked in-process by
// the skill runner. These calls NEVER appear in the tool_call stream (the
// runner bypasses the HTTP route), which made pack-driven upstream spend
// (Brave answer, measured 2026-07-22) invisible to the
// PostHog-vs-provider cost reconciliations. Volume/ok/latency only, no inputs.
export function capturePostHogPackStep({ pack, slug, ok, ms }) {
  if (!active()) return;
  capture("pack_internal_call", {
    pack: String(pack || "unknown"),
    slug: String(slug || "unknown"),
    ok: !!ok,
    latencyMs: Number(ms) || 0,
  });
}

// ---------------------------------------------------------------------------
// Conversion funnel: discovery → paywall_402 → payment_settled.
//
// The buyer journey we sell against is measurable in three stages:
//   1. "discovery"       — an agent fetched a machine-readable surface
//                          (/llms.txt, /.well-known/x402, /api/find, MCP
//                          search_tools…). Property: surface.
//   2. "paywall_402"     — a catalog route answered HTTP 402 (a real quote
//                          was issued). Rolled up (see below); property
//                          `count` carries the true total. `attempt` splits
//                          the bounce: none / usdc_failed / pow_failed, and
//                          `checker` says whether the User-Agent declares an
//                          uptime, liveness or trust checker (isCheckerUa).
//   2b. "pow_challenge"  — a free-tier PoW challenge was issued. Paired with
//                          payment_settled{rail=pow} it measures free-tier
//                          take rate (issued → solved). Rolled up like (2).
//   3. "payment_settled" — the gate accepted payment and the tool returned
//                          200. Properties: slug, rail (usdc / pow /
//                          heartbeat / credits / trial / referral: a /ref
//                          sale is "referral" here, never "marketplace"),
//                          network for USDC, and `paid` (a counted rail).
//                          An outside paid count reads paid = true,
//                          synthetic = false and ownWallet unset, not a
//                          list of rail names.
//
// All three keep the file's privacy posture: no caller IP or input — only
// slugs, surfaces, rails, and counts, plus (on settlements only) the paying
// wallet and the caller's UA product token (attribution, not identity — see
// capturePostHogSettlement). distinctId stays constant, so
// these are aggregate stage counters, not per-user tracking; conversion is
// computed as a ratio of stage totals (a PostHog formula insight), which is
// the honest framing for an anonymous-by-design payment protocol.

// Discovery is ROLLED UP per (surface, synthetic) per flush window - one
// event carrying `count`, `sum(count)` is the exact total. It used to be
// per-event under a 1,000/hour cap, which still let registry crawlers and
// monitors make discovery ~26% of a month's ingestion (260k of ~990k, measured
// 2026-08-27) while the cap silently discarded the excess on busy hours. A
// windowed count keeps the total exact AND bounds the event volume by the
// number of surfaces (~12), not by traffic.
let discoveryCounts = new Map(); // "surface|synthetic" -> { surface, synthetic, count }

export function capturePostHogDiscovery({ surface, synthetic }) {
  if (!active()) return;
  try {
    const key = `${surface || "unknown"}|${synthetic ? 1 : 0}`;
    const cur = discoveryCounts.get(key) || { surface: String(surface || "unknown"), synthetic: !!synthetic, count: 0 };
    cur.count++;
    discoveryCounts.set(key, cur);
    ensureFunnelTimer();
  } catch { /* never throw from telemetry */ }
}

function flushDiscoveryRollup() {
  if (!discoveryCounts.size) return;
  const entries = [...discoveryCounts.values()];
  discoveryCounts = new Map();
  for (const e of entries) capture("discovery", { surface: e.surface, synthetic: e.synthetic, count: e.count });
}

function flushDiscoveryCallRollup() {
  if (!discoveryCallCounts.size) return;
  const entries = [...discoveryCallCounts.values()];
  discoveryCallCounts = new Map();
  for (const e of entries) {
    capture("tool_call", {
      slug: e.slug,
      count: e.count,
      latencyMs: Math.round(e.latencySum / e.count),
      cached: e.cached,
      errored: e.errored,
      status: e.status,
      synthetic: e.synthetic,
      probe: false,
    });
  }
}

// 402s are the highest-volume stage by far — registry crawlers (Bazaar,
// x402scan…) re-verify every one of the ~1,300 endpoints, so per-request
// events could alone exceed PostHog's free tier. Instead: accumulate counts
// in memory and flush one event per (slug, synthetic) pair per window, top
// slugs individually + a single "_other" remainder. `sum(count)` in PostHog
// is the exact total — nothing is sampled away.
const PAYWALL_FLUSH_MS = Math.max(1_000, Number(process.env.POSTHOG_PAYWALL_FLUSH_MS) || 900_000);
const PAYWALL_TOP_SLUGS = 50;
// Declared checkers walk the whole catalog, so which slugs they read says
// little: a short head and one remainder row per attempt bucket.
const PAYWALL_TOP_CHECKER_SLUGS = 10;
let paywallCounts = new Map(); // "slug|synthetic|checker|attempt|..." -> { slug, priceUsd, powEligible, synthetic, checker, attempt, count }
let paywallTimer = null;

// One timer drives the whole rolled-up funnel (paywall_402 + pow_challenge).
// Created lazily on the first captured count, unref'd so it never holds the
// process open.
function ensureFunnelTimer() {
  if (!paywallTimer) {
    paywallTimer = setInterval(flushPaywallRollup, PAYWALL_FLUSH_MS);
    if (paywallTimer.unref) paywallTimer.unref();
  }
}

// `attempt` classifies a 402 by what the caller actually tried — the
// couldn't-pay vs wouldn't-pay split that turns a flat "93% bounce" into a
// diagnosis:
//   "none"        — no payment/PoW header on the request: a first-contact quote.
//                   An agent with no funded wallet, a discovery crawl, or a
//                   buyer that saw the price and left. Expected-to-bounce.
//   "usdc_failed" — an X-PAYMENT authorization WAS present but the route still
//                   answered 402 (facilitator/verification rejected it). A
//                   buyer that tried to pay and couldn't — the fixable leak.
//   "pow_failed"  — an X-Pow-Solution was present but rejected (bad/expired
//                   work). Tried the free tier and missed.
//
// `checker` is one boolean read from the User-Agent (src/traffic-classifier.js
// isCheckerUa): the header itself is never passed here, kept or sent. It
// separates the quotes of self-declared checkers from everyone else's. It changes no answer.
export function capturePostHogPaywall({ slug, priceUsd, powEligible, synthetic, checker, attempt, reason, shape }) {
  if (!active()) return;
  try {
    const att = attempt === "usdc_failed" || attempt === "pow_failed" ? attempt : "none";
    // WHY a present payment still bounced. Only ever one of the classifier's
    // fixed reasons (src/payment-reject.js), so this cannot inflate the rollup
    // key space with caller-controlled text. Absent when the payment reached
    // the facilitator - verify_failed carries that side.
    const rsn = att === "usdc_failed" && typeof reason === "string" && reason ? reason.slice(0, 40) : null;
    // Key names only, bounded, and only on the unclassified bucket - never a
    // value from a payment payload. Bounds the rollup key space too.
    // Attached to the two buckets where it is the actual diagnosis: the shape
    // of a refusal we could not classify, and WHICH field a mismatched payment
    // got wrong. Key names only in both cases, never a value.
    const shp = (rsn === "unclassified" || rsn === "requirements-mismatch") && typeof shape === "string" && shape ? shape.slice(0, 110) : null;
    const key = `${slug}|${synthetic ? 1 : 0}|${checker === true ? 1 : 0}|${att}|${rsn || "-"}|${shp || "-"}`;
    const cur = paywallCounts.get(key) || {
      slug: String(slug || "unknown"),
      // The price the CALLER was quoted, which is no longer one number per
      // route: a metered route quotes per request, and a flat chat route
      // quotes the home tier of the model in the body. A rollup row can only
      // carry one, so it carries the FIRST of the window for this key - a
      // representative quote, never a route-wide price. It is deliberately not
      // part of `key`: a continuously varying amount there would make the key
      // space unbounded, which is the failure this rollup exists to prevent.
      priceUsd: Number(priceUsd) || 0,
      powEligible: !!powEligible,
      synthetic: !!synthetic,
      checker: checker === true,
      attempt: att,
      ...(rsn ? { reason: rsn } : {}),
      ...(shp ? { shape: shp } : {}),
      count: 0,
    };
    cur.count++;
    paywallCounts.set(key, cur);
    ensureFunnelTimer();
  } catch { /* never throw from telemetry */ }
}

function flushPaywallRollup() {
  try {
    if (paywallCounts.size) {
      // Top slugs PER ATTEMPT BUCKET, not top slugs overall. Measured
      // 2026-09-04 over 14 days: 17,184 of 27,837 failed USDC attempts
      // (62%) had flushed as `_other` with no slug, because a single
      // window's first-contact quotes (attempt "none", crawlers walking 550
      // routes) outnumber every failed-payment row and took all fifty
      // named slots. The one bucket that diagnoses a fault of ours was the
      // one whose slug was thrown away. Now each attempt bucket keeps its
      // own top PAYWALL_TOP_SLUGS, and declared checkers a bucket of their
      // own beside it with PAYWALL_TOP_CHECKER_SLUGS, so their walks take no
      // slot from anyone else's slugs (at most 3 x (50 + 10) named rows + 6
      // "_other" rows per flush); sum(count) is still the exact total.
      const byAttempt = new Map();
      for (const e of paywallCounts.values()) {
        const bucket = `${e.attempt}|${e.checker ? 1 : 0}`;
        const list = byAttempt.get(bucket) || [];
        list.push(e);
        byAttempt.set(bucket, list);
      }
      paywallCounts = new Map();
      for (const list of byAttempt.values()) {
        const { attempt, checker } = list[0];
        const top = checker ? PAYWALL_TOP_CHECKER_SLUGS : PAYWALL_TOP_SLUGS;
        list.sort((a, b) => b.count - a.count);
        for (const e of list.slice(0, top)) {
          capture("paywall_402", { slug: e.slug, count: e.count, priceUsd: e.priceUsd, powEligible: e.powEligible, synthetic: e.synthetic, checker: e.checker, attempt: e.attempt, ...(e.reason ? { reason: e.reason } : {}), ...(e.shape ? { shape: e.shape } : {}) });
        }
        // Fold this bucket's long tail into one "_other" row so the
        // couldn't-pay vs wouldn't-pay split survives for tail slugs too.
        const rest = list.slice(top);
        if (rest.length) {
          const count = rest.reduce((s, e) => s + e.count, 0);
          capture("paywall_402", { slug: "_other", count, priceUsd: 0, powEligible: false, synthetic: false, checker, attempt });
        }
      }
    }
    flushPowChallengeRollup();
    flushDiscoveryRollup();
    flushDiscoveryCallRollup();
    flushToolGoneRollup();
  } catch { /* never throw from telemetry */ }
}
export function _flushPaywallRollupForTest() {
  flushPaywallRollup();
}

// Free-tier funnel: a proof-of-work challenge was ISSUED (an agent asked how to
// pay for free via GET /api/pow/challenge). Compared against
// payment_settled{rail=pow}, this yields the free-tier take rate — of the
// agents that fetched a challenge, how many solved it vs abandoned the work.
// A near-zero take rate means the free path is discovered but too much friction;
// zero issuance means it isn't discovered at all. Rolled up like paywall_402
// (registry crawlers fetch challenges too), sharing the same flush timer.
let powChallengeCounts = new Map(); // "slug|synthetic" -> { slug, synthetic, count }
export function capturePostHogPowChallenge({ slug, synthetic }) {
  if (!active()) return;
  try {
    const key = `${slug}|${synthetic ? 1 : 0}`;
    const cur = powChallengeCounts.get(key) || { slug: String(slug || "unknown"), synthetic: !!synthetic, count: 0 };
    cur.count++;
    powChallengeCounts.set(key, cur);
    ensureFunnelTimer();
  } catch { /* never throw from telemetry */ }
}
function flushPowChallengeRollup() {
  if (!powChallengeCounts.size) return;
  const entries = [...powChallengeCounts.values()].sort((a, b) => b.count - a.count);
  powChallengeCounts = new Map();
  for (const e of entries.slice(0, PAYWALL_TOP_SLUGS)) {
    capture("pow_challenge", { slug: e.slug, count: e.count, synthetic: e.synthetic });
  }
  const rest = entries.slice(PAYWALL_TOP_SLUGS);
  if (rest.length) capture("pow_challenge", { slug: "_other", count: rest.reduce((s, e) => s + e.count, 0), synthetic: false });
}

// Settlements are rare and precious — always per-event. `rail` is what the
// gate actually accepted (mirrors the /api/stats three-rail attribution);
// `network` is the settlement chain decoded from the x402 receipt for USDC.
// `clientUa` is the caller's User-Agent PRODUCT TOKEN only (first token,
// hard-capped at 40 chars — e.g. "agent402-client/0.6.1", "node", "python-httpx/0.27"),
// never the full UA string: it answers "which SDK/client do paying wallets
// use?" (do agent402-client installs convert?) without carrying device or
// platform detail. No IP, ever — consistent with the file's privacy posture.
// `wire` (usdc only): "mpp" when the credential arrived as MPP
// Authorization: Payment (translated by src/mpp-shim.js), "x402" otherwise —
// the adoption split for the MPP dual-stack.
// `paid` says whether money actually moved. It exists because `synthetic` was
// being used as if it meant "free", and it does not — it means OUR OWN traffic.
// A proof-of-work call is genuine external demand served for nothing, so it is
// synthetic=false while earning $0, and every chart filtered on `synthetic`
// alone counted it as a sale (measured 2026-08-06: 388 free vs 385 paid over a
// week, so the error was slightly over 2x, not a rounding difference).
//
// `priceUsd` deliberately KEEPS the list price on free rails — it is what the
// call would have cost, which is the free-tier subsidy metric — so the honest
// revenue expression is `sum(priceUsd) where paid`, and `paid` makes that
// legible instead of requiring every reader to remember the rail set.
// Zeroing it instead was considered and rejected: it would silently restate
// history mid-series and delete the subsidy number, while fixing none of the
// broken dashboards, which count events rather than summing price.
export function capturePostHogSettlement({ slug, rail, network, priceUsd, synthetic, payer, clientUa, wire, ownWallet }) {
  if (!active()) return;
  capture("payment_settled", {
    // `synthetic` stays the signed-token fact. `ownWallet` is the payer being
    // one of our own wallets whatever headers it sent: own-wallet settlements
    // from sweeps that send no token carried synthetic=false, so an
    // "external" query that filtered on synthetic alone counted them as
    // customers. Present only when true, so every other
    // settlement's property set is unchanged.
    ...(ownWallet ? { ownWallet: true } : {}),
    slug: String(slug || "unknown"),
    rail: String(rail || "unknown"),
    network: network ? String(network) : null,
    priceUsd: Number(priceUsd) || 0,
    paid: isCountedRail(rail),
    synthetic: !!synthetic,
    ...payerKeyProp(payer),
    ...(clientUa ? { clientUa: String(clientUa).slice(0, 40) } : {}),
    ...(wire ? { wire: String(wire) } : {}),
  });
}

// The worst event in the system: USDC settled on-chain but the handler
// returned non-200 — the buyer paid for nothing. Mirrors the local
// charged_failures SQLite tally (src/stats.js) so PostHog can alert on a
// spike in near-real-time and attribute it to a payer wallet, which the
// local table can't (it keeps only slug/status/ts). Volume is intrinsically
// low (this firing at all is an incident), so no rate cap.
export function capturePostHogChargedFailure({ slug, status, network, priceUsd, synthetic, payer }) {
  if (!active()) return;
  capture("charged_but_failed", {
    slug: String(slug || "unknown"),
    status: Number(status) || 0,
    network: network ? String(network) : null,
    priceUsd: Number(priceUsd) || 0,
    synthetic: !!synthetic,
    ...payerKeyProp(payer),
  });
}

// Settlement REJECTED — the facilitator answered { success:false }, the buyer
// KEPT their money, and we lost the sale. Deliberately distinct from
// charged_but_failed (buyer harm): this is a rail-health/lost-revenue signal.
// It exists because a graceful rejection fires no onSettleFailure hook in
// @x402/core (only thrown errors do), so before this event + the afterSettle
// log in payments.js, a rejection's only trace was a spurious
// charged_but_failed (the 2026-07-16 Robinhood canary false alarm).
// errorReason comes from the decoded failure receipt. Low-volume; no rate cap.
// A payment header that fails VERIFY never reaches settle_failed, and until
// 2026-08-28 the only trace was the paywall_402 "usdc_failed" rollup: ~10,000
// failed paid attempts in 14 days with no reason anywhere once the container
// log rolled. Reason + network + resource path, never the payer; bounded per
// hour because one client's retry loop produced 1,500 an hour.
const VERIFY_FAILED_HOURLY_CAP = 300;
let _vfWindow = 0, _vfCount = 0;
export function capturePostHogVerifyFailed({ network, scheme, resource, errorReason, synthetic, payerBalanceBucket, payerKey }) {
  if (!active()) return;
  const hour = Math.floor(Date.now() / 3_600_000);
  if (hour !== _vfWindow) { _vfWindow = hour; _vfCount = 0; }
  if (++_vfCount > VERIFY_FAILED_HOURLY_CAP) return;
  let path = null;
  try { path = resource ? new URL(String(resource)).pathname.slice(0, 120) : null; } catch { path = String(resource || "").slice(0, 120) || null; }
  capture("verify_failed", {
    network: network ? String(network) : null,
    scheme: scheme ? String(scheme) : null,
    ...(path ? { path } : {}),
    synthetic: !!synthetic,
    ...(errorReason ? { errorReason: String(errorReason).slice(0, 200) } : {}),
    ...(payerBalanceBucket ? { payerBalanceBucket: String(payerBalanceBucket) } : {}),
    // A DERIVED, non-reversible id for the failing payer, never the address.
    // Added 2026-08-30: seven CDP connect timeouts on Solana in a day could not
    // be told apart as "one flaky client retrying" or "several clients hitting a
    // real fault", and that distinction decides whether anyone should act. Three
    // of them fell inside thirty seconds, which HINTS at one retrying caller,
    // but the event carried nothing to confirm it. Same construction as the
    // gateway's upstream user id (sha256, 32 hex) so the two can be compared
    // without either carrying an address.
    ...(payerKey ? { payerKey: String(payerKey).slice(0, 40) } : {}),
  });
}

// A request to a real catalog path with the wrong HTTP method: the exact
// dead end that stopped a paying buyer's catalog walk (2026-08-28) and that no
// event had ever counted. Path + method + UA family only; capped per hour.
const WRONG_METHOD_HOURLY_CAP = 300;
let _wmWindow = 0, _wmCount = 0;
export function capturePostHogWrongMethod({ path, method, allow, ua }) {
  if (!active()) return;
  const hour = Math.floor(Date.now() / 3_600_000);
  if (hour !== _wmWindow) { _wmWindow = hour; _wmCount = 0; }
  if (++_wmCount > WRONG_METHOD_HOURLY_CAP) return;
  capture("wrong_method", {
    path: String(path || "").slice(0, 120),
    method: String(method || ""),
    allow: Array.isArray(allow) ? allow.join(",") : String(allow || ""),
    uaFamily: uaFamilyOf(ua),
  });
}

export function capturePostHogSettleFailed({ slug, status, network, priceUsd, synthetic, payer, errorReason, facilitator }) {
  if (!active()) return;
  capture("settle_failed", settleFailedProps({ slug, status, network, priceUsd, synthetic, payer, errorReason, facilitator }));
}
/** The settle_failed event's properties. `facilitator` is the one that
 *  handled the settle, named with the call's chain (never another chain's
 *  label). Pure; exported for tests. */
export function settleFailedProps({ slug, status, network, priceUsd, synthetic, payer, errorReason, facilitator }) {
  return {
    slug: String(slug || "unknown"),
    status: Number(status) || 0,
    network: network ? String(network) : null,
    priceUsd: Number(priceUsd) || 0,
    synthetic: !!synthetic,
    ...payerKeyProp(payer),
    ...(errorReason ? { errorReason: String(errorReason).slice(0, 200) } : {}),
    ...(facilitator ? { facilitator: String(facilitator).slice(0, 120) } : {}),
  };
}

// Retired routes — the teaching 410s (the pruned convert-* pairs). Residual
// demand for a dead route is a product signal (someone's playbook or agent
// prompt still cites it), and without an event that demand is invisible.
// Properties are the route path (matched against a [a-z0-9-] regex before the
// handler runs — unit ids only, never caller input) and the taught
// replacement. ROLLED UP per route per flush window (top routes + "_other",
// `sum(count)` exact). It used to be per-event under a 500/hour cap, and the
// cap was the volume: four scanners re-walk all ~970 retired routes every day,
// so tool_gone sat at exactly 500 x 24 = 10-12k events/day, 38% of a month's
// ingestion (374k of ~990k, measured 2026-08-27) - and the question it exists
// to answer ("does anyone still cite these?") is answered: scanners, not
// buyers. The 410 response itself is never affected.
const TOOL_GONE_TOP_ROUTES = 50;
const TOOL_GONE_WALK_ROUTES = 25;    // a source that hit more routes than this in one window is walking the list
const TOOL_GONE_TAIL_NAMED = 20;     // a folded row still names this many of its routes, the most asked for first
const TOOL_GONE_TAIL_SOURCES = 10;   // the routes past the top rows keep their source, this many rows at most
const TOOL_GONE_MAX_KEYS = 5_000;   // attacker-chosen paths cannot grow the map past this (review 2026-08-28)
const TOOL_GONE_MAX_ROUTE_CHARS = 120;
let toolGoneCounts = new Map(); // route|source -> { route, replacement, source, count }

// WHO still walks a retired route. A route-only rollup said which old routes
// are cited but not by whom, so an old catalog copy could not be traced to a
// client. Each field is coarse and closed: the User-Agent's first product token
// (word characters only, no version), a client-library hint from a fixed list,
// which payment header family was present (presence only, never its value),
// the Referer's host (no path or query) and the surface. No address, no
// wallet, no full User-Agent.
const TOOL_GONE_CLIENTS = Object.freeze([
  ["own", OWN_UA],
  ["agent402-client", /agent402-client/i],
  ["agent402-mcp", /agent402-mcp/i],
  ["x402-fetch", /x402[-_/]?fetch/i],
  ["x402-axios", /x402[-_/]?axios/i],
  ["mppx", /\bmppx\b/i],
  ["x402-other", /x402/i],
]);
/** The User-Agent's first product token, word characters only (shared with wrong_method). */
export function uaFamilyOf(ua) {
  return String(ua || "").trim().split(/[\/\s;(]/)[0].replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40) || "(none)";
}
function headerOf(headers, name) {
  const v = headers?.[name];
  return Array.isArray(v) ? v[0] : v;
}
/** The coarse source of a retired-route hit, from request headers alone. */
export function toolGoneSourceOf({ headers = {}, surface = "http" } = {}) {
  const ua = String(headerOf(headers, "user-agent") || "");
  let client = "other";
  const named = ua && TOOL_GONE_CLIENTS.find(([, re]) => re.test(ua));
  if (named) client = named[0];
  else if (ua && indexerFor(ua)) client = indexerFor(ua).name;
  else if (ua && isBrowserUa(ua)) client = "browser";
  const auth = String(headerOf(headers, "authorization") || "");
  const payment = headerOf(headers, "x-payment") || headerOf(headers, "payment-signature") ? "x402"
    : /^Payment\s/i.test(auth) ? "mpp"
    : /^Bearer\s+a402_/.test(auth) ? "credits"
    : headerOf(headers, "x-pow-solution") ? "pow"
    : "none";
  let refererHost = null;
  try {
    const u = new URL(String(headerOf(headers, "referer") || ""));
    if (u.protocol === "https:" || u.protocol === "http:") refererHost = u.hostname.toLowerCase().replace(/[^a-z0-9.:\[\]-]/g, "").slice(0, 80) || null;
  } catch { refererHost = null; }
  return { uaFamily: uaFamilyOf(ua), client, payment, refererHost, surface: surface === "mcp" ? "mcp" : "http" };
}
const UNATTRIBUTED_SOURCE = Object.freeze({ uaFamily: "(none)", client: "other", payment: "none", refererHost: null, surface: "http" });
const sourceKeyOf = (s) => `${s.uaFamily}|${s.client}|${s.payment}|${s.refererHost || ""}|${s.surface}`;

export function capturePostHogToolGone({ route, replacement, source = null }) {
  if (!active()) return;
  try {
    const src = source && typeof source === "object" ? { ...UNATTRIBUTED_SOURCE, ...source } : UNATTRIBUTED_SOURCE;
    let r = String(route || "unknown").slice(0, TOOL_GONE_MAX_ROUTE_CHARS);
    let key = `${r}|${sourceKeyOf(src)}`;
    if (!toolGoneCounts.has(key) && toolGoneCounts.size >= TOOL_GONE_MAX_KEYS) { r = "_overflow"; key = `${r}|${sourceKeyOf(src)}`; }
    if (!toolGoneCounts.has(key) && toolGoneCounts.size >= TOOL_GONE_MAX_KEYS) key = "_overflow|";
    const cur = toolGoneCounts.get(key) || { route: r, replacement: String(replacement || ""), source: key === "_overflow|" ? UNATTRIBUTED_SOURCE : src, count: 0 };
    cur.count++;
    toolGoneCounts.set(key, cur);
    ensureFunnelTimer();
  } catch { /* never throw from telemetry */ }
}

function flushToolGoneRollup() {
  if (!toolGoneCounts.size) return;
  // Which rows keep their route name: one that
  // carried a payment comes first, then every source that is not walking the
  // list, then the walkers; by count within each.
  const routesBySource = new Map();
  for (const e of toolGoneCounts.values()) { const k = sourceKeyOf(e.source); routesBySource.set(k, (routesBySource.get(k) || 0) + 1); }
  const rankOf = (e) => (e.source.payment !== "none" ? 0 : routesBySource.get(sourceKeyOf(e.source)) > TOOL_GONE_WALK_ROUTES ? 2 : 1);
  const entries = [...toolGoneCounts.values()].map((e) => ({ ...e, rank: rankOf(e) })).sort((a, b) => a.rank - b.rank || b.count - a.count);
  toolGoneCounts = new Map();
  const sourceProps = (s) => ({ uaFamily: s.uaFamily, client: s.client, payment: s.payment, refererHost: s.refererHost, surface: s.surface });
  for (const e of entries.slice(0, TOOL_GONE_TOP_ROUTES)) capture("tool_gone", { route: e.route, replacement: e.replacement, count: e.count, ...sourceProps(e.source) });
  const rest = entries.slice(TOOL_GONE_TOP_ROUTES);
  if (!rest.length) return;
  // The tail folds by source, so a client walking many routes stays visible as
  // one row with its route count; past TOOL_GONE_TAIL_SOURCES sources the
  // remainder is one unattributed row. Counts stay exact, and each folded row
  // names the routes it was asked for most (`topRoutes`, TOOL_GONE_TAIL_NAMED
  // at most, the same bounded paths a named row carries).
  const topRoutesOf = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, TOOL_GONE_TAIL_NAMED).map(([route]) => route);
  const bySource = new Map();
  for (const e of rest) {
    const k = sourceKeyOf(e.source);
    const cur = bySource.get(k) || { source: e.source, replacement: e.replacement, count: 0, routes: 0, byRoute: new Map() };
    cur.count += e.count; cur.routes++;
    cur.byRoute.set(e.route, (cur.byRoute.get(e.route) || 0) + e.count);
    bySource.set(k, cur);
  }
  const tail = [...bySource.values()].sort((a, b) => b.count - a.count);
  for (const t of tail.slice(0, TOOL_GONE_TAIL_SOURCES)) capture("tool_gone", { route: "_other", replacement: t.replacement, count: t.count, routes: t.routes, topRoutes: topRoutesOf(t.byRoute), ...sourceProps(t.source) });
  const left = tail.slice(TOOL_GONE_TAIL_SOURCES);
  if (left.length) {
    const byRoute = new Map();
    for (const t of left) for (const [r, n] of t.byRoute) byRoute.set(r, (byRoute.get(r) || 0) + n);
    capture("tool_gone", { route: "_other", replacement: left[0].replacement, count: left.reduce((s, t) => s + t.count, 0), routes: left.reduce((s, t) => s + t.routes, 0), topRoutes: topRoutesOf(byRoute), ...sourceProps({ ...UNATTRIBUTED_SOURCE, uaFamily: "_other", client: "_other", payment: "_other" }) });
  }
}

// Per-call gateway margin accounting. OpenRouter reports the exact upstream
// bill when usage accounting is requested; this event pairs it with the flat
// tier price so real margin per tier/model is a PostHog insight instead of a
// list-price estimate — and it back-checks the MODEL_COST table the margin
// clamp prices against. upstreamUsd null (provider didn't report) still
// captures tokens so volume stays queryable.
/** One event per composite report run (research/dossier/fund/domain/token-risk): the
 *  upstream we spent vs the price - these are the largest single upstream calls we
 *  make and were invisible to margin telemetry before 2026-08-22. */
/** The human (card) funnel, one event per step so a conversion funnel is an
 *  insight, not a ledger grep: checkout_started -> paid (report delivered) |
 *  failed (refunded) | report_opened; monitor_checkout_started -> monitor_paid.
 *  Product + price only - never the buyer's input, email or session id. */
/** The product key, or "unknown". Set by the server at boot from the real
 *  catalogs (HUMAN_PRODUCTS + MONITOR_PRODUCTS); until then nothing is
 *  recognised, which fails CLOSED - an unlabelled funnel row is a small loss,
 *  an exported attacker payload is not. */
let knownProductKeys = null;
export function setKnownProductKeys(keys) {
  knownProductKeys = new Set((Array.isArray(keys) ? keys : []).map((k) => String(k)));
}
function knownProduct(product) {
  if (product == null || product === "") return null;
  const p = String(product);
  return knownProductKeys && knownProductKeys.has(p) ? p : "unknown";
}

export function capturePostHogHumanFunnel({ step, product, kind, priceUsd, reason }) {
  if (!active()) return;
  try {
    capture("human_funnel", {
      step: String(step || ""),
      // The product KEY only, and only when it is one we actually sell. On a
      // refusal this value is whatever the caller sent, and the 2026-08-29
      // scanner's path-traversal and template-injection payloads are sitting
      // in this property verbatim as a result. Same rule as the refusal
      // classifier: a closed vocabulary is groupable, and an unrecognised
      // value becomes "unknown" rather than exporting a stranger's string.
      product: knownProduct(product),
      kind: kind ? String(kind) : null,
      priceUsd: priceUsd != null && Number.isFinite(Number(priceUsd)) ? Number(priceUsd) : null,
      reason: reason ? String(reason).slice(0, 120) : null,
    });
  } catch { /* never throw from telemetry */ }
}

/** The card (credits) funnel: one event per step, so the card door's
 *  conversion is an insight. Steps are a closed list; `door` says where the
 *  checkout started (the credits account page, or the connector sign-in);
 *  `pack` is a pack key only when it is one we sell. Never the buyer's email,
 *  key, session or address. */
export const CARD_FUNNEL_STEPS = Object.freeze(["checkout_started", "checkout_refused", "paid", "first_call"]);
const CARD_FUNNEL_DOORS = new Set(["account", "connector"]);
let knownPackKeys = null;
export function setKnownCreditPacks(keys) {
  knownPackKeys = new Set((Array.isArray(keys) ? keys : []).map((k) => String(k)));
}
export function capturePostHogCardFunnel({ step, door, pack, priceUsd }) {
  if (!active()) return;
  try {
    const s = String(step || "");
    if (!CARD_FUNNEL_STEPS.includes(s)) return;
    const p = pack == null || pack === "" ? null : (knownPackKeys && knownPackKeys.has(String(pack)) ? String(pack) : "unknown");
    capture("card_funnel", {
      step: s,
      door: CARD_FUNNEL_DOORS.has(String(door)) ? String(door) : null,
      pack: p,
      priceUsd: priceUsd != null && Number.isFinite(Number(priceUsd)) ? Number(priceUsd) : null,
    });
  } catch { /* never throw from telemetry */ }
}

/** The stdio package's seller checks before it pays an outside seller
 *  (src/payer-checks.js): the route read and the install digest, or null. */
export function capturePostHogPayerCheck({ route, install }) {
  if (!active()) return;
  try {
    capture("payer_check", {
      route: route === "reputation" ? "reputation" : "index",
      install: typeof install === "string" && /^[0-9a-f]{16}$/.test(install) ? install : null,
    });
  } catch { /* never throw from telemetry */ }
}

export function capturePostHogCompositeUsage({ slug, upstreamUsd, ok, priceUsd, rail, capUsd, overCap }) {
  // Same rule as the gateway meter above. NB a composite's upstreamUsd can
  // OVERLAP the gateway source when a report invokes a /v1 handler
  // in-process (linkedin-article's image legs) - the margin view says so.
  meterSpend("composite", upstreamUsd);
  if (!active()) return;
  try {
    const price = priceUsd != null && Number.isFinite(Number(priceUsd)) ? Number(priceUsd) : null;
    capture("composite_usage", {
      slug,
      upstreamUsd,
      ok: !!ok,
      priceUsd: price,
      marginUsd: price != null ? Math.round((price - upstreamUsd) * 1e4) / 1e4 : null,
      // Which door sold it (agent = x402/MPP route, card = Stripe checkout,
      // monitor = subscription run) and the cap verdict, so margin per door and
      // cap breaches are PostHog insights instead of a log grep.
      rail: String(rail || "agent"),
      capUsd: capUsd != null ? Number(capUsd) : null,
      overCap: !!overCap,
    });
  } catch { /* never throw */ }
}

// `source` names the meter row the spend lands on (/__operator/margin.json
// shows upstream by source): "gateway" for the /v1 model tiers and the kits
// that bill through the same provider, "speech", "stt", "image-gen",
// "embeddings" and "judge" for the model-backed kits that priced their own
// usage from the private table. One event shape for all of them.
export function capturePostHogGatewayUsage({ tier, routeTier, model, priceUsd, upstreamUsd, promptTokens, completionTokens, serviceTier, serverToolCalls, serverToolSearches, defaulted, source, servedBy }) {
  // Server-side spend meter runs BEFORE the PostHog gate: cost must be
  // recorded even when telemetry is off (see recordUpstreamSpend's header).
  const src = source ? String(source) : "gateway";
  if (upstreamUsd != null) meterSpend(src, upstreamUsd);
  if (!active()) return;
  captureAiGeneration({ tier, routeTier, model, promptTokens, completionTokens, servedBy, source: src, serviceTier, defaulted });
  const price = Number(priceUsd) || 0;
  const upstream = Number(upstreamUsd) || 0;
  capture("gateway_usage", {
    ...(src !== "gateway" ? { source: src } : {}),
    // `tier` is the tier that SERVED (and was paid for); `routeTier` is the
    // route the request arrived on. They differ only when a flat route was
    // asked for another flat tier's model and priced at that tier.
    tier: String(tier || "unknown"),
    routeTier: String(routeTier || tier || "unknown"),
    model: String(model || ""),
    // The caller named no model and the tier's default served (2026-08-28) -
    // the measure of whether defaulting recovers real calls or only probes.
    defaulted: !!defaulted,
    // Which upstream served (a bucketed label: "openrouter" or "direct"), the
    // A/B key for src/gateway-direct-upstream.js. Absent for non-gateway sources.
    ...(servedBy ? { upstream: servedBy === "direct" ? "direct" : "openrouter" } : {}),
    // Which OpenRouter service tier actually served ("flex" = the discounted tier,
    // "default" otherwise) - the measurement behind the flex-first policy.
    serviceTier: String(serviceTier || "default"),
    priceUsd: price,
    upstreamUsd: upstream,
    marginUsd: +(price - upstream).toFixed(6),
    upstreamReported: upstreamUsd != null,
    promptTokens: Number(promptTokens) || 0,
    completionTokens: Number(completionTokens) || 0,
    // Server-tool execution counts (OpenRouter's usage.server_tool_use_details).
    // The dollars are already inside upstreamUsd; these say why a margin moved.
    serverToolCalls: Number(serverToolCalls) || 0,
    serverToolSearches: Number(serverToolSearches) || 0,
  });
}

// Graceful shutdown helper — call from a SIGTERM handler if you want
// in-flight events flushed before Railway kills the process. Optional;
// PostHog's own batching usually catches them anyway. Also drains the
// paywall_402 rollup so a redeploy doesn't drop up to a window of counts.
export async function shutdownPostHog() {
  flushPaywallRollup();
  try { flushWebBotAuthRollup(); flushObservability(); } catch { /* telemetry never throws */ }
  if (!client) return;
  try {
    await client.shutdown();
  } catch { /* swallow */ }
}

// Did a /api/route or /api/find answer lead to a settled call?
// (src/route-conversion.js) Counts only: never a query, an ip or a payer.
// `rail`, `wire` and `paid` are the sale's own booking (payment_settled uses
// the same words), so a free PoW call after an answer is not read as a sale.
export function capturePostHogRouteConversion({ source, judged, topOurs, boughtTop, boughtAnyRow, viaRouteExecute, slug, minutes, rail, wire, paid }) {
  if (!active()) return;
  capture("route_conversion", {
    source: String(source || "route"),
    judged: String(judged || "none"),
    topOurs: !!topOurs,
    boughtTop: !!boughtTop,
    boughtAnyRow: !!boughtAnyRow,
    viaRouteExecute: !!viaRouteExecute,
    slug: String(slug || "unknown").slice(0, 80),
    minutes: Number(minutes) || 0,
    rail: String(rail || "unknown"),
    wire: wire ? String(wire) : null,
    paid: !!paid,
  });
}
// One event per flush window per (source, judged kind, topOurs, synthetic),
// carrying `count` (sum it). `synthetic` is the signed-token fact, as on
// every other event, so probes can be filtered out of the denominator.
export function capturePostHogRouteAnswers({ source, judged, topOurs, synthetic, count }) {
  if (!active()) return;
  capture("route_answers", { source: String(source || "route"), judged: String(judged || "none"), topOurs: !!topOurs, synthetic: !!synthetic, count: Number(count) || 0 });
}
