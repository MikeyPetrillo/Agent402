// Seller reputation, the paid detail. /api/reputation?seller= is the free
// summary (a verdict and a word per metric, src/seller-reputation.js
// reputationSummaryOf); this tool returns what stands behind those words:
// each metric's score, sample size and method, the paywall latency buckets,
// the outcome of every route the router bought from or our crawl priced, and
// the day-by-day history over the window (delivery there is a word, only on
// a day with enough calls to score, never a per-day purchase count).
//
// Every figure is this server's own measurement (its crawl, its paywall
// probe, the purchases its router made for buyers). It never carries a
// payment count, a buyer count or identity, a settlement total, or a seller's
// own net settlement count. Deterministic and offline: it reads the stored
// reputation record and the index row, never the seller.
//
// All state is injected by src/server.js (the same lookups /api/reputation
// reads), so the summary and the detail can never describe different records.
import { partialFields } from "../partial-answer.js";
import { reputationSummaryOf, toolReputationOf, TOOL_REPUTATION_LEGEND, REPUTATION_LEGEND, LATENCY_BUCKETS_MS, WINDOW_DAYS, DELIVERY_LABEL } from "../seller-reputation.js";

export const SELLER_REPUTATION_SLUG = "seller-reputation";
export const SELLER_REPUTATION_ROUTE = "GET /api/seller-reputation";
// The most route rows one answer carries (the record's own cap on /api/reputation).
export const DETAIL_ROUTES_CAP = 200;
export const EVIDENCE_SOURCE = "this server's own crawl and paywall probe, and the purchases its router made for buyers";

const bad = (msg, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

const METHOD_DOC_PLACEHOLDER = "(the method document's address)";

/** The documented answer, built from the kit's own shapes. */
function exampleOutput() {
  const scored = (score, sampleSize, minSampleSize, extra = {}) => ({ status: "scored", score, sampleSize, minSampleSize, windowDays: WINDOW_DAYS, lastMeasuredAt: "2026-12-01T00:00:00.000Z", ...extra, method: "(the metric's method)" });
  const reputation = {
    recordState: "ready",
    overall: { status: "scored", score: 0.97, components: ["paywallUptime", "delivery", "manifestUptime", "priceMatchesListing", "responsiveness"], weights: { paywallUptime: 0.3, delivery: 0.25, manifestUptime: 0.2, priceMatchesListing: 0.15, responsiveness: 0.1 }, method: "(the overall method)" },
    metrics: {
      manifestUptime: scored(1, 30, 10),
      paywallUptime: scored(1, 12, 5),
      responsiveness: scored(0.917, 12, 5, { medianMs: 310, thresholdMs: 2000 }),
      priceMatchesListing: scored(1, 3, 3),
      delivery: { ...scored(0.9, 10, 5), label: DELIVERY_LABEL },
    },
    measurementIssue: null,
    lastRecheckedAt: null,
    recheck: { path: "/api/reputation/recheck", requestedAt: null, status: "none" },
    age: { firstObservedAt: "2026-10-01T00:00:00.000Z", observedDays: 61, recordsSince: "2026-09-20T00:00:00.000Z", note: "(the age note)" },
    computedAt: "2026-12-01T00:00:00.000Z",
    windowDays: WINDOW_DAYS,
    legend: REPUTATION_LEGEND,
    // A placeholder like the notes above: the tool page prints this example, and a
    // page prints no repository path as text (scripts/test-static-pages.js).
    methodDoc: METHOD_DOC_PLACEHOLDER,
  };
  const summary = reputationSummaryOf(reputation);
  if (summary && typeof summary === "object" && "methodDoc" in summary) summary.methodDoc = METHOD_DOC_PLACEHOLDER;
  return {
    seller: "https://seller.example",
    listed: true,
    summary,
    reputation,
    latency: { samples: 12, medianMs: 310, p90Ms: 2400, buckets: [...LATENCY_BUCKETS_MS.map((upToMs, i) => ({ upToMs, samples: [2, 6, 2, 1, 1][i] })), { overMs: LATENCY_BUCKETS_MS[LATENCY_BUCKETS_MS.length - 1], samples: 0 }], method: "(the responsiveness method)" },
    history: { windowDays: WINDOW_DAYS, days: [{ day: "2026-11-30", manifest: { ok: 1, n: 1 }, paywall: { ok: 1, n: 1 }, delivery: { status: "scored", level: "high" } }, { day: "2026-12-01", manifest: { ok: 1, n: 1 }, paywall: { ok: 1, n: 1 } }] },
    routes: {
      toolCount: 1, cap: DETAIL_ROUTES_CAP, ...partialFields(1, 1),
      rows: [{ method: "GET", route: "/api/x", reputation: { price: { status: "matches", listedPrice: 0.01, livePrice: 0.01, measuredAt: "2026-12-01T00:00:00.000Z" }, delivery: { label: DELIVERY_LABEL, status: "scored", score: 0.9, sampleSize: 10, lastMeasuredAt: "2026-12-01T00:00:00.000Z" } } }],
      legend: TOOL_REPUTATION_LEGEND,
    },
    evidenceSource: EVIDENCE_SOURCE,
    generatedAt: "2026-12-01T00:00:00.000Z",
  };
}

/**
 * @param {object} deps
 * @param {(raw:string)=>string|null} deps.resolveKey   the seller key /api/reputation resolves
 * @param {(key:string)=>object|null} deps.getEntry      the index entry for a key
 * @param {(key:string, opts:object)=>object} deps.getDetail  sellerReputationDetail
 * @param {(key:string)=>object|null} deps.getRoutes     the router's delivery routes for a key
 * @param {(key:string, route:string)=>string|null} deps.routeUrl  sellerRouteUrl
 * @param {(raw:string)=>boolean} deps.isSelf            a query naming this host
 * @param {()=>object} deps.readiness                    the index's readiness
 */
export function buildSellerReputationTool({ resolveKey, getEntry, getDetail, getRoutes, routeUrl, isSelf, readiness, now = () => Date.now() } = {}) {
  for (const [k, f] of Object.entries({ resolveKey, getEntry, getDetail, getRoutes, routeUrl, isSelf, readiness })) {
    if (typeof f !== "function") throw new Error(`seller-reputation needs ${k}`);
  }
  const example = exampleOutput();
  const emptyParts = () => ({ summary: null, reputation: null, latency: null, history: { windowDays: WINDOW_DAYS, days: [] }, routes: { toolCount: 0, cap: DETAIL_ROUTES_CAP, ...partialFields(0, 0), rows: [], legend: TOOL_REPUTATION_LEGEND } });
  return {
    route: SELLER_REPUTATION_ROUTE,
    name: "x402 seller reputation detail",
    slug: SELLER_REPUTATION_SLUG,
    category: "x402",
    price: "$0.03",
    description:
      "The measurements behind one x402 seller's reputation summary, as this server took them over a rolling 30-day window: each metric's score, sample size and method (documents up, 402 up, responsiveness, price matches listing, and delivery measured from purchases Agent402's router made for buyers), the paywall latency in buckets with the median and 90th percentile, every route's price comparison and router delivery outcome, and the day-by-day history (crawl and 402 outcomes, and a delivery word on each day with enough calls to score). The free summary at /api/reputation?seller= gives the verdict and one word per metric. No field counts payments, buyers or settlements. Deterministic and offline: read from the stored record, never a live fetch of the seller.",
    tags: ["x402", "seller", "reputation", "uptime", "latency", "delivery", "history", "due-diligence", "counterparty", "verify",
      "seller reputation detail", "check a seller before paying", "seller uptime history", "seller latency"],
    discovery: {
      inputSchema: {
        type: "object",
        properties: { seller: { type: "string", maxLength: 512, description: "The seller's host or origin, as on /api/reputation?seller= (e.g. seller.example)" } },
        required: ["seller"],
      },
      input: { seller: "agent402.tools" },
      example: { seller: "agent402.tools" },
      output: { example },
    },
    handler(input) {
      const raw = String(input?.seller ?? input?.origin ?? input?.host ?? "").trim();
      if (!raw) throw bad("`seller` is required: a seller host or origin, e.g. seller.example");
      if (raw.length > 512) throw bad("`seller` is at most 512 characters");
      const t = now();
      const generatedAt = new Date(t).toISOString();
      if (isSelf(raw)) {
        return {
          seller: raw.slice(0, 253), listed: false, self: true,
          note: "this server does not score its own host; its own measurements are on /api/reliability and /status",
          ...emptyParts(), evidenceSource: EVIDENCE_SOURCE, generatedAt,
        };
      }
      const key = resolveKey(raw);
      if (!key) {
        const r = readiness() || {};
        if (r.ready === false) {
          const e = bad(`the seller index is still loading on this server (${r.state || "loading"}), so this is not an answer about ${raw.slice(0, 253)}. Retry in ${Number(r.retryAfterSeconds) || 30}s.`, 503);
          e.retryAfter = Number(r.retryAfterSeconds) || 30;
          e.warming = true;
          throw e;
        }
        return {
          seller: raw.slice(0, 253), listed: false,
          reason: "not in this server's index, so it holds no measurements of this seller; list it with POST /api/index/register",
          ...emptyParts(), evidenceSource: EVIDENCE_SOURCE, generatedAt,
        };
      }
      const d = getDetail(key, { now: t }) || {};
      const entry = getEntry(key);
      const tools = Array.isArray(entry?.tools) ? entry.tools : [];
      const deliveryRoutes = getRoutes(key);
      const rows = tools.slice(0, DETAIL_ROUTES_CAP).map((row) => ({
        method: typeof row?.method === "string" ? row.method : null,
        route: typeof row?.route === "string" ? row.route : null,
        reputation: toolReputationOf(row, { routes: deliveryRoutes, url: routeUrl(key, row?.route), now: t }),
      }));
      return {
        seller: key,
        listed: true,
        summary: reputationSummaryOf(d.reputation),
        reputation: d.reputation || null,
        latency: d.latency || null,
        history: { windowDays: WINDOW_DAYS, days: Array.isArray(d.history) ? d.history : [] },
        routes: { toolCount: tools.length, cap: DETAIL_ROUTES_CAP, ...partialFields(tools.length, rows.length), rows, legend: TOOL_REPUTATION_LEGEND },
        evidenceSource: EVIDENCE_SOURCE,
        generatedAt,
      };
    },
  };
}
