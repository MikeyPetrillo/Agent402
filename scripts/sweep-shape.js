// Shared by the two catalog sweeps (test-all.js, test-non-metered-examples.js):
// "does a 200 carry every key its documented example promises?" Lives here so
// the strict sweep can take over the routes it covers from the lenient one
// without either losing the shape check - one endpoint, one hit, both checks.
// The skiplist lives in src/openapi-schema.js and is re-exported here: the
// same set decides which routes may declare `required` in /openapi.json, so a
// route excused from the shape check can never promise a shape in the spec.
export { SHAPE_HAPPY_PATH_ONLY } from "../src/openapi-schema.js";
import { SHAPE_HAPPY_PATH_ONLY as SKIP } from "../src/openapi-schema.js";
// The grading itself is shared with production's answer classifier
// (src/answer-shape.js); this file keeps the sweeps' path-keyed excuses.
import { missingExampleKeys, emptyExampleArrays } from "../src/answer-shape.js";

/** Documented top-level keys of the 200 example that the body lacks ([] when
 *  there is nothing to compare: no example, non-object body, opted-out path). */
export function missingDocumentedKeys(path, op, body) {
  if (SKIP.has(path)) return [];
  return missingExampleKeys(op?.responses?.["200"]?.content?.["application/json"]?.example, body);
}

// A documented example that returns NOTHING teaches an agent the tool is broken.
//
// Found 2026-08-29 while auditing why explorers leave: /api/keywords published
// `{text: "Long article text…"}` and answered `{keywords: [], phrases: []}`;
// polymarket-price-history published a FABRICATED token id (a repeating digit
// pattern) and answered `count: 0`; kalshi-event published `PRES-24`, whose
// markets Kalshi removed once the 2024 election settled. All three passed the
// documented-keys check above, because the keys are present - they are just
// empty. A buyer copying our own example gets an answer that looks like an
// outage.
//
// So: where the documented 200 example shows a NON-EMPTY array, the tool's own
// documented input must produce a non-empty array there too.
export const EMPTY_ARRAY_OK = new Map([
  // Index/board-backed tools: empty on a cold boot (the crawler is off in CI),
  // populated in production. Same reason x402-market-pulse is skiplisted above.
  ["/api/x402-trending", "sellers"],
  ["/api/x402-market-pulse", "topProviders,topToolCategories"],
  // whatToBuild too: no need is on record on a fresh boot. radar lists only wordings read and approved for showing.
  ["/api/demand-radar", "topics,whatToBuild,radar"],
  ["/api/bestsellers", "bestsellers"],        // reads OUR sales ledger: empty on a fresh CI boot, populated in production
  ["/api/feedback/summary", "tools"],         // reads OUR feedback table: a fresh CI boot has no verdicts, production does
  // Legitimately empty for the example's own subject, not a defect:
  ["/api/weather-alerts", "alerts"],          // a state with no active NWS alert at that minute (CA read 0 on 2026-09-17 13:48Z); count 0 is the honest answer
  ["/api/nft-metadata", "attributes"],        // a token whose collection publishes no traits
  ["/api/coin-profile", "platforms"],         // a native coin has no contract addresses
  // A screen's flags name a market condition past a fixed threshold, so a calm
  // market at that minute honestly has none: ETH funding read 0.0416% spread
  // (flag at 0.05%) with 81% of venues positive (flag at 25-75%) on 2026-11-19
  // 04:30Z, an hour after the same input raised wide-dispersion. The same rule
  // holds for the DEX board's concentration flag.
  ["/api/funding-screener", "flags"],
  ["/api/dex-volume-board", "flags"],
  // The example origin is agent402.tools. In production that is the local host,
  // which always names a blocker; a CI boot runs on 127.0.0.1, so the origin is
  // an outside seller there, and once the crawled index rates it proven the
  // router has nothing to block it with.
  ["/api/x402/seller-trust", "provenBlockers"],
  // RugCheck stopped populating `topHolders` for EVERY mint (measured
  // 2026-09-19: 5 of 5 majors answered 200 with an empty array while
  // totalHolders stayed populated). The tool now falls back to OUR Solana RPC,
  // which restores the table in production - but SOLANA_RPC_URL is a
  // production credential CI does not hold, so the example is legitimately
  // empty HERE and populated there. Verified live the same day against the
  // configured RPC: 20 rows, top1 24.776% on the published JUP example.
  ["/api/sol-token-holders", "holders"],
  ["/api/memory/grants", "grants"],           // a fresh store holds no grants
  // EVERY OTHER wallet-keyed READ, for the same reason plus a sharper one.
  // Listed as a family on purpose: this was first fixed for /api/memory and
  // /api/memory/log alone, and /api/memory/recall surfaced two hours later on
  // the next unlucky interleaving - the same defect, found twice, because the
  // first fix covered the two that happened to fail that run instead of the
  // class. If a new wallet-keyed read is added, it belongs here too.
  // they take no required parameter (the namespace IS the payer), so they are
  // non-empty only once a write to that same derived owner has landed - and the
  // sweep drives 8 requests CONCURRENTLY, so the read can and does beat
  // /api/memory/remember. That made the run fail at random from the day this
  // check shipped (2026-08-29), on main as much as on a branch. The tools are
  // correct: an empty store has nothing to list, and the example shows what the
  // answer looks like once it does.
  ["/api/memory", "keys"],                    // a fresh store holds no keys (and the sweep is concurrent)
  ["/api/memory/log", "entries"],             // same: nothing has been written yet in this namespace
  ["/api/memory/recall", "results"],          // same: a search over a namespace nothing has written to
]);

const scoredHeadersClean = (sec) => Array.isArray(sec?.findings) && ["HSTS", "CSP", "XCTO", "RP", "PP"].every((h) => sec.findings.some((f) => f?.header === h && f.present === true));
const speedClean = (r) => !!r && !(r.webVitals?.lcpMs > 2500) && !(r.webVitals?.cls > 0.1) && !(r.webVitals?.totalBlockingTimeMs > 200)
  && (r.opportunities || []).every((o) => ["lcp-element", "transfer-by-type"].includes(o?.id));
const cleanCheck = (c) => c?.result === "pass" || c?.result === "not-checked";
/** An empty list the answer itself bears out: path -> { key, borne(body) }. An
 *  excuse only while `borne` finds, in the same answer, that there was nothing
 *  to list; an empty list beside something to list still fails.
 *  - launch-pack: its example is our own site. The list is empty when the site
 *    has nothing to fix: the launch check ran and none of its checks failed or
 *    warned, every step that answered found nothing, and a step that did not
 *    answer is named in notChecked (2026-12-31: a run with no browser, so no
 *    page-speed step, over a clean site). */
export const EMPTY_ARRAY_BORNE_OUT = new Map([
  ["/api/skill/launch-pack", { key: "fixes", borne: (b) => {
    const steps = Array.isArray(b?.steps) ? b.steps : [], of = (slug) => steps.find((s) => s?.slug === slug);
    const checks = of("launch-check")?.result?.checks, headers = of("http-headers"), speed = of("page-speed"), meta = of("meta")?.result;
    const failed = steps.filter((s) => s?.ok !== true).map((s) => s?.slug);
    return Array.isArray(checks) && checks.length > 0 && checks.every(cleanCheck)
      && ["high", "medium", "low"].every((k) => b.fixCount?.[k] === 0) && b.fixesPartial?.matched === 0 && b.fixesPartial?.complete === true
      && failed.every((slug) => (b.notChecked || []).some((n) => n?.check === slug))
      && (failed.includes("http-headers") || scoredHeadersClean(headers?.result?.security))
      && (failed.includes("meta") || !!(meta?.title && meta?.description && meta?.canonical))
      && (failed.includes("page-speed") || speedClean(speed?.result));
  } }],
]);

/** Keys whose documented example promises entries but whose live answer is an
 *  empty array. [] when there is nothing to compare or the path is excused.
 *  `excuses` defaults to the CI list above; a run against production passes a
 *  narrower one (scripts/catalog-buy.js), because the cold-boot excuses do not
 *  hold where the index and the ledger are warm. */
export function emptyPromisedArrays(path, op, body, excuses = EMPTY_ARRAY_OK) {
  const excused = new Set((excuses.get(path) || "").split(",").filter(Boolean));
  const own = EMPTY_ARRAY_BORNE_OUT.get(path);
  if (own?.borne(body)) excused.add(own.key);
  return emptyExampleArrays(op?.responses?.["200"]?.content?.["application/json"]?.example, body, excused);
}
