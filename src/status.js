// Public status page (/status) and its JSON twin (/api/status).
//
// WHAT CHANGED AND WHY (2026-07-25)
//   The first version of this page rendered a hardcoded "All systems
//   operational" pill: literally a static string, green whether or not anything
//   worked. Its headline "uptime" was `process.uptime()`, which resets to zero
//   on every deploy, so a healthy service that shipped twice looked worse than a
//   broken one that never did. Both are the failure mode a status page exists to
//   prevent, so both are gone.
//
// THE PREMISE NOW
//   This page is served by the very system it reports on, so it cannot witness
//   its own outage. Every availability figure therefore comes from an observer
//   OUTSIDE the server — the heartbeat workflow on GitHub Actions, probing
//   production every 15 minutes and posting what it saw — and each figure links
//   back to the run that produced it. Numbers that ARE self-reported (the live
//   checks) are grouped separately and labelled as such.
//
//   Three rules keep it from flattering us:
//     1. A day we did not observe renders as "no data", never as uptime.
//     2. A component whose newest observation is stale is "unknown", not
//        "operational" — silence is not health.
//     3. Percentages always carry their observation count, because 100% of
//        three probes and 100% of three thousand are different claims.
import { serviceName } from "./own-copy.js";
import { isHostedService } from "./operator-identity.js";
import { minOf } from "./spread-safe.js";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import {
  probeRows, probeCounts, latestByComponent, latestBySource, earliestObservation, totalObservations, statusPersistent,
  uptimeFrom, dailyFrom, incidentsFrom, stateFrom, stateFromSources,
} from "./status-store.js";
import { RAILS, GATED_RAILS, liveRails, railKey } from "./rails.js";
import { cashcatAcceptOn } from "./cashcat-accept.js";
import { batchOfferedNetworks } from "./batch-settlement.js";
import { mppLightningEnabled } from "./lightning-config.js";
import { mppSessionsConfigured, mppSessionCurrencyLabels } from "./mpp-sessions.js";
import { mppShimEnabled, challengeEnabledForChain } from "./mpp-shim.js";
import { creditsApiPurchaseOn } from "./credits-sales.js";
import { tempoCurrencyList, tempoTokenLabel } from "./tempo-currencies.js";

import { REPO_URL } from "./repo-link.js";
import { proseHtml } from "./prose-html.js";
import { uptimePercentText } from "./uptime-percent.js";
const REPO = REPO_URL;
const HEARTBEAT_RUNS = `${REPO}/actions/workflows/heartbeat.yml`;
const CANARY_RUNS = `${REPO}/actions/workflows/paid-canary.yml`;
const DAY = 86400000;

// Components we know how to describe. The store decides which actually have
// data; a known component with no observations is shown as "not yet measured"
// rather than omitted, so a check that was supposed to run and isn't stays
// visible instead of silently vanishing.
// `staleAfterMs` must track the cadence of whatever observes the component, not
// a single global number. The heartbeat probes every 15 minutes, so 45 minutes
// means "we missed two in a row". The paid canary runs ONCE A DAY, so the same
// 45-minute rule would leave settlement reading "unknown" for 23 hours out of
// every 24 and drag the whole page to "degraded" — a threshold mismatch
// masquerading as an incident.
const QUARTER_HOURLY = 45 * 60_000; // ~3 missed observations at the 5-15 min cadence
// paid-call has two observers, and they do NOT walk the same path. The GitHub
// heartbeat walks the challenge a buyer is issued (full difficulty, the buyer's
// TTL, the normal token). The Cloudflare cron probe (workers/status-probe)
// walks the probe-only challenge from src/pow.js every 5 minutes: low
// difficulty, a shorter TTL, a marked token with its own verify branch. So a
// newer success from one says nothing about the other's path, and newest-row-
// wins would let the Worker's 5-minute "ok" overwrite a failure only the
// buyer's path has (a difficulty or TTL misconfiguration, a regression in the
// normal verify branch). paid-call is therefore judged per source
// (stateFromSources in src/status-store.js): a failure either observer records
// stands until that SAME observer sees the path work again or its reading goes
// stale. Each source is aged against its own cadence: the heartbeat's row
// against HOURLY_OBSERVER, sized to its real delivery, which is far sparser
// than its schedule; the Worker's against QUARTER_HOURLY, since it runs every 5
// minutes. When the Worker cannot observe honestly (no STATUS_PROBE_TOKEN on
// the server, a server that predates the probe challenge) it records nothing,
// its reading ages out, and the heartbeat's alone decides.
const HOURLY_OBSERVER = 3 * 3600_000; // the heartbeat's real cadence (see above)
// The `source` each observer records under (heartbeat-probe.sh and the Worker's
// run()). Pinned against both in scripts/test-status-store.js, because a
// renamed source would silently fall back to the component-wide bound.
export const PAID_CALL_SOURCES = Object.freeze({ heartbeat: "heartbeat", worker: "cloudflare-cron" });
const DAILY = 26 * 3600_000; // a day plus slack for a late scheduled run

// Per-rail components (rail_base, rail_stellar, ...), derived from RAILS
// (src/rails.js's single source of truth for chain names) so this can never
// silently drift from what's actually advertised - a new rail added there
// gets a status row here for free. "Robinhood Chain" -> "robinhood" matches
// the key the paid canary's rail legs already use for that chain (see
// scripts/paid-canary.js). Observations arrive once per canary run (up to
// 3x/day via its cron), so DAILY is the right staleness bound, same as the
// existing "settlement" component below.
// A gated rail (offered, with no settled payment on the books yet) is not
// described as proven: its row says a reading shows once the canary has one.
// The daily paid check is the hosted service's. A self-hosted copy's rows and
// notes say what a reading needs, not that one is taken.
const HOSTED = isHostedService();
const PROVEN = HOSTED ? ", proven daily by the paid canary." : ". Shown as measured once this server's operator records a paid check.";
const railComponentOf = (r, gated = false) => ({
  key: `rail_${railKey(r)}`,
  label: r.name,
  blurb: gated
    ? `${r.asset} settlement on ${r.name}. A paid canary reading shows here once one is recorded.`
    : `Real ${r.asset} settlement on ${r.name}${PROVEN}`,
  asset: r.asset,
  staleAfterMs: DAILY,
});
export const RAIL_COMPONENTS = [
  ...RAILS.map((r) => railComponentOf(r)),
  // Tempo is NOT in RAILS (it settles over its own native MPP relay, never
  // @x402/express — see src/mpp-tempo.js), so it can't derive from the map
  // above. Added by hand, same shape/cadence as every other rail row, keyed
  // to match the paid canary's "rail_" + noteRail("mpp-tempo", ...) prefix
  // exactly (scripts/paid-canary.js) so its daily observation actually
  // lands here instead of being posted and silently going nowhere.
  {
    key: "rail_mpp-tempo",
    label: "Tempo (native MPP)",
    blurb: `Real USDC.e settlement over Tempo's own MPP relay${PROVEN}`,
    asset: "USDC.e",
    staleAfterMs: DAILY,
  },
];

// CASHCAT on Robinhood Chain (src/cashcat-accept.js) is a second asset on a
// rail in RAILS, so it is not derived above. Its row is keyed to the paid
// canary's CASHCAT leg ("rail_" + "robinhood-cashcat") and shown, with the
// same daily bound and the same behind-its-peers rule as every rail row, only
// while the CASHCAT accept is on (statusSnapshot's cashcatOn).
export const CASHCAT_RAIL_COMPONENT = Object.freeze({
  key: "rail_robinhood-cashcat",
  label: "Robinhood Chain (CASHCAT)",
  blurb: `Real CASHCAT settlement on Robinhood Chain through Permit2${PROVEN}`,
  asset: "CASHCAT",
  staleAfterMs: DAILY,
});
// The paid canary's legs that pay over a way to pay a buyer picks which is not
// a chain in RAILS: the MPP charge wire on Base and on Celo, Lightning (the
// leg pays over the MPP `lightning` method, scripts/canary-lightning-leg.js)
// and MPP sessions on Tempo (scripts/canary-session-leg.js). Each row is keyed
// to its leg ("rail_" + the leg's noteRail key) and shown, with the same daily
// bound and behind-its-peers rule as every rail row, only while the switch
// that offers it reads on (`on`), so a row never stands for a way to pay the
// server does not offer. Lightning's row reads the MPP `lightning` switch, the
// wire its leg proves: a row on any other Lightning wire's switch alone would
// read not measured for a rail the canary never pays over.
export const SWITCHED_RAIL_COMPONENTS = Object.freeze([
  Object.freeze({
    key: "rail_mpp",
    label: "Base (MPP)",
    blurb: `Real USDC settlement on Base over the MPP wire${PROVEN}`,
    asset: "USDC",
    staleAfterMs: DAILY,
    on: () => mppShimEnabled() && challengeEnabledForChain(8453),
  }),
  Object.freeze({
    key: "rail_mpp-celo",
    label: "Celo (MPP)",
    blurb: `Real USDC settlement on Celo over the MPP wire${PROVEN}`,
    asset: "USDC",
    staleAfterMs: DAILY,
    on: () => mppShimEnabled() && challengeEnabledForChain(42220),
  }),
  Object.freeze({
    // x402 payment channels on Base (src/batch-settlement.js), keyed to the
    // canary's channel leg (scripts/canary-batch-leg.js), shown while offered.
    key: "rail_base-batch",
    label: "Base (payment channel)",
    blurb: `Real USDC settlement on Base through an x402 payment channel${PROVEN}`,
    asset: "USDC",
    staleAfterMs: DAILY,
    on: () => batchOfferedNetworks().includes("eip155:8453"),
  }),
  Object.freeze({
    key: "rail_lightning",
    label: "Lightning (bitcoin)",
    blurb: `Real bitcoin settlement over Lightning${PROVEN}`,
    asset: "BTC",
    staleAfterMs: DAILY,
    on: () => mppLightningEnabled(),
  }),
  Object.freeze({
    key: "rail_mpp-session",
    label: "Tempo (MPP sessions)",
    blurb: `Real settlement on Tempo from an MPP session channel${PROVEN}`,
    // The currencies the session offer names (USDC.e on the default list), read at render.
    get asset() { return mppSessionCurrencyLabels().join(", "); },
    staleAfterMs: DAILY,
    on: () => mppSessionsConfigured(),
  }),
  Object.freeze({
    // A credits key topped up from a wallet (src/credits-purchase.js), keyed
    // to the canary's top-up leg (scripts/canary-credits-topup-leg.js), shown
    // while that route sells.
    key: "rail_credits-topup",
    label: "Tempo (credits top-up)",
    blurb: `Real stablecoin settlement of a credits top-up on Tempo over MPP${PROVEN}`,
    // The tokens the route's challenges name, read at render: TEMPO_CURRENCY,
    // or its default when it is unset (src/tempo-currencies.js tempoCurrencyList).
    get asset() {
      return [...new Set(tempoCurrencyList(process.env).map((a) => tempoTokenLabel(a) || a))].join(", ");
    },
    staleAfterMs: DAILY,
    on: () => creditsApiPurchaseOn(),
  }),
]);
/** Keys of the switched rows whose switch reads on now. */
export function switchedRailKeysOn() {
  return SWITCHED_RAIL_COMPONENTS.filter((c) => c.on()).map((c) => c.key);
}

// Legs the paid canary records that are deliberately not a rail row, each
// with the reason. A leg here proves a payment scheme or a route on a rail
// that already has a row, not a way to pay a buyer picks.
// scripts/test-status-store.js fails a canary leg that has neither a row nor
// an entry here, so a new leg's observation can never be posted to nowhere.
export const CANARY_LEGS_NOT_ROWS = Object.freeze({
  "metered-upto": "the upto scheme on the metered model route, paid in USDC on Base: a scheme check on the rail the Base row already proves",
  "lightning-lnbtc": "the x402 lnbtc wire over Lightning, paid by the Lightning leg's own wallet in the same job: a wire check on the rail the Lightning row already proves",
  "offered-options": "the audit that every option the probe route's 402 offers is in the live 402 and has a leg: a check across the rows, not a way to pay",
  "lightning-l402": "the L402 wire over Lightning, paid by the Lightning leg's own wallet in the same job: a wire check on the rail the Lightning row already proves",
});

/** Every rail row /status can show, whatever its switch reads now. */
export function allRailComponents() {
  return [...RAIL_COMPONENTS, ...GATED_RAILS.map((r) => railComponentOf(r, true)), CASHCAT_RAIL_COMPONENT, ...SWITCHED_RAIL_COMPONENTS];
}

/** The rail rows shown now: every rail, plus CASHCAT while its accept is on,
 *  each gated rail (src/gated-rails.js) while the 402 offers it, and each
 *  switched row (SWITCHED_RAIL_COMPONENTS) while its switch reads on. */
export function railComponentsNow(cashcatOn = cashcatAcceptOn(), switchedOn = switchedRailKeysOn()) {
  const gated = liveRails().filter((r) => !RAILS.includes(r)).map(railComponentOf);
  const on = new Set(switchedOn);
  const switched = SWITCHED_RAIL_COMPONENTS.filter((c) => on.has(c.key));
  return cashcatOn || gated.length || switched.length ? [...RAIL_COMPONENTS, ...gated, ...(cashcatOn ? [CASHCAT_RAIL_COMPONENT] : []), ...switched] : RAIL_COMPONENTS;
}

// A rail the latest paid canary run did not reach. One run proves every rail
// within minutes of each other, so a rail whose newest reading is more than
// this far behind the newest rail reading was left out of that run (a leg
// that runs once a day on a run marked for it, a skipped leg). It reads
// unknown on its own card, with its age and its peers' age, rather than
// operational on a result its peers have since been proven past. A gap in
// measurement inside the daily bound does not move the headline; past
// DAILY the rail reads unknown for no recent observation, which does.
export const RAIL_PEER_LAG_MS = 6 * 3600_000;
export const BEHIND_PEERS = "behind its peers";

/** Rails whose reading lags the newest rail reading past RAIL_PEER_LAG_MS read
 *  unknown (reason BEHIND_PEERS), keeping the word they had as lastState. */
export function markRailsBehindPeers(rails, lagMs = RAIL_PEER_LAG_MS) {
  const aged = rails.filter((c) => c.current && c.current.state !== "unknown" && Number.isFinite(c.current.ageMs));
  if (aged.length < 2) return rails;
  const peerAgeMs = minOf(aged.map((c) => c.current.ageMs));
  for (const c of aged) {
    if (c.current.ageMs - peerAgeMs > lagMs) {
      c.current = { state: "unknown", reason: BEHIND_PEERS, ageMs: c.current.ageMs, peerAgeMs, lastState: c.current.state, detail: c.current.detail ?? null };
    }
  }
  return rails;
}

export const COMPONENTS = [
  { key: "api", label: "Tool serving", blurb: "The paid API answering requests: /health reachable and the catalog mounted.", staleAfterMs: QUARTER_HOURLY },
  { key: "catalog", label: "Catalog", blurb: "Every tool route mounted and advertised on /api/pricing.", staleAfterMs: QUARTER_HOURLY },
  {
    key: "paid-call",
    label: "Paid call path",
    blurb: "A real end-to-end call through the proof-of-work path: challenge, solve, unlock, payload. The scheduled heartbeat walks the challenge a buyer without a wallet is issued; the outside probe walks a low-difficulty probe challenge every 5 minutes. A failure either one records stands until that same observer sees the path work again. A miss here means our probe could not complete a call, never that a customer was charged.",
    staleAfterMs: HOURLY_OBSERVER,
    // Judged per source, not newest-row-wins (see HOURLY_OBSERVER above).
    perSource: true,
    sourceStaleAfterMs: { [PAID_CALL_SOURCES.heartbeat]: HOURLY_OBSERVER, [PAID_CALL_SOURCES.worker]: QUARTER_HOURLY },
  },
  { key: "mcp", label: "MCP connector", blurb: "The hosted /mcp endpoint agents connect through.", staleAfterMs: QUARTER_HOURLY },
  { key: "paywall", label: "Paywall engaged", blurb: "Paid tools still answer 402 when unpaid, so nothing is given away by accident.", staleAfterMs: QUARTER_HOURLY },
  { key: "rails", label: "Payment rails", blurb: "The chains advertised in a live 402 challenge.", staleAfterMs: QUARTER_HOURLY },
  { key: "settlement", label: HOSTED ? "Settlement (paid canary)" : "Settlement (paid check)", blurb: !HOSTED ? "A paid purchase the operator runs and records." : "A daily purchase paying real stablecoins across every supported chain (USDC, USDG on Robinhood Chain, USDC.e on Tempo).", staleAfterMs: DAILY },
];

const WINDOWS = [
  { key: "24h", label: "24 hours", ms: DAY },
  { key: "7d", label: "7 days", ms: 7 * DAY },
  { key: "30d", label: "30 days", ms: 30 * DAY },
  { key: "90d", label: "90 days", ms: 90 * DAY },
];

/** Core serving components — only these can force overall "outage".
 *  Settlement / rails outages alone roll up to "degraded" so a single failed
 *  canary rail cannot paint the public page as Active outage while the API
 *  and paywall are fine (2026-08-10 Stellar false alarm). */
export const CORE_STATUS_KEYS = Object.freeze(["api", "catalog", "mcp", "paywall", "paid-call"]);

/** Worst state wins among what we have measured, with core-scoped outage.
 *  Components we have never measured cannot vote. `railComponents` (per-chain,
 *  e.g. rail_monad) can only ever pull the result down to "degraded" — same as
 *  a non-core component — never to "outage"; only CORE_STATUS_KEYS can force
 *  that. Before 2026-08-17 railComponents were computed but never passed
 *  here, so a chain dropping out of the live 402 accepts (caught correctly by
 *  the paid canary and shown as "Outage" on its own card) never moved the
 *  headline off "All systems operational" - the exact gap this closes. */
export function overallState(components, railComponents = []) {
  const voting = components.filter((c) => c.observed > 0);
  const railVoting = railComponents.filter((c) => c.observed > 0);
  if (!voting.length && !railVoting.length) return "unknown";
  const core = new Set(CORE_STATUS_KEYS);
  if (voting.some((c) => core.has(c.key) && c.current?.state === "outage")) return "outage";
  // Everything stale is not "degraded" — degraded asserts we know something is
  // wrong (or that measurement is incomplete). If no component has a fresh
  // observation we simply do not know, and saying so is the honest answer.
  const allUnknown =
    (!voting.length || voting.every((c) => c.current?.state === "unknown")) &&
    (!railVoting.length || railVoting.every((c) => c.current?.state === "unknown"));
  if (allUnknown) return "unknown";
  const bad = (c) => ["outage", "degraded", "unknown"].includes(c.current?.state);
  // A rail behind its peers is a gap in measurement inside its daily bound,
  // shown on its own card; it does not move the headline. Stale never
  // upgrades it: a rail whose last reading was an outage or degraded still
  // votes degraded while it lags.
  const lastBad = (c) => ["outage", "degraded"].includes(c.current?.lastState);
  const railBad = (c) => bad(c) && (c.current?.reason !== BEHIND_PEERS || lastBad(c));
  if (voting.some(bad) || railVoting.some(railBad)) return "degraded";
  return "operational";
}

/** Build the whole view. `nowMs` is injectable so the tests can pin an instant. */
// The per-component strip is 30 DAYS, not 90 (2026-09-18, the operator: "a lot of
// whitespace"). It was not a layout problem and the fix is not cosmetic.
// MEASURED on prod the same day: six of the seven components carry no
// observation at all before 2026-07-25, when their probes were first recorded,
// so 33 to 36 of every 90 bars were blank - about 37% of each strip was a
// truthful "no data" rendered as emptiness. A strip whose first third is blank
// reads as a gap in SERVICE rather than a gap in MEASUREMENT, which is the
// opposite of what this page exists to say. Thirty days is fully covered for
// every component today, so every bar carries a real reading.
// The 7d / 30d / 90d window figures below are untouched: those print their own
// observation COUNT beside the percentage, so a shorter history is visible in
// the number rather than implied by white space.
// STRIP_DAYS must stay a key of WINDOWS - the footer reads windows[`${STRIP_DAYS}d`]
// and a value with no matching row renders undefined. Pinned in test-status-store.
export const STRIP_DAYS = 30;
// The store reads a snapshot is built from. Injectable so a test can build the
// same page from a reference implementation of the reads and compare the two
// (scripts/test-status-store-scale.js); production always uses the store.
const STORE_READS = Object.freeze({ probeRows, probeCounts, latestByComponent, latestBySource, earliestObservation, totalObservations, statusPersistent });
export function statusSnapshot({ baseUrl = "", nowMs = Date.now(), historyDays = STRIP_DAYS, live = {}, store = STORE_READS, cashcatOn = cashcatAcceptOn(), switchedOn = switchedRailKeysOn() } = {}) {
  const latest = new Map(store.latestByComponent().map((r) => [r.component, r]));
  const since = nowMs - historyDays * DAY;
  // Rows read once per component and render; the incidents below reuse api's.
  const rowsByKey = new Map();

  // Shared shape between the core components and the per-rail breakdown below
  // - same store functions, same windows, same daily-bar computation, so a
  // rail row means exactly the same thing as any other component row.
  const toComponent = (c) => {
    const rows = store.probeRows(c.key, since);
    rowsByKey.set(c.key, rows);
    const windows = {};
    // `rows` reach back historyDays (the strip). A window longer than that is
    // counted over its own span, so each window prints its own denominator.
    for (const w of WINDOWS) {
      if (w.ms <= historyDays * DAY) { windows[w.key] = uptimeFrom(rows.filter((r) => r.ts >= nowMs - w.ms)); continue; }
      if (typeof store.probeCounts === "function") {
        const { observed, up } = store.probeCounts(c.key, nowMs - w.ms);
        windows[w.key] = { observed, up, down: observed - up, pct: observed ? +((up / observed) * 100).toFixed(4) : null };
      } else windows[w.key] = uptimeFrom(store.probeRows(c.key, nowMs - w.ms));
    }
    return {
      key: c.key,
      label: c.label,
      blurb: c.blurb,
      observed: rows.length,
      current: c.perSource
        ? stateFromSources(store.latestBySource(c.key), { nowMs, staleAfterMs: c.staleAfterMs, sourceStaleAfterMs: c.sourceStaleAfterMs })
        : stateFrom(latest.get(c.key), { nowMs, staleAfterMs: c.staleAfterMs }),
      // Newest first, last five: lets a prober apply a consecutive-failure rule
      // without any state of its own.
      recentOk: rows.slice(-5).reverse().map((r) => !!r.ok),
      windows,
      daily: dailyFrom(rows, { days: historyDays, nowMs }),
    };
  };
  const components = COMPONENTS.map(toComponent);
  // Rails are informational, not core - a single failed chain never flips
  // overall to "outage" (same doctrine as the existing aggregate "rails"
  // component and CORE_STATUS_KEYS below). They DO still feed overallState()
  // so a real per-chain outage is visible as "degraded", not silently absorbed.
  const railComponents = markRailsBehindPeers(railComponentsNow(cashcatOn, switchedOn).map(toComponent));

  // Incidents come from the availability component: the one with full history.
  const incidents = incidentsFrom(rowsByKey.get("api") ?? store.probeRows("api", since)).slice(0, 25);
  const firstObs = store.earliestObservation();

  return {
    service: serviceName(),
    generatedAt: new Date(nowMs).toISOString(),
    overall: overallState(components, railComponents),
    measurement: {
      observer: "Two independent observers outside production: an outside probe and a scheduled heartbeat",
      cadence: "every 5 minutes (outside probe), plus the scheduled heartbeat",
      verify: HEARTBEAT_RUNS,
      measuringSince: firstObs ? new Date(firstObs).toISOString() : null,
      totalObservations: store.totalObservations(),
      persistent: store.statusPersistent(),
      note:
        "Availability is what an outside observer recorded, not a self-report. A day with no " +
        "observation is reported as no data rather than uptime, and a component whose latest " +
        "observation is stale is reported as unknown rather than operational. A component with " +
        "two observers (paid-call) is read from the observers whose readings are current; each " +
        "observer's own state, age and staleness bound are listed under current.sources, and one " +
        "whose reading is stale is listed as unknown.",
    },
    components,
    railComponents,
    incidents: incidents.map((i) => ({
      startedAt: new Date(i.startedAt).toISOString(),
      endedAt: new Date(i.endedAt).toISOString(),
      durationMinutes: Math.round(i.durationMs / 60000),
      failedProbes: i.probes,
      detail: i.detail,
      url: i.url,
    })),
    live,
    links: {
      heartbeat: HEARTBEAT_RUNS,
      paidCanary: CANARY_RUNS,
      reliability: `${baseUrl}/api/reliability`,
      stats: `${baseUrl}/api/stats`,
    },
  };
}

// ── Rendering ────────────────────────────────────────────────────────────────

const DOT = { operational: "ok", degraded: "warn", outage: "bad", unknown: "unk" };
const WORD = { operational: "Operational", degraded: "Degraded", outage: "Outage", unknown: "Not measured" };

// 100% only when no probe failed (src/uptime-percent.js).
const fmtPct = (v, down) => uptimePercentText(v, { down });
const plural = (n) => (n === 1 ? "" : "s");

const agoStr = (iso) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s | 0}s ago`;
  if (s < 3600) return `${(s / 60) | 0}m ago`;
  if (s < 86400) return `${(s / 3600) | 0}h ago`;
  return `${(s / 86400) | 0}d ago`;
};

function bars(daily) {
  return daily
    .map((d) => {
      const cls = d.observed === 0 ? "nodata" : d.down === 0 ? "up" : d.up === 0 ? "down" : "partial";
      const title =
        d.observed === 0
          ? `${d.date}: no observation`
          : `${d.date}: ${fmtPct(d.pct, d.down)} of ${d.observed} probe${plural(d.observed)}${d.down ? `, ${d.down} failed` : ""}`;
      return `<i class="b ${cls}" title="${esc(title)}"></i>`;
    })
    .join("");
}

// A component read from two observers lists each one's own reading and its
// age, so an observer that has gone quiet is shown as not current beside the
// one the component's word comes from, never folded into it.
// First-party names for what each observer does, the same names the method
// notes and /api/status measurement use (no vendor is named on either).
export const OBSERVER_LABEL = Object.freeze({ [PAID_CALL_SOURCES.heartbeat]: "Scheduled heartbeat", [PAID_CALL_SOURCES.worker]: "Outside probe" });
const ageStr = (ms) => {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  if (s < 60) return `${s | 0}s ago`;
  if (s < 3600) return `${(s / 60) | 0}m ago`;
  if (s < 86400) return `${(s / 3600) | 0}h ago`;
  return `${(s / 86400) | 0}d ago`;
};
export function observerLines(c) {
  const sources = (c.current?.sources || []).filter((s) => OBSERVER_LABEL[s.source]);
  if (sources.length < 2) return "";
  const line = (s) => `${OBSERVER_LABEL[s.source]}: ${s.state === "unknown" ? `not current, last observed ${ageStr(s.ageMs)}` : `${WORD[s.state].toLowerCase()}, observed ${ageStr(s.ageMs)}`}`;
  return `<p class="comp-b">${esc(sources.map(line).join(". "))}.</p>`;
}
/** A component whose newest reading has aged past its bound says so, with the
 *  reading's age, beside its "Not measured" word (a component with an observer
 *  line already says it there). */
export function staleLine(c) {
  const cur = c.current || {};
  if (cur.state === "unknown" && cur.reason === BEHIND_PEERS && Number.isFinite(cur.ageMs) && Number.isFinite(cur.peerAgeMs)) {
    return `<p class="comp-b">${esc(`Not in the latest paid canary run: last observed ${ageStr(cur.ageMs)}, other rails ${ageStr(cur.peerAgeMs)}.`)}</p>`;
  }
  if (cur.state !== "unknown" || cur.reason !== "no recent observation" || !Number.isFinite(cur.ageMs)) return "";
  if (observerLines(c)) return "";
  return `<p class="comp-b">${esc(`The last observation is stale: recorded ${ageStr(cur.ageMs)}.`)}</p>`;
}

function componentRow(c) {
  const w = c.windows[`${STRIP_DAYS}d`];
  return `<div class="comp">
  <div class="comp-h">
    <span class="dot ${DOT[c.current.state]}" aria-hidden="true"></span>
    <span class="comp-n">${esc(c.label)}</span>
    <span class="comp-s ${DOT[c.current.state]}">${esc(WORD[c.current.state])}</span>
  </div>
  <p class="comp-b">${proseHtml(c.blurb, esc)}</p>
  ${observerLines(c)}${staleLine(c)}
  ${
    c.observed > 0
      ? `<div class="bars">${bars(c.daily)}</div>
  <div class="comp-f"><span>${STRIP_DAYS} days ago</span><span class="up-n">${w.observed ? `${fmtPct(w.pct, w.down)} <em>of ${w.observed} probe${plural(w.observed)}</em>` : "<em>no probes yet</em>"}</span><span>today</span></div>`
      : `<p class="nomeasure">Not yet measured. No observations are recorded for this check, so no availability is claimed for it.</p>`
  }
</div>`;
}

// The rails read as one table: each chain's word, asset, daily strip and
// window figure, the same values its card carried. A rail's blurb is the one
// sentence the section lead says for all of them.
// Read at render: a switched row's asset can follow its offer.
const railAssetOf = (key) => allRailComponents().find((c) => c.key === key)?.asset;
function railRow(c) {
  const w = c.windows[`${STRIP_DAYS}d`];
  const asset = railAssetOf(c.key);
  const note = `${observerLines(c)}${staleLine(c)}`;
  return `<tr>
  <td data-l="Rail"><span class="dot ${DOT[c.current.state]}" aria-hidden="true"></span> <span class="comp-n">${esc(c.label)}</span> <span class="comp-s ${DOT[c.current.state]}">${esc(WORD[c.current.state])}</span>${note ? `\n  ${note}` : ""}</td>
  <td data-l="Asset" class="mono">${esc(asset || "")}</td>
  ${
    c.observed > 0
      ? `<td data-l="${STRIP_DAYS} days" class="rail-bars"><div class="bars">${bars(c.daily)}</div></td>
  <td data-l="Settled" class="mono">${w.observed ? `${fmtPct(w.pct, w.down)} <span class="faint">of ${w.observed} probe${plural(w.observed)}</span>` : `<span class="faint">no probes yet</span>`}</td>`
      : `<td data-l="${STRIP_DAYS} days" class="rail-bars"><span class="faint">Not yet measured</span></td>
  <td data-l="Settled" class="mono"><span class="faint">no availability claimed</span></td>`
  }
</tr>`;
}
function railTable(rails) {
  return `<div class="inc-scroll"><table class="inc rails"><thead><tr><th>Rail</th><th>Asset</th><th>Last ${STRIP_DAYS} days</th><th>Settled</th></tr></thead><tbody>
${rails.map(railRow).join("\n")}
</tbody></table></div>`;
}

function liveSection(live, stats) {
  const rows = [];
  const bucket = (v) => (v === "ok" ? "ok" : v === "low" ? "warn" : "unk");
  if (live.gateway) rows.push(["LLM gateway credit", bucket(live.gateway), esc(String(live.gateway)), "Bucketed upstream balance. The amount is never exposed."]);
  if (live.upstreamBuyer) rows.push(["Buyer wallet · Base", bucket(live.upstreamBuyer), esc(live.upstreamBuyer), "Funds the router's purchases from outside sellers for resale."]);
  if (live.upstreamBuyerAvm) rows.push(["Buyer wallet · Algorand", bucket(live.upstreamBuyerAvm), esc(live.upstreamBuyerAvm), "Funds Algorand-side external routing."]);
  if (live.upstreamBuyerSvm) rows.push(["Buyer wallet · Solana", bucket(live.upstreamBuyerSvm), esc(live.upstreamBuyerSvm), "Funds Solana-side external routing."]);
  if (live.upstreamBuyerTempo) rows.push(["Buyer wallet · Tempo", bucket(live.upstreamBuyerTempo), esc(live.upstreamBuyerTempo), "Funds the router's purchases from MPP sellers on Tempo."]);
  const last = stats?.recentCalls?.[0];
  if (last) {
    rows.push(["Last call served", "ok", `${esc(agoStr(last.at))} · ${esc(last.slug)}`, `Paid with ${last.paidWith === "proof-of-work" ? "proof-of-work" : "USDC"}.`]);
  }
  if (!rows.length) return "";
  return `<h2 id="live">Live checks</h2>
<p class="lead">Self-reported by the running service as this page loaded; they lead outages rather than follow them.</p>
<div class="live">
${rows.map(([n, cls, v, b]) => `<div class="lrow"><span class="dot ${cls}"></span><span class="ln">${esc(n)}</span><span class="lv">${v}</span><p class="lb">${esc(b)}</p></div>`).join("\n")}
</div>`;
}

// Raw probe details are terse fragments ("health The operation was aborted",
// " /health") - accurate but not descriptive. Translate the known shapes into
// sentences a visitor can act on; the raw string stays in the cell's title
// attribute so nothing is hidden.
export function humanizeDetail(detail) {
  const d = String(detail || "").trim();
  if (!d) return d;
  const m = /^([A-Za-z-]+|\/[\w/-]*)\s*(.*)$/.exec(d);
  const target = m?.[1] || d;
  const rest = (m?.[2] || "").trim();
  const targetLabel = target.startsWith("/") ? `the ${target} endpoint` : `the ${target} probe`;
  const CAUSES = [
    [/operation was aborted|aborted due to timeout|timed?\s*out/i, "timed out - no answer before the probe's deadline"],
    [/ECONNREFUSED|connection refused/i, "was refused - the server did not accept the connection"],
    [/5\d\d/, (t) => `answered HTTP ${t.match(/5\d\d/)[0]} instead of a healthy response`],
  ];
  for (const [re, out] of CAUSES) {
    if (re.test(rest)) return `${targetLabel} ${typeof out === "function" ? out(rest) : out}`;
  }
  return rest ? `${targetLabel} failed: ${rest}` : `${targetLabel} failed`;
}

function incidentsSection(incidents) {
  if (!incidents.length) {
    return `<h2 id="incidents">Incident history</h2>
<p class="lead">No failed probe in the recorded window. This list is computed from the observations, so it cannot be tidied up.</p>`;
  }
  return `<h2 id="incidents">Incident history</h2>
<p class="lead">Computed from failed probes, never written by hand; consecutive failures are one incident.</p>
<div class="inc-scroll"><table class="inc"><thead><tr><th>Started (UTC)</th><th>Duration</th><th>Failed probes</th><th>What failed</th></tr></thead><tbody>
${incidents
    .map(
      (i) =>
        `<tr><td class="mono" data-l="started" title="${esc(i.startedAt)}">${esc(i.startedAt.slice(0, 16).replace("T", " "))}</td><td class="mono" data-l="duration">${i.durationMinutes >= 1 ? `${i.durationMinutes} min` : "under 1 min"}</td><td class="mono" data-l="failed probes">${i.failedProbes}</td><td data-l="what failed" title="${esc(i.detail || "")}">${i.detail ? esc(humanizeDetail(i.detail)) : '<span class="faint">not recorded</span>'}</td></tr>`,
    )
    .join("\n")}
</tbody></table></div>`;
}

const CSS = `
.st-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.st-sub{color:var(--muted);margin:0 0 var(--sp-5);font-size:var(--fs-base);line-height:1.55}
.st-sub a{color:var(--accent);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px;}
.st-sub a:hover{text-decoration:underline}
.hero{border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-5);margin:0 0 var(--sp-5);background:var(--card);display:flex;align-items:center;gap:var(--sp-3);flex-wrap:wrap}
.hero .hw{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl)}
.hero .hm{color:var(--muted);font-size:var(--fs-md);width:100%;margin:0}
.dot{width:11px;height:11px;border-radius:50%;display:inline-block;flex:0 0 auto;background:var(--dash)}
.dot.ok{background:var(--ok)}
.dot.warn{background:var(--warn)}
.dot.bad{background:var(--bad)}
.dot.unk{background:var(--dash)}
.wins{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:0 0 var(--sp-6);padding:0;list-style:none}
.wins li{border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-2) var(--sp-3h);background:var(--card);font-family:var(--font-mono);font-size:var(--fs-sm)}
.wins b{font-family:var(--font-body)}
.comp{border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-4) var(--sp-4h);margin:0 0 var(--sp-3h);background:var(--card)}
.comp-h{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}
.comp-n{font-weight:700}
.comp-s{margin-left:auto;font-size:var(--fs-xs);font-family:var(--font-mono);color:var(--muted);white-space:nowrap}
.comp-s.ok{color:var(--ok)}
.comp-s.bad{color:var(--bad)}
.comp-b{margin:var(--sp-1) 0 var(--sp-3);color:var(--muted);font-size:var(--fs-md)}
.bars{display:flex;gap:var(--sp-0h);align-items:stretch;height:34px}
.bars .b{flex:1 1 0;min-width:2px;border-radius:0;background:var(--dash)}
.bars .b.up{background:var(--ok)}
.bars .b.partial{background:var(--warn)}
.bars .b.down{background:var(--bad)}
.bars .b.nodata{background:var(--hairline);opacity:.5}
.bar-legend{display:flex;gap:var(--sp-3h);align-items:center;flex-wrap:wrap;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin:-8px 0 var(--sp-4h)}
.bar-legend .b{display:inline-block;width:10px;height:14px;border-radius:0;background:var(--dash);flex:none}
.bar-legend .b.up{background:var(--ok)}
.bar-legend .b.partial{background:var(--warn)}
.bar-legend .b.down{background:var(--bad)}
.bar-legend .b.nodata{background:var(--hairline);opacity:.5}
.inc-scroll{overflow-x:auto}
.inc-scroll .inc{min-width:520px}
.comp-f{display:flex;justify-content:space-between;gap:var(--sp-2);margin-top:var(--sp-2);font-size:var(--fs-xs);color:var(--faint);font-family:var(--font-mono)}
.comp-f .up-n{color:var(--muted)}
.comp-f em{font-style:normal;color:var(--faint)}
.nomeasure{margin:0;font-size:var(--fs-sm);color:var(--faint);border-left:2px solid var(--dash);padding-left:var(--sp-2)}
.live{display:grid;gap:var(--sp-2);margin:var(--sp-3h) 0 var(--sp-6)}
.lrow{display:grid;grid-template-columns:12px minmax(0,1fr) auto;gap:var(--sp-2);align-items:center;border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-3) var(--sp-3h);background:var(--card)}
.lrow .ln{font-weight:600;font-size:var(--fs-md)}
/* The reading is never cut: its column takes the width its words need and it wraps between words when the row is narrow. */
.lrow .lv{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);text-align:right;overflow-wrap:normal;word-break:normal}
.lrow .lb{grid-column:2/4;margin:var(--sp-0h) 0 0;font-size:var(--fs-sm);color:var(--faint)}
table.inc{width:100%;border-collapse:collapse;margin:var(--sp-3) 0 var(--sp-6);font-size:var(--fs-md)}
table.inc th,table.inc td{text-align:left;padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--hairline);vertical-align:top}
table.inc th{font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.06em;color:var(--faint)}
.mono{font-family:var(--font-mono);font-size:var(--fs-sm);white-space:nowrap}
.faint{color:var(--faint)}
.lead{color:var(--muted);margin:0 0 var(--sp-3h);font-size:var(--fs-md);line-height:1.6}
.method{border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-1) var(--sp-5) var(--sp-4);background:var(--card);margin:0 0 var(--sp-5)}
.method li{margin:var(--sp-2) 0;color:var(--muted);font-size:var(--fs-md);line-height:1.6}
.method summary{cursor:pointer;padding:var(--sp-2) 0;font-weight:600;font-size:var(--fs-md)}
table.rails .comp-s{margin-left:var(--sp-1)}
table.rails .comp-b{margin:var(--sp-1) 0 0;font-size:var(--fs-sm)}
table.rails td.rail-bars{width:40%;min-width:120px;vertical-align:middle}
table.rails .bars{height:22px}
h2{font-family:var(--font-body);font-size:var(--fs-xl);font-weight:700;letter-spacing:-.02em;margin:var(--sp-6) 0 var(--sp-1)}
.st-links{margin-top:var(--sp-5);color:var(--faint);font-family:var(--font-mono);font-size:var(--fs-sm);row-gap:var(--sp-2)}
.st-links a{color:var(--accent);text-decoration:none}
.st-links a:hover{text-decoration:underline}
/* The strip is one bar per day in a flex row, and at 90 days it pushed a
   phone page sideways - reported from a real handset 2026-09-11.

   Measured, not estimated: the strip sits inside TWO 18px paddings (the
   page wrapper and the component card), so a 390px phone leaves it 316px
   and a 320px phone leaves 246px. At 90 bars and the desktop 2px gap the
   strip could not go below 90*2 + 89*2 = 358px, so it overflowed every
   handset, and 1px gaps left only 1.74px per bar at the narrowest.

   At STRIP_DAYS = 30 (2026-09-18) the arithmetic stops biting: 30*2 +
   29*2 = 118px against 246px at the narrowest, so each bar gets about
   7px on the smallest phone and the desktop 2px min-width is never the
   binding constraint. The mobile overrides below are KEPT rather than
   deleted: they cost nothing at 30 bars and they are what stops the
   overflow returning if the window is ever widened again. The bars
   deliberately stay ABOVE a hairline - the strip exists so that a bad day
   is visible, and one that fits by collapsing to invisible lines passes
   an overflow check while failing the reader. */
@media(max-width:640px){table.rails td.rail-bars{width:auto}.st-wrap{padding:var(--sp-7) var(--sp-4h)}.bars{height:26px;gap:var(--sp-0h)}.bars .b{min-width:1.5px}.comp-s{margin-left:0;width:100%}
/* Incidents reflow to stacked cards on phones: no 520px min-width, no
   left-right scrolling - each row becomes a bordered card with per-cell
   labels (data-l), the timestamp wraps instead of forcing width. */
.inc-scroll{overflow-x:visible}
.inc-scroll .inc{min-width:0}
table.inc thead{display:none}
table.inc,table.inc tbody,table.inc tr,table.inc td{display:block;width:100%}
table.inc tr{border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-2) var(--sp-3);margin:0 0 var(--sp-2)}
table.inc td{border:none;padding:var(--sp-0h) 0;text-align:left;white-space:normal}
table.inc td.mono{white-space:normal}
table.inc td::before{content:attr(data-l);display:block;color:var(--faint);font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.05em}
}
`;

/**
 * @param baseUrl  canonical origin
 * @param stats    /api/stats shape, for the live counters
 * @param snap     statusSnapshot() result
 */
export function statusPage(baseUrl, stats, snap) {
  const api = snap.components.find((c) => c.key === "api");
  const settlement = snap.components.find((c) => c.key === "settlement");
  const headline =
    snap.overall === "operational" ? "All systems operational"
      : snap.overall === "outage" ? "Active outage"
        : snap.overall === "degraded" ? "Degraded"
          : snap.overall === "unknown" ? "Partially measured"
            : "Not yet measured";

  const settlementDetail = settlement?.current?.detail;
  // Prefer naming the specific bad rail(s) directly (always accurate, sourced
  // from the same railComponents overallState() now reads) over relying on
  // settlement's own detail text happening to mention it.
  const badRails = snap.railComponents.filter(
    (c) => c.observed > 0 && ["outage", "degraded", "unknown"].includes(c.current?.state)
  );
  const heroExtra =
    snap.overall === "degraded"
      ? `<p class="hm">${esc(
          badRails.length
            ? `Rail${plural(badRails.length)} affected: ${badRails.map((c) => `${c.label} (${WORD[c.current.state]})`).join(", ")}.`
            : settlementDetail || "See components below for detail."
        )}</p>`
      : "";

  const windowList =
    api && api.observed
      ? `<ul class="wins">${WINDOWS.map((w) => {
        const u = api.windows[w.key];
        return `<li><b>${esc(w.label)}</b> · ${u.observed ? `${fmtPct(u.pct, u.down)} <span class="faint">of ${u.observed} probe${plural(u.observed)}</span>` : `<span class="faint">no probes yet</span>`}</li>`;
      }).join("")}</ul>`
      : "";

  const measuringSince = snap.measurement.measuringSince ? snap.measurement.measuringSince.slice(0, 10) : null;
  const onchain = stats?.onchainRevenueProof;

  const body = `
<div class="st-wrap">

<section>
<h1 class="ml-h1-display st-h1">Service status</h1>
<p class="st-sub">${HOSTED ? `Measured from outside this server. <a href="${esc(HEARTBEAT_RUNS)}" rel="noopener">Every heartbeat run is public</a>.` : "Readings this server's operator records from outside it."}</p>

<div class="hero">
  <span class="dot ${DOT[snap.overall]}"></span>
  <span class="hw">${esc(headline)}</span>
  <p class="hm">${measuringSince
    ? `${HOSTED ? "Probed every few minutes by two independent observers" : "Observed"} since ${esc(measuringSince)}, across ${snap.measurement.totalObservations.toLocaleString()} recorded observation${plural(snap.measurement.totalObservations)}.`
    : "No observations recorded yet, so no availability is claimed."}</p>
  ${heroExtra}
</div>

${windowList}
</section>

<section>
<h2 id="components">Components</h2>
<p class="lead">Each bar is one UTC day (hover over or tap a bar for its probe count); grey means no observation, never counted as uptime.</p>
<p class="bar-legend"><i class="b up"></i> every probe passed <i class="b partial"></i> some probes failed <i class="b down"></i> every probe failed <i class="b nodata"></i> no observation</p>
${snap.components.map(componentRow).join("\n")}

<h2 id="rails">Payment rails</h2>
<p class="lead">Real settlement in each rail's asset${PROVEN} Each rail is graded on its own: one failing never counts as a service outage above.</p>
${railTable(snap.railComponents)}
</section>

<section>
${incidentsSection(snap.incidents)}

${liveSection(snap.live, stats)}
</section>

<section>
<h2 id="method">How this is measured</h2>
<p class="lead">${HOSTED ? "Two observers outside the service record every probe; this" : "Probes the operator runs report here; this"} page only stores and renders what they saw.</p>
<details class="method">
<summary>Measurement rules</summary>
<ul>
<li><b>The observers sit outside the service.</b> ${HOSTED ? "An outside probe checks production every 5 minutes and a scheduled heartbeat checks it again; each" : "Each probe the operator runs"} records what it saw, and this page only stores and renders those observations.</li>
<li><b>An outage appears as a gap.</b> When production is down the probe cannot report in either, so the record shows missing observations rather than a tidy row of failures. Gaps are never counted as uptime or as downtime: each percentage is taken over the probes that reported.</li>
<li><b>Percentages carry their denominator.</b> 100% of three probes is a weaker claim than 100% of three thousand, and the page shows which one you are reading.</li>
<li><b>Stale means unknown, not healthy.</b> A component whose most recent observation has aged out is reported as not measured. The paid call path has two observers; each one's reading and age is listed on its card, and one that has gone quiet is shown as not current.</li>
<li><b>One observer cannot clear another's failure.</b> The two observers walk different proof-of-work challenges on the paid call path, so a failure either one records stands until that same observer sees the path work again.</li>
${HOSTED ? `<li><b>Payment is proven with real money.</b> A daily canary buys tools across every supported chain and settles genuine USDC. <a href="${esc(CANARY_RUNS)}" rel="noopener">Runs are public</a>.</li>` : ""}
<li><b>Incidents are derived, not authored.</b> The table above is computed from failed probes, so a bad day cannot be edited out.</li>
</ul>
</details>

<div class="st-links ml-meta">
  <span><a href="/api/status" class="ml-tap">/api/status</a></span><span><a href="/api/stats" class="ml-tap">/api/stats</a></span><span><a href="/api/reliability" class="ml-tap">/api/reliability</a></span><span><a href="/health" class="ml-tap">/health</a></span>${onchain ? `<span><a href="${esc(onchain)}" class="ml-tap" rel="noopener">wallet on-chain</a></span>` : ""}
</div>
</section>

</div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title: "Status - Agent402 x402 + MCP server uptime",
    description:
      HOSTED ? "Availability for Agent402.Tools, measured every few minutes by two independent observers outside production, with uptime history and incidents." : "Availability of this server from the readings its operator records, with uptime history and incidents.",
    canonical: `${baseUrl}/status`,
    baseUrl,
    activePath: "/status",
    extraCss: CSS,
    body,
  });
}
