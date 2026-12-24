#!/usr/bin/env node
// The Bazaar presence check (scripts/bazaar-presence.js and
// .github/workflows/bazaar-presence.yml): which missing routes it buys, which
// it never buys, the caps that refuse a buy, an unreadable listing that never
// buys and pages only after several checks in a row, the one issue that opens
// on a repeat miss and closes when the route is back, no figure in any log or
// issue line, and the workflow's wiring. Offline: an injected fetch, and one
// run of the CLI against a loopback stub on port 0. Nothing here pays.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import {
  decide, run, issueBody, logLines, catalogRows, missingFromEveryPass, presenceExemption, issueListedKeys, ISSUE_TITLE,
  DEFAULT_MAX_ROUTES, DEFAULT_MAX_SPEND_USD, UNREADABLE_PAGE_AFTER, PAGE_TIMEOUT_MS, DEFAULT_READ_DEADLINE_MS,
  feedPendingRoutes, indexedRecently, VALIDATE_MAX_PER_RUN, FEED_LAG_GRACE_MS,
  DEFAULT_ABOVE_MAX_ROUTES, DEFAULT_ABOVE_MAX_SPEND_USD, mcpCatalogRows, mcpCapUsd, mcpBuyableSlugs,
} from "./bazaar-presence.js";
import { validateOne } from "./bazaar-validate.js";
import { aboveCeilingRoutes, PRESENCE_ABOVE_CEILING_MAX_SPEND_USD, PRESENCE_MAX_SPEND_USD, CLEANUP_BUYS, cleanupBuyOf, DECIDE_EXECUTE_CLEANUP_SLUGS, exemptKind } from "./lib/keepalive-plan.js";
import { LASTING_EFFECT_SLUG_LIST } from "../src/lasting-effect-slugs.js";
import { fallbackDue, FALLBACK_CRON } from "./lib/presence-fallback.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
// A $ followed by a figure: what no log line or issue body may carry.
const DOLLAR_FIGURE = /\$\s?\d/;

const HOST = "agent402.tools";
const TARGET = `https://${HOST}`;
const row = (slug, price, extra = {}) => ({ slug, path: `/api/${slug}`, method: "POST", price, ...extra });
const PRICING = {
  endpoints: [
    row("cheap-a", "$0.010"),
    row("cheap-b", "$0.05"),
    row("at-ceiling", "$0.10"),
    row("report", "$0.85"),
    row("quoted-one", "$0.002", { quoted: true }),
    row("model-one", "$0.003", { pricedByModel: true }),
    row("memory-write", "$0.001"),
    // A tier with no cleanup rule, priced above the ceiling.
    row("route-execute-dear", "$0.55"),
    row("unpriced", "free"),
  ],
};
const ALL_PATHS = PRICING.endpoints.map((r) => r.path);
const keysOf = (paths) => ({ keys: new Set(paths) });
const without = (...slugs) => ALL_PATHS.filter((p) => !slugs.some((s) => p === `/api/${s}`));
const reading = (passPaths, pricing = PRICING) => ({ pricing, passes: passPaths.map(keysOf) });
const slugsOf = (list) => list.map((r) => r.slug).sort();
// A check a day and an hour after the first one: a repeat miss this old pages.
const LATER = Date.now() + 25 * 3_600_000;
const dayOld = (keys) => Object.fromEntries(keys.map((k) => [k, new Date(Date.now() - 25 * 3_600_000).toISOString()]));

// --- missing from both passes is bought; missing from one is not ----------
{
  const d = decide({ reading: reading([without("cheap-a"), without("cheap-a")]), prev: null });
  ok(d.readable && slugsOf(d.buy).join() === "cheap-a", "a route absent from both passes is bought");
  ok(d.action === "none", "the first miss buys and does not page");
  ok(d.state.missing["POST /api/cheap-a"] === "bought", "the state remembers the route as bought");

  const one = decide({ reading: reading([without("cheap-a"), ALL_PATHS]), prev: null });
  ok(one.buy.length === 0 && one.newlyMissing.length === 0, "a route absent from one pass only is listed: not bought, not missing");
  const last = decide({ reading: reading([ALL_PATHS, without("cheap-a")]), prev: null });
  ok(last.buy.length === 0 && last.newlyMissing.length === 0, "a route absent from the last pass only is listed too");
  const one3 = decide({ reading: reading([without("cheap-b"), without("cheap-b"), ALL_PATHS]), prev: null });
  ok(one3.buy.length === 0, "a route present in a third pass is listed");
  ok(missingFromEveryPass(catalogRows(PRICING), []).length === ALL_PATHS.length, "control: with no pass, every route reads missing (so an empty reading must be refused upstream)");
}

// --- exemptions --------------------------------------------------------------
{
  const exemptSlugs = ["report", "quoted-one", "model-one", "memory-write", "route-execute-dear", "unpriced"];
  const d = decide({ reading: reading([without(...exemptSlugs), without(...exemptSlugs)]), prev: null });
  ok(d.buy.length === 0, "no exempt route is bought");
  const why = Object.fromEntries(d.exempt.map((e) => [e.slug, e.why]));
  ok(why["quoted-one"] === "quoted", "a quoted route is exempt");
  ok(why["model-one"] === "model-priced", "a model-priced route is exempt");
  ok(why["memory-write"] === "lasting-effect", "a route whose effect outlives the answer is exempt");
  ok(why["route-execute-dear"] === "route-execute", "a route-execute tier with no cleanup rule is exempt");
  ok(why["unpriced"] === "unpriced", "an unpriced route is exempt");
  ok(!why.report && slugsOf(d.aboveBuy).join() === "report", "a route above the ceiling is not exempt: it is planned for the buy above the ceiling");
  ok(d.state.missing["POST /api/quoted-one"] === "quoted", "an exempt route is still remembered, so a repeat miss pages");
  const tail = new Set(aboveCeilingRoutes(PRICING).map((r) => r.slug));
  ok(tail.has("report") && !tail.has("route-execute-dear"), "control: the tail pass covers the report and not the route-execute tier");
  ok(!aboveCeilingRoutes(PRICING, { withCleanup: true }).some((r) => r.slug === "route-execute-dear" || r.slug === "memory-write"), "control: the presence split keeps no exempt route that has no cleanup rule");
  const ttsRow = catalogRows({ endpoints: [{ slug: "tts", path: "/api/tts", method: "POST", price: "$0.005", quoted: true, fromInput: { text: "Hi" }, fromInputQuoteUsd: 0.006, quoteRange: { minUsd: 0.005, maxUsd: 0.12 } }] })[0];
  ok(ttsRow.micros === 6000 && presenceExemption(ttsRow) === null, "a quoted route with a published fromInput quote is sized at that quote, so the buy step's max price admits it");
  const entry = catalogRows(PRICING).find((c) => c.slug === "report");
  ok(presenceExemption(entry) === null, "presenceExemption never exempts a route for its price alone");
  const atCeiling = decide({ reading: reading([without("at-ceiling"), without("at-ceiling")]), prev: null });
  ok(slugsOf(atCeiling.buy).join() === "at-ceiling", "a route at the ceiling is bought here");
}

// --- a quoted route with a fromInput is bought; the issue says what happens ----
{
  const withFloor = { endpoints: [...PRICING.endpoints, row("quoted-floor", "$0.018", { quoted: true, fromInput: { sites: [{ lat: 1, lon: 2 }] } })] };
  const paths = withFloor.endpoints.map((r) => r.path).filter((p) => p !== "/api/quoted-floor" && p !== "/api/quoted-one");
  const d = decide({ reading: reading([paths, paths], withFloor), prev: null });
  ok(slugsOf(d.buy).join() === "quoted-floor", "a missing quoted route with a fromInput is bought (with that body, inside its list price)");
  ok(Object.fromEntries(d.exempt.map((e) => [e.slug, e.why]))["quoted-one"] === "quoted", "a missing quoted route with no fromInput is still not bought");
  const again = decide({ reading: reading([paths, paths], withFloor), prev: d.state, now: LATER });
  const body = issueBody(again);
  ok(/- `POST \/api\/quoted-one`: not bought here: quoted route with no fromInput, which no keep-alive pass buys/.test(body), "the issue says no pass buys a quoted route with no fromInput");
  ok(/A quoted route is bought by these passes with its fromInput/.test(body) && /never pays over the list price/.test(body) && !/needs a hand pass[^.]*quoted/.test(body), "the issue names what happens to a quoted route, and never sends it to a pass that refuses it");
  ok(!DOLLAR_FIGURE.test(body), "the issue still carries no figure");
}

// --- the caps ------------------------------------------------------------------
{
  const many = { endpoints: Array.from({ length: 12 }, (_, i) => row(`r${i}`, "$0.001")).concat([row("keep", "$0.001")]) };
  const keep = ["/api/keep"];
  const at = (n) => keep.concat(many.endpoints.slice(n, 12).map((r) => r.path));
  const ten = decide({ reading: reading([at(10), at(10)], many), prev: null });
  ok(ten.buy.length === 10 && !ten.refused, "ten missing routes are bought");
  const eleven = decide({ reading: reading([at(11), at(11)], many), prev: null });
  ok(eleven.buy.length === 0 && /route-count/.test(eleven.refused || ""), "eleven missing routes refuse the whole buy");
  ok(Object.values(eleven.state.missing).every((v) => v === "refused"), "a refused buy is remembered as refused");
  const dear = { endpoints: [row("d1", "$0.09"), row("d2", "$0.09"), row("keep", "$0.001")] };
  const overCap = decide({ reading: reading([["/api/keep"], ["/api/keep"]], dear), prev: null, maxSpendUsd: "0.1" });
  ok(overCap.buy.length === 0 && /over the cap/.test(overCap.refused || ""), "list prices over the per-run cap refuse the whole buy");
  const noCap = decide({ reading: reading([["/api/keep"], ["/api/keep"]], dear), prev: null, maxSpendUsd: "" });
  ok(noCap.buy.length === 0 && noCap.refused, "a cap that is not a positive number refuses the buy");
  const zeroRoutes = decide({ reading: reading([without("cheap-a"), without("cheap-a")]), prev: null, maxRoutes: 0 });
  ok(zeroRoutes.buy.length === 0 && zeroRoutes.refused, "a route cap that is not a positive integer refuses the buy");
  ok(DEFAULT_MAX_ROUTES === 10 && DEFAULT_MAX_SPEND_USD === 2, "defaults: ten routes and the per-run cap");
}

// --- once per absence; the one issue -------------------------------------------
{
  const r = reading([without("cheap-a"), without("cheap-a")]);
  const first = decide({ reading: r, prev: null });
  const second = decide({ reading: r, prev: first.state, now: LATER });
  ok(second.buy.length === 0, "a route still missing on the next check is not bought again");
  ok(second.action === "open" && second.cause === "missing", "a route still missing a day later opens the issue");
  ok(second.state.missing["POST /api/cheap-a"] === "bought", "the note of the first miss is kept");
  const third = decide({ reading: r, prev: second.state, openIssue: true, now: LATER + 4 * 3_600_000 });
  ok(third.action === "update" && third.buy.length === 0, "a third miss keeps the one issue and buys nothing");
  const back = decide({ reading: reading([ALL_PATHS, ALL_PATHS]), prev: third.state, openIssue: true });
  ok(back.action === "close" && Object.keys(back.state.missing).length === 0, "the route back in the listing closes the issue and clears the state");
  const quiet = decide({ reading: reading([ALL_PATHS, ALL_PATHS]), prev: null });
  ok(quiet.action === "none", "nothing missing and no issue: nothing to do");
  // A different route missing for the first time does not page.
  const other = decide({ reading: reading([without("cheap-b"), without("cheap-b")]), prev: first.state });
  ok(other.action === "none" && slugsOf(other.buy).join() === "cheap-b", "a route newly missing (another one back) buys and does not page");
  const body = issueBody(second, "https://github.com/o/r/actions/runs/123");
  ok(body.includes("`POST /api/cheap-a`") && body.includes("observed to leave"), "the issue names the route path and says it was observed to leave");
  ok(!/\b\d+\s+routes?\b/.test(body) && !DOLLAR_FIGURE.test(body), "the issue carries no count and no figure");
  ok(!/30 days|cull|removes? (?:a |any )?resource/i.test(body), "the issue states no rule of the listing's");
  ok(ISSUE_TITLE === "Scheduled check needs review: listing-presence", "the title is fixed");
}

// --- paging on absence age (#2091): a day absent, not two checks in a row ----------
{
  const { PAGE_AFTER_ABSENT_MS } = await import("./bazaar-presence.js");
  ok(PAGE_AFTER_ABSENT_MS === 24 * 3_600_000, "a repeat miss pages once it has been absent 24 hours");
  const T0 = Date.parse("2026-12-10T00:00:00Z");
  const H = 3_600_000;
  const r = reading([without("cheap-a"), without("cheap-a")]);
  const first = decide({ reading: r, prev: null, now: T0 });
  ok(slugsOf(first.buy).join() === "cheap-a" && first.action === "none" && first.state.absentSince["POST /api/cheap-a"] === new Date(T0).toISOString(), "the first check buys the route at once and records when it was first absent");
  const two = decide({ reading: r, prev: first.state, now: T0 + 2 * H });
  ok(two.repeat.length === 1 && two.buy.length === 0 && two.action === "none" && two.paging.length === 0, `a repeat miss 2 h after the first absence does not page (${two.action})`);
  const twoOpen = decide({ reading: r, prev: first.state, now: T0 + 2 * H, openIssue: true });
  ok(twoOpen.action === "none", `an open issue with a 2 h repeat miss stays open, unedited (${twoOpen.action})`);
  const day = decide({ reading: r, prev: two.state, now: T0 + 25 * H });
  ok(day.action === "open" && day.cause === "missing" && day.paging.map((m) => m.slug).join() === "cheap-a" && day.buy.length === 0, `25 h absent and missing on the check before: the issue opens, nothing bought again (${day.action})`);
  ok(decide({ reading: r, prev: two.state, now: T0 + 25 * H, openIssue: true }).action === "update", "an open issue is updated by a day-old repeat miss");
  const back = decide({ reading: reading([ALL_PATHS, ALL_PATHS]), prev: two.state, now: T0 + 3 * H, openIssue: true });
  ok(back.action === "close" && !Object.keys(back.state.absentSince).length, "nothing missing closes the open issue and forgets the absence");
  // The age is the absence's, not the checks': an unreadable stretch keeps it.
  const blind = decide({ reading: null, prev: two.state, now: T0 + 10 * H });
  ok(blind.state.absentSince["POST /api/cheap-a"] === new Date(T0).toISOString(), "an unreadable check keeps the first-absent time");
  ok(decide({ reading: r, prev: blind.state, now: T0 + 26 * H }).action === "open", "a day-old absence across an unreadable check pages");
  // A new absence starts a new clock.
  const again = decide({ reading: r, prev: back.state, now: T0 + 30 * H });
  ok(again.state.absentSince["POST /api/cheap-a"] === new Date(T0 + 30 * H).toISOString() && slugsOf(again.buy).join() === "cheap-a", "a route back and then missing again is bought once more and its clock starts over");
  ok(decide({ reading: r, prev: again.state, now: T0 + 32 * H }).action === "none", "and its repeat miss 2 h later does not page");
}

// --- a buy step that fails: one retry, then no more ---------------------------------
{
  const { markBuyFailed, runMarkBuyFailed } = await import("./bazaar-presence.js");
  const T0 = Date.parse("2026-12-10T00:00:00Z");
  const H = 3_600_000;
  const dear = { endpoints: [row("cheap-a", "$0.010"), row("cheap-b", "$0.05"), row("r1", "$0.85"), row("keep", "$0.001")] };
  const paths = dear.endpoints.map((x) => x.path);
  const minus = (...x) => paths.filter((p) => !x.some((y) => p === `/api/${y}`));
  const rd = (...x) => reading([minus(...x), minus(...x)], dear);
  const first = decide({ reading: rd("cheap-a", "r1"), prev: null, now: T0 });
  ok(JSON.stringify(first.state.lastBuy) === JSON.stringify({ low: ["POST /api/cheap-a"], above: ["POST /api/r1"] }), "the state names the routes each buy step was handed");
  const copy = (st) => JSON.parse(JSON.stringify(st));
  const lowFailed = markBuyFailed(copy(first.state), ["low"]).state;
  ok(lowFailed.missing["POST /api/cheap-a"] === "buy-failed" && lowFailed.missing["POST /api/r1"] === "bought", "a failed route buy marks its own routes only, never the buy above the ceiling's");
  const retry = decide({ reading: rd("cheap-a", "r1"), prev: lowFailed, now: T0 + 4 * H });
  ok(slugsOf(retry.buy).join() === "cheap-a" && retry.aboveBuy.length === 0 && retry.state.missing["POST /api/cheap-a"] === "bought-retry", "the next check buys the failed route once more; the bought one is not bought again");
  ok(retry.action === "none", "a retry does not page on its own");
  const retryLog = logLines(retry);
  ok(retryLog.some((l) => l === "  still missing POST /api/cheap-a (absent 4 h; pages once absent 24 h; its failed buy is sent once more)"), "the log says the failed buy is sent once more");
  const after = decide({ reading: rd("cheap-a", "r1"), prev: retry.state, now: T0 + 8 * H });
  ok(after.buy.length === 0 && after.state.missing["POST /api/cheap-a"] === "bought-retry", "a retry that went through is not sent again");
  const retryFailed = markBuyFailed(copy(retry.state), ["low"]).state;
  ok(retryFailed.missing["POST /api/cheap-a"] === "retry-failed", "a retry that fails is marked retry-failed");
  const noMore = decide({ reading: rd("cheap-a", "r1"), prev: retryFailed, now: T0 + 8 * H });
  ok(noMore.buy.length === 0 && noMore.state.missing["POST /api/cheap-a"] === "retry-failed", "a failed retry is not bought again this absence");
  const paged = decide({ reading: rd("cheap-a", "r1"), prev: noMore.state, now: T0 + 25 * H });
  ok(paged.action === "open" && issueBody(paged).includes("`POST /api/cheap-a`: a buy and its one retry failed; not bought again"), "a day absent, it pages and the issue says both buys failed");
  const aboveFailed = markBuyFailed(copy(first.state), ["above"]).state;
  const aboveRetry = decide({ reading: rd("cheap-a", "r1"), prev: aboveFailed, now: T0 + 4 * H });
  ok(slugsOf(aboveRetry.aboveBuy).join() === "r1" && aboveRetry.buy.length === 0, "a failed buy above the ceiling is retried by the buy above the ceiling");
  const heldRetry = decide({ reading: rd("cheap-a", "r1"), prev: lowFailed, now: T0 + 4 * H, hold: true });
  ok(heldRetry.buy.length === 0 && heldRetry.state.missing["POST /api/cheap-a"] === "buy-failed", "a held check keeps the retry for the next check");
  // Controls: a route bought and back in the listing, and a state with no lastBuy, are left alone.
  ok(markBuyFailed(copy({ missing: { "POST /api/cheap-a": "bought" } }), ["low"]).marked.length === 0, "a state that names no handed route marks nothing");
  ok(markBuyFailed(copy(first.state), []).marked.length === 0, "no failed step marks nothing");
  // The CLI mode the workflow runs after the buys.
  const sdir = mkdtempSync(join(tmpdir(), "presence-mark-"));
  const sf = join(sdir, "state.json");
  writeFileSync(sf, JSON.stringify({ v: 1, ...first.state }));
  const lines = [];
  ok(runMarkBuyFailed({ env: { STATE_FILE: sf, BUY_FAILED: "low,bogus" }, log: (m) => lines.push(m) }) === 0, "the mark mode exits 0");
  const marked = JSON.parse(readFileSync(sf, "utf8"));
  ok(marked.missing["POST /api/cheap-a"] === "buy-failed" && marked.missing["POST /api/r1"] === "bought" && marked.v === 1, "the mark mode rewrites the saved state for the failed step only");
  ok(lines.some((l) => l === "  POST /api/cheap-a: buy-failed") && !lines.some((l) => DOLLAR_FIGURE.test(l)), "it logs the marked route paths, with no figure");
}

// --- an unreadable listing ---------------------------------------------------------
{
  const prev = decide({ reading: reading([without("cheap-a"), without("cheap-a")]), prev: null }).state;
  let s = prev, d;
  const actions = [];
  for (let i = 0; i < UNREADABLE_PAGE_AFTER; i++) {
    d = decide({ reading: null, prev: s });
    actions.push(d.action);
    ok(d.buy.length === 0, `unreadable check ${i + 1} buys nothing`);
    s = d.state;
  }
  ok(actions.slice(0, -1).every((a) => a === "none") && actions.at(-1) === "open", `the issue opens only on the ${UNREADABLE_PAGE_AFTER}rd unreadable check in a row (${actions.join(",")})`);
  ok(s.missing["POST /api/cheap-a"] === "bought", "an unreadable check keeps the previous missing set");
  ok(decide({ reading: null, prev: s, openIssue: true }).action === "none", "an unreadable check never closes or edits the issue");
  const afterBlind = decide({ reading: reading([without("cheap-a"), without("cheap-a")]), prev: s, now: LATER });
  ok(afterBlind.buy.length === 0 && afterBlind.action === "open", "a route missing before and after unreadable checks is a repeat miss: no rebuy, a page");
  ok(afterBlind.state.unreadable === 0, "a readable check resets the unreadable streak");
  ok(issueBody(d).includes("could not complete a reading") && !DOLLAR_FIGURE.test(issueBody(d)), "the unreadable body says so, with no figure");
  ok(!/\bCDP\b|coinbase|availab|outage|\b[45]\d\d\b/i.test(issueBody(d)), "the unreadable body names no listing operator and records no availability");
}

// --- lost state with an issue open -----------------------------------------------
{
  const r = reading([without("cheap-a"), without("cheap-a")]);
  const first = decide({ reading: r, prev: null });
  const second = decide({ reading: r, prev: first.state, now: LATER });
  const listed = issueListedKeys(issueBody(second));
  ok(listed.has("POST /api/cheap-a") && listed.size === 1, "the open issue's body is read back as the routes it lists");
  const lost = decide({ reading: r, prev: null, openIssue: true, issueListed: listed });
  ok(lost.buy.length === 0, "lost state: a route the open issue lists is not bought again");
  ok(lost.action === "update" && lost.repeat.length === 1, `lost state: the route still missing updates the issue (${lost.action})`);
  ok(lost.state.missing["POST /api/cheap-a"] === "listed", "lost state: the route is remembered from the issue");
  const lostOther = decide({ reading: reading([without("cheap-b"), without("cheap-b")]), prev: null, openIssue: true, issueListed: listed });
  ok(lostOther.action !== "close" && lostOther.action === "none", `lost state: an issue open while a route is missing is never closed (${lostOther.action})`);
  ok(slugsOf(lostOther.buy).join() === "cheap-b", "lost state: a route the issue does not list is bought once");
  const lostEmpty = decide({ reading: reading([without("cheap-b"), without("cheap-b")]), prev: null, openIssue: true, issueListed: new Set() });
  ok(lostEmpty.action === "none", "lost state: an issue listing no route (the unreadable one) is not closed while a route is missing");
  const unread = decide({ reading: r, prev: null, openIssue: true, issueListed: null });
  ok(unread.buy.length === 0 && unread.action !== "close", "lost state and an unreadable issue body: nothing bought, nothing closed");
  ok(!Object.hasOwn(unread.state.missing, "POST /api/cheap-a"), "a held route is not remembered, so the next check may buy it");
  const back = decide({ reading: reading([ALL_PATHS, ALL_PATHS]), prev: null, openIssue: true, issueListed: listed });
  ok(back.action === "close", "lost state: nothing missing closes the issue");
  ok(decide({ reading: r, prev: { missing: {}, unreadable: 0 }, openIssue: true, issueListed: listed }).action === "close", "control: with saved state, the issue's list is not consulted");
  ok(issueListedKeys("- `POST /api/x`: a\n- `GET /a b`: c\nnot - `POST /api/y`").size === 1, "only well-formed list lines of the body are read");
}

// --- a held buy (a keep-alive pass queued) ---------------------------------------
{
  const r = reading([without("cheap-a"), without("cheap-a")]);
  const held = decide({ reading: r, prev: null, hold: true });
  ok(held.buy.length === 0 && held.held.length === 1, "a held check buys nothing");
  ok(!Object.hasOwn(held.state.missing, "POST /api/cheap-a"), "a held route is not remembered as bought");
  const next = decide({ reading: r, prev: held.state });
  ok(slugsOf(next.buy).join() === "cheap-a" && next.action === "none", "the check after a hold buys the route as new");
}

// --- a GET and a POST on one path ---------------------------------------------------
{
  const shared = { endpoints: [
    { slug: "memory-write", path: "/api/memory", method: "POST", price: "$0.001" },
    { slug: "memory-read", path: "/api/memory", method: "GET", price: "$0.001" },
    row("keep", "$0.001"),
  ] };
  ok(catalogRows({ endpoints: [row("credits-form", "$0.01", { paymentMethods: ["credits"] }), row("keep", "$0.001")] }).map((r) => r.slug).join() === "keep", "a credits-only route, which the Bazaar never lists, is not counted missing");
  ok(catalogRows(shared).length === 3, "a GET and a POST on one path are two catalog rows");
  const d = decide({ reading: reading([["/api/keep"], ["/api/keep"]], shared), prev: null });
  ok(slugsOf(d.buy).join() === "memory-read", `the GET sharing a path with an exempt POST is bought (${slugsOf(d.buy).join()})`);
  ok(d.exempt.some((e) => e.slug === "memory-write" && e.why === "lasting-effect"), "the POST on that path stays exempt");
  ok(d.state.missing["GET /api/memory"] === "bought" && d.state.missing["POST /api/memory"] === "lasting-effect", "the state keys each by method and path");
}

// --- lasting-effect routes: one with a clean close is bought, the rest never page ---
{
  const le = { endpoints: [row("browser-session", "$0.005"), row("memory-write", "$0.001"), row("keep", "$0.001")] };
  const paths = le.endpoints.map((r) => r.path);
  const minus = (...s) => paths.filter((p) => !s.some((x) => p === `/api/${x}`));
  const rd = (...s) => reading([minus(...s), minus(...s)], le);
  ok(Object.keys(CLEANUP_BUYS).sort().join() === "browser-session,coin-alert,decide-execute,feedback,memory-cas,memory-forget,memory-grant,memory-incr,memory-remember,memory-revoke,policy-alert,price-webhook,route-execute-max,route-execute-mid,route-execute-plus,route-execute-pro,testnet-fund" && cleanupBuyOf("browser-session") && cleanupBuyOf("decide-execute") && cleanupBuyOf("policy-alert") && cleanupBuyOf("testnet-fund") && !cleanupBuyOf("memory-write") && !cleanupBuyOf("toString") && !cleanupBuyOf("__proto__"), "the cleanup allowlist is explicit: browser-session, decide-execute, the three documentation-host registrations, testnet-fund, the six memory writers and feedback (their cleanup sequences) and route-execute-plus, -mid, -max and -pro alone");
  {
    // testnet-fund: only the published example (this server's own receiving
    // address on Base Sepolia) is bought, and only a funded answer there passes.
    const { TESTNET_FUND_EXAMPLE_ADDRESS } = await import("./lib/keepalive-plan.js");
    const tf = CLEANUP_BUYS["testnet-fund"];
    const ex = { address: TESTNET_FUND_EXAMPLE_ADDRESS, token: "usdc" };
    ok(tf.requestClean(ex) && tf.requestClean({ ...ex, network: "base-sepolia" }) && tf.requestClean({ address: TESTNET_FUND_EXAMPLE_ADDRESS.toLowerCase() }), "testnet-fund: the published example body is bought");
    ok(!tf.requestClean({ ...ex, address: `0x${"11".repeat(20)}` }) && !tf.requestClean({ ...ex, network: "solana-devnet" }) && !tf.requestClean({ ...ex, token: "sol" }) && !tf.requestClean({ ...ex, extra: 1 }) && !tf.requestClean(null), "testnet-fund: any other address, network, token or field is not bought");
    ok(tf.answerClean({ funded: true, network: "base-sepolia" }) && !tf.answerClean({ funded: false, network: "base-sepolia" }) && !tf.answerClean({ funded: true, network: "solana-devnet" }), "testnet-fund: only a funded answer on Base Sepolia passes");
  }
  const first = decide({ reading: rd("browser-session", "memory-write"), prev: null });
  ok(slugsOf(first.buy).join() === "browser-session", `browser-session (a session opened and closed in one paid call) is bought (${slugsOf(first.buy).join()})`);
  ok(first.exempt.some((e) => e.slug === "memory-write" && e.why === "lasting-effect") && first.state.missing["POST /api/memory-write"] === "lasting-effect", "a lasting-effect route with no cleanup rule stays exempt and remembered");
  ok(logLines(first).some((l) => l === "  missing POST /api/memory-write (not buyable here: lasting-effect; never paged)"), "the log names it as not buyable here");
  const second = decide({ reading: rd("browser-session", "memory-write"), prev: first.state, now: LATER });
  ok(second.buy.length === 0 && second.repeat.map((m) => m.slug).join() === "browser-session" && second.action === "open", "browser-session still missing after its buy pages, like any bought route");
  ok(!issueBody(second).includes("/api/memory-write") && second.unbuyable.map((m) => m.slug).join() === "memory-write", "the route not buyable here is left out of the issue");
  // The production case: only a lasting-effect route with no cleanup rule is
  // missing, check after check. It never opens the issue, and an open one closes.
  let s1 = decide({ reading: rd("memory-write"), prev: null }).state;
  const quiet = [];
  for (let i = 0; i < 3; i++) { const d = decide({ reading: rd("memory-write"), prev: s1 }); quiet.push(d.action); s1 = d.state; }
  ok(quiet.every((a) => a === "none"), `a non-closable lasting-effect route missing check after check never opens the issue (${quiet.join(",")})`);
  ok(s1.missing["POST /api/memory-write"] === "lasting-effect", "and it stays remembered");
  const closes = decide({ reading: rd("memory-write"), prev: s1, openIssue: true });
  ok(closes.action === "close", `an open issue closes while only a route not buyable here is missing (${closes.action})`);
  ok(logLines(closes).some((l) => l === "  still missing POST /api/memory-write (not buyable here: lasting-effect; never paged)") && /missing on the check before too 1\)/.test(logLines(closes)[0]), "the log still names it on every check and counts it");
  const lostQuiet = decide({ reading: rd("memory-write"), prev: null, openIssue: true, issueListed: new Set(["POST /api/memory-write"]) });
  ok(lostQuiet.action === "close", `lost state: an issue listing only a route not buyable here closes (${lostQuiet.action})`);
  // The state an older check left (browser-session unbought as lasting-effect)
  // buys it once now; it still pages until it is listed.
  const legacy = decide({ reading: rd("browser-session"), prev: { missing: { "POST /api/browser-session": "lasting-effect" }, unreadable: 0, absentSince: dayOld(["POST /api/browser-session"]) }, openIssue: true });
  ok(slugsOf(legacy.buy).join() === "browser-session" && legacy.action === "update" && legacy.state.missing["POST /api/browser-session"] === "bought", "browser-session left unbought by an older check is bought once now, and still pages");
  ok(decide({ reading: rd("browser-session"), prev: legacy.state, openIssue: true }).buy.length === 0, "and not again on the check after");
  ok(decide({ reading: rd(), prev: legacy.state, openIssue: true }).action === "close", "listed again: the issue closes");
  const capped = decide({ reading: rd("browser-session"), prev: null, maxSpendUsd: "0.001" });
  ok(capped.buy.length === 0 && capped.refused, "its buy stays under the run's spend cap");
}

// --- the buy itself: browser-session opens and closes in the same paid call ---
{
  const { buyMissingRoute } = await import("./refresh-bazaar.js");
  const { BROWSER_SESSION_TOOLS } = await import("../src/tools/browser-session-kit.js");
  const published = BROWSER_SESSION_TOOLS.find((t) => t.slug === "browser-session").discovery.input;
  const t = { slug: "browser-session", method: "POST", path: "/api/browser-session", priceUsd: 0.005, asyncMaxSeconds: null };
  const key = "POST /api/browser-session";
  const examplesWith = (body) => { const m = new Map([[key, body]]); m.multipart = new Map(); return m; };
  const results = () => ({ ok: 0, fail: 0, errors: [], bought: new Set(), failedPaths: [] });
  const budget = { refused: null };
  const quietLog = { log: () => {}, warn: () => {} };
  const stub = (answer) => {
    const calls = [];
    const payFetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }); };
    return { calls, payFetch };
  };
  ok(CLEANUP_BUYS["browser-session"].requestClean(published), `the published example opens and closes in one call (${JSON.stringify(published)})`);
  const closed = stub({ session: { id: "bs_x", opened: true, closed: true, closedReason: "closed" }, step: { action: "goto", ok: true } });
  const r1 = results();
  await buyMissingRoute(t, { payFetch: closed.payFetch, examples: examplesWith(published), budget, results: r1, ...quietLog });
  ok(closed.calls.length === 1 && closed.calls[0].body.close === true && closed.calls[0].body.action === "goto" && !closed.calls[0].body.sessionId, "one paid call is sent, a goto with close: true and no sessionId");
  ok(r1.ok === 1 && r1.fail === 0 && r1.bought.has(t.path), "the route is bought, and the answer confirms the session closed");
  const open = stub({ session: { id: "bs_x", opened: true, closed: false }, step: { action: "goto", ok: true } });
  const r2 = results();
  await buyMissingRoute(t, { payFetch: open.payFetch, examples: examplesWith(published), budget, results: r2, ...quietLog });
  ok(r2.bought.has(t.path) && r2.fail === 1 && /did not confirm/.test(r2.errors.join()), "an answer that leaves the session open fails the run (bought, so never sent again)");
  const leaky = stub({ session: { closed: true } });
  const r3 = results();
  await buyMissingRoute(t, { payFetch: leaky.payFetch, examples: examplesWith({ action: "goto", url: "https://agent402.tools/" }), budget, results: r3, ...quietLog });
  ok(leaky.calls.length === 0 && r3.fail === 1 && r3.ok === 0, "an example that would leave the session open is refused before anything is signed");
  const other = stub({ ok: true });
  const r4 = results();
  await buyMissingRoute({ ...t, slug: "cheap-a", path: "/api/cheap-a" }, { payFetch: other.payFetch, examples: new Map([["POST /api/cheap-a", { a: 1 }]]), budget, results: r4, ...quietLog });
  ok(other.calls.length === 1 && r4.ok === 1 && r4.fail === 0, "control: a route with no cleanup rule is bought as before");
}

// --- the alert registrations: bought only at a documentation host, where nothing is stored or sent ---
{
  const { buyMissingRoute } = await import("./refresh-bazaar.js");
  const { POLICY_ALERT_TOOLS } = await import("../src/tools/policy-alert-kit.js");
  const { PRICE_WEBHOOK_TOOLS } = await import("../src/tools/price-webhook-kit.js");
  const { COIN_ALERT_TOOLS } = await import("../src/tools/coin-alert-kit.js");
  const defs = [...POLICY_ALERT_TOOLS, ...PRICE_WEBHOOK_TOOLS, ...COIN_ALERT_TOOLS];
  const results = () => ({ ok: 0, fail: 0, errors: [], bought: new Set(), failedPaths: [] });
  const quietLog = { log: () => {}, warn: () => {} };
  const stub = (answer) => {
    const calls = [];
    const payFetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }); };
    return { calls, payFetch };
  };
  for (const slug of ["policy-alert", "price-webhook", "coin-alert"]) {
    const def = defs.find((d) => d.slug === slug);
    const path = def.route.split(" ")[1];
    const key = `POST ${path}`;
    const t = { slug, method: "POST", path, priceUsd: 0.01, asyncMaxSeconds: null };
    const examplesWith = (body) => { const m = new Map([[key, body]]); m.multipart = new Map(); return m; };
    const published = def.discovery.input;
    ok(LASTING_EFFECT_SLUG_LIST.includes(slug) && exemptKind({ slug }) === "lasting-effect", `${slug}: still a lasting-effect kind (no scheduled pass takes it)`);
    ok(presenceExemption(catalogRows({ endpoints: [{ slug, method: "POST", path, price: "$0.05" }] })[0]) === null, `${slug}: the presence check may buy it, through its cleanup rule`);
    const real = stub(def.discovery.output.example);
    const r1 = results();
    await buyMissingRoute(t, { payFetch: real.payFetch, examples: examplesWith(published), budget: { refused: null }, results: r1, ...quietLog });
    ok(real.calls.length === 1 && new URL(real.calls[0].body.url).hostname === "example.com" && r1.ok === 1 && r1.fail === 0, `${slug}: its published example (url ${published.url}) is bought once, and the answer confirms nothing was stored or sent`);
    const kept = stub({ ...def.discovery.output.example, registered: true, delivers: true });
    const r2 = results();
    await buyMissingRoute(t, { payFetch: kept.payFetch, examples: examplesWith(published), budget: { refused: null }, results: r2, ...quietLog });
    ok(r2.bought.has(path) && r2.fail === 1 && /did not confirm/.test(r2.errors.join()), `${slug}: an answer that says it registered fails the run`);
    for (const url of ["https://hooks.agent402.tools/x", "http://example.com/", "https://user:pw@example.com/", "https://example.com.evil.net/", "https://notexample.com/"]) {
      const leaky = stub(def.discovery.output.example);
      const r3 = results();
      await buyMissingRoute(t, { payFetch: leaky.payFetch, examples: examplesWith({ ...published, url }), budget: { refused: null }, results: r3, ...quietLog });
      ok(leaky.calls.length === 0 && r3.fail === 1 && r3.ok === 0 && /cleanup rule/.test(r3.errors.join()), `${slug}: a receiver at ${url} is refused before anything is signed`);
    }
  }
}

// --- decide-execute: planned as buyable only with its fromInput, every other lasting-effect route still refused ---
{
  const { EXECUTE_FROM_INPUT } = await import("../src/tools/decide-kit.js");
  const de = (extra = {}) => row("decide-execute", "$0.002", { path: "/api/decide/execute", quoted: true, fromInput: EXECUTE_FROM_INPUT, spendsOwnWallet: true, paysThirdPartySeller: true, ...extra });
  const pricing = { endpoints: [de(), row("memory-write", "$0.001"), row("keep", "$0.001")] };
  const paths = pricing.endpoints.map((r) => r.path);
  const minus = (...s) => paths.filter((p) => !s.includes(p));
  const rd = (...s) => reading([minus(...s), minus(...s)], pricing);
  const entry = (r) => catalogRows({ endpoints: [r] })[0];
  ok(exemptKind(de()) === "lasting-effect" && presenceExemption(entry(de())) === null, "decide-execute with its fromInput is a lasting-effect kind the presence check may buy (its cleanup rule)");
  ok(presenceExemption(entry(de({ fromInput: undefined }))) === "quoted", "control: without a fromInput it stays quoted, never bought");
  const first = decide({ reading: rd("/api/decide/execute", "/api/memory-write"), prev: null });
  ok(slugsOf(first.buy).join() === "decide-execute" && first.state.missing["POST /api/decide/execute"] === "bought", `decide-execute missing from every pass is bought (${slugsOf(first.buy).join()})`);
  ok(first.exempt.some((e) => e.slug === "memory-write" && e.why === "lasting-effect"), "control: memory-write in the same check stays exempt");
  const legacy = decide({ reading: rd("/api/decide/execute"), prev: { missing: { "POST /api/decide/execute": "quoted" }, unreadable: 0, absentSince: dayOld(["POST /api/decide/execute"]) }, openIssue: true });
  ok(slugsOf(legacy.buy).join() === "decide-execute" && legacy.action === "update" && legacy.state.missing["POST /api/decide/execute"] === "bought", "left unbought as quoted by an older check (the open issue's case), it is bought once now and still pages");
  ok(decide({ reading: rd("/api/decide/execute"), prev: legacy.state, openIssue: true }).buy.length === 0, "and not again on the check after");
  const stillQuoted = { endpoints: [de({ fromInput: undefined }), row("keep", "$0.001")] };
  const sq = decide({ reading: reading([["/api/keep"], ["/api/keep"]], stillQuoted), prev: { missing: { "POST /api/decide/execute": "quoted" }, unreadable: 0 }, openIssue: true });
  ok(sq.buy.length === 0 && sq.state.missing["POST /api/decide/execute"] === "quoted", "control: a route remembered as quoted that still has no fromInput is not bought");
  const others = LASTING_EFFECT_SLUG_LIST.filter((x) => !Object.hasOwn(CLEANUP_BUYS, x));
  ok(["memory-write", "attest", "route-execute", "seller-payability", "form-inbox"].every((x) => others.includes(x)) && others.every((x) => presenceExemption(entry(row(x, "$0.001"))) !== null), `every other lasting-effect route is still refused by the presence check (${others.length})`);
  // The memory writers, feedback and four route-execute tiers are bought through their cleanup rules.
  const nine = ["memory-incr", "memory-cas", "memory-remember", "memory-forget", "memory-grant", "memory-revoke", "feedback", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro"];
  const full = { endpoints: [...nine, "memory-read", "memory-grants", "memory-recall"].map((x) => row(x, "$0.001")) };
  const fullRows = catalogRows(full);
  ok(nine.every((x) => presenceExemption(fullRows.find((r) => r.slug === x)) === null), "the memory writers, feedback, route-execute-plus, -mid, -max and -pro may be bought by the presence check");
  ok(presenceExemption(entry(row("memory-incr", "$0.001"))) === "unpriced", "control: a sequence route whose steps the catalog does not price is not bought");
  ok(presenceExemption(entry(row("route-execute", "$0.01"))) === "route-execute", "control: the base tier, with no cleanup rule, stays exempt");
  const rx = { endpoints: [row("route-execute-mid", "$0.12"), row("keep", "$0.001")] };
  const rxOld = decide({ reading: reading([["/api/keep"], ["/api/keep"]], rx), prev: { missing: { "POST /api/route-execute-mid": "route-execute" }, unreadable: 0 } });
  ok(slugsOf([...rxOld.buy, ...rxOld.aboveBuy]).join() === "route-execute-mid", "a tier left unbought as route-execute by an earlier check is bought once now it has a cleanup rule");
}

// --- the dear route-execute tiers: bought by the buy above the ceiling, under its caps ---
{
  const tierRow = (t, price) => ({ slug: `route-execute-${t}`, path: `/api/route/execute-${t}`, method: "POST", price });
  const rx = { endpoints: [tierRow("plus", "$0.05"), tierRow("mid", "$0.12"), tierRow("max", "$0.55"), tierRow("pro", "$3.30"), row("cheap-a", "$0.010"), row("keep", "$0.001")] };
  const all = rx.endpoints.map((r) => r.path);
  const rd = (...gone) => reading([all.filter((p) => !gone.includes(p)), all.filter((p) => !gone.includes(p))], rx);
  const PRO = "POST /api/route/execute-pro";
  const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
  // The production case: an earlier check left -pro unbought as a route-execute
  // tier; it has been absent 20 hours.
  const prev = { missing: { [PRO]: "route-execute" }, unreadable: 0, absentSince: { [PRO]: hoursAgo(20) } };
  const now = decide({ reading: rd("/api/route/execute-pro"), prev });
  ok(slugsOf(now.aboveBuy).join() === "route-execute-pro" && now.buy.length === 0 && !now.aboveRefused && now.state.missing[PRO] === "bought", `route-execute-pro, left unbought as route-execute, is bought once by the buy above the ceiling at the default cap (${slugsOf(now.aboveBuy).join()}; ${now.aboveRefused || "not refused"})`);
  ok(DEFAULT_ABOVE_MAX_SPEND_USD === PRESENCE_ABOVE_CEILING_MAX_SPEND_USD && PRESENCE_ABOVE_CEILING_MAX_SPEND_USD * 1e6 >= 3_300_000, "the default cap above the ceiling admits route-execute-pro alone");
  const oldCap = decide({ reading: rd("/api/route/execute-pro"), prev, aboveMaxSpendUsd: "3" });
  ok(oldCap.aboveBuy.length === 0 && /over the cap/.test(oldCap.aboveRefused || "") && oldCap.state.missing[PRO] === "refused", "control: under the old cap it is refused on every check (the reason the default was raised)");
  ok(decide({ reading: rd("/api/route/execute-pro"), prev: now.state }).aboveBuy.length === 0, "and not bought again on the check after");
  // Newly missing tiers go to the buy their list price puts them in; a dear
  // tier never reaches the route buy's caps.
  const both = decide({ reading: rd("/api/route/execute-max", "/api/route/execute-mid", "/api/route/execute-plus", "/api/cheap-a"), prev: null });
  ok(slugsOf(both.aboveBuy).join() === "route-execute-max,route-execute-mid" && slugsOf(both.buy).join() === "cheap-a,route-execute-plus" && !both.refused && !both.aboveRefused, `max and mid are bought above the ceiling, plus and a cheap route by the route buy (${slugsOf(both.aboveBuy).join()} | ${slugsOf(both.buy).join()})`);
  const pro = decide({ reading: rd("/api/route/execute-pro", "/api/cheap-a"), prev: null });
  ok(slugsOf(pro.aboveBuy).join() === "route-execute-pro" && slugsOf(pro.buy).join() === "cheap-a" && !pro.refused, "a missing -pro leaves the route buy as it is");
  // -max and -pro missing together are over the cap side by side: -max (the
  // cheaper) is bought on this check, -pro waits and is bought on the next.
  const MAX = "POST /api/route/execute-max";
  for (const [label, prevState] of [["newly missing", null], ["left unbought as route-execute by earlier checks", { missing: { [PRO]: "route-execute", [MAX]: "route-execute" }, unreadable: 0, absentSince: { [PRO]: hoursAgo(20), [MAX]: hoursAgo(20) } }]]) {
    const c1 = decide({ reading: rd("/api/route/execute-pro", "/api/route/execute-max"), prev: prevState });
    ok(slugsOf(c1.aboveBuy).join() === "route-execute-max" && slugsOf(c1.aboveWaiting).join() === "route-execute-pro" && !c1.aboveRefused && c1.state.missing[MAX] === "bought" && c1.state.missing[PRO] === "waiting", `-max and -pro ${label}: -max is bought now and -pro waits (${slugsOf(c1.aboveBuy).join()} | waiting ${slugsOf(c1.aboveWaiting).join()})`);
    const c2 = decide({ reading: rd("/api/route/execute-pro", "/api/route/execute-max"), prev: c1.state, openIssue: true });
    ok(slugsOf(c2.aboveBuy).join() === "route-execute-pro" && c2.state.missing[PRO] === "bought" && c2.state.missing[MAX] === "bought", `the next check buys -pro and not -max again (${slugsOf(c2.aboveBuy).join()})`);
    const c3 = decide({ reading: rd("/api/route/execute-pro", "/api/route/execute-max"), prev: c2.state, openIssue: true });
    ok(c3.aboveBuy.length === 0, "and the third check buys neither again");
  }
  // A tier an earlier check refused (a cap since raised) is asked again.
  const wasRefused = decide({ reading: rd("/api/route/execute-pro"), prev: { missing: { [PRO]: "refused" }, unreadable: 0, absentSince: { [PRO]: hoursAgo(20) } } });
  ok(slugsOf(wasRefused.aboveBuy).join() === "route-execute-pro" && wasRefused.state.missing[PRO] === "bought", "a route above the ceiling an earlier check refused is asked again, and bought when it fits");
  // Three routes above the ceiling, each over a third of the cap: one check
  // buys what fits, the next the rest; none is refused.
  const dear3 = { endpoints: [tierRow("max", "$0.55"), tierRow("pro", "$3.30"), row("report-x", "$2.40"), row("keep", "$0.001")] };
  const all3 = dear3.endpoints.map((r) => r.path), gone3 = ["/api/route/execute-max", "/api/route/execute-pro", "/api/report-x"];
  const rd3 = () => reading([all3.filter((p) => !gone3.includes(p)), all3.filter((p) => !gone3.includes(p))], dear3);
  const t1 = decide({ reading: rd3(), prev: null });
  ok(slugsOf(t1.aboveBuy).join() === "report-x,route-execute-max" && slugsOf(t1.aboveWaiting).join() === "route-execute-pro" && !t1.aboveRefused, `three over-ceiling routes: the two that fit together are bought, -pro waits (${slugsOf(t1.aboveBuy).join()} | waiting ${slugsOf(t1.aboveWaiting).join()})`);
  const t2 = decide({ reading: rd3(), prev: t1.state, now: LATER });
  ok(slugsOf(t2.aboveBuy).join() === "route-execute-pro" && decide({ reading: rd3(), prev: t2.state, now: LATER }).aboveBuy.length === 0, "the next check buys -pro, then none again");
  ok([t1, t2].every((d) => d.aboveBuy.reduce((t, r) => t + r.micros, 0) <= DEFAULT_ABOVE_MAX_SPEND_USD * 1e6 && d.aboveBuy.length <= DEFAULT_ABOVE_MAX_ROUTES), "each check's buy above the ceiling stays within both caps");
  ok(/- `POST \/api\/route\/execute-pro`: not bought yet: the buy above the ceiling had no room for it beside the routes it bought; a later check buys it/.test(issueBody({ ...t1, paging: t1.newlyMissing })), "the issue says a waiting route is bought by a later check");
  ok(!logLines(now).some((l) => DOLLAR_FIGURE.test(l)), "the log names no figure");
}

// --- a sequence route is sized by its whole sequence, so the caps bound it ---
{
  const { planMicros, CLEANUP_SEQUENCES } = await import("./lib/keepalive-plan.js");
  const mem = ["memory-incr", "memory-cas", "memory-remember", "memory-forget", "memory-grant", "memory-revoke", "memory-read", "memory-grants", "memory-recall", "feedback"];
  const pricing = { endpoints: [...mem.map((x) => row(x, x === "memory-remember" ? "$0.003" : "$0.001")), row("keep", "$0.001")] };
  const rows = catalogRows(pricing);
  const incr = rows.find((r) => r.slug === "memory-incr");
  ok(incr.micros === planMicros(pricing.endpoints[0], pricing) && incr.micros === CLEANUP_SEQUENCES.memory.plannedSteps.length * 1000 + 2000, `the check sizes memory-incr by the memory sequence's planned spend (${incr.micros} micro-USD)`);
  ok(rows.find((r) => r.slug === "feedback").micros === 2000 && rows.find((r) => r.slug === "keep").micros === 1000, "feedback by its subject and verdict; control: an ordinary route by its price");
  const capped = decide({ reading: reading([["/api/keep"], ["/api/keep"]], pricing), prev: null, maxSpendUsd: 0.005 });
  ok(!slugsOf(capped.buy).includes("memory-incr"), "a cap under the sequence's planned spend leaves it unbought");
  const oldNote = { endpoints: [row("memory-write", "$0.001"), row("keep", "$0.001")] };
  const mw = decide({ reading: reading([["/api/keep"], ["/api/keep"]], oldNote), prev: { missing: { "POST /api/memory-write": "lasting-effect" }, unreadable: 0 } });
  ok(mw.buy.length === 0 && mw.unbuyable.map((m) => m.slug).join() === "memory-write", "control: a remembered lasting-effect route with no cleanup rule is never bought");
}

// --- the buy itself: decide-execute runs only our own allowlisted tools ---
{
  const { buyMissingRoute } = await import("./refresh-bazaar.js");
  const { EXECUTE_FROM_INPUT } = await import("../src/tools/decide-kit.js");
  const rule = CLEANUP_BUYS["decide-execute"];
  const t = { slug: "decide-execute", method: "POST", path: "/api/decide/execute", priceUsd: 0.002, asyncMaxSeconds: null, quoted: true, fromInput: EXECUTE_FROM_INPUT };
  const key = "POST /api/decide/execute";
  const examples = new Map([[key, { steps: ["ens-resolve", "wallet-balance"], params: { 1: { name: "vitalik.eth" } } }]]);
  examples.multipart = new Map();
  const results = () => ({ ok: 0, fail: 0, errors: [], bought: new Set(), failedPaths: [] });
  const budget = { refused: null };
  const quietLog = { log: () => {}, warn: () => {} };
  const stub = (answer) => {
    const calls = [];
    const payFetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }); };
    return { calls, payFetch };
  };
  const step = (n, slug, extra = {}) => ({ step: n, status: "ok", tool: { id: `id${n}`, slug, seller: "agent402", firstParty: true }, costUsd: 0.001, result: {}, ...extra });
  const clean = { status: "complete", steps: [step(1, "markdown-to-html"), step(2, "html-strip")], charges: { firstPartyUsd: 0.002, passThroughUsd: 0, resaleMarginUsd: 0, routingFeesUsd: 0, uncertainUsd: 0 } };
  ok(JSON.stringify(EXECUTE_FROM_INPUT.steps) === JSON.stringify(DECIDE_EXECUTE_CLEANUP_SLUGS) && rule.requestClean(JSON.parse(JSON.stringify(EXECUTE_FROM_INPUT))), `the route's fromInput passes the request rule (${JSON.stringify(EXECUTE_FROM_INPUT)})`);
  const good = stub(clean);
  const r1 = results();
  await buyMissingRoute(t, { payFetch: good.payFetch, examples, budget, results: r1, ...quietLog });
  ok(good.calls.length === 1 && JSON.stringify(good.calls[0].body) === JSON.stringify(EXECUTE_FROM_INPUT), "one paid call is sent, with the fromInput body (never the published example)");
  ok(r1.ok === 1 && r1.fail === 0 && r1.bought.has(t.path), "a complete run on our own allowlisted tools is bought");
  // Answers that fail the rule: bought (never sent again), and the run fails.
  const badAnswers = {
    "partial": { ...clean, status: "partial" },
    "a step not ok": { ...clean, steps: [step(1, "markdown-to-html"), step(2, "html-strip", { status: "skipped" })] },
    "an outside seller's step": { ...clean, steps: [step(1, "markdown-to-html"), step(2, "html-strip", { tool: { id: "x", slug: null, seller: "seller.example", firstParty: false } })] },
    "a first-party step off the list": { ...clean, steps: [step(1, "markdown-to-html"), step(2, "ens-resolve")] },
    "money paid out": { ...clean, charges: { ...clean.charges, passThroughUsd: 0.001 } },
    "a resale margin": { ...clean, charges: { ...clean.charges, resaleMarginUsd: 0.0001 } },
    "an uncertain outside payment": { ...clean, charges: { ...clean.charges, uncertainUsd: 0.001 } },
    "no charges block": { status: "complete", steps: clean.steps },
    "one step": { ...clean, steps: [step(1, "markdown-to-html")] },
    "no body": null,
  };
  for (const [why, answer] of Object.entries(badAnswers)) {
    const s1 = stub(answer);
    const r = results();
    await buyMissingRoute(t, { payFetch: s1.payFetch, examples, budget, results: r, ...quietLog });
    ok(s1.calls.length === 1 && r.bought.has(t.path) && r.fail === 1 && /did not confirm/.test(r.errors.join()), `an answer with ${why} fails the run`);
  }
  // Bodies the rule refuses before anything is signed.
  const badBodies = {
    "a decisionId": { ...EXECUTE_FROM_INPUT, decisionId: "dec_x" },
    "a creditToken": { ...EXECUTE_FROM_INPUT, creditToken: "dc_x" },
    "replan": { ...EXECUTE_FROM_INPUT, replan: true },
    "a budget": { ...EXECUTE_FROM_INPUT, maxBudgetUsd: 0.002 },
    "a run key": { ...EXECUTE_FROM_INPUT, runKey: "k" },
    "a step off the list": { steps: ["markdown-to-html", "ens-resolve"], params: EXECUTE_FROM_INPUT.params },
    "a third-party tool id": { steps: ["markdown-to-html", "ext_0123456789abcdef"], params: EXECUTE_FROM_INPUT.params },
    "a step given as an object": { steps: ["markdown-to-html", { slug: "html-strip", seller: "seller.example" }], params: EXECUTE_FROM_INPUT.params },
    "one step": { steps: ["markdown-to-html"], params: EXECUTE_FROM_INPUT.params },
    "six steps": { steps: Array(6).fill("html-strip") },
    "params for a step not in the plan": { steps: EXECUTE_FROM_INPUT.steps, params: { 3: { a: 1 } } },
    "params that are not an object": { steps: EXECUTE_FROM_INPUT.steps, params: [1] },
    "the published example": examples.get(key),
    "an empty body": {},
  };
  for (const [why, body] of Object.entries(badBodies)) {
    ok(!rule.requestClean(body), `the request rule refuses a body with ${why}`);
    const s1 = stub(clean);
    const r = results();
    await buyMissingRoute({ ...t, fromInput: body }, { payFetch: s1.payFetch, examples, budget, results: r, ...quietLog });
    ok(s1.calls.length === 0 && r.fail === 1 && r.ok === 0 && /cleanup rule/.test(r.errors.join()), `a fromInput with ${why} is refused before anything is signed`);
  }
  ok([null, undefined, "x", 5, []].every((b) => !rule.requestClean(b)) && [undefined, null, "x", []].every((a) => !rule.answerClean(a)), "anything that is not an object fails both rules");
  ok(!rule.requestClean({ steps: EXECUTE_FROM_INPUT.steps }) && !rule.requestClean({ steps: EXECUTE_FROM_INPUT.steps, params: { 2: { html: "<p>x</p>" } } }), "a body with no params for step 1 is refused (the run would skip it)");
  ok(rule.requestClean({ steps: ["html-strip", "markdown-to-html"], params: { 1: { html: "<p>x</p>" } } }), "control: other params over allowlisted steps pass the request rule");
  // The server's quoted route with no fromInput is sent its example with the ceiling; the rule refuses that too.
  const legacy = stub(clean);
  const r9 = results();
  examples.ceilings = new Map([[key, "maxBudgetUsd"]]);
  await buyMissingRoute({ ...t, fromInput: null }, { payFetch: legacy.payFetch, examples, budget, results: r9, ...quietLog });
  ok(legacy.calls.length === 0 && r9.fail === 1, "a catalog row with no fromInput (a server before this change) is refused before anything is signed");
}

// --- routes above the ceiling: bought once per absence under caps of their own ---
{
  const dear = { endpoints: [row("cheap-a", "$0.010"), row("r1", "$0.85"), row("r2", "$0.85"), row("r3", "$1.10"), row("r4", "$0.60"), row("big", "$2.00"),
    row("quoted-dear", "$0.90", { quoted: true }), row("model-dear", "$0.90", { pricedByModel: true }), row("route-execute-dear", "$0.55"), row("keep", "$0.001")] };
  const paths = dear.endpoints.map((r) => r.path);
  const minus = (...s) => paths.filter((p) => !s.some((x) => p === `/api/${x}`));
  const rd = (...s) => reading([minus(...s), minus(...s)], dear);
  const one = decide({ reading: rd("r1", "cheap-a"), prev: null });
  ok(slugsOf(one.aboveBuy).join() === "r1" && slugsOf(one.buy).join() === "cheap-a" && !one.aboveRefused, "a route above the ceiling missing from every pass is planned for its own buy; one under it stays in the route buy");
  ok(!one.buy.some((r) => one.aboveBuy.includes(r)), "the two buys never share a route");
  ok(one.state.missing["POST /api/r1"] === "bought" && one.action === "none", "it is remembered as bought, and the first miss does not page");
  const onePass = decide({ reading: reading([minus("r1"), paths], dear), prev: null });
  ok(onePass.aboveBuy.length === 0 && onePass.newlyMissing.length === 0, "missing from one pass only: not planned");
  const again = decide({ reading: rd("r1"), prev: one.state, now: LATER });
  ok(again.aboveBuy.length === 0 && again.repeat.some((m) => m.slug === "r1") && again.action === "open", "still missing on the next check: not bought again, and the issue opens");
  const back = decide({ reading: rd(), prev: again.state, openIssue: true });
  const gone = decide({ reading: rd("r1"), prev: back.state });
  ok(back.action === "close" && slugsOf(gone.aboveBuy).join() === "r1", "seen listed again, then missing: a new absence, bought once more");
  const three = decide({ reading: rd("r1", "r2", "r4"), prev: null });
  ok(three.aboveBuy.length === 3 && !three.aboveRefused, "three routes above the ceiling within the cap are bought");
  // Over the route-count cap: the cheapest three are bought, the fourth waits
  // (missing, not refused) and is bought by the next check, first in line.
  const four = decide({ reading: rd("r1", "r2", "r3", "r4"), prev: null });
  ok(slugsOf(four.aboveBuy).sort().join() === "r1,r2,r4" && !four.aboveRefused && slugsOf(four.aboveWaiting).join() === "r3" && four.state.missing["POST /api/r3"] === "waiting" && ["r1", "r2", "r4"].every((x) => four.state.missing[`POST /api/${x}`] === "bought"), `a fourth route over the route-count cap waits for the next check; the cheapest three are bought (${slugsOf(four.aboveBuy).join()} | waiting ${slugsOf(four.aboveWaiting).join()})`);
  const fourNext = decide({ reading: rd("r1", "r2", "r3", "r4"), prev: four.state, now: LATER });
  ok(slugsOf(fourNext.aboveBuy).join() === "r3" && fourNext.state.missing["POST /api/r3"] === "bought", `the next check buys the route that waited, and none of the three again (${slugsOf(fourNext.aboveBuy).join()})`);
  ok(decide({ reading: rd("r1", "r2", "r3", "r4"), prev: fourNext.state, now: LATER }).aboveBuy.length === 0, "and the check after buys none of the four again");
  // Over the dollar cap: the routes that fit, cheapest first, are bought and
  // the rest wait; never more than the cap is planned.
  const overCap = decide({ reading: rd("r1", "r3", "big"), prev: null });
  ok(slugsOf(overCap.aboveBuy).join() === "r1,r3" && slugsOf(overCap.aboveWaiting).join() === "big" && !overCap.aboveRefused && overCap.state.missing["POST /api/big"] === "waiting", `list prices together over the cap above the ceiling: the cheapest that fit are bought, the rest wait (${slugsOf(overCap.aboveBuy).join()} | waiting ${slugsOf(overCap.aboveWaiting).join()})`);
  ok(overCap.aboveBuy.reduce((t, r) => t + r.micros, 0) <= DEFAULT_ABOVE_MAX_SPEND_USD * 1e6, "the routes bought stay within the cap above the ceiling");
  const overCapNext = decide({ reading: rd("r1", "r3", "big", "r4"), prev: overCap.state, now: LATER });
  ok(overCapNext.aboveBuy.map((r) => r.slug).join() === "big,r4" && overCapNext.state.missing["POST /api/big"] === "bought", `the route that waited goes first on the next check, before a cheaper newly missing one (${slugsOf(overCapNext.aboveBuy).join()})`);
  const lowCap = decide({ reading: rd("r1", "cheap-a"), prev: null, aboveMaxSpendUsd: "0.5" });
  ok(lowCap.aboveBuy.length === 0 && lowCap.aboveRefused && slugsOf(lowCap.buy).join() === "cheap-a" && !lowCap.refused, "the cap above the ceiling is its own: refusing it leaves the route buy as it is");
  const lowRouteCap = decide({ reading: rd("r1", "cheap-a"), prev: null, maxSpendUsd: "0.001" });
  ok(lowRouteCap.buy.length === 0 && lowRouteCap.refused && slugsOf(lowRouteCap.aboveBuy).join() === "r1", "and refusing the route buy leaves the buy above the ceiling as it is");
  ok(decide({ reading: rd("r1"), prev: null, aboveMaxSpendUsd: "" }).aboveBuy.length === 0 && decide({ reading: rd("r1"), prev: null, aboveMaxRoutes: 0 }).aboveBuy.length === 0, "a cap that is not a positive number refuses the buy above the ceiling");
  const ex = decide({ reading: rd("quoted-dear", "model-dear", "route-execute-dear"), prev: null });
  ok(ex.aboveBuy.length === 0 && ex.buy.length === 0 && ex.exempt.length === 3, "exempt kinds above the ceiling are never planned");
  const held = decide({ reading: rd("r1"), prev: null, hold: true });
  ok(held.aboveBuy.length === 0 && !Object.hasOwn(held.state.missing, "POST /api/r1"), "a held check buys nothing above the ceiling and remembers nothing");
  const legacy = decide({ reading: rd("r1"), prev: { missing: { "POST /api/r1": "above the ceiling" }, unreadable: 0 } });
  ok(slugsOf(legacy.aboveBuy).join() === "r1" && legacy.repeat.length === 1 && legacy.state.missing["POST /api/r1"] === "bought", "a route an older check left unbought above the ceiling is bought once now, and still pages");
  const legacy2 = decide({ reading: rd("r1"), prev: legacy.state });
  ok(legacy2.aboveBuy.length === 0, "and not again on the check after");
  ok(DEFAULT_ABOVE_MAX_ROUTES === 3 && DEFAULT_ABOVE_MAX_SPEND_USD === PRESENCE_ABOVE_CEILING_MAX_SPEND_USD && DEFAULT_MAX_SPEND_USD === PRESENCE_MAX_SPEND_USD, "the defaults are the shared plan's");
  const lines = logLines(one);
  ok(lines.some((l) => l === "  missing POST /api/r1 (above the ceiling)") && lines.includes("Routes above the ceiling to buy: 1.") && !lines.some((l) => DOLLAR_FIGURE.test(l)), `the log names the route and the count, never a figure (${lines.join(" | ")})`);
  ok(logLines(four).some((l) => l === "  left for a later check (no room under the caps above the ceiling beside the routes bought): POST /api/r3") && logLines(four).includes("Routes above the ceiling to buy: 3."), "a route that waits is named in the log");
  ok(logLines(lowCap).some((l) => /^Refusing 1 route\(s\) above the ceiling on their own: estimate over the cap\./.test(l)), "a refusal above the ceiling is logged in words");
}

// --- MCP tool listings: bought once per absence under their own cap --------------
{
  const mcpPricing = { endpoints: [row("cheap-a", "$0.010"), row("pdf-to-markdown", "$0.02"), row("weather-current", "$0.003"), row("render", "$0.01"), { slug: "memory-read", path: "/api/memory", method: "GET", price: "$0.001" }, row("us-macro-series", "$0.004")] };
  const http = mcpPricing.endpoints.map((r) => r.path);
  const all = [...http, ...mcpCatalogRows(mcpPricing).map((m) => m.path)];
  ok(mcpCatalogRows(mcpPricing).length === 5, "control: five MCP listings are live in this catalog (the stock listing is not)");
  const r2 = (keys) => reading([keys, keys], mcpPricing);
  const seen = decide({ reading: r2(all), prev: { missing: {}, unreadable: 0 } }).state;
  const noWeather = all.filter((k) => k !== "/mcp#weather.current");
  const first = decide({ reading: r2(noWeather), prev: seen });
  ok(first.mcpBuy.map((m) => m.slug).join() === "weather-current" && !first.mcpRefused && first.buy.length === 0, "a listing seen and now missing from every pass is planned for one buy, apart from the routes");
  const onePass = decide({ reading: reading([noWeather, all], mcpPricing), prev: seen });
  ok(onePass.mcpBuy.length === 0 && onePass.mcpMissing.length === 0, "missing from one pass only: not planned");
  const soon = decide({ reading: r2(noWeather), prev: first.state });
  ok(soon.mcpBuy.length === 0 && soon.mcpRepeat.length === 1 && soon.mcpAction === "none", "still missing on the next check: not bought again, no issue yet");
  const unread = decide({ reading: null, prev: soon.state });
  const second = decide({ reading: r2(noWeather), prev: unread.state, now: LATER });
  ok(second.mcpBuy.length === 0 && second.mcpAction === "open", "still missing a day later, an unreadable check between: its issue opens");
  const { mcpAbsentSince: _gone, ...older } = first.state;
  const aged = decide({ reading: r2(noWeather), prev: older });
  ok(aged.mcpAction === "none" && decide({ reading: r2(noWeather), prev: aged.state, now: LATER }).mcpAction === "open", "a state that holds no first-absent time starts it now and pages a day later");
  const back = decide({ reading: r2(all), prev: second.state, mcpOpenIssue: true });
  const gone = decide({ reading: r2(noWeather), prev: back.state });
  ok(back.mcpAction === "close" && gone.mcpBuy.map((m) => m.slug).join() === "weather-current", "seen listed again, then missing: bought once more");
  const never = decide({ reading: r2(http), prev: { missing: {}, unreadable: 0 } });
  ok(never.mcpBuy.length === 0 && never.notYetListed.length === 5, "a listing never seen in the feed is not planned");
  const held = decide({ reading: r2(noWeather), prev: seen, hold: true });
  ok(held.mcpBuy.length === 0 && held.mcpHeld.length === 1 && !held.state.mcpMissing.includes("MCP /mcp#weather.current"), "a held check buys no listing and does not remember it as missing");
  ok(decide({ reading: r2(noWeather), prev: held.state }).mcpBuy.length === 1, "so the check after buys it as new");
  const allGone = decide({ reading: r2(http), prev: seen });
  ok(allGone.mcpBuy.length === 5 && !allGone.mcpRefused, "every listing gone at once: each is bought once, under the derived cap (their list prices together)");
  ok(mcpCapUsd(mcpPricing, "") === 0.038 && mcpCapUsd(mcpPricing, undefined) === 0.038 && mcpCapUsd(mcpPricing, "0.5") === "0.5", "unset, the MCP cap is the live listings' list prices together");
  const lowCap = decide({ reading: r2(http), prev: seen, mcpMaxSpendUsd: "0.01" });
  ok(lowCap.mcpBuy.length === 0 && /over the cap/.test(lowCap.mcpRefused || "") && lowCap.state.mcpMissing.length === 5, "list prices together over the MCP cap refuse the whole MCP buy; the listings stay remembered, so they page");
  ok(decide({ reading: r2(noWeather), prev: seen, mcpMaxSpendUsd: "nope" }).mcpBuy.length === 0, "an MCP cap that is not a positive number refuses the buy");
  const exPricing = { endpoints: mcpPricing.endpoints.map((r) => (r.slug === "render" ? { ...r, pricedByModel: true } : r)) };
  const exSeen = decide({ reading: reading([all, all], exPricing), prev: { missing: {}, unreadable: 0 } }).state;
  const noRender = all.filter((k) => k !== "/mcp#browser.render");
  const ex = decide({ reading: reading([noRender, noRender], exPricing), prev: exSeen });
  ok(ex.mcpBuy.length === 0 && ex.mcpExempt.length === 1 && ex.mcpMissing.length === 1, "an exempt kind of listing is missing but never planned");
  ok(mcpBuyableSlugs(exPricing).has("weather-current") && !mcpBuyableSlugs(exPricing).has("render"), "mcpBuyableSlugs leaves the exempt listing out");
  const lines = logLines(first);
  ok(lines.includes("MCP tool listings to buy: 1 (weather.current).") && !lines.some((l) => DOLLAR_FIGURE.test(l)), `the log names the listing to buy, never a figure (${lines.filter((l) => /MCP/.test(l)).join(" | ")})`);
  ok(logLines(lowCap).some((l) => /^Refusing the MCP listing buy: estimate over the cap\./.test(l)), "a refused MCP buy is logged in words");
}

// --- run(): reads, logs, outputs; no figure anywhere -----------------------------
const pagesOf = (paths, extra = []) => {
  const items = paths.map((p) => ({ resource: `${TARGET}${p}`, accepts: [{ network: "eip155:8453" }] })).concat(extra);
  return { items, pagination: { total: items.length } };
};
const fetchFor = ({ pricing = PRICING, walks, failRegistry = false, failPricing = false }) => {
  let walk = -1;
  return async (url) => {
    if (url.endsWith("/api/pricing")) { if (failPricing) throw new Error("HTTP 503"); return pricing; }
    if (failRegistry) throw new Error("HTTP 502");
    if (/offset=0\b/.test(url)) walk++;
    return walks[Math.min(walk, walks.length - 1)];
  };
};
const dir = mkdtempSync(join(tmpdir(), "bazaar-presence-"));
// The outputs one run wrote: a reused output file holds every earlier run's too.
const lastRun = (out) => `slugs=${String(out).split(/^slugs=/m).at(-1)}`;
// The default validator stub: every read fails, so a route the feed lacks stays missing.
const unreadableValidator = async () => ({ ok: false, error: "stub" });
const runOnce = async (name, fetchJson, extraEnv = {}, validate = unreadableValidator) => {
  const lines = [];
  const env = { TARGET_URL: TARGET, STATE_FILE: join(dir, `${name}.json`), OUT_DIR: join(dir, name), GITHUB_OUTPUT: join(dir, `${name}.out`), ...extraEnv };
  const code = await run({ env, log: (m) => lines.push(String(m)), fetchJson, validate });
  const out = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, "utf8") : "";
  const body = existsSync(join(env.OUT_DIR, "body.md")) ? readFileSync(join(env.OUT_DIR, "body.md"), "utf8") : "";
  return { code, lines, out, body, env };
};
{
  const other = { resource: "https://other.example/api/cheap-a", accepts: [] };
  const a = await runOnce("a", fetchFor({ walks: [pagesOf(without("cheap-a", "quoted-one"), [other]), pagesOf(without("cheap-a", "quoted-one"))] }));
  ok(a.code === 0 && /^slugs=cheap-a$/m.test(a.out) && /^max_price=0\.01$/m.test(a.out) && /^action=none$/m.test(a.out), "run(): the missing route goes to slugs=, another host's row does not count as ours");
  ok(a.lines.some((l) => l.includes("/api/quoted-one") && l.includes("quoted")), "run(): an exempt missing route is named in the log with its reason");
  const realNowB = Date.now;
  Date.now = () => LATER;
  let b;
  try { b = await runOnce("a", fetchFor({ walks: [pagesOf(without("cheap-a", "quoted-one")), pagesOf(without("cheap-a", "quoted-one"))] }), { OPEN_ISSUE: "" }); } finally { Date.now = realNowB; }
  ok(/^slugs=$/m.test(lastRun(b.out)) && /^action=open$/m.test(b.out), "run(): the next check buys nothing and opens the issue");
  ok(b.body.includes("/api/cheap-a") && b.body.includes("/api/quoted-one"), "run(): the issue names both repeat misses");
  const u = await runOnce("u", fetchFor({ walks: [], failRegistry: true }));
  ok(u.code === 0 && /^slugs=$/m.test(u.out) && /^action=none$/m.test(u.out), "run(): an unreadable listing writes no slugs and does not page");
  const p = await runOnce("p", fetchFor({ walks: [pagesOf(ALL_PATHS)], failPricing: true }));
  ok(/^slugs=$/m.test(p.out), "run(): an unreadable catalog writes no slugs");
  const e = await runOnce("e", fetchFor({ walks: [pagesOf([]), pagesOf([])] }));
  ok(/^slugs=$/m.test(e.out) && e.lines.some((l) => /none of our routes/.test(l)), "run(): a listing holding none of our routes is no reading (never a mass buy)");
  const shortWalk = { items: [{ resource: `${TARGET}/api/cheap-b` }], pagination: { total: 5 } };
  const sw = await runOnce("sw", async (url) => (url.endsWith("/api/pricing") ? PRICING : /offset=0\b/.test(url) ? shortWalk : { items: [], pagination: { total: 5 } }));
  ok(/^slugs=$/m.test(sw.out), "run(): a walk that stops short of the total is unreadable, never a miss");
  const cap = await runOnce("cap", fetchFor({ walks: [pagesOf(without("cheap-a", "cheap-b")), pagesOf(without("cheap-a", "cheap-b"))] }), { MAX_SPEND_USD: "0.01" });
  ok(/^slugs=$/m.test(cap.out) && cap.lines.some((l) => /Refusing the buy/.test(l)), "run(): over the per-run cap, nothing is written to buy");
  const slow = async (url) => (url.endsWith("/api/pricing") ? PRICING : new Promise(() => {}));
  const t0 = Date.now();
  const dl = [];
  for (let i = 0; i < UNREADABLE_PAGE_AFTER; i++) dl.push(await runOnce("dl", slow, { READ_DEADLINE_MS: "40" }));
  ok(Date.now() - t0 < 5000, "run(): a reading that never completes ends at the deadline");
  ok(dl.every((x) => x.code === 0 && /^slugs=$/m.test(x.out)) && dl[0].lines.some((l) => /deadline/.test(l)), "run(): a slow listing counts as unreadable and buys nothing");
  ok(JSON.parse(readFileSync(dl[0].env.STATE_FILE, "utf8")).unreadable === UNREADABLE_PAGE_AFTER, "run(): the state is saved and the unreadable streak grows on each slow check");
  ok(/^action=none$/m.test(dl[0].out) && /^action=open$/m.test(lastRun(dl.at(-1).out)), "run(): the third slow check in a row pages");
  const st = await runOnce("st", async (url) => { if (url.endsWith("/api/pricing")) return PRICING; throw new Error("https://x.example/ answered 503"); });
  ok(!st.lines.some((l) => /\b[45]\d\d\b|answered|x\.example/.test(l)), "run(): no log line carries an HTTP status or an upstream message");
  // Lost state, an issue open listing cheap-a: no rebuy, update, never close.
  const issueFile = join(dir, "issue.md");
  writeFileSync(issueFile, "intro\n\n- `POST /api/cheap-a`: a buy was sent on the check before\n");
  const lost = await runOnce("lost", fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), { OPEN_ISSUE: "7", OPEN_ISSUE_BODY_FILE: issueFile });
  ok(/^slugs=$/m.test(lost.out) && /^action=update$/m.test(lost.out), "run(): lost state with the issue listing the route buys nothing and updates");
  const noBody = await runOnce("nobody", fetchFor({ walks: [pagesOf(without("cheap-b")), pagesOf(without("cheap-b"))] }), { OPEN_ISSUE: "7", OPEN_ISSUE_BODY_FILE: join(dir, "absent.md") });
  ok(/^slugs=$/m.test(noBody.out) && /^action=none$/m.test(noBody.out), "run(): lost state with an unreadable issue body buys nothing and closes nothing");
  const holdRun = await runOnce("hold", fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), { HOLD_BUY: "1" });
  ok(/^slugs=$/m.test(holdRun.out), "run(): HOLD_BUY=1 writes no slugs");
  const ab = await runOnce("ab", fetchFor({ walks: [pagesOf(without("report", "cheap-a")), pagesOf(without("report", "cheap-a"))] }));
  ok(/^slugs=cheap-a$/m.test(ab.out) && /^above_slugs=report$/m.test(ab.out) && /^above_max_price=0\.85$/m.test(ab.out) && new RegExp(`^above_cap=${DEFAULT_ABOVE_MAX_SPEND_USD}$`, "m").test(ab.out) && /^mcp_slugs=$/m.test(ab.out) && /^mcp_cap=$/m.test(ab.out),
    `run(): the route above the ceiling goes to above_slugs= with its own cap, apart from slugs= (${ab.out.replace(/\n/g, " ")})`);
  ok(/^above_slugs=$/m.test(a.out) && /^above_cap=$/m.test(a.out), "run(): with nothing above the ceiling to buy, no cap is written");
  const abSet = await runOnce("abset", fetchFor({ walks: [pagesOf(without("report")), pagesOf(without("report"))] }), { ABOVE_MAX_SPEND_USD: "0.5" });
  ok(/^above_slugs=$/m.test(abSet.out) && abSet.lines.some((l) => /^Refusing 1 route\(s\) above the ceiling on their own/.test(l)), "run(): ABOVE_MAX_SPEND_USD under the route's price refuses it");
  const offMain = await runOnce("offmain", fetchFor({ walks: [pagesOf(without("report")), pagesOf(without("report"))] }), { HOLD_BUY: "1" });
  ok(/^above_slugs=$/m.test(offMain.out) && /^mcp_slugs=$/m.test(offMain.out), "run(): HOLD_BUY=1 (a run off main, or a pass queued) writes no list for any buy");
  const all = [a, b, u, p, e, sw, cap, st, lost, noBody, holdRun, ab, abSet, offMain, ...dl];
  const leaks = all.flatMap((r) => r.lines.concat(r.body.split("\n"))).filter((l) => DOLLAR_FIGURE.test(l));
  ok(leaks.length === 0, `no log line or issue body carries a dollar figure${leaks.length ? `: ${leaks.join(" | ")}` : ""}`);
  ok(!logLines(decide({ reading: reading([without("cheap-a"), without("cheap-a")]), prev: null })).some((l) => /0\.0\d/.test(l)), "no log line carries a price");
}

// --- the feed lags CDP's index: the validator is asked before a route is missing ---
{
  const NOW = Date.parse("2026-11-26T22:00:00Z");
  const recent = "2026-11-26T21:26:00.012Z";
  // A validator stub over the real request and parsing (validateOne with an injected fetch).
  const cdp = (byPath) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const { resource, method } = JSON.parse(init.body);
      const path = new URL(resource).pathname;
      calls.push({ url, path, method });
      const v = byPath[path] ?? "unreadable";
      if (v === "unreadable") return new Response("upstream busy", { status: 503 });
      if (v && typeof v === "object") return Response.json({ valid: v.valid, preflight: v.valid ? [] : [{ check: "returns402", passed: false }], index: { active: true, lastCrawledAt: v.crawl } });
      if (v === "invalid") return Response.json({ valid: false, preflight: [{ check: "returns402", passed: false }], index: { active: false } });
      if (v === "not-indexed") return Response.json({ valid: true, preflight: [], index: { active: false } });
      return Response.json({ valid: true, preflight: [], index: { active: true, lastCrawledAt: v } });
    };
    const validate = (endpoint, opts) => validateOne(endpoint, { ...opts, fetchImpl });
    return { validate, calls };
  };
  ok(indexedRecently({ ok: true, valid: true, indexed: true, lastCrawledAt: recent }, NOW) !== null, "indexedRecently: indexed and crawled minutes ago counts");
  const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toISOString();
  ok(FEED_LAG_GRACE_MS === 6 * 3_600_000, "the feed's lag grace is six hours");
  ok(indexedRecently({ ok: true, valid: true, indexed: true, lastCrawledAt: hoursAgo(2) }, NOW) !== null, "indexedRecently: a crawl 2 h ago is inside the grace");
  ok(indexedRecently({ ok: true, valid: true, indexed: true, lastCrawledAt: hoursAgo(7) }, NOW) === null, "indexedRecently: a crawl 7 h ago is outside the grace");
  ok(indexedRecently({ ok: true, valid: false, indexed: true, lastCrawledAt: hoursAgo(1) }, NOW) === null, "indexedRecently: an invalid route never counts, however fresh its crawl");
  ok(indexedRecently({ ok: true, valid: true, indexed: true, lastCrawledAt: null }, NOW) === null && indexedRecently({ ok: true, indexed: false, lastCrawledAt: recent }, NOW) === null && indexedRecently({ ok: false }, NOW) === null, "indexedRecently: no crawl date, not indexed, or a failed read never counts");
  ok(indexedRecently({ ok: true, valid: true, indexed: true, lastCrawledAt: new Date(NOW + 60_000).toISOString() }, NOW) === null, "indexedRecently: a crawl date in the future does not count");

  const walks = [pagesOf(without("cheap-a", "cheap-b", "at-ceiling")), pagesOf(without("cheap-a", "cheap-b", "at-ceiling"))];
  const v = cdp({ "/api/cheap-a": recent, "/api/cheap-b": "not-indexed", "/api/at-ceiling": "unreadable" });
  const realNow = Date.now;
  Date.now = () => NOW;
  let f1, f2, f3;
  try {
    f1 = await runOnce("feed", fetchFor({ walks }), {}, v.validate);
    // The next check: the same feed, the same validator answers.
    f2 = await runOnce("feed", fetchFor({ walks }), { OPEN_ISSUE: "" }, v.validate);
    // A day later, the same feed: the real misses are a day old.
    // (Its own copy of the state and its own validator stub, so the checks
    // below read the first two runs only.)
    writeFileSync(join(dir, "feed3.json"), readFileSync(join(dir, "feed.json")));
    Date.now = () => NOW + 25 * 3_600_000;
    f3 = await runOnce("feed3", fetchFor({ walks }), { OPEN_ISSUE: "" }, cdp({ "/api/cheap-a": recent, "/api/cheap-b": "not-indexed", "/api/at-ceiling": "unreadable" }).validate);
  } finally { Date.now = realNow; }
  ok(/^slugs=cheap-b,at-ceiling$/m.test(f1.out), `absent and validator-indexed is not bought; not-indexed and unreadable are bought as before (${f1.out.match(/^slugs=.*$/m)?.[0]})`);
  ok(!Object.hasOwn(JSON.parse(readFileSync(f1.env.STATE_FILE, "utf8")).missing, "POST /api/cheap-a"), "an indexed route is not remembered as missing");
  ok(f1.lines.some((l) => l === "  indexed by CDP 34 min ago, not yet in the public feed: POST /api/cheap-a"), "the indexed route is named in the log with its crawl's age");
  ok(!f1.lines.some((l) => /^  missing POST \/api\/cheap-a/.test(l)) && f1.lines.some((l) => /^  missing POST \/api\/cheap-b/.test(l)) && f1.lines.some((l) => /^  missing POST \/api\/at-ceiling/.test(l)), "the log names the real misses as missing, never the indexed route");
  ok(v.calls.every((c) => c.url === "https://api.cdp.coinbase.com/platform/v2/x402/validate" && c.method === "POST") && v.calls.length === 6 && new Set(v.calls.map((c) => c.path)).size === 3, `only the routes the feed lacks are asked (${v.calls.length} calls)`);
  ok(/^action=none$/m.test(lastRun(f2.out)), "two checks in a row minutes apart do not page: the absence is not a day old");
  ok(/^action=open$/m.test(lastRun(f3.out)) && f3.body.includes("/api/cheap-b") && f3.body.includes("/api/at-ceiling") && !f3.body.includes("/api/cheap-a"), "a day later the real misses page, never the route that was indexed");
  ok(/^slugs=$/m.test(lastRun(f2.out)), "a real miss is bought once per absence, not again on the next check");
  ok(![...f1.lines, ...f2.lines, ...f2.body.split("\n")].some((l) => /\b[45]\d\d\b|upstream busy|\$\s?\d/.test(l)), "no log line carries the validator's status, its message or a dollar figure");

  // The grace end to end: 2 h ago pending, 7 h ago and a future crawl missing and bought.
  Date.now = () => NOW;
  let g;
  try { g = await runOnce("grace", fetchFor({ walks }), {}, cdp({ "/api/cheap-a": hoursAgo(7), "/api/cheap-b": hoursAgo(2), "/api/at-ceiling": new Date(NOW + 30 * 60_000).toISOString() }).validate); } finally { Date.now = realNow; }
  ok(/^slugs=cheap-a,at-ceiling$/m.test(g.out), `a crawl 7 h ago or in the future is missing and bought; 2 h ago is pending (${g.out.match(/^slugs=.*$/m)?.[0]})`);
  ok(g.lines.includes("  indexed by CDP 120 min ago, not yet in the public feed: POST /api/cheap-b") && !g.lines.some((l) => /indexed by CDP .*(cheap-a|at-ceiling)/.test(l)), "only the crawl inside the grace is logged as pending the feed");
  const gState = JSON.parse(readFileSync(g.env.STATE_FILE, "utf8")).missing;
  ok(gState["POST /api/cheap-a"] === "bought" && gState["POST /api/at-ceiling"] === "bought" && !Object.hasOwn(gState, "POST /api/cheap-b"), "the state remembers the real misses as bought, the pending route not at all");

  // An INVALID route the validator still shows indexed with a fresh crawl: missing and bought.
  Date.now = () => NOW;
  let inv;
  try { inv = await runOnce("invalid", fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), {}, cdp({ "/api/cheap-a": { valid: false, crawl: hoursAgo(1) } }).validate); } finally { Date.now = realNow; }
  ok(/^slugs=cheap-a$/m.test(inv.out) && !inv.lines.some((l) => /indexed by CDP/.test(l)), "a route the validator calls invalid is missing and bought even when indexed with a fresh crawl");

  // The grace also counts from the first check that found the route absent.
  const absentFor = async (name, sinceHours, prevMissing = {}) => {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ v: 1, missing: prevMissing, unreadable: 0, absentSince: { "POST /api/cheap-a": hoursAgo(sinceHours) } }));
    Date.now = () => NOW;
    try { return await runOnce(name, fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), { OPEN_ISSUE: "" }, cdp({ "/api/cheap-a": hoursAgo(0.5) }).validate); } finally { Date.now = realNow; }
  };
  const long = await absentFor("since7", 7);
  ok(/^slugs=cheap-a$/m.test(long.out) && !long.lines.some((l) => /indexed by CDP/.test(l)), "first absent 7 h ago with a fresh crawl: missing and bought (a re-crawled route is not pending forever)");
  ok(JSON.parse(readFileSync(long.env.STATE_FILE, "utf8")).absentSince["POST /api/cheap-a"] === hoursAgo(7), "the first-absent time is kept, not reset, while the route stays absent");
  const longRepeat = await absentFor("since7r", 7, { "POST /api/cheap-a": "bought" });
  ok(/^action=none$/m.test(longRepeat.out) && longRepeat.lines.includes("  still missing POST /api/cheap-a (absent 7 h; pages once absent 24 h)"), "first absent 7 h ago and missing on the check before: a repeat miss, not yet paged, and the log says when it will be");
  const dayRepeat = await absentFor("since25r", 25, { "POST /api/cheap-a": "bought" });
  ok(/^action=open$/m.test(dayRepeat.out) && dayRepeat.body.includes("/api/cheap-a") && dayRepeat.lines.includes("  still missing POST /api/cheap-a (absent 25 h; pages)"), "first absent 25 h ago and missing on the check before: paged as a repeat miss");
  const short = await absentFor("since1", 1);
  ok(/^slugs=$/m.test(short.out) && short.lines.includes("  indexed by CDP 30 min ago, not yet in the public feed: POST /api/cheap-a"), "first absent 1 h ago with a fresh crawl: pending the feed, not bought");
  // A first absence is recorded at the check's time; a route back in the feed is dropped.
  const firstSeen = JSON.parse(readFileSync(f1.env.STATE_FILE, "utf8")).absentSince || {};
  ok(firstSeen["POST /api/cheap-a"] === new Date(NOW).toISOString() && Object.keys(firstSeen).length === 3, "a route first found absent is recorded at that check's time");
  const back = decide({ reading: reading([ALL_PATHS, ALL_PATHS]), prev: { missing: {}, unreadable: 0, absentSince: { "POST /api/cheap-a": hoursAgo(1) } }, now: NOW });
  ok(Object.keys(back.state.absentSince).length === 0, "a route back in the feed leaves the first-absent record");
  const future = decide({ reading: reading([without("cheap-a"), without("cheap-a")]), prev: { missing: {}, unreadable: 0, absentSince: { "POST /api/cheap-a": new Date(NOW + 86_400_000).toISOString() } }, now: NOW, pendingFeed: new Map([["POST /api/cheap-a", 60_000]]) });
  ok(future.state.absentSince["POST /api/cheap-a"] === new Date(NOW).toISOString(), "a first-absent time in the future is not kept");
  const unr = decide({ reading: null, prev: { missing: {}, unreadable: 0, absentSince: { "POST /api/cheap-a": hoursAgo(3) } }, now: NOW });
  ok((unr.state.absentSince || {})["POST /api/cheap-a"] === hoursAgo(3), "an unreadable check keeps the first-absent record");

  // The route bought on the check before, indexed now (the case the feed lag made): not paged.
  writeFileSync(join(dir, "lag.json"), JSON.stringify({ v: 1, missing: { "POST /api/cheap-a": "bought" }, unreadable: 0 }));
  Date.now = () => NOW;
  let lag;
  try { lag = await runOnce("lag", fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), { OPEN_ISSUE: "12" }, cdp({ "/api/cheap-a": recent }).validate); } finally { Date.now = realNow; }
  ok(/^action=close$/m.test(lag.out) && /^slugs=$/m.test(lag.out), "a route bought before and indexed now is not a repeat miss: no page, no buy, the issue closes");

  // An unreadable validator leaves every route missing as today.
  const un = await runOnce("vun", fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), {}, cdp({}).validate);
  ok(/^slugs=cheap-a$/m.test(un.out), "a validator that cannot be read never excuses a route: it is bought as before");
  const thrown = await runOnce("vthrow", fetchFor({ walks: [pagesOf(without("cheap-a")), pagesOf(without("cheap-a"))] }), {}, async () => { throw new Error("boom"); });
  ok(/^slugs=cheap-a$/m.test(thrown.out), "a validator call that throws counts as unreadable: the route stays missing");

  // The per-run cap: only VALIDATE_MAX_PER_RUN routes are asked, the ones missing before first.
  const many = { endpoints: Array.from({ length: VALIDATE_MAX_PER_RUN + 5 }, (_, i) => row(`r${String(i).padStart(2, "0")}`, "$0.010")) };
  const manyPrev = { missing: { "POST /api/r29": "bought" }, unreadable: 0 };
  const asked = [];
  // A fixed clock and fixed crawl times: the outcome never depends on how fast the run goes.
  const capRun = await feedPendingRoutes({ reading: reading([["/api/r00"], ["/api/r00"]], many), prev: manyPrev, target: TARGET, now: () => NOW, validate: async (e) => { asked.push(e.path); return { ok: true, valid: true, indexed: true, lastCrawledAt: hoursAgo(1) }; } });
  ok(asked.length === VALIDATE_MAX_PER_RUN && capRun.skipped === many.endpoints.length - 1 - VALIDATE_MAX_PER_RUN && capRun.pending.size === VALIDATE_MAX_PER_RUN, `the validator is asked about at most ${VALIDATE_MAX_PER_RUN} routes per run (${asked.length} asked, ${capRun.skipped} skipped)`);
  ok(asked[0] === "/api/r29" && !asked.includes("/api/r00"), "a route missing on the check before is asked first; a route in the feed is never asked");
  const dCap = decide({ reading: reading([["/api/r00"], ["/api/r00"]], many), prev: null, pendingFeed: capRun.pending, maxRoutes: 100, maxSpendUsd: 100 });
  ok(dCap.newlyMissing.length === many.endpoints.length - 1 - VALIDATE_MAX_PER_RUN, "a route past the cap stays missing");
  // A crawl CDP made while the run was asking (after the run began, before the answer) is fresh, not in the future.
  let tick = NOW;
  const during = await feedPendingRoutes({ reading: reading([without("cheap-a"), without("cheap-a")]), target: TARGET, now: () => tick, validate: async () => { tick += 5_000; return { ok: true, valid: true, indexed: true, lastCrawledAt: new Date(tick - 1_000).toISOString() }; } });
  ok(during.pending.get("POST /api/cheap-a") === 1_000, `a crawl made while the run was asking is pending, aged from the answer (${during.pending.get("POST /api/cheap-a")} ms)`);
  // A deadline already passed: nothing asked, every absent route stays missing.
  const late = await feedPendingRoutes({ reading: reading([["/api/r00"], ["/api/r00"]], many), target: TARGET, deadlineAt: 1, validate: async () => { throw new Error("must not be called"); } });
  ok(late.asked === 0 && late.pending.size === 0 && late.unreadable === VALIDATE_MAX_PER_RUN, "past the deadline the validator is not asked and nothing is excused");
  ok((await feedPendingRoutes({ reading: null, target: TARGET, validate: async () => { throw new Error("no"); } })).asked === 0, "an unreadable listing asks the validator nothing");
}

// --- the CLI end to end against a loopback stub --------------------------------
{
  let walk = -1;
  const srv = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    res.setHeader("content-type", "application/json");
    if (u.pathname === "/api/pricing") return res.end(JSON.stringify(PRICING));
    if (u.pathname === "/discovery") {
      if (u.searchParams.get("offset") === "0") walk++;
      const items = without("cheap-b").map((p) => ({ resource: `http://127.0.0.1:${srv.address().port}${p}` }));
      return res.end(JSON.stringify({ items, pagination: { total: items.length } }));
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const out = join(dir, "cli.out");
  const child = spawn(process.execPath, [fileURLToPath(new URL("bazaar-presence.js", import.meta.url))], {
    env: { ...process.env, TARGET_URL: `http://127.0.0.1:${port}`, BAZAAR_REGISTRY_URL: `http://127.0.0.1:${port}/discovery`, BAZAAR_VALIDATE_URL: `http://127.0.0.1:${port}/validate`, STATE_FILE: join(dir, "cli.json"), OUT_DIR: join(dir, "cli"), GITHUB_OUTPUT: out },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (b) => { stdout += b; });
  child.stderr.on("data", (b) => { stdout += b; });
  const code = await new Promise((r) => child.on("exit", r));
  srv.close();
  const o = existsSync(out) ? readFileSync(out, "utf8") : "";
  ok(code === 0 && /^slugs=cheap-b$/m.test(o), `the CLI writes the one missing slug (exit ${code})`);
  ok(walk >= 1, `the CLI walks the listing at least twice (${walk + 1})`);
  ok(JSON.parse(readFileSync(join(dir, "cli.json"), "utf8")).missing["POST /api/cheap-b"] === "bought", "the CLI writes the state for the next check");
  ok(!DOLLAR_FIGURE.test(stdout), "the CLI's output carries no dollar figure");
}

// --- the fallback schedule (scripts/lib/presence-fallback.js) ---------------------
{
  const NOW = Date.parse("2026-12-10T12:43:00Z");
  const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
  const fb = { event: "schedule", schedule: FALLBACK_CRON, currentId: 9, now: NOW };
  ok(fallbackDue({ ...fb, event: "schedule", schedule: "11 2-22/4 * * *", runs: [] }).due && fallbackDue({ ...fb, event: "workflow_dispatch", schedule: "", runs: [{ id: 1, createdAt: ago(0.1), status: "completed", presenceRan: true }] }).due, "a run on the main schedule or dispatched by hand always checks");
  ok(!fallbackDue({ ...fb, runs: [{ id: 1, createdAt: ago(2), status: "completed", presenceRan: true }] }).due, "a fallback run within 5 hours of a check does not check");
  ok(fallbackDue({ ...fb, runs: [{ id: 1, createdAt: ago(5.2), status: "completed", presenceRan: true }] }).due, "a fallback run more than 5 hours after the last check checks");
  ok(fallbackDue({ ...fb, runs: [{ id: 1, createdAt: ago(1), status: "completed", presenceRan: false }, { id: 2, createdAt: ago(3), status: "completed", presenceRan: null }] }).due, "a run whose presence job was skipped or not read is not a check");
  ok(!fallbackDue({ ...fb, runs: [{ id: 1, createdAt: ago(0.5), status: "in_progress", presenceRan: null }] }).due, "a run still going counts as a check");
  ok(fallbackDue({ ...fb, runs: [{ id: 9, createdAt: ago(0), status: "in_progress", presenceRan: null }] }).due, "this run itself is not a check");
  ok(fallbackDue({ ...fb, runs: null }).due, "unreadable earlier runs read as due");
}

// --- the workflow's wiring ---------------------------------------------------------
{
  const src = read(".github/workflows/bazaar-presence.yml");
  const wf = load(src);
  const crons = (wf.on?.schedule || []).map((s) => s.cron);
  // The main schedule, and the hourly fallback that checks only when no run
  // has checked within FALLBACK_MAX_AGE_HOURS (scripts/lib/presence-fallback.js).
  ok(crons.length === 2 && crons[1] === FALLBACK_CRON && /^\d+ \* \* \* \*$/.test(FALLBACK_CRON) && crons[0].split(/\s+/)[0] !== FALLBACK_CRON.split(" ")[0], `the main schedule and the hourly fallback at a minute of its own (${crons.join(" | ")})`);
  {
    const busy = wf.jobs?.busy || {};
    const due = (busy.steps || []).find((s) => s.id === "due") || {};
    ok(/^node scripts\/bazaar-presence-due\.js\s*$/.test(due.run || "") && /github\.event\.schedule/.test(due.env?.EVENT_SCHEDULE || "") && /github\.event_name/.test(due.env?.EVENT_NAME || "") && !due.if && !due["continue-on-error"], "the busy job reads whether this run's check is due from the schedule that started it");
    ok(/steps\.due\.outputs\.due/.test(busy.outputs?.due || "") && /needs\.busy\.outputs\.due != 'false'/.test(wf.jobs?.presence?.if || "") && /needs\.busy\.outputs\.busy == 'false'/.test(wf.jobs?.presence?.if || ""), "the presence job runs only when the check is due (an unread answer is due) and no keep-alive pass is busy");
    const at = (busy.steps || []).findIndex((s) => s.id === "due");
    ok(at > (busy.steps || []).findIndex((s) => String(s.uses || "").startsWith("actions/checkout@")), "the due step runs after the checkout");
  }
  const hours = String(crons[0] || "").split(/\s+/)[1] || "";
  const m = hours.match(/^(\d+)-(\d+)\/(\d+)$|^\*\/(\d+)$/);
  const step = m ? Number(m[3] || m[4]) : 0;
  ok(step >= 2 && step <= 6 && String(crons[0]).split(/\s+/).slice(2).join(" ") === "* * *", `every few hours, every day (${crons[0]})`);
  ok("workflow_dispatch" in (wf.on || {}), "it can be dispatched");
  const jobs = Object.entries(wf.jobs || {});
  ok(jobs.every(([, j]) => !j.strategy), "no job has a strategy or matrix");
  ok(!/\$\{\{\s*matrix\./.test(src) && !/^\s*matrix:/m.test(src), "the workflow uses no matrix");
  ok(jobs.every(([, j]) => Number.isInteger(j["timeout-minutes"]) && j["timeout-minutes"] <= 120), "every job is bounded");
  const buyers = jobs.filter(([, j]) => (j.steps || []).some((s) => /refresh-bazaar\.js/.test(s.run || "")));
  ok(buyers.length === 1, "exactly one job buys");
  const [, job] = buyers[0] || [null, {}];
  const buySteps = (job.steps || []).filter((s) => /refresh-bazaar\.js/.test(s.run || ""));
  ok(buySteps.length === 3, "three steps buy, each in one process: the routes, the routes above the ceiling, the MCP listings");
  const buy = buySteps.find((s) => s.id === "buy") || {};
  const buyAbove = buySteps.find((s) => s.id === "buy_above") || {};
  const buyMcp = buySteps.find((s) => s.id === "buy_mcp") || {};
  ok(buySteps.every((s) => (s.run.match(/node scripts\/refresh-bazaar\.js/g) || []).length === 1), "each buy step runs refresh-bazaar.js once");
  // Each takes its own list from the check, so no route or listing is in two buys.
  ok(/^\$\{\{\s*steps\.check\.outputs\.slugs\s*\}\}$/.test(buy.env?.SLUGS || "") && /^\$\{\{\s*steps\.check\.outputs\.above_slugs\s*\}\}$/.test(buyAbove.env?.SLUGS || "") && /^\$\{\{\s*steps\.check\.outputs\.mcp_slugs\s*\}\}$/.test(buyMcp.env?.SLUGS || ""), "each buy takes its own explicit list from the check");
  ok(buyAbove.env?.MODE === "missing" && buyAbove.env?.REQUIRE_SLUGS === "1" && buyAbove.env?.BATCH_COUNT === "1" && buyAbove.env?.PAY_NETWORK === "base" && /steps\.check\.outputs\.above_max_price/.test(buyAbove.env?.MAX_PRICE_USD || ""), "the buy above the ceiling is MODE=missing with REQUIRE_SLUGS=1 in one batch, each signature held to its dearest planned route");
  ok(/^\$\{\{\s*steps\.check\.outputs\.above_cap\s*\}\}$/.test(buyAbove.env?.MAX_SPEND_USD || "") && /\[ -n "\$MAX_SPEND_USD" \] \|\| \{[^}]*exit 1; \}/.test(buyAbove.run || ""), "the buy above the ceiling signs no more than its own cap, and refuses to run with no cap (refresh-bazaar.js would fall back to its own)");
  ok(buyMcp.env?.MODE === "mcp" && buyMcp.env?.PAY_NETWORK === "base" && /^\$\{\{\s*steps\.check\.outputs\.mcp_cap\s*\}\}$/.test(buyMcp.env?.MAX_SPEND_USD || "") && /\[ -n "\$MAX_SPEND_USD" \] \|\| \{[^}]*exit 1; \}/.test(buyMcp.run || ""), "the MCP listing buy is MODE=mcp on Base under the check's MCP cap, refused with none");
  ok(!buy.env?.MAX_SPEND_USD && /vars\.BAZAAR_PRESENCE_MAX_USD/.test(job.env?.MAX_SPEND_USD || ""), "the route buy signs no more than the per-run cap (the job's MAX_SPEND_USD)");
  ok(/vars\.BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD\s*\}\}$/.test(job.env?.ABOVE_MAX_SPEND_USD || "") && job.env?.ABOVE_MAX_ROUTES === String(DEFAULT_ABOVE_MAX_ROUTES) && /vars\.BAZAAR_PRESENCE_MCP_MAX_USD\s*\}\}$/.test(job.env?.MCP_MAX_SPEND_USD || ""), "the caps above the ceiling and for the MCP listings are their repo variables as given (empty: the script's default) and the fixed route count");
  for (const [name, s] of [["the buy above the ceiling", buyAbove], ["the MCP listing buy", buyMcp]]) {
    ok(/!cancelled\(\)/.test(s.if || "") && /steps\.check\.outcome == 'success'/.test(s.if || "") && /steps\.install\.outcome == 'success'/.test(s.if || "") && !/always\(\)/.test(s.if || ""), `${name} runs after a failed route buy, never after a failed check or install or a cancel`);
    ok(s.env?.BURNER_KEY === "${{ secrets.BURNER_KEY }}", `${name} holds the key in its own step`);
    ok(Number.isInteger(s["timeout-minutes"]), `${name} is bounded`);
  }
  // Only the buy steps meet the key.
  ok((job.steps || []).filter((s) => JSON.stringify(s).includes("secrets.BURNER_KEY")).length === 3 && !JSON.stringify(job.env || {}).includes("secrets."), "only the three buy steps hold the burner key");
  ok(job.concurrency?.group === "bazaar-keepalive" && job.concurrency?.["cancel-in-progress"] === false, "the buying job shares the keep-alive concurrency group and never cancels");
  // Two overlapping checks never buy at once: the one job that buys holds the
  // group for all three buys, and no other job of this workflow joins it or holds the key.
  ok(jobs.filter(([, j]) => j.concurrency).length === 1 && jobs.filter(([, j]) => JSON.stringify(j).includes("secrets.BURNER_KEY")).length === 1 && !wf.concurrency, "only the buying job holds a place in the group and the key; the workflow holds none of its own");
  ok(load(read(".github/workflows/bazaar-mcp-listings.yml")).jobs.buy.concurrency?.group === "bazaar-keepalive", "the MCP listings pass buys in the same group");
  for (const f of ["bazaar-keepalive.yml", "bazaar-keepalive-tail.yml"]) {
    ok(load(read(`.github/workflows/${f}`)).concurrency?.group === "bazaar-keepalive", `${f} is in the same group`);
  }
  ok(buy.env?.MODE === "missing" && buy.env?.REQUIRE_SLUGS === "1" && buy.env?.BATCH_COUNT === "1", "the buy is MODE=missing with REQUIRE_SLUGS=1 in one batch");
  ok(/steps\.check\.outputs\.slugs/.test(buy.env?.SLUGS || "") && /steps\.check\.outputs\.slugs != ''/.test(buy.if || ""), "the buy takes the check's explicit slugs and runs only when there are some");
  ok(/steps\.check\.outputs\.max_price/.test(buy.env?.MAX_PRICE_USD || ""), "each signature is held to the dearest planned route");
  ok(/^\$\{\{\s*vars\.BAZAAR_PRESENCE_MAX_USD\s*\|\|\s*'2'\s*\}\}$/.test(job.env?.MAX_SPEND_USD || ""), "the per-run cap is the repo variable, default 2");
  ok(job.env?.MAX_ROUTES === "10", "the route cap is ten");
  ok(buy.env?.PAY_NETWORK === "base", "the buy settles on Base");
  const check = (job.steps || []).find((s) => s.id === "check") || {};
  ok(/scripts\/bazaar-presence\.js/.test(check.run || "") && (job.steps || []).indexOf(check) < (job.steps || []).indexOf(buy), "the check runs before the buy");
  ok(/select\(\.title == env\.TITLE\)/.test(check.run || "") && job.env?.TITLE === ISSUE_TITLE, "the issue lookup keeps only the exact title");
  const restore = (job.steps || []).find((s) => /actions\/cache\/restore@[0-9a-f]{40}/.test(s.uses || ""));
  const save = (job.steps || []).find((s) => /actions\/cache\/save@[0-9a-f]{40}/.test(s.uses || ""));
  ok(restore && save && restore.with?.path === save.with?.path && /run_id/.test(save.with?.key || ""), "the state is restored and saved through the pinned cache action");
  ok(/always\(\)/.test(save?.if || "") && /steps\.check\.outcome == 'success'/.test(save?.if || ""), "the state is saved after a failed buy too, never after a failed check");
  const markIdx = (job.steps || []).findIndex((s) => /--mark-buy-failed/.test(s.run || ""));
  const mark = job.steps?.[markIdx];
  const saveIdx = (job.steps || []).indexOf(save);
  const buyIdx = (job.steps || []).findIndex((s) => s.id === "buy_above");
  ok(markIdx > buyIdx && markIdx < saveIdx, "a failed buy is recorded after the buys and before the state is saved");
  ok(/always\(\)/.test(mark?.if || "") && /steps\.check\.outcome == 'success'/.test(mark?.if || "") && /refs\/heads\/main/.test(mark?.if || "") && /steps\.buy\.outcome != 'success'/.test(mark?.if || "") && /steps\.buy_above\.outcome != 'success'/.test(mark?.if || ""), "it runs on main when a planned route buy or buy above the ceiling did not succeed");
  ok(!JSON.stringify(mark || {}).includes("secrets."), "the record step holds no secret");
  // The issues are filed by the page job, which installs nothing, from the
  // check's outputs; the buying job's token only reads.
  const page = wf.jobs?.page || {};
  const issue = (page.steps || []).find((s) => /node scripts\/check-issue\.js --title "\$TITLE"/.test(s.run || "")) || {};
  ok(/node scripts\/check-issue\.js --title "\$TITLE" --body-file out\/body\.md/.test(issue.run || "") && !/gh issue create/.test(issue.run || "") && page.env?.TITLE === ISSUE_TITLE, "the issue is the fixed title and the check's body");
  ok(/always\(\)/.test(issue.if || "") && page.needs === "presence" && page.if === "always() && needs.presence.outputs.checked == 'success'" && job.outputs?.checked === "${{ steps.check.outcome }}", "the issue step runs after a failed buy too, never after a failed check");
  ok(job.outputs?.body === "${{ steps.check.outputs.body }}" && /cat out\/body\.md/.test(check.run || "") && /GITHUB_OUTPUT/.test(check.run || "") && /CHECK_BODY: \$\{\{ needs\.presence\.outputs\.body \}\}/.test(src), "the body the check wrote reaches the page job as the check step's own output");
  ok(!(job.steps || []).some((s) => /gh issue (edit|close|comment)|check-issue\.js|adopt-issue-titles\.js/.test(s.run || "")) && JSON.stringify(job.permissions) === JSON.stringify({ contents: "read", issues: "read", actions: "read" }), "the buying job writes no issue and its token only reads");
  const busy = wf.jobs?.busy;
  ok(job.needs === "busy" && /needs\.busy\.outputs\.busy == 'false'/.test(job.if || ""), "the buying job waits out a running or queued keep-alive pass");
  ok(/bazaar-keepalive\.yml/.test(busy?.steps?.[0]?.run || "") && /bazaar-keepalive-tail\.yml/.test(busy?.steps?.[0]?.run || ""), "the busy check reads both keep-alive workflows");
  ok(!busy?.concurrency, "the busy check itself holds no place in the group");
  const runs = jobs.flatMap(([, j]) => (j.steps || []).map((s) => s.run || "")).join("\n");
  ok(!/\$\{\{/.test(runs), "no run block interpolates an expression (values reach the shell through env)");
  ok(!/30 days without|CDP removes|removed after/.test(src), "the workflow states no rule of the listing's");
  ok(JSON.stringify(wf.permissions) === JSON.stringify({ contents: "read" }) && page.permissions?.issues === "write" && busy?.permissions?.issues === "write" && Object.entries(wf.jobs).filter(([, j]) => j.permissions?.issues === "write").map(([n]) => n).sort().join() === "busy,page", "the workflow reads the tree; only the busy job (the adoption) and the page job write issues");
  // Only main buys.
  const install = (job.steps || []).find((s) => /npm ci/.test(s.run || "")) || {};
  ok(/steps\.check\.outputs\.slugs != ''/.test(buy.if || "") && /github\.ref == 'refs\/heads\/main'/.test(buy.if || "") && !/\|\|/.test(buy.if || ""), "the buy runs only on refs/heads/main");
  // Every step that holds the key or installs the client ends its condition
  // in "&& github.ref == 'refs/heads/main'" at the top level: an "||" may sit
  // only inside the parenthesized list test before it.
  const mainOnly = (cond) => { const c = String(cond || "").replace(/\([^()]*\)/g, "X"); return /&& github\.ref == 'refs\/heads\/main'$/.test(c.trim()) && !/\|\|/.test(c); };
  for (const [name, s] of [["the buy", buy], ["the buy above the ceiling", buyAbove], ["the MCP listing buy", buyMcp], ["the client install", install]]) ok(mainOnly(s.if), `${name} runs only on refs/heads/main (${s.if})`);
  ok(/steps\.check\.outputs\.slugs != '' \|\| steps\.check\.outputs\.above_slugs != '' \|\| steps\.check\.outputs\.mcp_slugs != ''/.test(install.if || "") && install.id === "install", "the client is installed when any of the three buys has a list");
  ok(!mainOnly("steps.check.outputs.slugs != '' || github.ref == 'refs/heads/main'") && !mainOnly("github.ref == 'refs/heads/main' || always()"), "control: a condition that can run off main fails the main-only check");
  ok(/\[ "\$GITHUB_REF" = "refs\/heads\/main" \] \|\| HOLD=1/.test(check.run || ""), "a check off main holds its buy, so its state never records one");
  ok(/HOLD_BUY="\$HOLD"/.test(check.run || "") && /gh run list[^\n]*--workflow "\$WF"/.test(check.run || "") && /bazaar-keepalive\.yml bazaar-keepalive-tail\.yml/.test(check.run || ""), "the check reads the keep-alive runs again and holds the buy when one is queued");
  ok(/OPEN_ISSUE_BODY_FILE=open-issue\.md/.test(check.run || "") && /gh issue view "\$OPEN"[^\n]*--json body/.test(check.run || ""), "the check reads the open issue's body");
  // Timeouts: the reading's deadline sits inside the check step, and the job holds both steps.
  const checkMin = check["timeout-minutes"], jobMin = job["timeout-minutes"];
  const buyMin = buySteps.reduce((t, s) => t + (Number.isInteger(s["timeout-minutes"]) ? s["timeout-minutes"] : Infinity), 0);
  ok(Number.isInteger(checkMin) && DEFAULT_READ_DEADLINE_MS + 3 * PAGE_TIMEOUT_MS <= checkMin * 60_000, `the reading's deadline ends well inside the check step (${checkMin} min)`);
  ok(Number.isInteger(buyMin) && jobMin >= checkMin + buyMin + 5, `the job's timeout holds the check and the three buys (${jobMin} >= ${checkMin} + ${buyMin} + 5)`);
  ok(PAGE_TIMEOUT_MS * 10 <= DEFAULT_READ_DEADLINE_MS, "one page's wait is a small part of the reading's deadline");
  // The close comment carries no figure.
  const issueStep = (page.steps || []).find((s) => /gh issue close/.test(s.run || "")) || {};
  const closeText = (issueStep.run || "").match(/--comment "([^"]*)"/)?.[1] || "";
  ok(closeText && !DOLLAR_FIGURE.test(closeText) && !/\d/.test(closeText.replace(/\$RUN_URL/g, "")) && !/\bCDP\b/.test(closeText), `the close comment carries no figure or count (${closeText})`);
  ok(!/came back only after/.test(src) && !/came back only after/.test(read("scripts/bazaar-presence.js")), "the headers do not say a route came back only after our settlement");
}

// --- documented ----------------------------------------------------------------
{
  const doc = read("CLAUDE.md");
  ok(/BAZAAR_PRESENCE_MAX_USD/.test(doc) && /bazaar-presence\.yml/.test(doc), "CLAUDE.md documents the workflow and its repo variable");
  const wfSrc = read(".github/workflows/bazaar-presence.yml");
  const docDefault = doc.match(/`BAZAAR_PRESENCE_MAX_USD` caps one run's buy \(default (\d+(?:\.\d+)?)/)?.[1];
  const wfDefault = wfSrc.match(/vars\.BAZAAR_PRESENCE_MAX_USD\s*\|\|\s*'([^']+)'/)?.[1];
  ok(docDefault && docDefault === wfDefault && Number(docDefault) === DEFAULT_MAX_SPEND_USD, `CLAUDE.md's default cap matches the workflow's and the script's (${docDefault}, ${wfDefault}, ${DEFAULT_MAX_SPEND_USD})`);
  const docRoutes = doc.match(/more than (\d+) routes also refuses/)?.[1];
  ok(docRoutes && Number(docRoutes) === DEFAULT_MAX_ROUTES && load(wfSrc).jobs.presence.env.MAX_ROUTES === docRoutes, "CLAUDE.md's route cap matches the workflow's and the script's");
  const flat = doc.replace(/\s*\n\s*/g, " ");
  ok(/A route priced above the ceiling is a second buy in a process of its own, filled cheapest first \(a route an earlier check left waiting goes first\) while the buy stays within three routes and the repo variable `BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD`/.test(flat) && /a route with no room beside the ones bought waits, missing, and a later check buys it, and one over the caps alone is refused and asked again on each check/.test(flat) && DEFAULT_ABOVE_MAX_ROUTES === 3, "CLAUDE.md documents the buy above the ceiling, its fill, its route count and its repo variable");
  ok(/buys one that was listed and left once per absence through MODE=mcp[^.]*`BAZAAR_PRESENCE_MCP_MAX_USD`/.test(flat) && !/never buys one/.test(flat), "CLAUDE.md documents the MCP listing buy and its repo variable, and no longer says the check never buys one");
  const lanes = ["test-unit-c2"].map((l) => read(`scripts/ci/lanes/${l}.sh`)).join("\n");
  ok(/node scripts\/test-bazaar-presence\.js/.test(lanes), "this suite runs in a CI lane");
}

console.log(`\ntest-bazaar-presence: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
