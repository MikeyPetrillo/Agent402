#!/usr/bin/env node
// The cadences we state to sellers, pinned at their defaults so neither can
// move without this suite saying so (the /crawler page quotes them and sellers
// are told them in replies):
//   (a) a seller's discovery documents (manifest and /openapi.json): read on
//       the 30-minute crawl cycle; unchanged documents double the wait from an
//       hour up to 12 hours (REVISIT_CAP_MS), so a stable origin is read about
//       twice a day; an origin its operator asked us to read less often
//       (CRAWL_SLOW_ORIGINS) waits at least 6 hours between reads, and the
//       same back-off still takes it to 12 hours once nothing changes;
//   (b) each paid route's price (its unpaid 402 read): once, then again after a
//       week (LIVE_QUOTE_MAX_AGE_MS, NETWORKS_VERIFY_AGE_MS), and at most one
//       unpaid price read per route per week whatever makes it due
//       (ROUTE_PROBE_MIN_INTERVAL_MS).
// A deliberate change edits this file and the sentence sellers are given.
//   node scripts/test-seller-cadence-defaults.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
for (const k of ["SELLER_REVISIT_MAX_HOURS", "QUOTE_MAX_AGE_MS", "NETWORKS_VERIFY_AGE_MS", "ROUTE_PROBE_MIN_INTERVAL_DAYS", "CRAWL_SLOW_ORIGINS"]) delete process.env[k];
process.env.CRAWL_SLOW_ORIGINS = "https://slow-seller.test";
const cad = await import("../src/crawl-cadence.js");
const load = await import("../src/seller-load.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const MIN = 60_000, H = 60 * MIN, DAY = 24 * H, WEEK = 7 * DAY;

// (a) document reads
ok(cad.CRAWL_INTERVAL_MS === 30 * MIN, `the crawl cycle is 30 minutes (${cad.CRAWL_INTERVAL_MS / MIN} min)`);
ok(cad.crawlIntervalLabel() === "every 30 minutes", `the cycle reads "every 30 minutes" (${cad.crawlIntervalLabel()})`);
ok(load.REVISIT_BASE_MS === cad.CRAWL_INTERVAL_MS, "the back-off starts from the crawl cycle");
ok(load.REVISIT_CAP_MS === 12 * H, `unchanged documents back off to at most 12 hours (${load.REVISIT_CAP_MS / H} h)`);
const steps = [1, 2, 3, 4, 5, 6, 20].map((n) => load.revisitIntervalMs(n) / H);
ok(steps.join(",") === "1,2,4,8,12,12,12", `the waits after 1..6 and 20 unchanged reads are 1,2,4,8,12,12,12 h (${steps.join(",")})`);
ok(load.revisitIntervalMs(0) === 0, "a changed document puts the origin back on the cycle");
ok(cad.SLOW_ORIGIN_EVERY_CYCLES * cad.CRAWL_INTERVAL_MS === 6 * H, "an origin that asked for less is read at most every 6 hours");
ok(cad.slowOriginIntervalLabel() === "every 6 hours", `the slow cadence reads "every 6 hours" (${cad.slowOriginIntervalLabel()})`);
ok(load.SLOW_READ_INTERVAL_MS === 6 * H - 2 * MIN, `the slow wait by the clock is 6 hours less two minutes of cycle slack (${load.SLOW_READ_INTERVAL_MS / MIN} min)`);
ok(Math.max(load.SLOW_READ_INTERVAL_MS, load.revisitIntervalMs(5)) === 12 * H, "a slow origin whose documents never change ends at the same 12-hour cap");

// (b) price reads
ok(cad.LIVE_QUOTE_MAX_AGE_MS === WEEK, `a route's live price is read again after a week (${cad.LIVE_QUOTE_MAX_AGE_MS / DAY} d)`);
ok(cad.NETWORKS_VERIFY_AGE_MS === WEEK, `a route's payment networks are read again after a week (${cad.NETWORKS_VERIFY_AGE_MS / DAY} d)`);
ok(cad.ROUTE_PROBE_MIN_INTERVAL_MS === WEEK, `one unpaid price read per route per week at most (${cad.ROUTE_PROBE_MIN_INTERVAL_MS / DAY} d)`);
ok(cad.spanLabel(cad.LIVE_QUOTE_MAX_AGE_MS) === "a week", `the price cadence reads "a week" (${cad.spanLabel(cad.LIVE_QUOTE_MAX_AGE_MS)})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
