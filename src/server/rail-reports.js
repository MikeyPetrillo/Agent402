// The free reports about rails and reliability: the configured and offered
// payment rails, a session channel's statement, the wholesale reads, the
// reliability report, per-tool reliability, the self-check and the ACP feed.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { acpFeed, acpManifest } from "../acp.js";
import * as analyticsDbModule from "../analytics-db.js";
import { getToolOutcomes } from "../analytics-db.js";
import { avmSubcentOfferStatus } from "../avm-sponsorship.js";
import { batchSettlementStatus } from "../batch-settlement.js";
import { reliabilityReport } from "../discovery.js";
import { gatewayOfferNetworkNames, gatewayOfferPublic } from "../gateway-nanopayments.js";
import { lightningListing } from "../lightning-pay-copy.js";
import { meteredSkip } from "../metered-slugs.js";
import { CHANNEL_ID_RE as MPP_SESSION_CHANNEL_ID_RE, TEMPO_CHAIN_ID, mppSessionOfferPublic, mppSessionStatement } from "../mpp-sessions.js";
import { tempoDiscoveryInfo, tempoCurrencyLabels } from "../mpp-tempo.js";
import { gatewayBatchedRailStatus, railStatus } from "../payments.js";
import { railsNotOffered } from "../rail-summary.js";
import { POW_DIFFICULTY } from "../pow.js";
import { publicNetworks, publicPrimaryNetwork, capDroppedFields } from "../public-networks.js";
import { createSelfCheckRoute, runSelfCheck } from "../selfcheck.js";
import { SKILL_PACKS } from "../skills.js";
import { getStats } from "../stats.js";
import { TOOL_RELIABILITY_PATH, toolOutcomesCached, toolReliabilityDocument, toolReliabilityEnabled } from "../tool-reliability.js";
import { WHOLESALE_FAMILIES, WHOLESALE_WINDOW_HOURS, wholesaleFamily, wholesaleIndex } from "../wholesale.js";
import { wholesalePage } from "../wholesale-page.js";

export function registerRailReports(app, ctx) {
const { BASE_URL, CATALOG, NETWORK, POW_SLUGS, TOOL_PRICES, WALLET_ADDRESS, WALLET_ENS, cachedStatusSnapshot, htmlCache, operatorView, statusProbeAuthed } = ctx;
// @inline-begin
// Structured reliability / trust report — the "safe to depend on" surface, each
// claim paired with a URL to verify it independently.
// Which settlement rails are CONFIGURED vs actually OFFERED.
//
// A rail nobody can settle is dropped from the offer so the other chains keep
// earning - correct, and the reason a dead Celo facilitator now costs one rail
// instead of every paid route. But the DIFFERENCE between what we configured
// and what we serve lived only in a boot log, and on 2026-08-01 that gap went
// unnoticed for hours while paid revenue was $0.
//
// Public on purpose: the 402 already advertises the offered set, so this adds
// no secret. It adds the part that was invisible. `degraded` non-zero means one
// chain is down, not the service.
function gatewayBatchedRailField() {
  const st = gatewayBatchedRailStatus();
  const live = gatewayOfferPublic();
  if (!st && !live) return {};
  return {
    gatewayBatched: {
      ...(live ? { kind: live.kind, networks: gatewayOfferNetworkNames(), settlement: live.settlement } : { networks: [] }),
      ...(st ? { status: st.status, dropped: st.dropped } : {}),
    },
  };
}
app.get("/api/rails", (req, res) => {
  const rails = railStatus();
  const lightning = lightningListing(BASE_URL);
  const offered = rails.filter((r) => r.offered);
  // The public answer is never stored; the operator's is marked private as
  // well, by operatorView, which is read after so its header is the one sent.
  res.set("Cache-Control", "no-store");
  const operator = operatorView(req, res);
  res.json({
    asOf: new Date().toISOString(),
    // The primary network buyers are pointed at: the configured one while it
    // is offered, else the first offered one (a dropped primary stays listed
    // below as a configured rail that is not offered).
    primary: publicPrimaryNetwork(NETWORK),
    configured: rails.length,
    offered: offered.length,
    degraded: rails.length - offered.length,
    note: "A configured rail that is not offered was dropped deliberately so the other rails keep settling.",
    rails,
    // A rail still offered, but not on every route: the Algorand accept is
    // withdrawn from sub-cent routes while the facilitator's sponsored
    // sub-cent allowance is spent (src/avm-sponsorship.js). Status words and
    // times only. Empty when nothing is restricted.
    restrictions: avmSubcentOfferStatus(),
    // The Circle Gateway batched option while it is switched on: one more
    // accept beside the plain one where it is live (src/gateway-nanopayments.js),
    // and status offered / partial / dropped with each network the boot read
    // left out and its reason word (railStatus's words, plus not-in-offer), so
    // a dropped option reaches the heartbeat's rail check. Absent while off.
    ...gatewayBatchedRailField(),
    // x402 payment channels (batch-settlement) while X402_BATCH_SETTLEMENT_NETWORKS
    // names a network: status offered / partial / dropped, each dropped
    // network with our reason word, and the claim loop's word and times.
    // Absent while off.
    ...(batchSettlementStatus() ? { batchSettlement: batchSettlementStatus() } : {}),
    // A single MPP charge on Tempo while this server offers it: the tokens a
    // tempo charge challenge names, in order. Listed beside the session block
    // because the two lists differ on purpose (a session's deposit takes fewer
    // tokens than a single charge), and each block names its intent.
    ...(tempoDiscoveryInfo() ? { mppCharge: { method: "tempo", intent: "charge", network: `eip155:${TEMPO_CHAIN_ID}`, currencies: tempoCurrencyLabels() } } : {}),
    // MPP sessions (src/mpp-sessions.js) while offered: the method, the
    // currencies and the statement address. Absent while off or withheld.
    ...(mppSessionOfferPublic() ? { mppSessions: { ...mppSessionOfferPublic(), ...(tempoDiscoveryInfo() ? { currenciesNote: "The tokens a session deposit takes; mppCharge.currencies lists the tokens a single tempo charge takes." } : {}) } } : {}),
    // Lightning (src/lightning-pay-copy.js) while any of its wires is on: the
    // wires (mpp, lnbtc, l402), the floor, the route kinds it is never offered
    // on, the paid-before-the-run note and the wiki page. Not a chain, so it
    // stays out of `rails` and the counts. Absent while every wire is off.
    ...(lightning ? { lightning: lightning.api } : {}),
    // Every rail that is switched off (src/rail-summary.js), so a server that
    // offers fewer rails says so instead of leaving a block out: the rail and
    // the words "not offered on this server". The operator's view adds the
    // names of the settings that turn each on; no other caller is told what
    // this server lacks. Configuration only: a rail that is on and degraded
    // is in the fields above.
    notOffered: railsNotOffered(process.env, { operator }),
  });
});
// A session channel's totals as this server holds them (src/mpp-sessions.js):
// deposit, authorized, spent, settled. Free; 404 for a channel it does not
// know and while sessions are off.
app.get("/api/mpp/session/:channelId", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = String(req.params.channelId || "");
  if (!MPP_SESSION_CHANNEL_ID_RE.test(id)) return res.status(400).json({ error: "channelId is a 0x-prefixed 32-byte hex id" });
  try {
    const statement = await mppSessionStatement(id);
    if (!statement) return res.status(404).json({ error: "unknown session" });
    return res.json(statement);
  } catch { return res.status(503).json({ error: "the session store did not answer; retry" }); }
});
// The wholesale surface (src/wholesale.js): a versioned JSON read per tool
// family with each tool's price, credit and measured reliability. One answer
// per family is kept for 60 s, so a caller polling it never re-reads the
// counters more often than that.
const wholesaleCache = new Map(); // key -> { at, body }
// Reliability is read from the per-tool reliability table's own cached
// outcomes (src/tool-reliability.js over analytics-db getToolOutcomes) when
// this build has them, so the two surfaces show the same figures; without
// them every row reads "not enough data" with the reason.
let wholesaleSharedReliability = null;
async function wholesaleOutcomes() {
  wholesaleSharedReliability ||= import("../tool-reliability.js").catch(() => null);
  const shared = await wholesaleSharedReliability;
  const load = analyticsDbModule.getToolOutcomes;
  if (typeof load !== "function") return { ok: false, reason: "not-configured" };
  if (shared && typeof shared.toolReliabilityEnabled === "function" && !shared.toolReliabilityEnabled()) return { ok: false, reason: "off" };
  try {
    if (shared && typeof shared.toolOutcomesCached === "function") return await shared.toolOutcomesCached(load);
    return await load({ windowHours: WHOLESALE_WINDOW_HOURS });
  } catch { return { ok: false, reason: "query-failed" }; }
}
async function wholesaleCtx() {
  return { catalog: CATALOG, powSlugs: POW_SLUGS, baseUrl: BASE_URL, outcomes: await wholesaleOutcomes(), now: Date.now(), tempoPush: !!tempoDiscoveryInfo() };
}
async function wholesaleAnswer(key, build) {
  const kept = wholesaleCache.get(key);
  if (kept && Date.now() - kept.at < 60_000) return kept.body;
  const body = build(await wholesaleCtx());
  wholesaleCache.set(key, { at: Date.now(), body });
  return body;
}
app.get("/api/wholesale/v1", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60").json(await wholesaleAnswer("", (ctx) => wholesaleIndex(ctx)));
});
app.get("/api/wholesale/v1/:family", async (req, res) => {
  const id = String(req.params.family || "");
  if (!WHOLESALE_FAMILIES.some((f) => f.id === id)) {
    return res.status(404).json({ error: `No wholesale family "${id.slice(0, 40)}"`, errorCode: "not_found", families: WHOLESALE_FAMILIES.map((f) => f.id), index: `${BASE_URL}/api/wholesale/v1` });
  }
  res.set("Cache-Control", "public, max-age=60").json(await wholesaleAnswer(id, (ctx) => wholesaleFamily(id, ctx)));
});
app.get("/wholesale", (_req, res) => htmlCache(res, 300, 900).send(wholesalePage(BASE_URL, CATALOG, POW_SLUGS, { tempoPush: !!tempoDiscoveryInfo() })));
app.get("/api/reliability", async (_req, res) =>
  res.json(reliabilityReport({
    baseUrl: BASE_URL, network: NETWORK, wallet: WALLET_ADDRESS,
    meteredSkip: meteredSkip(CATALOG, SKILL_PACKS),
    observedStatus: await (async () => { try { return (await cachedStatusSnapshot()).overall; } catch { return null; } })(),
    stats: getStats({ wallet: WALLET_ADDRESS, walletName: WALLET_ENS, network: NETWORK, toolCount: Object.keys(CATALOG).length, baseUrl: BASE_URL, prices: TOOL_PRICES }),
  }))
);
// Per-tool success rate and latency over a stated window, every catalog route,
// sample sizes as bands (src/tool-reliability.js). ?slug= narrows to one row.
app.get(TOOL_RELIABILITY_PATH, async (req, res) => {
  const off = !toolReliabilityEnabled();
  const slug = typeof req.query.slug === "string" ? req.query.slug.slice(0, 128) : null;
  const tools = [...new Map(Object.entries(CATALOG).map(([route, def]) => [def.slug, { slug: def.slug, route }])).values()];
  if (slug && !tools.some((t) => t.slug === slug)) return res.status(404).json({ error: `No tool with slug ${JSON.stringify(slug)}.`, reason: "unknown-slug", list: `${BASE_URL}${TOOL_RELIABILITY_PATH}` });
  const result = off ? null : await toolOutcomesCached(getToolOutcomes);
  // The operator view adds each row's exact counts and is never cached shared.
  const operator = operatorView(req, res);
  if (!operator) res.set("Cache-Control", "public, max-age=300");
  res.json(toolReliabilityDocument({ baseUrl: BASE_URL, tools, result, off, slug, operator }));
});
// Synthetic self-check — runs a curated set of high-value tools' own examples
// live (see src/selfcheck.js) so a paid tool that breaks in prod is caught even
// with zero organic traffic. Free/unpaywalled, so a public caller is served a
// cached answer and can never cause a run more often than once per 30 minutes
// (the cadence tool-alert.yml polls at); the operator may force a fresher one
// with ?fresh=1, still no more than once per 5 minutes (createSelfCheckRoute).
app.get("/api/selfcheck", createSelfCheckRoute({
  run: () => runSelfCheck(CATALOG),
  // The probe-only STATUS_PROBE_TOKEN may also ask for a fresh run (still at
  // most once per 5 minutes), so tool-alert.yml sees a failure within its own
  // 30-minute poll without carrying the operator token.
  isOperator: (req) => statusProbeAuthed(req),
}));
// Stripe Agentic Commerce Protocol (ACP) — lets AI agents on Stripe's payment
// rails discover and browse our tool catalog. Free, unpaywalled discovery surface.
app.get("/acp/feed", (_req, res) =>
  res.set("Cache-Control", "public, max-age=3600").json(acpFeed({ baseUrl: BASE_URL, catalog: CATALOG, powSlugs: POW_SLUGS }))
);
app.get("/acp/manifest", (_req, res) =>
  res.set("Cache-Control", "public, max-age=3600").json(acpManifest({
    baseUrl: BASE_URL, network: publicPrimaryNetwork(NETWORK), networks: publicNetworks(), capDropped: capDroppedFields(),
    wallet: WALLET_ADDRESS, toolCount: Object.keys(CATALOG).length, powDifficulty: POW_DIFFICULTY,
  }))
);
// @inline-end
}
