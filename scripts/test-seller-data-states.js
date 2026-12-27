#!/usr/bin/env node
// What a seller's row says when a read of it failed, when its host name does
// not resolve, and when nobody re-read it.
//
//   node scripts/test-seller-data-states.js
//
// Offline, through the real crawl pipeline (__setCrawlFetchForTest), with
// made-up hosts and a clock the test sets:
//   * a failed read's error stays until a later read succeeds: a path that is
//     backed off does not replace it with "probe backed off", and a
//     registry-only record (the origin answered nothing) is never served with
//     routable false and no error;
//   * a parser's own message is served as its cause in plain words, with the
//     stored text beside it (errorDetail) and a stable code (errorCause);
//   * a host name that does not resolve on HOST_UNRESOLVED_AFTER reads in a
//     row reads as the seller's host not resolving (seller-answer), keeps
//     being retried and flips back on the first read that resolves; one
//     failure never does that, and neither does a failure of our own resolver
//     for many hosts at once;
//   * a listing not re-read within LISTING_STALE_AFTER_MS of the index's
//     newest read is stale (health 0, not routable), a read ends that, an
//     index with no newer read marks nothing, and a listing unread a release
//     window longer leaves the index;
//   * an operator's places in a cycle go to its least recently read hosts,
//     and every quick-tunnel hostname is its own operator.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { maxOf, minOf } from "./lib/spread-safe.js";
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_REGISTRATION_HOURLY_MAX = "off";
delete process.env.INDEX_CRAWL_HOLD_HOURS;
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const dir = mkdtempSync(join(tmpdir(), "seller-data-states-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
const idx = await import("../src/x402-index.js");
const {
  sellerDetail, __setCrawlFetchForTest, __testResetSubmitted, __resetRobotsCacheForTest, __crawlSellerForTest, _cacheForTests,
  crawlReadFields, crawlBackoffState, HOST_UNRESOLVED_AFTER, __lookupCycleForTest, __lookupRunAfterForTest, hostUnresolvedMessage,
  listingStale, LISTING_STALE_AFTER_MS, __indexClockForTest, unreadListingExpired, __expireUnreadListingsForTest, originsDueThisCycle,
  EPHEMERAL_TUNNEL_SUFFIXES, operatorKey, _persistedLineForTest, __testSetBazaarTools, __testAdoptSubmitted,
} = idx;
const { crawlErrorCause, CRAWL_ERROR_CAUSES } = await import("../src/crawl-error-cause.js");
const { LOOKUP_UNAVAILABLE } = await import("../src/tools/fetch-guard.js");
const { onSharedHosting } = await import("../src/operator-key.js");
const { CRAWL_INTERVAL_MS } = await import("../src/crawl-cadence.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "c3".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const manifestFor = (o) => ({ x402Version: 2, name: "State seller", resources: [{ resource: `${o}/v1/read`, method: "GET", description: "One read.", price: "$0.005", accepts }] });
const their404 = () => Object.assign(new Error("Source URL returned HTTP 404 - check the URL is correct and publicly reachable"), { statusCode: 422, upstreamStatus: 404, attribution: "caller" });
// fetch-guard's lookupUnavailable: our resolver could not finish the lookup.
const lookupFailed = () => Object.assign(new Error(LOOKUP_UNAVAILABLE), { code: "EDNSUNAVAILABLE", statusCode: 503, attribution: "ours", hint: "our-egress" });

const mode = new Map(); // host -> "ok" | "404" | "html" | "dns"
const served = new Map();
__setCrawlFetchForTest(async (url) => {
  const u = new URL(url);
  const m = mode.get(u.hostname) || "ok";
  if (m === "dns") throw lookupFailed();
  if (u.pathname === "/robots.txt") return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
  if (m === "html" && u.pathname === "/.well-known/x402") return { html: "<!DOCTYPE html><html><body>Not here</body></html>", finalUrl: url, validators: null };
  const hit = served.get(url);
  if (m === "404" || m === "html" || !hit) throw their404();
  return { html: JSON.stringify(hit), finalUrl: url, validators: null };
});
idx.__setProbeFetchForTest(async () => new Response(JSON.stringify({ x402Version: 2, accepts }), { status: 402, headers: { "content-type": "application/json" } }));
const seller = (name) => { const o = `https://${name}.example.test`; served.set(`${o}/.well-known/x402`, manifestFor(o)); return o; };
const host = (o) => new URL(o).hostname;
const crawl = async (o) => { __resetRobotsCacheForTest(); await __crawlSellerForTest(o); return _cacheForTests().get(o); };
const manifestFails = (o) => crawlBackoffState().find((b) => b.origin === o && b.path === "/.well-known/x402")?.fails || 0;
__testResetSubmitted();

// ---------------------------------------------------------------- causes
{
  const c = (m) => crawlErrorCause(m);
  ok(c(`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`).code === "returned-html" && c(`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`).raw === true, "a parser message about an HTML page reads returned-html, marked raw");
  ok(c("Unexpected end of JSON input").code === "not-json" && c(`Unexpected token 'o', "ok" is not valid JSON`).code === "not-json", "any other parser message reads not-json");
  ok(c("Source URL returned HTTP 404 - check the URL is correct and publicly reachable").code === "not-found" && c("Source URL returned HTTP 404 - x").status === 404, "a 404 reads not-found with its status");
  ok(c("Source URL's host returned HTTP 502 - upstream issue, try again later").code === "server-error" && /502/.test(c("Source URL's host returned HTTP 502 - upstream issue").summary), "a 5xx reads server-error and names the status");
  ok(c("Source URL returned HTTP 402 - check").code === "payment-required" && c("The host refused this server's request (HTTP 403) - this is access").code === "access-refused" && c("The host rate-limited or timed out this server (HTTP 429)").code === "rate-limited", "402, 403 and 429 each read their own cause");
  ok(c("Source URL did not respond within our 15 s limit; check that the URL is reachable").code === "timed-out", "our time limit reads timed-out");
  ok(c("/.well-known/x402 was redirected to another host (other.example.test); that host's routes are not listed under this origin").code === "redirected-to-another-host", "a redirect to another host reads so");
  ok(c("URL host could not be resolved, or resolves to a private address").code === "host-not-found" && c(LOOKUP_UNAVAILABLE).code === "our-lookup-incomplete", "a name with no answer and a lookup of ours that did not finish are told apart");
  ok(c("Could not connect to source URL: fetch failed (ERR_TLS_CERT_ALTNAME_INVALID); check").code === "tls-failed" && c("Could not connect to source URL: fetch failed (ECONNRESET); check").code === "connection-failed", "a TLS failure and a failed connection each read their own cause");
  ok(c("probe backed off: /.well-known/x402").code === "backed-off" && c("robots.txt forbids /.well-known/x402 (User-agent: *)").code === "robots-blocked", "a backed-off path and a robots exclusion read so");
  ok(c("something nobody mapped").code === "other" && c("something nobody mapped").summary === "something nobody mapped" && c("") === null && c(null) === null, "an unmapped message is its own summary; an empty one has no cause");
  ok(c(hostUnresolvedMessage({ run: 5, since: Date.UTC(2026, 0, 2) })).code === "host-not-resolving", "the unresolved-host message reads host-not-resolving");
  ok(Object.values(CRAWL_ERROR_CAUSES).every((s) => typeof s === "string" && s.length > 10 && !/\u2014/.test(s)), "every cause has a plain sentence");
}

// ---------------------------------------------------------------- item 3: the error is kept, and reads plainly
{
  const o = seller("htmlpage");
  await crawl(o); // read once: a registration that never read leaves no public row
  mode.set(host(o), "html");
  await crawl(o);
  const d = sellerDetail(o);
  ok(d && d.error === "the manifest URL returned an HTML page, not JSON" && d.errorCause === "returned-html", `a manifest URL serving HTML reads as that in plain words (${d?.error})`);
  ok(/Unexpected token/.test(d.errorDetail || "") && d.errorSummary === d.error && d.errorKind === "seller-answer", "the parser's own text is kept in errorDetail, and the kind is the seller's answer");
  mode.set(host(o), "ok");
  // The fallback paths backed off nothing that matters: the manifest is read again.
  for (let i = 0; i < 2; i++) await crawl(o);
  const good = sellerDetail(o);
  ok(good.error === null && good.errorCause === undefined && good.errorDetail === undefined && good.routable === true, "a later read that succeeds clears the error and its cause fields");
}
{
  const o = seller("gone404");
  await crawl(o); // read once: a registration that never read leaves no public row
  mode.set(host(o), "404");
  let d;
  for (let i = 0; i < 9; i++) { await crawl(o); d = sellerDetail(o); if (!d || !/HTTP 404/.test(d.error || "")) break; }
  ok(manifestFails(o) >= 4 && idx.probeDue(o, "/.well-known/x402") === false, `the manifest path was backed off during the run (${manifestFails(o)} failures counted)`);
  ok(d && /HTTP 404/.test(d.error) && d.errorCause === "not-found" && d.errorKind === "seller-answer", `a backed-off path keeps the error its last real read gave (${d?.error})`);
  ok(d.routable === false && d.history.slice(-3).every((x) => x === 0), "and the row stays unroutable");
}
{
  // A registry-only record: the origin answered no read, the rows are a registry's.
  const base = { tools: [{ seller: "https://registry-only.example.test", method: "GET", route: "/v1/x", price: "$0.01" }], fetchedAt: Date.now(), error: null, source: "bazaar-fallback", history: [0, 0], originResponded: false };
  const withRead = crawlReadFields({ ...base, readError: "Source URL returned HTTP 404 - check the URL is correct and publicly reachable" });
  ok(/HTTP 404/.test(withRead.error) && withRead.errorCause === "not-found" && withRead.errorKind === "seller-answer", "a registry-only record serves what its manifest read found");
  const fromFallback = crawlReadFields({ ...base, fallbackErrors: [{ path: "/openapi.json", error: "probe backed off: /openapi.json" }, { path: "/agents.json", error: "Source URL's host returned HTTP 502 - upstream issue, try again later" }] });
  ok(/HTTP 502/.test(fromFallback.error) && fromFallback.errorCause === "server-error", "one stored before that field serves its first fallback document's real error");
  const bare = crawlReadFields(base);
  ok(typeof bare.error === "string" && bare.error.length > 20 && bare.errorCause === "registry-only", "one with neither still says the origin has not answered, never a blank error");
  ok(crawlReadFields({ ...base, originResponded: true, history: [1] }).error === undefined, "a record whose origin answered serves no error from this rule");
  ok(crawlReadFields({ ...base, readError: LOOKUP_UNAVAILABLE, readErrorOurs: true }).errorKind === "our-read-incomplete", "a read of ours that did not finish keeps its own kind on a registry-only record");

  // Through the crawl: registry rows for an origin whose own documents 404.
  const o = "https://listed-elsewhere.example.test";
  mode.set(host(o), "404");
  __testSetBazaarTools(o, [{ seller: o, method: "GET", route: "/v1/listed", name: "Listed", description: "A listed route.", price: "$0.01", networks: ["eip155:8453"], accepts }]);
  const e = await crawl(o);
  const d = sellerDetail(o);
  ok(e && e.error === null && e.originResponded === false && /HTTP 404/.test(e.readError || ""), "the crawl keeps the manifest read's error on a registry-only record");
  ok(d && /HTTP 404/.test(d.error || "") && d.routable === false && d.errorCause === "not-found", `its served row is unroutable WITH the cause (${d?.error})`);
  const line = _persistedLineForTest(o);
  ok(line && JSON.parse(line)[1].originResponded === false && /HTTP 404/.test(JSON.parse(line)[1].readError || ""), "and the stored copy carries both, so a restart or the other container serves the same");
  __testSetBazaarTools(o, null);
}

// ---------------------------------------------------------------- item 2: a host name that does not resolve
{
  __lookupCycleForTest({ fresh: 0, lastMass: false });
  const o = seller("zonegone");
  await crawl(o);
  ok(sellerDetail(o).routable === true, "the seller starts listed and routable");
  // Its last good read is long ago, so no failed read is held over it.
  _cacheForTests().set(o, { ..._cacheForTests().get(o), fetchedAt: Date.now() - 12 * 3600_000 });
  mode.set(host(o), "dns");
  await crawl(o);
  let d = sellerDetail(o);
  ok(d.errorKind === "our-read-incomplete" && d.error === LOOKUP_UNAVAILABLE && d.errorCause === "our-lookup-incomplete", "ONE unresolved lookup is our read not completing, never the seller's host");
  ok(_cacheForTests().get(o).dnsFail?.run === 1, "and it counts one read toward the run");
  for (let i = 2; i < HOST_UNRESOLVED_AFTER; i++) await crawl(o);
  d = sellerDetail(o);
  ok(d.errorKind === "our-read-incomplete" && _cacheForTests().get(o).dnsFail.run === HOST_UNRESOLVED_AFTER - 1, `still ours one read short of the run (${HOST_UNRESOLVED_AFTER - 1})`);
  await crawl(o);
  d = sellerDetail(o);
  ok(d.errorKind === "seller-answer" && d.errorCause === "host-not-resolving" && /did not resolve on our last \d+ reads/.test(d.error), `at ${HOST_UNRESOLVED_AFTER} reads in a row the row says the host name does not resolve (${d.error})`);
  ok(!/temporarily unavailable on this server/.test(d.error) && d.routable === false, "the transient wording is gone and the row is unroutable");
  const line = JSON.parse(_persistedLineForTest(o))[1];
  ok(line.dnsFail?.run === HOST_UNRESOLVED_AFTER && line.errorOurs === undefined, "the run is in the stored copy, so a restart does not start it again");
  // Retried on the back-off of any failed path, and the error stands while a path waits.
  const failsBefore = manifestFails(o);
  for (let i = 0; i < 6; i++) await crawl(o);
  d = sellerDetail(o);
  ok(manifestFails(o) > failsBefore, "the unresolved host is on the ordinary back-off (each failed read counts)");
  ok(d.errorKind === "seller-answer" && d.errorCause === "host-not-resolving", "and its error stands on a turn where the path waits");
  // The name resolves again.
  mode.set(host(o), "ok");
  idx.clearCrawlBackoffFor?.(o);
  for (let i = 0; i < 3 && sellerDetail(o).error; i++) { if (!idx.clearCrawlBackoffFor) for (const b of crawlBackoffState()) if (b.origin === o) idx.noteProbeOutcome(o, b.path, true); await crawl(o); }
  d = sellerDetail(o);
  ok(d.error === null && d.routable === true && _cacheForTests().get(o).dnsFail === undefined, "the first read that resolves clears the error and the run");
}
{
  // Our own resolver failing for many hosts at once blames nobody.
  __lookupCycleForTest({ fresh: 0, lastMass: true });
  const o = seller("duringoutage");
  await crawl(o);
  _cacheForTests().set(o, { ..._cacheForTests().get(o), fetchedAt: Date.now() - 12 * 3600_000 });
  mode.set(host(o), "dns");
  for (let i = 0; i < HOST_UNRESOLVED_AFTER + 3; i++) await crawl(o);
  const d = sellerDetail(o);
  ok(d.errorKind === "our-read-incomplete" && !(_cacheForTests().get(o).dnsFail?.run > 0), "while lookups fail broadly no read counts toward a host's run, however many fail");
  __lookupCycleForTest({ fresh: 0, lastMass: false });
  // The mass check itself: names that resolved on their last read failing in number.
  const good = { tools: [{}], fetchedAt: 1, error: null, history: [1] };
  ok(__lookupCycleForTest().broadly === false, "no mass failure with nothing failing");
  let last;
  for (let i = 0; i < 25; i++) last = __lookupRunAfterForTest(good, lookupFailed());
  ok(__lookupCycleForTest().broadly === true && !(last.state?.run > 0) && last.blamed === false, "25 names that resolved last time failing in one cycle is a mass failure: the later ones count nothing");
  __lookupCycleForTest({ close: true });
  ok(__lookupCycleForTest().lastMass === true && __lookupCycleForTest().broadly === true, "and the cycle after it is still treated as one");
  __lookupCycleForTest({ close: true });
  ok(__lookupCycleForTest().broadly === false, "a cycle with no such failures ends it");
  // A run is frozen by an outage, not reset; a different failure ends it; a turn not sent keeps it.
  const held = { tools: [{}], error: "x", dnsFail: { run: 3, since: 1000 } };
  __lookupCycleForTest({ lastMass: true });
  ok(__lookupRunAfterForTest(held, lookupFailed()).state.run === 3, "an outage of ours freezes a run where it was");
  __lookupCycleForTest({ lastMass: false });
  ok(__lookupRunAfterForTest(held, lookupFailed()).state.run === 4 && __lookupRunAfterForTest(held, their404()).state === undefined, "a further unresolved read extends it; the host answering anything ends it");
  ok(__lookupRunAfterForTest(held, Object.assign(new Error("probe backed off: /x"), { backedOff: true })).state.run === 3, "a turn on which no request was sent leaves it as it was");
}

// ---------------------------------------------------------------- item 4: stale listings
{
  const T0 = Date.UTC(2026, 5, 1);
  const o = "https://quiet.example.test", fresh = "https://fresh.example.test";
  const entry = (origin, fetchedAt) => ({ manifest: { name: "Q" }, tools: [{ seller: origin, method: "GET", route: "/v1/q", price: "$0.01", networks: ["eip155:8453"] }], fetchedAt, error: null, source: "manifest", discoveryPath: "/.well-known/x402", history: [1, 1, 1, 1, 1], originResponded: true });
  const c = _cacheForTests();
  __indexClockForTest(0);
  c.set(o, entry(o, T0));
  ok(sellerDetail(o).health === 1 && sellerDetail(o).routable === true && sellerDetail(o).stale === false, "a listing read at the index's newest read is healthy and not stale");
  // The crawl goes on reading others; this one is not re-read.
  // A store by some other writer does not move the clock: this process's own
  // reads and loads do (the crawl below is one; here the seam stands for it).
  c.set(fresh, entry(fresh, T0 + LISTING_STALE_AFTER_MS));
  ok(__indexClockForTest() === 0 && listingStale(c.get(o)) === false, "an entry another writer stores does not move the index clock");
  __indexClockForTest(T0 + LISTING_STALE_AFTER_MS);
  ok(listingStale(c.get(o)) === false, "exactly at the bound it is not stale yet");
  c.set(fresh, entry(fresh, T0 + LISTING_STALE_AFTER_MS + CRAWL_INTERVAL_MS));
  __indexClockForTest(T0 + LISTING_STALE_AFTER_MS + CRAWL_INTERVAL_MS);
  const d = sellerDetail(o);
  ok(d.stale === true && d.health === 0 && d.routable === false && /not been re-read/.test(d.staleNote || ""), `past the bound it is stale: health 0, not routable, and says so (${d.staleNote})`);
  ok(sellerDetail(fresh).stale === false && sellerDetail(fresh).routable === true, "the listing that was read is untouched");
  ok(LISTING_STALE_AFTER_MS === 144 * CRAWL_INTERVAL_MS, "the bound is 144 crawl cycles (three of the crawl's longest waits)");
  // No newer read anywhere: an index whose crawl stopped marks nothing stale.
  __indexClockForTest(T0 + 3600_000);
  ok(listingStale(c.get(o)) === false && sellerDetail(o).routable === true, "with no newer read in the index (a stopped crawl) nothing turns stale, whatever the wall clock");
  // A read ends it.
  __indexClockForTest(T0 + 10 * LISTING_STALE_AFTER_MS);
  ok(sellerDetail(o).stale === true, "stale again once the index's newest read is far ahead");
  c.set(o, entry(o, T0 + 10 * LISTING_STALE_AFTER_MS));
  ok(sellerDetail(o).stale === false && sellerDetail(o).health === 1 && sellerDetail(o).routable === true, "a completed read makes it healthy and routable again");

  // Expiry: unread a release window past the stale bound.
  const DAY = 86_400_000;
  const tunnel = "https://abc123.lhr.life".replace("lhr.life", EPHEMERAL_TUNNEL_SUFFIXES[0]);
  const clock = T0 + 100 * DAY;
  ok(!unreadListingExpired(o, { fetchedAt: clock - (3 + 29) * DAY }, clock) && unreadListingExpired(o, { fetchedAt: clock - (3 + 31) * DAY }, clock), "a plain origin expires once unread for the stale bound plus the release window");
  ok(!unreadListingExpired(tunnel, { fetchedAt: clock - 5 * DAY }, clock) && unreadListingExpired(tunnel, { fetchedAt: clock - 7 * DAY }, clock), "a quick-tunnel hostname expires after the stale bound plus the tunnel window");
  const old = "https://longgone.example.test", sub = "https://submitted-old.example.test";
  c.set(old, entry(old, clock - 40 * DAY));
  c.set(sub, entry(sub, clock - 40 * DAY));
  __testAdoptSubmitted(sub);
  c.set(fresh, entry(fresh, clock));
  __indexClockForTest(clock);
  ok(__expireUnreadListingsForTest(0.2) === 0 && c.has(old), "the expiry never runs in a cycle that mostly failed (the release's outage guard)");
  const n = __expireUnreadListingsForTest(0.9);
  ok(n >= 1 && !c.has(old), "an origin unread past the window leaves the index");
  ok(c.has(sub) && c.has(fresh), "a submitted origin is left to the slot release, and a listing read recently stays");
  __testResetSubmitted();
  __indexClockForTest(0);
}
{
  // The cycle's places go to the hosts that waited longest.
  const hosts = Array.from({ length: 12 }, (_, i) => `https://h${i}.operator.example.test`);
  const at = new Map(hosts.map((h, i) => [h, 1000 + i]));
  at.set(hosts[7], 5); at.set(hosts[9], 0); at.set(hosts[3], 7);
  const due = originsDueThisCycle(hosts, 2, 4, { slowWaiting: () => false, readAt: (h) => at.get(h) });
  ok(due.length === 4 && [hosts[9], hosts[7], hosts[3], hosts[0]].every((h) => due.includes(h)), `the four least recently read are due, a never-read host first (${due.map((h) => new URL(h).hostname.split(".")[0]).join(",")})`);
  // A day's requests reach six reads, and a day has five cycles: the cycles
  // after the sixth read find the day spent (no read, and no turn counted).
  const reads = new Map(hosts.map((h) => [h, 0])); let t = 2000, cycle = 0;
  const run = (opts) => {
    for (let day = 0; day < 10; day++) {
      let budget = 6;
      for (let c = 0; c < 5; c++) for (const h of originsDueThisCycle(hosts, cycle++, 4, { slowWaiting: () => false, ...opts })) {
        if (budget > 0) { budget--; at.set(h, t++); reads.set(h, reads.get(h) + 1); }
      }
    }
    return [...reads.values()];
  };
  const fair = run({ readAt: (h) => at.get(h) });
  ok(minOf(fair) >= 4 && maxOf(fair) <= 6, `over ten such days every host is read about as often as any other (${minOf(fair)} to ${maxOf(fair)} reads)`);
  for (const h of hosts) reads.set(h, 0);
  cycle = 0;
  const byRotation = run({});
  ok(minOf(byRotation) < minOf(fair) && maxOf(byRotation) > maxOf(fair), `where the rotation alone left some hosts read less than others (${minOf(byRotation)} to ${maxOf(byRotation)})`);
  const rotated = originsDueThisCycle(hosts, 2, 4, { slowWaiting: () => false });
  ok(rotated.length === 4 && rotated.join() === hosts.slice(8, 12).join(), "without read times the rotation decides, as before");
  ok(originsDueThisCycle(hosts.slice(0, 3), 0, 4, { slowWaiting: () => false, readAt: () => 0 }).length === 3, "an operator at or under the cap is unaffected");
}
{
  const keys = EPHEMERAL_TUNNEL_SUFFIXES.map((s) => [operatorKey(`https://a1.${s}`), operatorKey(`https://b2.${s}`)]);
  ok(EPHEMERAL_TUNNEL_SUFFIXES.every((s) => onSharedHosting(`x.${s}`)), "every quick-tunnel suffix is a shared-hosting suffix");
  ok(keys.every(([a, b]) => a !== b), "so two tunnel hostnames on one service are two operators, each with its own turn and day");
}

// ---------------------------------------------------------------- item 1: a live 402 read of a route is a paywall reading
{
  const { paywallFromRouteRead, live402At, paywallEvidenceOf } = idx;
  const o = "https://routes.example.test";
  const T = Date.UTC(2026, 5, 1);
  const paid = (route, extra) => ({ seller: o, method: "GET", route, price: "$0.01", ...extra });
  const tools = [paid("/a", { networksVerifiedAt: T - 5000 }), paid("/b", { quoteSource: "live-402", quoteObservedAt: T }), paid("/free", { quoteSource: "live-200", quoteObservedAt: T + 9000, freeObservedAt: T + 9000 }), paid("/c")];
  ok(live402At(tools[1]) === T && live402At(tools[2]) === 0 && live402At(tools[3]) === 0, "a route's live 402 time is its 402 read: a 200 to the unpaid request is not one");
  ok(paywallEvidenceOf(tools[0]) === "live-402" && paywallEvidenceOf(tools[3]) === null && paywallEvidenceOf(paid("/r", { provenance: "bazaar" })) === "settled-listing", "paywall evidence: a live 402, a row minted from a settled payment, or none");
  const r = paywallFromRouteRead(null, tools, { origin: o });
  ok(r && r.ok === true && r.status === 402 && r.at === T && r.via === "route-read" && r.url === `${o}/b` && r.mpp === null && !("ms" in r), `a seller never probed takes its newest route read as its paywall reading (${JSON.stringify(r)})`);
  ok(paywallFromRouteRead({ ok: true, status: 402, at: T + 1, mpp: true }, tools, { origin: o }) === null, "a probe at least as new stands");
  const newer = paywallFromRouteRead({ ok: true, status: 402, at: T - 86_400_000, mpp: true, ms: 120 }, tools, { origin: o });
  ok(newer && newer.at === T && newer.mpp === true, "a newer route read replaces an older passing reading and keeps what the probe learned of MPP");
  ok(paywallFromRouteRead({ ok: false, status: 500, at: T - 86_400_000 }, tools, { origin: o }) === null, "a failed verdict is never replaced by it: it keeps its own re-check");
  ok(paywallFromRouteRead({ ok: null, unknown: true, status: 400, at: T - 86_400_000 }, tools, { origin: o })?.ok === true, "a reading that gave no verdict is");
  ok(paywallFromRouteRead(null, [paid("/c"), paid("/free", { quoteSource: "live-200", quoteObservedAt: T })], { origin: o }) === null && paywallFromRouteRead(null, [{ ...paid("/x", { networksVerifiedAt: T }), paid: false }], { origin: o }) === null, "no 402 read of a paid route, no reading");
  // Folded by the reputation record as a probe that answered 402, with no timing.
  const R = await import("../src/seller-reputation.js");
  const rec = R.foldEntry(null, { fetchedAt: T, tools, paywall: r, history: [1], originResponded: true }, T);
  const rep = R.reputationOf({ rec, now: T });
  ok(rep.metrics.paywallUptime.sampleSize === 1 && rep.metrics.responsiveness.sampleSize === 0, "the record counts it as one paywall reading and no timed one");
  const sum = R.reputationSummaryOf(rep);
  ok(sum.metrics.paywallUptime.readings === 1 && sum.metrics.paywallUptime.readingsNeeded === R.MIN_SAMPLES.paywallUptime && sum.metrics.paywallUptime.moreNeeded === true && /^1 unpaid check of a paid route so far, 4 more needed/.test(sum.metrics.paywallUptime.state), `the free summary says how many readings it has and needs (${sum.metrics.paywallUptime.state})`);
  ok(/no readings yet/.test(sum.metrics.delivery.state) && !("readings" in sum.metrics.delivery) && /waiting for manifestUptime and paywallUptime/.test(sum.verdictState), `delivery gives no count, and the verdict says what it waits for (${sum.verdictState})`);
}

// ---------------------------------------------------------------- item 7: the state of a host the index does not hold
{
  const { listingStateOf, LISTING_STATES, registerOrigin, __testSetSubmittedCap, __testSetWaitlistResolver } = idx;
  __testResetSubmitted();
  ok(listingStateOf("nobody.example.test").state === "not-listed" && listingStateOf("nobody.example.test").origin === "https://nobody.example.test" && listingStateOf("") === null, "a host nobody named reads not-listed");
  __testAdoptSubmitted("https://registered.example.test");
  const reg = listingStateOf("registered.example.test");
  ok(reg.state === "registered-not-listed" && reg.registered === true && reg.note === LISTING_STATES["registered-not-listed"], "a registered origin with no listing reads registered-not-listed");
  ok(listingStateOf("https://REGISTERED.example.test/").state === "registered-not-listed", "an origin form, any case, reads the same");
  // The waiting line: the list is full, so a new origin waits.
  __testSetWaitlistResolver(async () => [{ address: "203.0.113.9", family: 4 }]);
  __testSetSubmittedCap(1);
  const waitingOrigin = "https://waiting.example.test";
  const joined = await registerOrigin(waitingOrigin, { crawl: async () => { throw new Error("not read at the door"); } });
  const st = listingStateOf("waiting.example.test");
  ok(joined?.queued === true && st.state === "waiting-in-line" && st.queued === true && st.place === 1 && st.waiting === 1 && typeof st.joinedAt === "string", `an origin waiting for a slot reads waiting-in-line with its place (${JSON.stringify({ state: st.state, place: st.place })})`);
  __testSetSubmittedCap(8000);
  __testSetWaitlistResolver(null);
  __testResetSubmitted();
  ok(listingStateOf("waiting.example.test").state === "not-listed", "and not-listed once it is in no list");
}

// ---- a registration whose document is not JSON names what was fetched ----
{
  const { registerOrigin, registerFailureReply, readOfDocument } = idx;
  __testResetSubmitted();
  const BODY_MARK = "zz-body-bytes-never-shown";
  const htmlPage = `<!DOCTYPE html><html><body>${BODY_MARK} <script>alert(1)</script></body></html>`;
  const prevFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/robots.txt") return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
    if (u.hostname === "htmlmanifest.example.test" && u.pathname === "/.well-known/x402") return { html: htmlPage, finalUrl: `${url}?session=secret-in-query`, contentType: "text/html; charset=utf-8", status: 200, validators: null };
    if (u.hostname === "htmlopenapi.example.test" && u.pathname === "/openapi.json") return { html: htmlPage, finalUrl: url, contentType: "Text/HTML\r\nX-Injected: 1 <b>", status: 200, validators: null };
    throw their404();
  };
  __setCrawlFetchForTest(prevFetch);
  const lines = [];
  const warn = console.warn;
  console.warn = (...a) => { lines.push(a.join(" ")); };
  let viaManifest, viaOpenapi, plain404;
  try {
    viaManifest = await registerOrigin("https://htmlmanifest.example.test");
    viaOpenapi = await registerOrigin("https://htmlopenapi.example.test");
    plain404 = await registerOrigin("https://nothinghere.example.test");
  } finally { console.warn = warn; }
  const mUrl = "https://htmlmanifest.example.test/.well-known/x402";
  ok(viaManifest.listed === false && viaManifest.errorCause === "returned-html" && viaManifest.errorSummary === CRAWL_ERROR_CAUSES["returned-html"] && JSON.stringify(viaManifest.fetched) === JSON.stringify({ url: mUrl, status: 200, contentType: "text/html" }), `a manifest that is an HTML page: the answer names the address fetched, the status and the content type, with the cause's code (${JSON.stringify(viaManifest).slice(0, 300)})`);
  ok(viaManifest.error === `${CRAWL_ERROR_CAUSES["returned-html"]} (${mUrl}): we received HTTP 200, content type text/html. Serve the document as JSON at that address and register again.`, `its error is the shared cause sentence with what was received, in plain words (${viaManifest.error})`);
  const said = JSON.stringify([viaManifest, viaOpenapi]);
  ok(!said.includes(BODY_MARK) && !/Unexpected token|DOCTYPE|<script|<html|is not valid JSON/i.test(said) && !said.includes("secret-in-query"), "no byte of the page, no parser message and no query string of the address is in either answer");
  ok(viaOpenapi.listed === false && viaOpenapi.errorCause === "returned-html" && viaOpenapi.fetched?.url === "https://htmlopenapi.example.test/openapi.json" && viaOpenapi.fetched.status === 200 && viaOpenapi.fetched.contentType === null && /no usable content type/.test(viaOpenapi.error) && !/X-Injected|<b>/.test(JSON.stringify(viaOpenapi)), `an OpenAPI document that is an HTML page is named the same way, and a content type that is not a media type is not repeated (${viaOpenapi.error})`);
  ok(plain404.listed === false && typeof plain404.error === "string" && plain404.error.includes("/.well-known/x402") && plain404.errorCause === "not-found" && plain404.errorCause !== "returned-html", `a registration that failed for another reason names its own cause and the document it read (${JSON.stringify(plain404).slice(0, 260)})`);
  const logged = lines.filter((l) => l.startsWith("[index-register] not listed"));
  ok(logged.length === 3 && logged[0] === `[index-register] not listed origin="https://htmlmanifest.example.test" cause=returned-html url="${mUrl}" status=200 contentType="text/html"` && logged.every((l) => !l.includes(BODY_MARK) && !/[\r\n]/.test(l) && !l.includes("X-Injected")), `one line for the operator carries the same fields, on one line, with nothing of the body (${logged[0]})`);
  // The helpers by themselves.
  ok(JSON.stringify(readOfDocument({ finalUrl: "https://a.example.test/x.json?k=v#f", contentType: "application/json; charset=utf-8", status: 200 }, "https://a.example.test/x.json")) === JSON.stringify({ url: "https://a.example.test/x.json", status: 200, contentType: "application/json" }) && readOfDocument({ status: 9999, contentType: "x".repeat(500) }, "not a url").url === null && readOfDocument({ status: 9999 }, "https://a.example.test/").status === null, "what a read returned is cut to an address without its query, a real status and a media type");
  const notJson = registerFailureReply("https://b.example.test", { error: "Unexpected end of JSON input", errorRead: { url: "https://b.example.test/.well-known/x402", status: 200, contentType: "application/json" } });
  ok(notJson.errorCause === "not-json" && notJson.error.startsWith(`${CRAWL_ERROR_CAUSES["not-json"]} (https://b.example.test/.well-known/x402): we received HTTP 200, content type application/json.`), `a body that is not JSON and not a page reads as not-json (${notJson.error})`);
  const noRead = registerFailureReply("https://c.example.test", { error: "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON" });
  ok(noRead.errorCause === "returned-html" && !("fetched" in noRead) && !/DOCTYPE|Unexpected token/.test(noRead.error), "with no record of the read the cause is still said in plain words, never the parser's");
  __testResetSubmitted();
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
