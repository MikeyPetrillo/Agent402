// Offline tests for the paid demand radar (src/demand-radar.js): what is a
// request, which wordings are one request, callers counted once, topics in our
// own words, the summary, the older fields, the refusal of a board it cannot
// see, and above all whose words may appear: planted words from requests sent
// before the recorded date, with personal details in them, from one caller or
// removed are searched for in every answer and log line.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stripTags } from "./lib/html-text.js";
process.env.WISH_CALLER_SALT = "demand-radar-test";
import { readFileSync } from "node:fs";
import { maxOf, minOf, pushAll } from "./lib/spread-safe.js";
const { groupRequests, leftOutReason, placeRequests, radarAnswer, requestTerms, sameRequest, wordsMatched, placeTopics, wordingList, decideWording, __matchKeptForTest, bindDemandRadar, readDemandRadar, warmDemandRadar, RADAR_DEFAULT_LIMIT, RADAR_MAX_LIMIT } = await import("../src/demand-radar.js");
const { TOPICS, OTHER_TOPIC, topicOf } = await import("../src/demand-topics.js");
const { scrubText, personalDetailsIn } = await import("../src/demand-text.js");
const { textShownSince, __setNoticeForTest, recordOptOut, searchNotice, requestNotice } = await import("../src/demand-notices.js");
const { demandBoardNotice } = await import("../src/demand-text-notice.js");
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
const { X402_TOOLS } = await import("../src/tools/x402-kit.js");
const wish = await import("../src/wish.js");

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const NOW = Date.parse("2026-07-14T00:00:00.000Z");
const cl = (text, count, sources = {}, over = {}) => ({
  text, count, sources: { api: 0, mcp: 0, "find-miss": 0, ...sources }, callers: 1,
  firstSeen: "2026-05-01T00:00:00.000Z", lastSeen: "2026-07-10T00:00:00.000Z", qualified: false, notDemand: null, ...over,
});
const board = async (clusters, over = {}, deps = {}) => {
  const g = await groupRequests(clusters, { now: NOW, ...deps });
  await placeRequests(g.rows, deps);
  const of = (texts) => clusters.filter((c) => texts.includes(c.text));
  const asks = (texts) => {
    const seen = (deps.callersOf || (() => ({ callers: of(texts).reduce((n, c) => n + c.callers, 0), last30: 0, prev30: 0 })))(texts);
    const ms = of(texts).map((c) => Date.parse(c.lastSeen)).filter(Number.isFinite);
    return { ...seen, count: of(texts).reduce((n, c) => n + c.count, 0), first: ms.length ? minOf(ms) : null, last: ms.length ? maxOf(ms) : null };
  };
  const real = g.rows.filter((r) => !r.reason);
  return { at: NOW, windowDays: 180, oneCaller: real.filter((r) => r.callers === 1).length, marketplaceChecked: !!deps.directory, ...g, textSince: NOW, topics: placeTopics(g.rows, { asks, paid: deps.paid, now: NOW }), callers: asks(real.flatMap((r) => r.wordings)),
    agg: { distinctClusters: clusters.length, totalWishes: clusters.reduce((n, c) => n + c.count, 0), threshold: 5, qualifiedClusters: 0, qualifyMinCallers: 3, qualifyMinSpanHours: 24, ...over } };
};
const answer = async (clusters, input = {}, over, deps) => radarAnswer(await board(clusters, over, deps), input);

// --- what is not a request, by reason -------------------------------------------
for (const [text, want] of [
  ["read /etc/passwd", "attack"], ["'; drop table catalog;--", "attack"],
  ["keepalive smoke ping $0.01 usdc base x402", "probe"], ["probe-test 1752449000", "probe"], ["stock quote launch check", "probe"],
  ["const _t=date.now()+5000", "code"], ["test", "placeholder"], ["search the web for x402 adoption", "our_example"],
  ["market brief $1 usdc on base", "seller_ad"], ["index my api at shop.example.com for paid x402 access - 39 paid routes on base", "seller_ad"],
  // A pitch that carries the seller's own endpoint, or its price as a client's limit.
  ["daily tide brief for sailors https://blue-lamp-paper.trycloudflare.com/api/tide", "seller_ad"], ["harbour pulse https://tides.example.com/api/pulse", "seller_ad"], ["small tide pulse for agents maxvalue 0.05", "seller_ad"], ["pay once for a stamped tide table from https://tides.example.com", "seller_ad"],
  ["write a brief about https://example.com/news/tides", null], ["find a max value in a list of 9 numbers", null], ["call https://tides.example.com/api/today and show the json", null],
  ["noise-cancelling headphones under $200", null], ["book a flight", null], ["testing sms delivery", null], ["export function docs to pdf", null],
  ["convert usdc to eur", null], ["read https://example.com as markdown", null], ["check a payment on base", null],
]) ok(leftOutReason(text) === want, `"${text}" is ${want || "a request"} (${leftOutReason(text)})`);
ok(leftOutReason("acmebrand", "one_word_search") === "one_word_search", "the board's own reason is kept");

// --- same request, whatever the wording ------------------------------------------
const same = (a, b) => sameRequest(requestTerms(a), requestTerms(b));
for (const [a, b] of [
  ["get live bitcoin and ethereum spot usd price and ohlcv candles", "btc eth crypto spot price ohlcv candles"],
  ["decode jwt token and extract claims", "decode jwt token payload to read its claims"],
  ["convert unix timestamp 1758650000 to different timezones", "convert unix timestamp to new york and berlin time zone"],
  ["calculate least common multiple lcm of numbers", "least common multiple of three numbers"],
  ["compute sha-256 hash of a string", "sha256 hash text"],
]) ok(same(a, b), `one request: "${a}" / "${b}"`);
for (const [a, b] of [
  ["decode base64 string", "encode base64 string"], ["book a flight", "book a hotel"], ["decode jwt token", "decode qr code"],
  ["search public job postings in london", "search public holidays in japan"], ["fetch a web page", "get an instagram profile"],
  ["parse csv file", "parse log file"],
]) ok(!same(a, b), `two requests: "${a}" / "${b}"`);
ok(!sameRequest([], []), "two texts with no words of their own are never one request");
{
  const a = [cl("btc price candles", 2), cl("bitcoin price candles", 1, {}, { callers: 3 }), cl("book a flight", 1)];
  const one = await groupRequests(a), two = await groupRequests([...a].reverse());
  ok(JSON.stringify(one.rows) === JSON.stringify(two.rows) && one.rows.length === 2, "grouping does not depend on the order the board hands rows over");
  ok(one.rows[0].text === "bitcoin price candles" && one.rows[0].count === 3, "a group is named by its most-asked wording and sums its signals");
}

// --- output is safe to hand over ---------------------------------------------------
ok(scrubText("mail jane@shop.example about https://x.example/a?k=1 or 0x902dcf34e53695bdea2ffb354b1a2e58bd598256") === "mail [email] about [link] or [address]", "addresses, links and accounts are not passed on");
ok(scrubText("see www.shop.example/a or shop-api.trycloudflare.com/x, pay 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU") === "see [link] or [link] pay [code]" && scrubText("ask vitalik.eth") === "ask [link]", `bare links and other wallet addresses are not passed on (${scrubText("see www.shop.example/a or shop-api.trycloudflare.com/x, pay 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU")})`);
ok(!/4111/.test(scrubText("charge 4111 1111 1111 1111 now")) && !/c2l0/.test(scrubText("decode c2l0ZS10cmFja2VyLTIwMjY6OnZz")), "long numbers and pasted codes are not passed on");
ok(scrubText("calculate time zone differences across continents") === "calculate time zone differences across continents", "control: plain words are unchanged");

// --- the older fields ---------------------------------------------------------------
{
  const out = await answer([
    cl("convert heic picture", 5, { "find-miss": 5 }), cl("reverse geocode address", 4, { api: 3, mcp: 1 }), cl("parse calendar invite", 2, { api: 1, "find-miss": 1 }),
    cl("edge one here", 3, { api: 1, "find-miss": 2 }), cl("nothing recorded there", 1),
  ]);
  const row = (t) => out.radar.find((r) => r.text === t);
  ok(row("convert heic picture").signalType === "discoverability" && row("edge one here").signalType === "discoverability", "two thirds or more missed searches reads discoverability");
  ok(row("reverse geocode address").signalType === "explicit-request" && row("parse calendar invite").signalType === "mixed" && row("nothing recorded there").signalType === "mixed", "explicit and mixed signals read as before");
  ok(row("reverse geocode address").nearThreshold && row("reverse geocode address").gapToThreshold === 1 && row("edge one here").nearThreshold && !row("parse calendar invite").nearThreshold && row("convert heic picture").gapToThreshold === 0, "nearThreshold and gapToThreshold read as before");
  ok(!["totalWishes", "distinctClusters", "buildThreshold", "qualifiedClusters", "qualifyMinCallers", "qualifyMinSpanHours"].some((k) => k in out), "the board's own counters are not in the answer (the free /api/wishes has them)");
  ok(row("convert heic picture").spanHours === 1680 && row("convert heic picture").firstSeen === "2026-05-01", "days, not times, and the span ride on the row");
  const bad = await answer([cl("dates went missing", 2, {}, { firstSeen: "junk", lastSeen: null })]);
  ok(bad.radar[0].spanHours === null && bad.radar[0].lastSeen === null, "unreadable dates are null, not NaN");
}

// --- options -------------------------------------------------------------------------
{
  const word = (i) => String.fromCharCode(97 + (i % 26)).repeat(3) + String.fromCharCode(97 + Math.floor(i / 26)).repeat(3);
  const rows = Array.from({ length: 260 }, (_, i) => cl(`${word(i)} ${word(i + 300)}`, 260 - i));
  ok((await answer(rows)).radar.length === RADAR_DEFAULT_LIMIT && (await answer(rows, { limit: 999 })).radar.length === RADAR_MAX_LIMIT && (await answer(rows, { limit: "3" })).radar.length === 3, "limit: 50 by default, 200 at most, a query string parses");
  const few = [cl("old and big", 9, {}, { callers: 1, lastSeen: "2026-07-02T00:00:00.000Z" }), cl("asked by many", 4, {}, { callers: 4, lastSeen: "2026-07-01T00:00:00.000Z", qualified: true }), cl("fresh thing", 1, {}, { lastSeen: "2026-07-13T00:00:00.000Z" })];
  const first = async (input) => (await answer(few, input)).radar[0]?.text;
  ok(await first({}) === "asked by many" && await first({ sort: "count" }) === "old and big" && await first({ sort: "recent" }) === "fresh thing" && await first({ sort: "bogus" }) === "asked by many", "sorts by callers unless count or recent is asked for");
  ok((await answer(few, { minCount: "2" })).matchedClusters === 2 && (await answer(few, { qualifiedOnly: "true" })).radar.map((r) => r.text).join() === "asked by many" && (await answer(few, { qualifiedOnly: "yes" })).matchedClusters === 3, "minCount and qualifiedOnly work as before");
  ok((await answer(few, { minCount: 99 })).matchedClusters === 0, "a caller's own filter that matches nothing is an answer");
}

// --- left out, and counted ------------------------------------------------------------
{
  const rows = [cl("book a flight", 1), cl("acmebrand", 9, {}, { callers: 9, notDemand: "one_word_search" }), cl("market brief $1 usdc on base", 3), cl("mcp server trust", 17, {}, { callers: 0 })];
  const out = await answer(rows);
  ok(out.radar.length === 1 && out.summary.requestsWithWording === 1, "only requests are listed");
  ok(JSON.stringify(out.summary.leftOut) === JSON.stringify({ total: 3, one_word_search: 1, seller_ad: 1, no_caller_on_record: 1 }), `the rest is counted by reason (${JSON.stringify(out.summary.leftOut)})`);
  const all = await answer(rows, { includeLeftOut: "true" });
  ok(all.radar.length === 4 && all.radar[0].text === "book a flight" && all.radar[1].notDemand === "one_word_search", "includeLeftOut lists them after the requests, each with its reason");
  ok((await answer([cl("no salt set", 2, {}, { callers: 0 })])).radar.length === 1, "a board that never counts callers is not emptied for it");
}

// --- the two lists ----------------------------------------------------------------------
{
  const tool = { slug: "jwt-decode", name: "JWT decode", url: "u", price: "$0.001", listing: "jwt decode a token header and payload" };
  const deps = {
    match: (t) => (/clock/.test(t) ? [{ ...tool, slug: "clock", listing: "clock radio" }] : /jwt/.test(t) ? [tool] : /video/.test(t) ? [{ ...tool, slug: "video-join", listing: "video join" }] : []),
    directory: async (terms) => (terms.includes("hotel") ? { matched: 2, results: [{ seller: "https://a.example", url: "https://a.example/h", priceUsd: 0.01 }] } : { matched: 0, results: [] }),
    paid: (slug) => ({ slug, sales: 4, buyers: 3, priorSales: 1 }),
    callersOf: (texts) => ({ callers: texts.length, last30: /flight/.test(texts[0]) ? 3 : 0, prev30: 1 }),
  };
  const out = await answer([cl("decode jwt token claims", 2, { "find-miss": 2 }), cl("book a flight", 3, { "find-miss": 3 }), cl("book a hotel", 1, { "find-miss": 1 }), cl("understand a long video soundtrack", 1, { api: 1 })], {}, {}, deps);
  const row = (re) => out.radar.find((r) => re.test(r.text));
  ok(row(/jwt/).list === "served" && row(/jwt/).closestTool.serves && row(/jwt/).alreadyPaidFor[0].sales === 4 && /never uses "claim"/.test(row(/jwt/).whyMissed), `a served request names the tool, its sales and the word its listing lacks (${row(/jwt/).whyMissed})`);
  ok(row(/flight/).list === "gaps" && row(/flight/).closestTool === null && row(/flight/).marketplace.matches === 0 && row(/flight/).alreadyPaidFor.length === 0, "a request nothing serves is a gap");
  ok(row(/hotel/).list === "outside" && row(/hotel/).marketplace.matches === 2 && row(/hotel/).closestTool === null && /^An outside listing uses this request's words.*Our own catalog has no such tool\.$/.test(row(/hotel/).whyMissed), `an outside listing takes a request off the gaps list, under its own label (${row(/hotel/).list}: ${row(/hotel/).whyMissed})`);
  ok(out.radar.every((x) => x.list !== "served" || x.closestTool?.serves === true), "a row is served only when a tool of ours serves it");
  ok(row(/video/).list === "gaps" && row(/video/).closestTool.serves === false && row(/video/).alreadyPaidFor[0].serves === false, "a near match that lacks most of the words is shown with its sales, never called serving");
  ok(row(/flight/).trend === "growing" && row(/jwt/).trend === "fading", "trend compares the last 30 days with the 30 before");
  const { soldByTopic } = await import("../src/demand-radar.js");
  const paidFor = soldByTopic([{ slug: "tide-table", sales: 9, buyers: 1, priorSales: 0 }, { slug: "jwt-decode", sales: 4, buyers: 3, priorSales: 2 }, { slug: "gone", sales: 9, buyers: 9, priorSales: 0 }, null], [{ slug: "jwt-decode", name: "JWT decode", price: "$0.001", description: "Decode a JWT and list its claims." }, { slug: "tide-table", name: "Tide table", description: "Tides and rain." }]);
  ok(paidFor.map((r) => `${r.topicId}:${r.slug}`).join() === "sign-in-tokens:jwt-decode,weather:tide-table" && paidFor.every((r) => !("payer" in r)), "tools that sold are listed most buyers first under their own topic, in counts");
  ok(out.summary.notServedHere === 2 && out.summary.servedHere === 1 && out.summary.closeHere === 0, `the summary compares every request with our own tools (${out.summary.notServedHere}/${out.summary.servedHere})`);
  const near = await answer([cl("clock chime sound", 1), cl("alarm clock", 1)], {}, {}, { match: deps.match });
  ok(near.radar.map((r) => `${r.text}:${r.list}`).sort().join() === "alarm clock:close,clock chime sound:gaps" && near.summary.closeHere === 1, "a tool that does part of it is close, one sharing a third of the words or less leaves a gap");
  const only = radarAnswer(await board([cl("decode jwt token claims", 2), cl("book a flight", 3)], {}, deps), { list: "gaps" });
  ok(only.radar.length === 1 && only.radar[0].text === "book a flight", "list=gaps keeps the gaps");
  const cold = await answer([cl("book a hotel", 1)], {}, {}, { match: () => [] });
  ok(cold.radar[0].marketplace === null && cold.summary.marketplaceChecked === false, "a directory not read is said, never read as no match");
  ok(wordsMatched(["jwt", "claim"], "x".repeat(700) + " jwt claims").matched === 2, "a long listing is read to its end");
}

// --- honest when quiet, refused when unreadable --------------------------------------------
{
  const quiet = await answer([cl("book a flight", 1)]);
  ok(quiet.summary.quiet && /quiet now/.test(quiet.summary.headline) && /not proof of demand/.test(quiet.summary.headline), "a quiet board says so in its first line");
  const empty = await answer([]);
  ok(empty.radar.length === 0 && /nothing here to build against/.test(empty.summary.headline), "an empty board is an honest answer");
  const old = await answer([], {}, { distinctClusters: 40, staleHidden: 40 });
  ok(old.radar.length === 0, "a board whose every cluster is past the window is an answer too");
  const { runAsRouteCall } = await import("../src/not-charged.js");
  const unseen = await board([], { distinctClusters: 1055 });
  let threw = null;
  try { runAsRouteCall(() => radarAnswer(unseen, {})); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && /Nothing was charged\./.test(threw.message) && /1055/.test(threw.message), "a board that counts clusters and hands over none is refused 502, uncharged");
}

// --- topics, in our own words -------------------------------------------------------------------
{
  ok(new Set(TOPICS.map((t) => t.id)).size === TOPICS.length && !TOPICS.some((t) => t.id === OTHER_TOPIC.id), "each topic has its own id");
  const at = (text) => topicOf([text]);
  ok(at("convert timezone from auckland to sydney") === "time-zones" && at("decode jwt token and extract claims") === "sign-in-tokens" && at("book a flight") === "travel" && at("xylophone zebra") === "other", "a request lands under the topic its words belong to, else other");
  const seen = { "book a flight": 2, "book a hotel room": 1, "heavy rain radar": 1, "xylophone zebra": 1 };
  const rows = (await groupRequests(Object.keys(seen).map((t) => cl(t, 2, {}, { callers: seen[t] })))).rows;
  const top = placeTopics(rows, { now: NOW, asks: (ts) => ({ callers: ts.reduce((n, t) => n + seen[t], 0), count: 2 * ts.length, last30: 0, prev30: 0, first: NOW, last: NOW }) });
  ok(top.map((t) => t.id).join() === "travel,other" && top[1].differentRequests === 2 && top[1].count === 4, `a topic only one caller asked about is counted under other (${top.map((t) => `${t.id}:${t.differentRequests}`)})`);
  ok(!/flight|hotel|rain|radar|xylophone/.test(JSON.stringify(top)), "a topic row holds none of the callers' words");
}

// --- the recorded date fails closed ---------------------------------------------------------------
{
  const at = Date.parse("2027-03-01T00:00:00Z");
  const read = (v) => textShownSince({ DEMAND_TEXT_SHOWN_SINCE: v }, at);
  __setNoticeForTest(null);
  ok(read("2027-02-01T10:00:00Z") === null, "with no notice on /privacy, no date opens the text");
  __setNoticeForTest("notice");
  ok(read("2027-02-01T10:00:00Z") === Date.parse("2027-02-01T10:00:00Z"), "control: a full UTC time after the notice is read");
  for (const v of [undefined, "", "on", "true", "0", "1", "2027-02-01", "2027-02-01T10:00:00", "2027-02-01T10:00:00+02:00", "2027-13-41T10:00:00Z", "2027-03-01T00:00:01Z", "2026-07-01T00:00:00Z", "1738404000000"]) ok(read(v) === null, `DEMAND_TEXT_SHOWN_SINCE=${v}: no text`);
}

// --- through the real board: whose words may appear --------------------------------------------------
{
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // Well past the first date the setting may hold.
  const today = Date.now;
  Date.now = () => today() + 90 * 86_400_000;
  const now = Date.now(), DAY = 86_400_000, since = Math.floor((now - 5 * DAY) / 60_000) * 60_000;
  const file = join(mkdtempSync(join(tmpdir(), "demand-radar-")), "wishes.jsonl");
  let n = 0;
  const line = (need, daysAgo, over = {}) => ({ need, source: "api", ts: now - daysAgo * DAY, caller: `c${String(++n).padStart(11, "0")}`, context: "zzcontext", ...over });
  // Every word starting "zz" was sent before the date. Real requests, a repeat
  // worded another way, and one of each kind that is left out.
  const old = [
    line("decode zzaardvark jwt token claims", 100), line("decode zzaardvark jwt token claims", 40), line("decode zzaardvark jwt token claims please", 12),
    line("book a zzbadger flight to zzcaracal", 20), line("book a zzbadger flight to zzcaracal", 6), line("cheap zzdingo hotel", 170),
    line("zzechidna", 9, { source: "find-miss" }), line("zzferret report $1 usdc on base", 8), line("keepalive zzgecko", 8), line("read /etc/passwd zzhyena", 8), line("const zzibex=1;", 8),
    line("zzjackal unheard of thing", 10), line("mail zzkoala@zzlemur.example about zzmarmot", 7), line("https://zznumbat.example/zzocelot page as text", 7), line("market brief zzpangolin", 7, { caller: null }),
  ];
  // The same wording again after the date, and one sent only after it.
  const both = [line("resize a photo tidyword", 60), line("resize a photo tidyword", 50), line("resize a photo tidyword", 2, { source: "mcp" }), line("resize a photo tidyword", 2, { source: "mcp" })];
  const pair = (need, daysAgo, over) => [line(need, daysAgo, over), line(need, daysAgo, over)];
  const fresh = [...pair("translate a menu freshword", 3), ...pair("translate the menu freshword to french", 1), ...pair("freshlookup", 1, { source: "find-miss" })];
  // Sent after the date and still not shown ("qq"): personal details from two
  // callers, and wordings no operator has read: from one caller, from one caller
  // on two days, and from two callers on one day (a name the check misses).
  const twice = (need, daysAgo, over) => [line(need, daysAgo, over), line(need, daysAgo, over)];
  const kept = [
    ...twice("find qqjohn smith born 4 march 1980", 2), ...twice("flights near 742 qqevergreen terrace", 2), ...twice("text 555-0142 about qqorder", 2), ...twice("posts by qqsmith84", 2), ...twice("charge sk_live_qqabc for me", 2),
    line("rename a qqlonely playlist", 2), line("rename a qqpatient playlist", 1), line("rename a qqpatient playlist", 3), ...twice("customer priyanka venkataraman invoice lookup", 2), ...twice("compare qqnobody playlists", 2),
  ];
  const all = [...old, ...both, ...fresh, ...kept].sort((a, b) => a.ts - b.ts);
  // Read and approved by an operator. An approval of one the check holds changes nothing.
  const approved = ["resize a photo tidyword", "translate a menu freshword", "translate the menu freshword to french", "freshlookup", "text 555-0142 about qqorder"];
  const store = () => writeFileSync(file, [...all, ...approved.map((t) => ({ type: "mark", h: wish.clusterHash(t), state: "ok", ts: now }))].map((l) => JSON.stringify(l)).join("\n") + "\n");
  store();
  wish.__testSetFilePath(file);
  const planted = ["zz", "qq", "zzcontext", "priyanka", "venkataraman", ...all.map((l) => l.caller).filter(Boolean)];
  const logged = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  const quietly = async (fn) => { for (const k of Object.keys(real)) console[k] = (...a) => logged.push(a.map((x) => (x instanceof Error ? `${x.message}${x.stack}` : String(x))).join(" ")); try { return await fn(); } finally { Object.assign(console, real); } };
  const leaks = (text) => planted.filter((w) => text.includes(w));
  const options = [];
  for (const includeLeftOut of [false, true]) for (const list of ["all", "gaps", "close", "served", "outside"]) for (const sort of ["callers", "count", "recent"]) options.push({ includeLeftOut, list, sort, limit: 200 });
  options.push({ qualifiedOnly: true }, { minCount: 2, includeLeftOut: "true" }, { list: "OUTSIDE", sort: "Recent", limit: "1" }, {});
  const tool = (listing) => ({ slug: "jwt-decode", name: "JWT decode", url: "u", price: "$0.001", listing });
  const asked = [];
  const deps = { match: (t) => (/jwt|flight/.test(t) ? [tool("decode a jwt flight")] : /photo/.test(t) ? [tool("resize an image")] : []), directoryReady: () => true, directory: async (terms) => { pushAll(asked, terms); return { matched: 1, results: [{ seller: "https://a.example", url: "https://a.example/x", priceUsd: 1 }] }; } };
  const readAll = async (d = deps) => { bindDemandRadar(d); const out = []; for (const o of options) out.push(await readDemandRadar(o)); return out; };

  // Unset: no text of anyone's, old or new, and the topics still carry the answer.
  __setNoticeForTest("notice");
  delete process.env.DEMAND_TEXT_SHOWN_SINCE;
  const shut = await quietly(() => readAll());
  const shutText = JSON.stringify(shut);
  ok(!leaks(shutText).length && !/tidyword|freshword|freshlookup/.test(shutText), `with no date recorded, no request text is in any of ${shut.length} answers (${leaks(shutText)})`);
  ok(shut.every((a) => a.radar.length === 0) && shut[0].topics.length > 0 && shut[0].summary.realRequests > 0 && /No request wording is shown/.test(shut[0].summary.wording), "the topics and the summary still answer, and the answer says why no wording is shown");

  // Recorded: only what was sent after it.
  process.env.DEMAND_TEXT_SHOWN_SINCE = new Date(since).toISOString();
  asked.length = 0;
  const open = await quietly(() => readAll());
  const text = JSON.stringify(open);
  ok(!leaks(text).length, `no word sent before the date is in any of ${open.length} answers, every option on (${leaks(text)})`);
  ok(!asked.some((w) => /^zz/.test(w)) && !leaks(__matchKeptForTest()).length && !/tidyword|freshword/.test(__matchKeptForTest()), "nor in the seller directory lookups, nor kept beside the catalog matches");
  const row = (re, o = open[0]) => o.radar.find((r) => re.test(r.text));
  ok(row(/freshword/)?.wordingCount === 2 && row(/freshword/).count === 4 && row(/freshword/).callers === 4, "wordings sent after the date are shown, one row a request");
  const again = row(/tidyword/);
  ok(again?.count === 2 && again.callers === 2 && again.trend === "new" && again.sources.mcp === 2 && again.sources.api === 0 && Date.parse(again.firstSeen) >= since - DAY, `a wording sent before and after is counted from its later requests alone (${JSON.stringify({ n: again?.count, first: again?.firstSeen })})`);
  const images = open[0].topics.find((t) => t.id === "images-codes");
  ok(images?.count === 4 && images.callers === 4, "its earlier requests are in its topic's counts");
  ok(open.find((_, i) => options[i].includeLeftOut === true).radar.some((r) => r.text === "freshlookup" && r.notDemand === "one_word_search") && !row(/freshlookup/), "includeLeftOut lists a later one-word lookup and no earlier one");
  ok(/shown only if it was sent after \d+ \w+ \d{4}, \d\d:\d\d UTC,.* and have been read by us first\./.test(open[0].summary.wording) && open[0].summary.wordingShownSince === new Date(since).toISOString(), "the answer says from when wording is shown");
  const hidden = open[0].summary.wordingsNotShown;
  ok(hidden.personalDetails === 5 && hidden.notYetRead === 4 && hidden.heldByUs === 0, `wordings held back are counted: the check, and those nobody here has read, two callers on one day included (${JSON.stringify(hidden)})`);
  const labels = new Set([...TOPICS, OTHER_TOPIC].map((t) => t.topic || t.label));
  ok(open.every((a) => a.topics.every((t) => labels.has(t.topic)) && [...a.whatToBuild, ...a.summary.heatingUp].every((t) => labels.has(t.topic))), "topics, what to build and heating up are named from our fixed list");
  ok(open[0].topics.filter((t) => t.id !== "other").every((t) => t.callers > 1), "no topic of its own has a single caller");

  // An operator's decisions, and removal by wording alone.
  {
    bindDemandRadar(deps);
    const texts = async () => JSON.stringify(await readDemandRadar({ includeLeftOut: true, limit: 200 }));
    const queue = wordingList();
    const state = (t) => wordingList().wordings.find((w) => w.text === t)?.state;
    ok(queue.wordings[0].text === "rename a qqpatient playlist" && queue.wordings.slice(0, 4).every((w, i, l) => w.state === "waiting" && (!i || w.lastSeen <= l[i - 1].lastSeen)) && state("customer priyanka venkataraman invoice lookup") === "waiting" && state("rename a qqlonely playlist") === "waiting" && state("translate a menu freshword") === "shown" && state("text 555-0142 about qqorder") === "private", `the operator's list says what waits, newest first, what is shown and what the check held (${JSON.stringify(queue.counts)})`);
    ok(!/zz/.test(JSON.stringify(queue)) && !all.some((l) => l.caller && JSON.stringify(queue).includes(l.caller)), "and holds nothing sent before the date and no fingerprint");
    ok((await decideWording({ action: "approve", text: "text 555-0142 about qqorder" })).status === 409 && !/qqorder/.test(await texts()), "an approval never shows what the check found");
    ok((await decideWording({ action: "approve", text: "never sent here" })).status === 404 && (await decideWording({ action: "publish", text: "x" })).status === 400 && (await decideWording({})).status === 400, "an unknown wording or action is refused");
    ok((await decideWording({ action: "approve", text: "Rename a  QQlonely playlist" })).status === 200 && /qqlonely/.test(await texts()), "one caller's wording is shown once approved, at once and not after the kept board expires");
    wish.__testSetFilePath(file);
    ok(/qqlonely/.test(await texts()), "the approval survives a restart");
    await decideWording({ action: "hold", text: "rename a qqlonely playlist" });
    ok(!/qqlonely/.test(await texts()) && state("rename a qqlonely playlist") === "held", "hold takes it out");
    await decideWording({ action: "undo", text: "rename a qqlonely playlist" });
    ok(state("rename a qqlonely playlist") === "waiting", "undo puts it back to waiting");

    const { readFileSync } = await import("node:fs");
    const gone = "translate a menu freshword";
    const before = wish.getWishesAggregate();
    ok((await decideWording({ action: "remove", text: gone })).status === 400 && readFileSync(file, "utf8").includes(gone), "removal needs confirm");
    const removed = await decideWording({ action: "remove", text: ` ${gone.toUpperCase()} `, confirm: true });
    const after = wish.getWishesAggregate();
    ok(removed.status === 200 && removed.body.removed === 2 && removed.body.similar.includes("translate the menu freshword to french"), `removal by wording alone deletes its lines and names close wordings still kept (${JSON.stringify(removed.body)})`);
    ok(!readFileSync(file, "utf8").includes(gone) && !(await texts()).includes(gone) && !wish.wordingOnBoard(gone) && !JSON.stringify(wordingList()).includes(gone), "the text is gone from the file, the board, the report and the operator's list");
    ok(after.totalWishes === before.totalWishes && after.distinctClusters === before.distinctClusters, "its counts stay, under the keyed hash");
    ok(wish.recordWish({ need: gone, source: "api", ip: "10.9.0.1" }).recorded === true && !wish.wordingOnBoard(gone) && !readFileSync(file, "utf8").includes(gone), "sent again, its words are not kept, and the answer does not say so");
    ok((await decideWording({ action: "approve", text: gone })).status !== 200 && (await decideWording({ action: "hold", text: gone })).status === 409, "removal is final");
    await wish.rotateWishes({ now: Date.now() + 400 * DAY });
    wish.__testSetFilePath(file);
    ok(wish.recordWish({ need: gone, source: "api", ip: "10.9.0.2" }).recorded === true && !wish.wordingOnBoard(gone) && !readFileSync(file, "utf8").includes(gone), "still so after a restart and after every line has aged out");
    ok((await decideWording({ action: "remove", text: "some words nobody sent", confirm: true })).body.removed === 0 && wish.recordWish({ need: "some words nobody sent", source: "api", ip: "10.9.0.3" }).recorded === true && !wish.wordingOnBoard("some words nobody sent") && !readFileSync(file, "utf8").includes("some words nobody sent"), "a wording not on the board can be kept off it too");
    store();
    wish.__testSetFilePath(file);
  }

  // Failures: a lookup that throws with the text in its message, and a board that cannot be read.
  const loud = (t) => { throw new Error(`cannot match ${t}`); };
  const failing = await quietly(() => readAll({ ...deps, match: loud, directory: async (t) => { throw new Error(t.join(" ")); } }));
  ok(!leaks(JSON.stringify(failing)).length, "a lookup that fails with a request in its message does not pass it on");
  let refused = null;
  await quietly(async () => {
    const broken = () => { throw Object.assign(new Error(`broke on ${old[0].need}`), { code: "ETEST" }); };
    bindDemandRadar({ ...deps, directoryReady: broken });
    await warmDemandRadar();
    try { await readDemandRadar({}); } catch (e) { refused = e; }
  });
  ok(refused?.statusCode === 503 && !leaks(`${refused.message}${JSON.stringify(refused)}`).length, `a board that cannot be read is a plain retry (${refused?.message})`);
  ok(logged.some((l) => /demand-radar/.test(l)) && !leaks(logged.join("\n")).length && !/tidyword|freshword/.test(logged.join("\n")), `no request text in any log line (${logged.length} lines)`);

  // Past the retention window a kept board is not served, and closing the date closes a kept board.
  bindDemandRadar(deps);
  await readDemandRadar({});
  const clock = Date.now;
  Date.now = () => clock() + 181 * DAY;
  try { const late = await readDemandRadar({ includeLeftOut: true, limit: 200 }); ok(late.radar.length === 0 && late.summary.realRequests === 0, "text past the time it is kept is gone from a board read earlier"); } finally { Date.now = clock; }
  bindDemandRadar(deps);
  await readDemandRadar({});
  delete process.env.DEMAND_TEXT_SHOWN_SINCE;
  ok((await readDemandRadar({})).radar.length === 0, "a board kept with text is not served once the date is unset");
  ok(!leaks(JSON.stringify(wish.getWishesAggregate())).length, "the free totals hold no text");
  Date.now = today;
}

// --- the real board: callers once across wordings, the whole board, one build ---------------------
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  wish.__testSetFilePath(join(mkdtempSync(join(tmpdir(), "demand-radar-")), "wishes.jsonl"));
  wish.recordWish({ need: "book a train ticket", source: "api", ip: "10.0.0.1" });
  wish.recordWish({ need: "train ticket booking book", source: "mcp", ip: "10.0.0.1" });
  wish.recordWish({ need: "book a train ticket", source: "api", ip: "10.0.0.2" });
  for (let i = 0; i < 520; i++) wish.recordWish({ need: `zeta${i.toString(36)}q word${i.toString(36)}k`, source: "find-miss", ip: `10.1.${i >> 8}.${i & 255}` });
  let matched = 0;
  bindDemandRadar({ match: () => { matched++; return []; }, directoryReady: () => false });
  const [a, b] = await Promise.all([readDemandRadar({ limit: 200 }), readDemandRadar({ sort: "count" })]);
  const beacon = wish.getWishesAggregate();
  const travel = a.topics.find((t) => t.id === "travel");
  ok(travel?.differentRequests === 1 && travel.count === 3 && travel.callers === 2 && travel.callersLast30Days === 2 && travel.trend === "new", `one caller using two wordings counts once (${JSON.stringify(travel)})`);
  ok(a.summary.realRequests > 500 && b.summary.realRequests === a.summary.realRequests && beacon.distinctClusters > 500, `the whole board is read, past one 500-row page (${a.summary.realRequests})`);
  const before = matched;
  await readDemandRadar({ list: "gaps" });
  ok(matched === before && before <= 400, `a second call searches nothing again, and a build searches at most 400 (${before})`);
  ok(!("clusters" in beacon) && Object.keys(beacon).sort().join() === "distinctClusters,qualifiedClusters,qualifyMinCallers,qualifyMinSpanHours,threshold,totalWishes", "the free beacon is totals only");
}

// --- the personal-details check, on made-up samples ---------------------------------------------------
{
  const words = new Set("convert miles kilometers hash json decode base64 text parse report columns book flight translate menu french bitcoin price top news compare pounds square feet company number weather find what day week read page image".split(" "));
  const found = (t) => personalDetailsIn(t, { known: (w) => words.has(w) });
  const personal = {
    "a person's name": ["John Smith born 4 March 1980", "maria garcia 12/03/1975", "background on robert o'neill"],
    "a name beside a date": ["zelda vonquirk 1980-03-04", "born 1980 vonquirk"],
    "a street address": ["742 evergreen terrace springfield", "weather at 221b baker street", "po box 12", "sw1a 1aa weather", "homes in ny 10001"],
    "a phone number": ["call 555-0142", "555 0142", "(212) 555-0142", "ext 4417"],
    "a username": ["jsmith84 posts", "username coolcat_99", "find @someone", "posts by j_smith", "john.smith page"],
    "a key or password": [["sk", "live", "abc"].join("_"), ["pk", "test", "4242"].join("_"), "password: hunter2", "my api key is abc", ["ghp", "abcd1234"].join("_")],
    "an email address": ["mail a.b@shop.example"], "a link": ["read shop.example.com/a"], "a wallet address": ["balance 0x52908400098527886E0F7030069857D2E4169EE7"],
    "a long number": ["order 123456789", "+44 20 7946 0958"], "a code": ["7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU balance"], "an identity number": ["passport 12345"],
    "a name beside a private matter": ["is my neighbour vonquirk divorced"],
  };
  for (const [kind, list] of Object.entries(personal)) for (const t of list) ok(found(t) !== null && (found(t) === kind || !/key|link|email/.test(kind)), `held back: ${t} (${found(t)})`);
  for (const t of ["convert miles to kilometers", "sha256 hash json", "decode base64 text", "parse report.csv columns", "book a flight", "translate a menu to french", "convert 5 pounds to kg", "convert 3 miles to square feet", "compare gpt-5 and gpt4", "top 10 news in 2026", "find a company by number"]) ok(found(t) === null, `not held back: ${t} (${found(t)})`);
  ok(personalDetailsIn("what day of the week is march 3") !== null, "with no catalog to know words from, an uncommon word beside a date is taken for a name");
  for (const v of [undefined, null, true, "true", "1", "yes", ""]) ok(recordOptOut(v) === false, `record=${v} keeps the search`);
  for (const v of [false, "false", "0", "no", "off", "FALSE", "nope", 0, ["false"]]) ok(recordOptOut(v) === true, `record=${JSON.stringify(v)} does not`);
  const npm = await import("../mcp/output-schemas.js");
  // The package cannot know whether a date is recorded, so it names the page that says.
  ok([npm.SEARCH_NOTICE, npm.REQUEST_NOTICE].every((t) => /for 180 days \(how it is used: agent402\.tools\/privacy\)\. Leave out personal or confidential details/.test(t) && !/report/.test(t)) && /record=false/.test(npm.SEARCH_NOTICE), "the npm package's notices say how long and where the uses are listed, and name no report");
  const said = () => [searchNotice(), requestNotice()];
  const shut = said();
  process.env.DEMAND_TEXT_SHOWN_SINCE = "2027-01-05T14:04:30Z";
  const open = said();
  process.env.DEMAND_TEXT_SHOWN_SINCE = "2026-12-27T23:59:00Z";
  const early = said();
  delete process.env.DEMAND_TEXT_SHOWN_SINCE;
  ok(shut.every((t) => /for 180 days\. Leave out/.test(t) && !/report/.test(t)) && early.join() === shut.join(), "with no date, or one before 28 December 2026, the server's notices name no report");
  ok(/180 days and may show it in a paid report\. Leave out/.test(open[0]) && /180 days and may show its wording in a paid report\. Leave out/.test(open[1]), "with a date recorded they do");
}

// --- the privacy page ---------------------------------------------------------------------------
{
  __setNoticeForTest(demandBoardNotice);
  const { privacyPage } = await import("../src/privacy.js");
  const { DAY_KEY_GONE_MINUTES } = await import("../src/wish-day-key.js");
  const plain = (h) => stripTags(h, "").replace(/\s+/g, " ");
  const render = (v) => { if (v) process.env.DEMAND_TEXT_SHOWN_SINCE = v; else delete process.env.DEMAND_TEXT_SHOWN_SINCE; try { return plain(privacyPage("https://agent402.tools")); } finally { delete process.env.DEMAND_TEXT_SHOWN_SINCE; } };
  const shut = render(null), open = render("2027-01-05T14:04:30Z");
  const keep = `We never keep your IP address with it. To count separate callers we keep a code made from the address and a random key that is new each day. We delete the key within ${DAY_KEY_GONE_MINUTES} minutes of the end of that day (UTC), or when our server next starts if it is down then, and after that the code can't be traced back to the address. We delete the text, context and code 180 days after the request was sent.`;
  ok([shut, open].every((p) => p.includes(keep) && !/hash of your IP address combined with the day|on the demand board \(combined with the day\)/.test(p) && p.includes("our legitimate interest in learning and reporting which tools are missing, for the demand board and the paid report, which you can object to;")), "/privacy says how callers are counted and the legal basis, date or no date");
  ok(open.includes("Until then, the wording of a request sent on or after 5 January 2027, 14:05 UTC can appear in a paid report about what agents ask for. The report never shows your context or the code. An automatic check looks for personal details, links, wallet addresses and codes, and we leave out any wording where it finds them. We also read each wording before it is shown. Both can miss something, so please leave personal or confidential details out of a request. A request sent before 5 January 2027, 14:05 UTC is only counted in the report, under a topic in our own words, with dates and how many callers asked, and its entry still leaves the board after 30 days without a repeat. To have wording taken out of the report, email help@agent402.tools with the wording. You don't need to say who you are. We can't take back a copy a buyer already has;"), "with a date recorded it prints the approved notice with that date");
  ok([shut, open].every((p) => p.includes("that finds no matching tool, a step of a longer search that no tool here matches well (in your words), the name of a part")), "it says a step of a longer search is kept, in the caller's words");
  ok(!/paid report about what agents ask/.test(shut) && /an entry leaves the board after 30 days without a repeat;/.test(shut), "with none it keeps the earlier promise alone");
  const env = { DEMAND_TEXT_SHOWN_SINCE: "2027-01-05T14:04:30Z" };
  ok(textShownSince(env, Date.parse("2027-01-05T14:04:59Z")) === null && textShownSince(env, Date.parse("2027-01-05T14:05:00Z")) === Date.parse("2027-01-05T14:05:00Z"), "the page prints the date before the report opens, and both use the same minute");
}

// --- the data processing addendum ---------------------------------------------------------------
{
  const { dpaPage } = await import("../src/dpa.js");
  const plain = (h) => stripTags(h, "").replace(/\s+/g, " ");
  const shut = plain(dpaPage("https://agent402.tools"));
  process.env.DEMAND_TEXT_SHOWN_SINCE = "2027-01-05T14:04:30Z";
  const open = plain(dpaPage("https://agent402.tools"));
  delete process.env.DEMAND_TEXT_SHOWN_SINCE;
  const told = "Searches and tool requests kept on our demand board are not part of that data: the privacy policy says how long we keep them";
  ok([shut, open].every((p) => p.includes("analytics, and the searches and tool requests kept on our demand board), we are an independent controller")), "/dpa lists the board where we are the controller");
  ok(shut.includes(`${told}.`) && open.includes(`${told} and when their wording can appear in a paid report.`), "and names the paid report only once a date is recorded");
}

// --- what is missing, in our own words ----------------------------------------------------------
{
  const { WHAT_IS_MISSING, MISSING_WRITTEN_ON, missingLine, unreadFor } = await import("../src/demand-missing.js");
  const texts = Object.entries(WHAT_IS_MISSING).map(([id, m]) => [id, m.text]);
  const ids = new Set(TOPICS.map((t) => t.id));
  ok(texts.length > 0 && texts.every(([id, t]) => ids.has(id) && id !== OTHER_TOPIC.id && t.length <= 300 && /[.]$/.test(t) && (t.match(/[.](?= |$)/g) || []).length <= 2), "each text belongs to a named topic and is one or two sentences");
  ok(texts.every(([, t]) => !/https?:|www\.|\.(com|tools|xyz)\b|@|\$|\d/.test(t)), "none holds a link, an address, a price or a number");
  ok(/^\d{4}-\d{2}-\d{2}$/.test(MISSING_WRITTEN_ON), "the date they were written is stated");
  const row = (text, list) => ({ text, wordings: [text], terms: [], reason: null, list, tools: [] });
  const asks = (by) => (t) => ({ count: t.length, callers: t.reduce((n, x) => n + (by[x] || 0), 0), first: NOW, last: NOW, last30: 0, prev30: 0 });
  const zone = (rows, by, tools) => placeTopics(rows, { asks: asks(by), tools, now: NOW }).find((t) => t.id === "time-zones");
  const [a, b] = ["suggest a slot in two time zones", "unix timestamp to utc"];
  ok(zone([row(a, "gaps")], { [a]: 2 }).missing?.text === WHAT_IS_MISSING["time-zones"].text, "a topic with unserved requests from two callers says what is missing");
  ok(zone([row(a, "gaps"), row(b, "served")], { [a]: 1, [b]: 3 }).missing === null && zone([row(a, "served")], { [a]: 4 }).missing === null, "not when one caller had the need, nor when a tool here serves it");
  const [c, d] = ["a meeting that suits three time zones", "read a sundial in two time zones"];
  const both = zone([row(a, "gaps"), row(c, "close")], { [a]: 1, [c]: 2 }).missing;
  ok(both?.text === WHAT_IS_MISSING["time-zones"].text && both.callers === 3, `a request a tool here does in part counts towards the line as much as an unserved one (${both?.callers})`);
  ok(zone([row(a, "close"), row(d, "gaps")], { [a]: 1, [d]: 5 }).missing === null, "control: callers with another need in the same topic do not count towards it");
  // A tool that may end a line takes the line out, whatever is written.
  const fares = [{ slug: "slot-finder", name: "Slot finder", description: "Propose a meeting that suits everyone." }];
  ok(zone([row(a, "gaps")], { [a]: 2 }, fares).missing === null && missingLine("time-zones", [{ slug: "hash", name: "Hash", description: "Hash a text." }]) !== null, "a listed tool that uses the topic's key words and was not read takes the line out");
  const says = { "time-zones": "Propose a meeting time that suits several time zones", encoding: "Read every row of a table and hash it", "receipts-proofs": "Verify an Ed25519 signature on any message", "audio-video": "Sync graphics on a live stream", "public-records": "Find a device by its number", "web-search": "Specs of any car" };
  const blind = texts.map(([id]) => id).filter((id) => !says[id] || unreadFor(id, [{ slug: "new-tool", description: says[id] }]).length !== 1);
  ok(blind.length === 0, `each topic's key words notice a tool that would do its job (${blind.join(", ") || "all"})`);
  const out = await answer([cl(a, 2, {}, { callers: 2 })], {}, {}, { match: () => [] });
  ok(out.topics[0].whatIsMissingWrittenOn === MISSING_WRITTEN_ON && out.topics.every((t) => ("whatIsMissing" in t) === ("whatIsMissingWrittenOn" in t)) && out.legend.whatIsMissing.includes(`written on ${MISSING_WRITTEN_ON}`), "the answer dates it");
}

// --- a program on a timer is one caller ---------------------------------------------------------
{
  const { onTimer, asksOf } = await import("../src/wish.js");
  const every = (gap, n, off = () => 0) => Array.from({ length: n }, (_, i) => [NOW + i * gap + off(i), "find-miss", `c${i}`]);
  const H = 3_600_000;
  ok(onTimer(every(17.5 * H, 9, (i) => (i % 2) * 60_000)) && onTimer(every(24.1 * H, 7).reverse()), "a wording asked at one interval, a minute either way and in any order, is a timer");
  ok(!onTimer(every(24 * H, 4)) && !onTimer(every(24 * H, 7, (i) => (i % 3) * H)) && !onTimer(every(1000, 9)) && !onTimer(undefined), "four asks, a person's daily habit or a burst of retries is not");
  ok(typeof asksOf === "function" && asksOf(["never asked"]).callers === 0, "control: nothing asked, no caller");
}

// --- a tool that plainly does it, under the score floor -------------------------------------------
{
  const hit = (over) => ({ slug: "coin-price", name: "Coin price", url: "u", price: "$0.01", strong: false, listing: "coin price Current price of bitcoin or another coin", names: "coin price Coin price bitcoin crypto", answers: true, ranked: false, ...over });
  const placed = async (text, hits) => { bindDemandRadar({}); const g = await groupRequests([cl(text, 2, { "find-miss": 2 })], { now: NOW }); await placeRequests(g.rows, { match: () => hits }); return g.rows[0]; };
  const q = "live bitcoin price in usd";
  const named = await placed(q, [hit()]);
  ok(named.list === "served" && named.closestTool.slug === "coin-price", `"${q}" is served by the tool our search puts first and whose own names carry its words (${named.list})`);
  for (const w of ["bitcoin price today", "what is the bitcoin price right now", "real-time bitcoin price"]) ok((await placed(w, [hit()])).list === "served", `"${w}" too: when it is wanted is not what is wanted`);
  ok((await placed(q, [hit({ answers: false })])).list === "gaps", "control: the same row, when our search says it does not answer the request, leaves it a gap");
  ok((await placed("live bitcoin mining profitability", [hit()])).list !== "served", "control: a request the names do not carry in full is not served by them");
  ok((await placed("bitcoin", [hit()])).list !== "served", "control: one word never proves it alone");
  // "read", "the" and "text" say how, so this turns on "screenshot" alone: the
  // tool that takes one shares the word, and the one our search answers with reads it.
  const shot = hit({ slug: "screenshot", listing: "screenshot of a page", names: "screenshot", ranked: true, strong: true, answers: false }), ocr = hit({ slug: "image-ocr", listing: "image text", names: "image ocr", ranked: true });
  const read = await placed("read the text in a screenshot", [ocr, shot]);
  ok(read.list === "served" && read.closestTool.slug === "image-ocr", `one word compared: the tool our search answers with, not the one that shares the word (${read.closestTool.slug})`);
  const plain = await placed("take my screenshot", [{ ...shot, answers: true }]);
  ok(plain.closestTool.slug === "screenshot" && plain.list === "served", "control: a request for the screenshot itself keeps its tool");
  ok((await placed("format json with tabs", [hit({ slug: "json-format", listing: "json format tabs", names: "json", ranked: true })])).whyMissed.startsWith("Only one word of the request"), "a row compared on one word says so, never that every word matched");
  ok(/uses all 2 words compared/.test(named.whyMissed), `and one compared on two says two (${named.whyMissed})`);
  const calc = hit({ slug: "sums", name: "Sums", listing: "sums arithmetic", names: "sums arithmetic", ranked: true });
  const part = await placed("bus fleet arithmetic rota planner", [calc]);
  ok(part.list === "close" && part.tools[0]?.slug === "sums" && part.closestTool.serves === false, `a request our search answers with a tool sharing few of its words is partly served, never a gap (${part.list})`);
  ok((await placed("bus fleet arithmetic rota planner", [{ ...calc, answers: false }])).list === "gaps", "control: without our search's answer it stays a gap");
  ok((await placed("why do harbour bells ring", [hit({ slug: "ask", listing: "ask", names: "ask", anyWords: true })])).tools[0]?.slug === "ask", "a question the answer tool takes whole names that tool, though they share no word");
  ok((await placed("why do harbour bells ring", [hit({ slug: "other", listing: "other", names: "other" })])).list === "gaps", "control: any other tool that shares no word is not named");
  const two = await placed("ledger page sum grand", [hit({ slug: "lint", listing: "ledger", names: "ledger", ranked: true, answers: false }), hit({ slug: "adder", listing: "ledger sum", names: "ledger sum", ranked: true, answers: false })]);
  ok(two.closestTool.slug === "adder", "among tools that do part, the one sharing the most words is the closest");
}

// --- what it will not read, and what its labels mean ---------------------------------------------
{
  const { RADAR_LISTS, validateRadarInput } = await import("../src/demand-radar-input.js");
  const said = (input) => { try { validateRadarInput(input); return null; } catch (e) { return `${e.statusCode} ${e.message}`; } };
  for (const [input, want] of [
    [{ sort: "bogus" }, '400 "sort" must be one of: callers, count, recent'], [{ list: "missing" }, '400 "list" must be one of: all, gaps, close, served, outside'],
    [{ limit: 500 }, '400 "limit" must be a whole number from 1 to 200'], [{ limit: "0" }, '400 "limit" must be a whole number from 1 to 200'], [{ limit: 2.5 }, '400 "limit" must be a whole number from 1 to 200'],
    [{ minCount: -1 }, '400 "minCount" must be a whole number of 1 or more'], [{ qualifiedOnly: "yes" }, '400 "qualifiedOnly" must be one of: true, false'],
  ]) ok(said(input) === want, `${JSON.stringify(input)} is refused (${said(input)})`);
  for (const input of [{}, { limit: 1 }, { limit: "200" }, { limit: "", sort: "" }, { sort: "Recent", list: "OUTSIDE" }, { minCount: "3", qualifiedOnly: true, includeLeftOut: "false" }, undefined]) ok(said(input) === null, `control: ${JSON.stringify(input)} is read`);
  const def = X402_TOOLS.find((t) => t.slug === "demand-radar"), { preValidateInput } = await import("../src/handler-input.js");
  const refusal = preValidateInput(def, { method: "GET", query: { sort: "bogus", limit: "500" }, headers: {}, path: "/api/demand-radar" });
  ok(refusal?.status === 400 && /must be one of: callers, count, recent/.test(refusal.body.error), "the paid gate refuses it before the payment is taken");
  let late = null; try { await readDemandRadar({ limit: 500 }); } catch (e) { late = e.statusCode; }
  ok(late === 400, "and the report itself never replaces it with a default");
  const out = await answer([cl("suggest a slot in two time zones", 2, {}, { callers: 2 }), cl("rename a harbour", 3)], {}, {}, { match: () => [] });
  const { legend } = out;
  ok(["list", "signalType", "qualified", "gapToThreshold", "nearThreshold"].every((k) => typeof legend[k] === "string" && k in out.radar[0]) && /5 signals or more from 3 callers or more.*over 24 hours/.test(legend.qualified), `the answer explains its own labels, with the bar in use (${legend.qualified})`);
  ok(RADAR_LISTS.slice(1).every((l) => legend.list.includes(`${l}: `)) && ["discoverability", "explicit-request", "mixed"].every((l) => legend.signalType.includes(`${l}: `)), "every label it can give is explained");
  const zone = out.topics.find((t) => t.topic === "Time zones and timestamps"), rest = out.topics.find((t) => t.topic === "Other requests");
  ok(JSON.stringify(zone.gaps) === '[{"callers":2,"count":2}]' && zone.callersNotServed === 2 && zone.whatIsMissing && zone.whatIsMissingCallers === 2, "each unserved request carries its own caller count, and the topic says what was missing");
  ok(rest.notServedHere === 1 && !("gaps" in rest) && !("whatIsMissing" in rest) && !JSON.stringify(out).includes("whyNotSaid") && /each need came from one caller/.test(out.legend.whatIsMissing), "a need only one caller had is counted, not described, and the reason is said once, in the legend");
  ok(!JSON.stringify(out.topics).includes("harbour"), "no wording under a topic");
}

// --- the summary's order ------------------------------------------------------------------------
{
  const topic = (id, callers, gaps, last30, prev30, gapCallers = gaps && callers, over = {}) => ({ id, topic: id, count: callers, differentRequests: 5, callers, first: NOW, last: NOW, last30, prev30, trend: "growing", servedHere: 0, closeHere: 0, notServedHere: gaps, callersNotServed: gapCallers, gaps: [], missing: null, closestTools: [], ...over });
  const kept = { at: NOW, windowDays: 180, notShown: {}, agg: {}, rows: [], leftOut: {}, clustersRead: 3, textSince: null, marketplaceChecked: false, callers: { callers: 351, last30: 9, prev30: 1 },
    topics: [topic("few", 4, 9, 2, 0), topic("many", 30, 1, 3, 0), topic("none", 90, 0, 3, 5)] };
  const { summary } = radarAnswer(kept);
  const need = (callers, last = NOW, last30 = 0) => ({ missing: { text: "A tool.", callers, last30, last } });
  const DAY = 86_400_000, supply = new Map([["line:b", { state: "none found" }], ["line:c", { state: "offered", listings: 3, sellers: 2, lowestUsd: 0.01, middleUsd: 0.01, highestUsd: 0.5 }]]);
  const sold = [{ topicId: "d", topic: "d", slug: "seller-tool", price: "$0.01", sales: 7, buyers: 3, priorSales: 2 }];
  const topics = [topic("a", 50, 1, 0, 0), topic("b", 9, 2, 0, 0, 2, need(3)), topic("c", 7, 1, 0, 0, 3, need(3)), topic("d", 5, 1, 0, 0, 3, need(3, NOW - DAY)), topic("e", 5, 0, 0, 0, 0, need(4, NOW - 40 * DAY))];
  const full = radarAnswer({ ...kept, topics, supply, sold });
  ok(full.whatToBuild.map((x) => x.topic).join() === "e,b,c,d", `what to build: callers with the unmet need, then the latest request, then whether anybody sells it; a topic with no line is not there (${full.whatToBuild.map((x) => x.topic)})`);
  const [e, b, c, d] = full.whatToBuild;
  ok(Object.keys(full)[0] === "whatToBuild" && b.why === "3 callers, counted per day, needed it in 180 days, last on 2026-07-14. Our searches of outside listings found none for it." && b.callers === 3 && !("separateCallers" in b), `it comes first, each with a plain reason (${b.why})`);
  ok(/2 outside sellers list something named for it, from \$0\.01 to \$0\.5\./.test(c.why) && /are not checked for it\./.test(e.why) && e.outsideSellers.state === "not checked" && /seller-tool, 7 sales to 3 known buyers/.test(d.why) && !("ourSalesInTopicLast30Days" in b), "outside prices and our own sales nearby are said when known, and never a zero");
  ok(/^Nothing stands out yet\. The best supported need \(e\) had 4 callers, counted per day,/.test(full.summary.whatStandsOut), `weak demand is called weak (${full.summary.whatStandsOut})`);
  ok(/^Stands out: b\./.test(radarAnswer({ ...kept, supply, topics: [topic("b", 9, 2, 1, 0, 2, need(5, NOW, 1))] }).summary.whatStandsOut) && /^Nothing stands out yet: no unmet need/.test(summary.whatStandsOut), "control: five callers, one of them lately, and nobody selling it does stand out");
  ok(/^Nothing stands out/.test(radarAnswer({ ...kept, topics: [topic("b", 9, 2, 1, 0, 2, need(5, NOW, 1))] }).summary.whatStandsOut), "the same need, before outside sellers are checked, does not");
  ok(full.topics.map((t) => t.id).join() === "b,c,d,e,a", `topics that say what is missing come first (${full.topics.map((t) => t.id)})`);
  ok(JSON.stringify(full.summary.alreadyPaidFor) === '[{"topic":"d","slug":"seller-tool","price":"$0.01","sales":7,"buyers":3,"priorSales":2}]', "what agents already pay for names each tool's topic, whether or not a request came near it");
  // Falling or rising, and how much of it is our own search.
  const trend = (callers, served, open) => radarAnswer({ ...kept, callers: { callers: 99, ...callers }, served, open }).summary.trend;
  const fell = trend({ last30: 11, prev30: 45 }, { last30: 4, prev30: 25 }, { last30: 7, prev30: 20 });
  ok(/^Requests on record are falling: 11 callers, counted per day, in the last 30 days, against 45/.test(fell) && /25 of the earlier 45 .* 4 of the later 11\. Leaving those out, it is 7 against 20\./.test(fell), `a fall is said plainly, with the part a better search explains (${fell})`);
  ok(/are rising/.test(trend({ last30: 9, prev30: 5 })) && /are steady/.test(trend({ last30: 9, prev30: 9 })) && /^Too few/.test(trend({ last30: 1, prev30: 4 })), "control: a rise, a level month and too few to say");
  ok(/keeps a search only when it finds no tool/.test(summary.coverage), "the answer says our own search hides what it already answers");
  const share = (oneCaller) => radarAnswer({ ...kept, oneCaller, topics: [topic("a", 9, 2, 0, 0)] }).summary.headline;
  ok(/ 2 of the requests came from one caller each: early signals/.test(share(2)) && / Every request came from one caller each/.test(share(5)) && !/one caller/.test(share(0)), `how many came from one caller is counted, never assumed (${share(2).slice(-90)})`);
  ok(summary.heatingUp.map((t) => t.topic).join() === "many", "heating up needs three callers in the last 30 days");
  ok(/ from 351 callers, counted per day, in the last 180 days/.test(summary.headline), "the headline says callers are counted per day");
}

// --- a tool about something else, and what a partly serving one does -----------------------------
{
  const hit = (over) => ({ slug: "tape-measure", name: "Tape measure", url: "u", price: "$0.01", strong: false, does: "Measures a room.", listing: "tape measure for a room", names: "tape measure", answers: false, ranked: true, ...over });
  const run = async (text, hits, callers = 2) => { const g = await groupRequests([cl(text, 2, {}, { callers })], { now: NOW }); bindDemandRadar({}); await placeRequests(g.rows, { match: () => hits }); return { row: g.rows[0], topic: placeTopics(g.rows, { asks: () => ({ count: 2, callers, first: NOW, last: NOW, last30: 0, prev30: 0 }), now: NOW })[0] }; };
  // Shares "lounge", "poster" and "room", none of which makes it a podcast request.
  const text = "podcast lounge poster room rota", off = await run(text, [hit({ listing: "lounge poster room" })]);
  ok(off.row.list === "gaps" && off.topic.closestTools.length === 0, `a tool that uses none of the topic's words does no part of the request and is not named (${off.row.list})`);
  const on = await run(text, [hit({ slug: "podcast-notes", listing: "podcast audio lounge notes" })]);
  ok(on.row.list === "close" && on.topic.closestTools[0].slug === "podcast-notes" && on.topic.closestTools[0].doesPart === 1, "control: one that uses the topic's words is");
  const joined = await run("comma-delimited lounge poster rota", [hit({ slug: "table-reader", listing: "comma delimiter lounge poster" })]);
  ok(joined.row.list !== "gaps", "a topic word spelled another way (delimited, delimiter) still counts, so what we sell is not listed as a gap");
  const answered = await run("podcast lounge rota", [hit({ listing: "lounge rota", answers: true })]);
  ok(answered.row.list === "gaps" && answered.row.closestTool === null && answered.topic.closeHere === 0 && answered.topic.closestTools.length === 0, "a tool about something else does no part and is not named, even when our search picks it");
  const general = await run("podcast lounge rota", [hit({ slug: "answer-any", listing: "lounge", answers: true, anyWords: true })]);
  ok(general.row.list === "close" && general.topic.closestTools[0].slug === "answer-any" && !("otherTopic" in general.topic.closestTools[0]), "a general search or answer tool our search picks does a part, and is named wherever it is counted");
  const out = radarAnswer({ ...(await board([cl(text, 2, {}, { callers: 2 })])), topics: [on.topic] });
  ok(out.topics[0].closestTools[0].does === "Measures a room." && !("sales" in out.topics[0].closestTools[0]) && !("serves" in out.topics[0].closestTools[0]), "a partly serving tool says what it does; no sales and no zero");
}

// --- a word that belongs to other trades too files no tool, and moves a request to its tool's topic ---
{
  const { topicOfTool, toolFits } = await import("../src/demand-topics.js");
  const kits = (await Promise.all(["gov-kit", "kit", "contract-kit", "weather-energy-kit", "company-registry-kit", "derivatives-kit"].map((k) => import(`../src/tools/${k}.js`)))).flatMap((m) => Object.values(m).filter(Array.isArray).flat()).filter((t) => t?.slug && t.description);
  const memory = { slug: "memory-grant", name: "Memory grant", tags: ["memory", "grant", "sharing", "coordination", "multi-agent", "acl"], description: "Share your namespace with another wallet so different agents can coordinate through it. Grant read or readwrite access to a grantee wallet." };
  const web = { slug: "search", name: "Web search", tags: ["web search", "web-search", "search"], description: "Live web search: ranked results with url, description, age and publishedAt date. Use when an agent needs fresh web pages on a topic." };
  const tool = (slug) => (slug === "memory-grant" ? memory : slug === "search" ? web : kits.find((t) => t.slug === slug));
  const nameOf = (t) => `${t.slug.replace(/-/g, " ")} ${t.name}`, listingOf = (t) => `${nameOf(t)} ${(t.tags || []).join(" ")} ${t.description}`;
  const filed = (slug) => topicOfTool(nameOf(tool(slug)), listingOf(tool(slug)));
  const want = { "vin-decode": "other", "memory-grant": "other", search: "web-search", "calldata-decode": "wallets-chains", "solar-forecast": "weather", "company-registry": "public-records", base64: "encoding", "url-code": "encoding", hash: "hashing", "date-diff": "dates", "jwt-decode": "sign-in-tokens", regex: "code", "user-agent": "other", "perp-funding": "crypto-prices", "perp-basis": "crypto-prices", "perp-markets": "crypto-prices", "perp-open-interest": "crypto-prices" };
  const got = Object.fromEntries(Object.keys(want).map((slug) => [slug, tool(slug) ? filed(slug) : "no such tool"]));
  ok(JSON.stringify(got) === JSON.stringify(want), `a tool is filed by a word that says its topic, never by one like "decode" or "grant" alone (${Object.keys(want).filter((k) => got[k] !== want[k]).map((k) => `${k}: ${got[k]}`).join(", ") || "all as named"})`);
  ok(!toolFits("encoding", nameOf(tool("vin-decode")), listingOf(tool("vin-decode"))) && toolFits("encoding", nameOf(tool("base64")), listingOf(tool("base64"))), "nor does a loose word alone make a tool fit a request's topic");
  // The report's own section, from the same listings: sibling tools stand under one heading.
  const { soldByTopic: sold } = await import("../src/demand-radar.js");
  const perps = kits.filter((t) => /^perp-/.test(t.slug)), sells = ["vin-decode", "memory-grant", "search", "base64", "company-registry"].map(tool);
  const under = Object.fromEntries(sold([...perps, ...sells].map((t) => ({ slug: t.slug, sales: 1, buyers: 1, priorSales: 0 })), [...perps, ...sells]).map((r) => [r.slug, r.topic]));
  ok(perps.length >= 7 && perps.every((t) => under[t.slug] === "Crypto prices and indicators"), `every perp tool that sold stands under one heading, perp-basis beside perp-funding (${perps.filter((t) => under[t.slug] !== "Crypto prices and indicators").map((t) => `${t.slug}: ${under[t.slug]}`).join(", ") || `${perps.length} together`})`);
  ok(under["vin-decode"] === "Other tools" && under["memory-grant"] === "Other tools" && under.search === "Web search and news" && under.base64 === "Encoding and decoding" && under["company-registry"] === "Public records and registries", `and in that section a vehicle decoder is not under encoding, nor a memory grant under public records, while the tools that belong there are (${JSON.stringify(under)})`);
  const place = async (text, slug, over = {}) => {
    const t = tool(slug), hit = { slug, name: t.name, url: "u", price: "$0.01", strong: false, does: "Does it.", listing: listingOf(t), names: listingOf(t), answers: true, ranked: true, anyWords: slug === "search", ...over };
    const g = await groupRequests([cl(text, 2, {}, { callers: 2 })], { now: NOW }); bindDemandRadar({}); await placeRequests(g.rows, { match: () => [hit] });
    const topic = placeTopics(g.rows, { asks: () => ({ count: 2, callers: 2, first: NOW, last: NOW, last30: 0, prev30: 0 }), now: NOW })[0];
    return { id: topic.id, list: g.rows[0].list, closest: topic.closestTools.map((c) => c.slug).join() };
  };
  const vin = await place("decode vehicle vin", "vin-decode");
  ok(vin.id === "other" && vin.list === "served", `a request to decode a vehicle number is counted where the tool that does it belongs, not under encoding (${JSON.stringify(vin)})`);
  const enc = await place("decode base64 string", "base64");
  ok(enc.id === "encoding" && enc.closest === "base64", `control: one that names an encoding stays there (${JSON.stringify(enc)})`);
  const days = await place("business days between two dates", "search");
  ok(days.id === "dates" && days.list === "gaps" && days.closest === "", `web search does no part of counting days, so it is not the closest tool for dates (${JSON.stringify(days)})`);
  const meeting = await place("central bank meeting schedule", "search");
  ok(meeting.id === "web-search" && meeting.closest === "search", `a schedule to look up is counted under web search, with web search as its tool (${JSON.stringify(meeting)})`);
  const work = await place("find warehouse jobs berlin", "search");
  ok(work.id === "jobs" && work.closest === "search", `control: a topic whose answers are looked up keeps the general tool that finds them (${JSON.stringify(work)})`);
}

// --- outside supply -----------------------------------------------------------------------------
{
  const { TOPIC_SEARCHES, namesIt, readSupply } = await import("../src/demand-supply.js");
  ok(TOPICS.filter((t) => t.id !== "agent-payments").every((t) => TOPIC_SEARCHES[t.id]?.length) && Object.keys(TOPIC_SEARCHES).every((id) => TOPICS.some((t) => t.id === id)), "every topic has searches of our own");
  ok(namesIt("time zone", { name: "Time zones", route: "/x" }) && namesIt("tide table", { name: "x", route: "/api/tideTable" }) && !namesIt("tide", { name: "Bedtide stories", route: "/tidey" }), "whole words of a listing's own name or path, never part of one");
  const rows = [{ seller: "a", method: "GET", url: "a/1", name: "Tide table", route: "/1", priceUsd: 0.02 }, { seller: "a", method: "GET", url: "a/2", name: "Tide table two", route: "/2", priceUsd: 0.5 }, { seller: "b", method: "GET", url: "b/1", name: "Tide table", route: "/", priceUsd: null }, { seller: "c", method: "GET", url: "c/1", name: "Bathroom", route: "/", priceUsd: 9 }];
  const s1 = await readSupply(["tide table", "tide tables"], async () => ({ matched: 4, results: rows }));
  ok(JSON.stringify(s1) === '{"state":"offered","listings":3,"sellers":2,"lowestUsd":0.02,"middleUsd":0.02,"highestUsd":0.5}', `a listing counts once, a weak match never, a missing price is no price (${JSON.stringify(s1)})`);
  ok((await readSupply(["tide table"], async () => ({ matched: 1, results: [rows[3]] }))).state === "unclear" && (await readSupply(["x"], async () => ({ matched: 0, results: [] }))).state === "none found" && (await readSupply(["x"], async () => null)).state === "not checked", "nobody sells it is said only when no listing mentions it");
  const { refreshSupply } = await import("../src/demand-radar.js");
  let asked = 0, ready = false;
  bindDemandRadar({ match: () => [], tools: () => [], directoryReady: () => ready, sellers: async () => { asked++; return { matched: 0, results: [] }; } });
  await refreshSupply();
  ok(asked === 0, "an index still loading is not read");
  ready = true; let empty = true;
  bindDemandRadar({ match: () => [], tools: () => [], directoryReady: () => ready, sellers: async () => { asked++; return empty ? null : { matched: 0, results: [] }; } });
  await refreshSupply(); empty = false; asked = 0; await refreshSupply(); const n = asked; await refreshSupply();
  ok(n > 30 && asked === n, `an unread index is tried again, and once read it is kept (${n} searches)`);
}

// --- the report is never sold without its outside part, unless there is none to read ------------
{
  const { mkdtempSync, readFileSync: read, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path"), { tmpdir } = await import("node:os");
  const { refreshSupply } = await import("../src/demand-radar.js"), { __resetKeptSupply } = await import("../src/demand-supply-kept.js");
  const file = join(mkdtempSync(join(tmpdir(), "radar-supply-")), "supply.json");
  process.env.DEMAND_SUPPLY_FILE = file;
  let ready = false, asked = 0;
  const seller = { seller: "s", method: "GET", route: "/csv", url: "https://zz-seller.example/csv", name: "csv", priceUsd: 0.02 };
  const deps = { match: () => [], tools: () => [], directoryReady: () => ready, directory: async () => ({ matched: 2, results: [] }), sellers: async (q) => { asked++; return { matched: q === "csv" ? 1 : 0, results: q === "csv" ? [seller] : [] }; } };
  const start = () => { __resetKeptSupply(); bindDemandRadar(deps); };
  const buy = async (o = {}) => { try { return await readDemandRadar(o); } catch (e) { return e; } };
  start();
  const cold = await buy();
  ok(cold.statusCode === 503 && cold.retryAfter === 600 && /still loading after a restart/.test(cold.message) && /Try again in 10 minutes/.test(cold.message) && asked === 0, `with the index loading and no earlier reading it is refused, saying when to come back (${cold.message})`);
  ready = true;
  const first = await buy(), says = (a) => a?.summary?.outsideChecked ?? "";
  ok(first.summary?.marketplaceChecked === true && /^Outside sellers were last read on \d/.test(says(first)) && !/not checked/.test(JSON.stringify([first.whatToBuild, first.topics])), `the first report after the index is in waits for the reading, and its two statements agree (${says(first)})`);
  await refreshSupply();
  const stored = read(file, "utf8");
  ok(/"topic:tables"/.test(stored) && !/zz-seller|https?:/.test(stored), "the reading is stored as counts and prices, with no seller's name or address");
  ready = false; asked = 0; start();
  const kept = await buy();
  ok(kept.summary?.marketplaceChecked === true && /loading again after a restart, so this is the last complete reading/.test(says(kept)) && says(kept).startsWith(says(first).slice(0, 50)) && asked === 0, `after a restart the last complete reading is sold with its date (${says(kept)})`);
  const body = JSON.parse(stored);
  writeFileSync(file, JSON.stringify({ ...body, at: Date.now() - 8 * 86_400_000 })); start();
  ok((await buy()).statusCode === 503, "a reading over a week old is not");
  const changed = (keys) => JSON.stringify({ ...body, sets: Object.fromEntries(Object.entries(body.sets).map(([k, v]) => [k, keys(k) ? { ...v, q: "other" } : v])) });
  writeFileSync(file, changed((k) => !k.startsWith("line:"))); start();
  ok((await buy()).statusCode === 503, "nor one made with other searches than this build's for more than half of them");
  // A release that changed one topic's searches: the rest of the reading stands, and the answer names what is not read.
  writeFileSync(file, changed((k) => k === "topic:tables")); start();
  const part = await buy();
  ok(part.summary?.marketplaceChecked === true && /topics are not read yet: Spreadsheets and tables\.$/.test(says(part)) && !/complete reading/.test(says(part)) && asked === 0, `one changed search leaves the rest of the reading on sale, with its topic named as not read (${says(part)})`);
  ok(/summary\.outsideChecked names the topic as not read yet/.test(part.legend?.outsideSellers || ""), "and the legend says what not checked means then");
  ready = true;
  const whole = await buy();
  ok(asked > 0 && !/not read yet/.test(says(whole)), `once the index is in, the changed searches are read before the next sale (${says(whole)})`);
  await refreshSupply();
  // The stored reading cannot be fetched at the first try (the database down at boot).
  ready = false; asked = 0; writeFileSync(file, "{ cut"); start();
  const unread = await buy();
  ok(unread.statusCode === 503 && unread.retryAfter === 120 && /could not be fetched/.test(unread.message), `a reading that could not be fetched is not called missing (${unread.message})`);
  writeFileSync(file, stored);
  ok((await buy()).summary?.marketplaceChecked === true, "and the next buyer is served from it, with no restart and the index still loading");
  // Servers started together do not look at the reading's age at the same moments.
  const real = globalThis.setInterval, every = [];
  globalThis.setInterval = (fn, ms) => { every.push(ms); return real(() => {}, 1e9); };
  try { for (let k = 0; k < 8; k++) bindDemandRadar(deps); } finally { globalThis.setInterval = real; }
  ok(new Set(every).size === 8 && every.every((ms) => ms >= 3_600_000 && ms <= 5_400_000), `each server's timer has its own length, 60 to 90 minutes (${every.map((ms) => Math.round(ms / 60_000)).join()})`);
  // Nobody asks for days: the timer's turn keeps it fresh.
  const { keepSupplyFresh } = await import("../src/demand-radar.js"), old = (days, over = {}) => JSON.stringify({ ...body, ...over, at: Date.now() - days * 86_400_000 }), at = () => JSON.parse(read(file, "utf8")).at;
  writeFileSync(file, old(6)); start(); await buy(); asked = 0;
  await keepSupplyFresh?.();
  ok(asked === 0 && at() < Date.now() - 5 * 86_400_000, "control: with the index loading the timer reads nothing");
  ready = true; await keepSupplyFresh?.();
  ok(asked > 0 && at() > Date.now() - 60_000, "a reading over a day old is made again with nobody asking, and stored");
  asked = 0; await keepSupplyFresh?.();
  ok(asked === 0, "one that is not is left alone");
  writeFileSync(file, old(3)); start(); ready = false; await buy(); writeFileSync(file, old(0)); ready = true; asked = 0; await keepSupplyFresh?.();
  ok(asked === 0, "and one another server has made since is taken, not made twice");
  rmSync(file); ready = true; __resetKeptSupply(); bindDemandRadar({ ...deps, sellers: async () => null });
  const none = await buy();
  ok(none.summary?.marketplaceChecked === false && /holds no index/.test(says(none)) && !/last read/.test(says(none)), `a server with no index at all says so and answers (${says(none)})`);
  bindDemandRadar({});
}

// --- what a buyer could not act on ----------------------------------------------------------------
{
  const base = { at: NOW, windowDays: 180, notShown: {}, agg: {}, rows: [], leftOut: {}, clustersRead: 3, textSince: null, callers: { callers: 9, last30: 9, prev30: 1 } };
  const topic = (id, over = {}) => ({ id, topic: id.toUpperCase(), count: 4, differentRequests: 1, callers: 4, first: NOW, last: NOW, last30: 1, prev30: 0, trend: "new", servedHere: 0, closeHere: 0, notServedHere: 1, callersNotServed: 4, gaps: [{ callers: 4, count: 4 }], missing: null, closestTools: [], ...over });
  const line = { text: "A tool.", callers: 3, last30: 1, last: NOW };
  const a = radarAnswer({ ...base, topics: [topic("a"), topic("b", { missing: line }), topic("c", { gaps: [] })], supply: new Map([["topic:b", { state: "offered", listings: 1, sellers: 1 }], ["topic:a", { state: "unclear" }]]), sold: [{ topicId: "b", topic: "B", slug: "one", price: "$0.01", sales: 84, buyers: 1, priorSales: 0 }] });
  ok(/by hand/.test(a.summary.writtenByHand) && / on 2026-12-28\. A: this topic shows a need/.test(a.summary.writtenByHand), `a need with no line is named once, with the last reading's date (${a.summary.writtenByHand})`);
  ok(!/two callers/.test(radarAnswer({ ...base, topics: [topic("b", { missing: line })] }).summary.writtenByHand), "control: with a line on every need it only says when they were written");
  ok(/one, 84 sales to 1 known buyer\./.test(a.whatToBuild[0].why) && JSON.stringify(a.whatToBuild[0].ourSellingTools) === '[{"slug":"one","sales":84,"buyers":1}]', `buyers stand beside sales (${a.whatToBuild[0].why})`);
  ok(radarAnswer({ ...base, topics: [topic("a"), topic("b")], supply: new Map([["topic:b", { state: "offered" }], ["topic:a", { state: "unclear" }]]) }, { list: "outside" }).topics.map((t) => t.id).join() === "b", "list=outside gives the topics an outside listing is named for");
  // A name that is no option here never turns a buyer away: it is skipped, and said first.
  const { validateRadarInput } = await import("../src/demand-radar-input.js");
  const passes = (i) => { try { validateRadarInput(i); return true; } catch { return false; } };
  const sent = (i) => radarAnswer({ ...base, topics: [topic("a")] }, i);
  const odd = sent({ days: "30", topic: "travel" });
  ok(passes({ days: "30", topic: "travel" }) && Object.keys(odd.summary)[0] === "skippedOptions" && /^days and topic are not options here, so the whole report is shown\. The options are sort, list, limit, minCount, qualifiedOnly and includeLeftOut\.$/.test(odd.summary.skippedOptions) && odd.ignoredParams.join() === "days,topic", `an option it does not have is served, and named first (${odd.summary.skippedOptions})`);
  ok(/^days is not an option here, so it changed nothing\./.test(sent({ days: 30, list: "gaps" }).summary.skippedOptions), "with a real option that narrows the report, it does not claim the whole report");
  ok(!/[<>]/.test(JSON.stringify(sent({ "<img src=x>": "1" }).ignoredParams)), "a name is repeated without markup");
  ok([{}, { sort: "count", limit: 10, minCount: 1, qualifiedOnly: false }, { sponsored: "false", record: "false", utm_source: "x", ref: "y", slug: "demand-radar", params: { limit: 1 }, topic: "" }].every((i) => passes(i) && !("ignoredParams" in sent(i)) && !("skippedOptions" in sent(i).summary)), "real options, and names that say how a call was sent, get no such line");
  ok(!passes({ sort: "newest", days: 30 }) && !passes({ limit: 0 }), "a wrong value of a real option is still refused");
}

// --- nothing is said that the count cannot show ---------------------------------------------------
{
  const row = (id, over = {}) => ({ id, topic: id, count: 5, differentRequests: 1, callers: 5, first: NOW, last: NOW, last30: 5, prev30: 0, trend: "new", servedHere: 0, closeHere: 0, notServedHere: 1, callersNotServed: 5, gaps: [], missing: { text: "A tool.", callers: 5, last30: 1, last: NOW }, closestTools: [], ...over });
  const sold = [{ topicId: "a", topic: "a", slug: "paid-by-card", price: "$0.01", sales: 16, buyers: 0, priorSales: 0 }];
  const a = radarAnswer({ at: NOW, windowDays: 180, notShown: {}, agg: {}, rows: [], leftOut: {}, clustersRead: 3, textSince: null, callers: { callers: 10, last30: 10, prev30: 0 }, sold, supply: new Map([["line:a", { state: "none found" }]]), topics: [row("a"), row("other", { topic: "Other requests", missing: null })] });
  const { READABLE_VIEWS } = await import("../src/credits-run.js"), { default: x402 } = await import("../src/tools/x402-kit.js").then((m) => ({ default: Object.values(m).find((v) => Array.isArray(v) && v.some((t) => t.slug === "demand-radar")) }));
  const tool = x402.find((t) => t.slug === "demand-radar"), payments = (await import("node:fs")).readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  const every = [a, READABLE_VIEWS["demand-radar"], tool, payments.match(/^ {2}"demand-radar": .*$/m)[0]].map((x) => JSON.stringify(x)).join("\n");
  ok(!/(separate|distinct|different) ?callers?/i.test(every), `no surface says callers are separate people (${every.match(/.{30}(separate|distinct|different) ?callers?/i)?.[0]})`);
  ok(/^Callers are counted per day, by internet address/.test(a.summary.callersAre) && /less than an hour after the one before/.test(a.summary.callersAre) && /5 callers, counted per day, needed it/.test(a.whatToBuild[0].why) && /Five callers or more, counted per day,/.test(a.summary.whatStandsOut), `what a caller is, is said once and used everywhere (${a.summary.callersAre})`);
  ok(a.summary.headline.includes(`in ${a.topics.length} topics, counting "Other requests"`), `the headline counts the topics listed (${a.summary.headline})`);
  ok(a.summary.alreadyPaidFor[0].buyers === null && a.whatToBuild[0].ourSellingTools[0].buyers === null && /paid-by-card, 16 sales, buyers not known\./.test(a.whatToBuild[0].why) && a.summary.notes.some((n) => /names no buyer/.test(n)), `sales that name no buyer are never "0 buyers" (${a.whatToBuild[0].why})`);
  const { soldByTopic } = await import("../src/demand-radar.js");
  ok(soldByTopic([{ slug: "memory-read", sales: 1, buyers: 1, priorSales: 0 }], [{ slug: "memory-read", name: "Memory read", price: "$0.001", description: "Read a value kept under a slug." }])[0].topic === "Other tools", "a tool named for no topic is not filed under one for a word in its text");
}

// --- callers of one need ---------------------------------------------------------------
{
  ok(typeof wish.separateCallers === "function" && wish.separateCallers(["never asked"]).callers === 0, "control: nothing asked, no caller");
}

// --- the catalog row ---------------------------------------------------------------------------
{
  const def = X402_TOOLS.find((t) => t.slug === "demand-radar");
  ok(WALLET_ONLY_SLUGS.has("demand-radar") && def.price === "$0.05", "wallet-only, $0.05");
  const real = await answer([cl("suggest a slot in two time zones", 2, {}, { callers: 2 })], {}, {}, { match: () => [] });
  const ex = def.discovery.output.example;
  const keys = (o) => Object.keys(o).sort().join();
  const within = (a, b) => Object.keys(a).every((k) => k in b);
  ok(within(ex, real) && within(ex.topics[0], real.topics[0]) && within(ex.summary, real.summary) && ex.radar.length === 1 && within(ex.radar[0], real.radar[0]), `the published example names only fields the answer has, and shows a request row (${keys(ex.topics[0])})`);
  const kit = readFileSync(new URL("../src/demand-radar.js", import.meta.url), "utf8");
  ok(!/wish\.js|recordWish/.test(readFileSync(new URL("../src/tools/decide-kit.js", import.meta.url), "utf8")), "a paid decision files nothing on the board");
  ok(/getWishesAggregate\(\{ detailed: true, all: true, staleDays: windowDays \}\)/.test(kit), "the paid read asks for the whole detailed board, never the beacon");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
