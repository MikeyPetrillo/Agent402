// scripts/test-x-data-kit.js
// Offline tests for src/tools/x-data-kit.js. No bearer, no network: every
// upstream call is served by a stubbed globalThis.fetch. Covers: the catalog
// envelope, the gating predicate, no-key -> 503, input validation (400),
// fixture output shapes, and the 429 / 401 / 404 / 5xx / timeout mapping.
// Live calls need a real X_BEARER_TOKEN and are not exercised here.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { X_DATA_TOOLS, xDataEnabled, __test } from "../src/tools/x-data-kit.js";
import { upstreamCosts } from "../src/upstream-costs.js";
import { requireUpstreamCosts } from "./lib/require-upstream-costs.js";
requireUpstreamCosts("test-x-data-kit");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
const h = (slug) => X_DATA_TOOLS.find((t) => t.slug === slug).handler;

async function throws(promise, status, label, re) {
  try { await promise; fail++; console.error(`ASSERT FAIL - ${label} (did not throw)`); }
  catch (e) {
    if (e.statusCode === status && (!re || re.test(e.message))) { pass++; console.log(`ok - ${label} -> ${status}`); }
    else { fail++; console.error(`ASSERT FAIL - ${label}: expected ${status}${re ? ` /${re.source}/` : ""}, got ${e.statusCode} (${e.message})`); }
  }
}

const realFetch = globalThis.fetch;
const jsonRes = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

// ----------------------------------------------------------------------------
// Catalog envelope
// ----------------------------------------------------------------------------
// Priced 2026-08-27 against X's pay-per-use rate card (private table; page cap 10).
const EXPECTED = { "x-search-recent": "$0.08", "x-user": "$0.015", "x-user-tweets": "$0.088", "x-tweet": "$0.008", "x-users-lookup": "$0.145" };
ok(X_DATA_TOOLS.length === 5, `5 tools exported (got ${X_DATA_TOOLS.length})`);
ok(!X_DATA_TOOLS.some((t) => t.slug === "x-post-counts" || t.slug === "x-trends"), "x-post-counts and x-trends are retired (src/retired-tools.js), not served");
for (const t of X_DATA_TOOLS) {
  ok(EXPECTED[t.slug] === t.price, `${t.slug}: priced ${t.price}`);
  ok(t.route === `POST /api/${t.slug}`, `${t.slug}: POST /api/${t.slug}`);
  ok(typeof t.handler === "function" && typeof t.name === "string" && typeof t.description === "string" && Array.isArray(t.tags), `${t.slug}: envelope`);
  ok(t.discovery?.input && t.discovery?.inputSchema?.properties && t.discovery?.output?.example, `${t.slug}: discovery input + schema + example`);
  ok(!/\u2014/.test(t.description), `${t.slug}: no em dashes in description`);
}

// ----------------------------------------------------------------------------
// Gating predicate reflects env
// ----------------------------------------------------------------------------
const stashed = process.env.X_BEARER_TOKEN;
delete process.env.X_BEARER_TOKEN;
ok(xDataEnabled() === false, "xDataEnabled(): false without X_BEARER_TOKEN");
process.env.X_BEARER_TOKEN = "   ";
ok(xDataEnabled() === false, "xDataEnabled(): whitespace-only token is not configured");
process.env.X_BEARER_TOKEN = "test-bearer-token-0123456789";
ok(xDataEnabled() === true, "xDataEnabled(): true with X_BEARER_TOKEN");

// ----------------------------------------------------------------------------
// No key -> 503 (never reaches fetch)
// ----------------------------------------------------------------------------
delete process.env.X_BEARER_TOKEN;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; return jsonRes(200, {}); };
await throws(h("x-search-recent")({ query: "x402" }), 503, "x-search-recent: 503 without bearer", /^X data tools are not available here: this tool's upstream is not configured on this server$/);
await throws(h("x-user")({ username: "coinbase" }), 503, "x-user: 503 without bearer");
await throws(h("x-user-tweets")({ username: "coinbase" }), 503, "x-user-tweets: 503 without bearer");
await throws(h("x-tweet")({ id: "1800000000000000000" }), 503, "x-tweet: 503 without bearer");
await throws(h("x-users-lookup")({ usernames: ["coinbase"] }), 503, "x-users-lookup: 503 without bearer");
ok(fetchCalls === 0, "no-key path never calls fetch");

// ----------------------------------------------------------------------------
// Input validation (400) - checked BEFORE the key, so no bearer needed
// ----------------------------------------------------------------------------
await throws(h("x-search-recent")({}), 400, "x-search-recent: missing query");
await throws(h("x-search-recent")({ query: "a".repeat(513) }), 400, "x-search-recent: query over 512 chars");
await throws(h("x-search-recent")({ query: "x402", max_results: 5 }), 400, "x-search-recent: max_results below 10");
await throws(h("x-search-recent")({ query: "x402", max_results: 101 }), 400, "x-search-recent: max_results above 100");
await throws(h("x-search-recent")({ query: "x402", max_results: 10.5 }), 400, "x-search-recent: non-integer max_results");
await throws(h("x-search-recent")({ query: "x402", sort_order: "newest" }), 400, "x-search-recent: bad sort_order");
await throws(h("x-search-recent")({ query: "x402", next_token: "bad token!" }), 400, "x-search-recent: bad next_token charset");
await throws(h("x-user")({}), 400, "x-user: missing username");
await throws(h("x-user")({ username: "way_too_long_username_xyz" }), 400, "x-user: username over 15 chars");
await throws(h("x-user")({ username: "bad name" }), 400, "x-user: username with space");
await throws(h("x-user-tweets")({}), 400, "x-user-tweets: neither id nor username");
await throws(h("x-user-tweets")({ id: "abc" }), 400, "x-user-tweets: non-numeric id");
await throws(h("x-user-tweets")({ username: "coinbase", max_results: 4 }), 400, "x-user-tweets: max_results below 5");
await throws(h("x-user-tweets")({ username: "coinbase", exclude_retweets: "maybe" }), 400, "x-user-tweets: non-boolean exclude_retweets");
await throws(h("x-user-tweets")({ username: "coinbase", since_id: "x" }), 400, "x-user-tweets: non-numeric since_id");
await throws(h("x-tweet")({}), 400, "x-tweet: missing id");
await throws(h("x-tweet")({ id: "12ab" }), 400, "x-tweet: non-numeric id");
await throws(h("x-users-lookup")({}), 400, "x-users-lookup: missing usernames");
await throws(h("x-users-lookup")({ usernames: [] }), 400, "x-users-lookup: empty usernames");
await throws(h("x-users-lookup")({ usernames: Array.from({ length: 101 }, (_, i) => `u${i}`) }), 400, "x-users-lookup: over 100 usernames");
await throws(h("x-users-lookup")({ usernames: ["coinbase", "bad name"] }), 400, "x-users-lookup: one invalid username rejects the call");
ok(fetchCalls === 0, "validation failures never call fetch");

// Pure helpers
ok(__test.takeUsername("@Coinbase") === "Coinbase", "takeUsername strips a leading @");
ok(__test.takeId(1800000000000000000n.toString()) === "1800000000000000000", "takeId accepts a 19-digit id string");

// ----------------------------------------------------------------------------
// Fixture shapes (bearer set, fetch stubbed)
// ----------------------------------------------------------------------------
process.env.X_BEARER_TOKEN = "test-bearer-token-0123456789";
let lastUrl = null, lastInit = null;
const SEARCH_FIXTURE = {
  data: [
    { id: "1800000000000000001", text: "x402 is neat", created_at: "2026-08-20T14:05:00.000Z", author_id: "111", lang: "en", conversation_id: "1800000000000000001", possibly_sensitive: false, public_metrics: { retweet_count: 3, reply_count: 1, like_count: 12, quote_count: 0, bookmark_count: 2, impression_count: 1400 } },
    { id: "1800000000000000002", text: "no author in includes", created_at: "2026-08-20T14:06:00.000Z", author_id: "999", lang: "en", public_metrics: { retweet_count: 0, reply_count: 0, like_count: 0, quote_count: 0 } },
  ],
  includes: { users: [{ id: "111", username: "example_dev", name: "Example Dev", verified: false }] },
  meta: { newest_id: "1800000000000000002", oldest_id: "1800000000000000001", result_count: 2, next_token: "b26v89c19zqg8o3fpzbl7" },
};
globalThis.fetch = async (url, init) => { fetchCalls++; lastUrl = new URL(String(url)); lastInit = init; return jsonRes(200, SEARCH_FIXTURE); };

{
  fetchCalls = 0;
  const out = await h("x-search-recent")({ query: "x402 -is:retweet", max_results: 10, sort_order: "relevancy" });
  ok(lastUrl.origin + lastUrl.pathname === "https://api.x.com/2/tweets/search/recent", "search: hits /2/tweets/search/recent");
  ok(lastUrl.searchParams.get("query") === "x402 -is:retweet" && lastUrl.searchParams.get("max_results") === "10" && lastUrl.searchParams.get("sort_order") === "relevancy", "search: query/max_results/sort_order on the wire");
  ok(lastUrl.searchParams.get("expansions") === null && lastUrl.searchParams.get("user.fields") === null && /public_metrics/.test(lastUrl.searchParams.get("tweet.fields")) && /author_id/.test(lastUrl.searchParams.get("tweet.fields")), "search: tweet fields requested, no author expansion (X bills each expanded author)");
  ok(lastInit.headers.Authorization === "Bearer test-bearer-token-0123456789", "search: app-only bearer on the request");
  ok(lastInit.signal instanceof AbortSignal, "search: request carries an abort signal (timeout)");
  ok(out.source === "x-api-v2" && typeof out.fetchedAt === "string" && !Number.isNaN(Date.parse(out.fetchedAt)), "search: source + fetchedAt");
  ok(out.count === 2 && out.tweets.length === 2 && out.nextToken === "b26v89c19zqg8o3fpzbl7", "search: count + tweets + nextToken");
  const t0 = out.tweets[0];
  ok(t0.id === "1800000000000000001" && t0.text === "x402 is neat" && t0.lang === "en" && t0.createdAt === "2026-08-20T14:05:00.000Z", "search: tweet core fields");
  ok(t0.authorId === "111" && t0.author?.username === null && t0.author.name === null && t0.author.verified === null, "search: authorId kept, author fields null (no author read), whatever includes holds");
  ok(t0.metrics.likes === 12 && t0.metrics.retweets === 3 && t0.metrics.replies === 1 && t0.metrics.quotes === 0 && t0.metrics.bookmarks === 2 && t0.metrics.impressions === 1400, "search: public_metrics mapped");
  ok(t0.url === "https://x.com/i/web/status/1800000000000000001", "search: status URL built from the id");
  const t1 = out.tweets[1];
  ok(t1.authorId === "999" && t1.author?.username === null && t1.url === "https://x.com/i/web/status/1800000000000000002" && t1.metrics.impressions === null, "search: every row the same shape; missing metric -> null");
  ok(fetchCalls === 1, "search: exactly one upstream call");
  await h("x-search-recent")({ query: "q" });
  ok(lastUrl.searchParams.get("max_results") === "10", "search: the page defaults to 10");
  let over = null; try { await h("x-search-recent")({ query: "q", max_results: 11 }); } catch (e) { over = e; }
  ok(over?.statusCode === 400, "search: a page past 10 is refused before any read");
  // authors: true adds the author expansion, at its own quoted price.
  const def = X_DATA_TOOLS.find((t) => t.slug === "x-search-recent");
  const { X_SEARCH_AUTHORS_USD, X_SEARCH_USD } = await import("../src/tools/x-data-kit.js");
  ok(def.quote({ query: "q" }) === X_SEARCH_USD && def.price === "$0.08" && def.quote({ query: "q", authors: false }) === X_SEARCH_USD && def.quote({ query: "q", authors: "yes" }) === X_SEARCH_USD, "search: no authors is quoted at the listed $0.08 (a value the handler refuses too)");
  ok(def.quote({ query: "q", authors: true }) === X_SEARCH_AUTHORS_USD && def.quote({ query: "q", authors: "true" }) === X_SEARCH_AUTHORS_USD && X_SEARCH_AUTHORS_USD > X_SEARCH_USD && def.quoteMaxUsd === X_SEARCH_AUTHORS_USD && def.quoteBasis({ authors: true }).authors === true, "search: authors true is quoted at the authors price, the most the route quotes");
  ok(def.fromInput && !("authors" in def.fromInput) && def.quote(def.fromInput) === X_SEARCH_USD && def.discovery.inputSchema.properties.authors?.type === "boolean", "search: the bought example body has no authors and is quoted at the list price; the schema offers authors");
  const named = await h("x-search-recent")({ query: "x402", authors: true });
  ok(lastUrl.searchParams.get("expansions") === "author_id" && lastUrl.searchParams.get("user.fields") === "username,name,verified" && lastUrl.searchParams.get("max_results") === "10", "search authors: the author expansion is on the wire, the page still 10");
  ok(named.tweets[0].author?.username === "example_dev" && named.tweets[0].author.name === "Example Dev" && named.tweets[0].url === "https://x.com/example_dev/status/1800000000000000001", "search authors: the row carries the author's name and a link by username");
  ok(named.tweets[1].author === null && named.tweets[1].url === "https://x.com/i/status/1800000000000000002", "search authors: an author the expansion did not return is null");
  ok(named.authorsIncluded === true && named.authorsMissing === 1, `search authors: the answer says names were read and counts the rows whose author X did not return (${named.authorsIncluded}, ${named.authorsMissing})`);
  const plain = await h("x-search-recent")({ query: "x402", authors: false });
  ok(lastUrl.searchParams.get("expansions") === null, "search: authors false reads no author");
  ok(plain.authorsIncluded === false && !("authorsMissing" in plain) && plain.tweets.every((t) => t.author?.username === null), "search: without authors the answer says in a field that author names were not read");
  const sdef = X_DATA_TOOLS.find((t) => t.slug === "x-search-recent");
  ok(/^[^.]*\bauthor by id only\b[^.]*\bauthors: true\b/.test(sdef.description) && sdef.discovery.output.example.authorsIncluded === false, "search: the description's first sentence says rows name the author by id unless authors: true; the example carries authorsIncluded");
  let badAuthors = null; try { await h("x-search-recent")({ query: "x402", authors: "yes" }); } catch (e) { badAuthors = e; }
  ok(badAuthors?.statusCode === 400 && /"authors"/.test(badAuthors.message), "search: an authors value that is not a boolean is a 400");
}

// x-user
const USER_FIXTURE = { data: { id: "574032254", name: "Coinbase", username: "coinbase", created_at: "2012-05-07T23:46:41.000Z", description: "The future of money is here.", verified: true, verified_type: "business", location: "Global", url: "https://coinbase.com", protected: false, profile_image_url: "https://pbs.twimg.com/x.jpg", public_metrics: { followers_count: 6400000, following_count: 250, tweet_count: 19000, listed_count: 9000, like_count: 5 } } };
globalThis.fetch = async (url) => { fetchCalls++; lastUrl = new URL(String(url)); return jsonRes(200, USER_FIXTURE); };
{
  fetchCalls = 0;
  const out = await h("x-user")({ username: "@Coinbase" });
  ok(lastUrl.pathname === "/2/users/by/username/Coinbase" && /public_metrics/.test(lastUrl.searchParams.get("user.fields")), "x-user: /2/users/by/username/:u with user.fields (leading @ stripped)");
  ok(out.source === "x-api-v2" && out.user.id === "574032254" && out.user.username === "coinbase" && out.user.verified === true && out.user.verifiedType === "business", "x-user: core profile fields");
  ok(out.user.metrics.followers === 6400000 && out.user.metrics.following === 250 && out.user.metrics.tweets === 19000 && out.user.metrics.listed === 9000, "x-user: public metrics mapped");
  ok(out.user.description === "The future of money is here." && out.user.createdAt === "2012-05-07T23:46:41.000Z" && out.user.profileUrl === "https://x.com/coinbase", "x-user: description/createdAt/profileUrl");
  ok(!("like_count" in (out.user.metrics || {})), "x-user: unmapped upstream metric is not leaked");
}

// x-user-tweets by username: resolve first, then timeline
const TIMELINE_FIXTURE = {
  data: [{ id: "1800000000000000005", text: "hello from coinbase", created_at: "2026-08-20T15:00:00.000Z", author_id: "574032254", lang: "en", public_metrics: { retweet_count: 1, reply_count: 2, like_count: 3, quote_count: 4 } }],
  includes: { users: [{ id: "574032254", username: "coinbase", name: "Coinbase", verified: true }] },
  meta: { result_count: 1, next_token: "7140dibdnow9c7btw4" },
};
let urls = [];
globalThis.fetch = async (url) => {
  fetchCalls++;
  const u = new URL(String(url));
  urls.push(u);
  if (u.pathname.startsWith("/2/users/by/username/")) return jsonRes(200, USER_FIXTURE);
  if (/^\/2\/users\/\d+\/tweets$/.test(u.pathname)) return jsonRes(200, TIMELINE_FIXTURE);
  return jsonRes(404, { errors: [{ title: "Not Found" }] });
};
{
  fetchCalls = 0; urls = [];
  const out = await h("x-user-tweets")({ username: "coinbase", max_results: 5, exclude_retweets: true, exclude_replies: "true", since_id: "1700000000000000000" });
  ok(urls.length === 2 && urls[0].pathname === "/2/users/by/username/coinbase" && urls[1].pathname === "/2/users/574032254/tweets", "x-user-tweets: username resolved first, then /2/users/:id/tweets");
  ok(urls[1].searchParams.get("exclude") === "retweets,replies" && urls[1].searchParams.get("max_results") === "5" && urls[1].searchParams.get("since_id") === "1700000000000000000", "x-user-tweets: exclude/max_results/since_id on the wire");
  ok(out.user.id === "574032254" && out.user.username === "coinbase" && out.user.verified === true, "x-user-tweets: resolved user echoed");
  ok(out.count === 1 && out.tweets[0].text === "hello from coinbase" && out.tweets[0].author.username === "coinbase" && out.nextToken === "7140dibdnow9c7btw4", "x-user-tweets: tweets + nextToken");
  // Expanded objects are billed: a username lookup already holds the author, so the timeline read asks for none.
  ok(urls[1].searchParams.get("expansions") === null && urls[1].searchParams.get("user.fields") === null, "x-user-tweets by username: no author expansion on the timeline read");
  ok(out.tweets[0].author.name === "Coinbase" && out.tweets[0].author.verified === true && out.tweets[0].url === "https://x.com/coinbase/status/1800000000000000005", "x-user-tweets by username: author and status URL filled from the resolved user");
}
{
  fetchCalls = 0; urls = [];
  const out = await h("x-user-tweets")({ id: "574032254" });
  ok(urls.length === 1 && urls[0].pathname === "/2/users/574032254/tweets" && urls[0].searchParams.get("exclude") === null && urls[0].searchParams.get("max_results") === "10", "x-user-tweets by id: no resolve hop, default max_results 10, no exclude");
  ok(urls[0].searchParams.get("expansions") === null && urls[0].searchParams.get("user.fields") === null, "x-user-tweets by id: no author expansion");
  ok(out.user.id === "574032254" && out.user.username === null && out.user.verified === null && out.tweets[0].authorId === "574032254" && out.tweets[0].author.username === null && out.tweets[0].url === "https://x.com/i/web/status/1800000000000000005", "x-user-tweets by id: authorId kept, username fields null, /i/web/status link");
}
// Every X tool is a fixed-price route (router dispatch, the first-call allowance and contract wallets need one).
ok(X_DATA_TOOLS.every((t) => (t.slug === "x-search-recent" ? typeof t.quote === "function" : t.quote === undefined) && t.tierQuote === undefined), "every X tool is fixed-price (no per-request quote), except x-search-recent's authors option");
ok(X_DATA_TOOLS.every((t) => !("includeAuthors" in t.discovery.inputSchema.properties)), "no X tool takes an includeAuthors input");

// x-tweet
const TWEET_FIXTURE = { data: { id: "1800000000000000001", text: "x402 is neat", created_at: "2026-08-20T14:05:00.000Z", author_id: "111", lang: "en", public_metrics: { retweet_count: 3, reply_count: 1, like_count: 12, quote_count: 0 } }, includes: { users: [{ id: "111", username: "example_dev", name: "Example Dev", verified: false }] } };
globalThis.fetch = async (url) => { fetchCalls++; lastUrl = new URL(String(url)); return jsonRes(200, TWEET_FIXTURE); };
{
  const out = await h("x-tweet")({ id: 1800000000000000001n.toString() });
  ok(lastUrl.pathname === "/2/tweets/1800000000000000001" && lastUrl.searchParams.get("expansions") === null && lastUrl.searchParams.get("user.fields") === null, "x-tweet: /2/tweets/:id with no author expansion");
  ok(out.tweet.id === "1800000000000000001" && out.tweet.authorId === "111" && out.tweet.author.username === null && out.tweet.author.name === null && out.tweet.metrics.likes === 12 && out.tweet.url === "https://x.com/i/web/status/1800000000000000001", "x-tweet: tweet + authorId + null author fields + metrics + /i/web/status url");
}
// x-tweet: 200 with no data (deleted / protected) -> 404
globalThis.fetch = async () => jsonRes(200, { errors: [{ title: "Not Found Error", resource_type: "tweet" }] });
await throws(h("x-tweet")({ id: "1" }), 404, "x-tweet: 200 envelope with no data -> 404");
// Every not-found writes ONE log line carrying X's own words (2026-09-14: the
// rail canary paid twice for a 404 on tweet 20 that an hour later was a 200,
// and nothing had recorded what X said). Never the bearer, never the query.
{
  const warned = [];
  const realWarn = console.warn; console.warn = (...a) => warned.push(a.join(" "));
  try {
    globalThis.fetch = async () => jsonRes(200, { errors: [{ title: "Not Found Error", detail: "Could not find tweet with id: [1].", type: "https://api.twitter.com/2/problems/resource-not-found" }] });
    await throws(h("x-tweet")({ id: "1" }), 404, "x-tweet: not-found on a 200 envelope still 404s");
    globalThis.fetch = async () => jsonRes(404, { title: "Not Found", detail: "gone" });
    await throws(h("x-tweet")({ id: "123456789" }), 404, "x-tweet: an HTTP 404 still 404s");
  } finally { console.warn = realWarn; }
  ok(warned.length === 2 && warned.every((l) => /^\[x-data\] not-found path=\/tweets\/:id upstreamStatus=(200|404) xTitle=/.test(l)), `one line per not-found, with X's title (got ${warned.length}: ${warned[0]})`);
  ok(/xDetail="Could not find tweet with id: \[1\]\." xType=https:\/\/api\.twitter\.com\/2\/problems\/resource-not-found errors=1/.test(warned[0]), "the line carries X's detail and type");
  ok(!warned.some((l) => /Bearer|123456789|tweet\.fields/.test(l)), "the line carries no bearer, no raw id, no query string");
}

// x-users-lookup
const BULK_FIXTURE = { data: [USER_FIXTURE.data, { id: "2", username: "base", name: "Base", verified: true, public_metrics: { followers_count: 10 } }], errors: [{ value: "nosuchuser_xyz", detail: "Could not find user", title: "Not Found Error" }] };
globalThis.fetch = async (url) => { fetchCalls++; lastUrl = new URL(String(url)); return jsonRes(200, BULK_FIXTURE); };
{
  const out = await h("x-users-lookup")({ usernames: ["coinbase", "@base", "nosuchuser_xyz", "coinbase"] });
  ok(lastUrl.pathname === "/2/users/by" && lastUrl.searchParams.get("usernames") === "coinbase,base,nosuchuser_xyz", "x-users-lookup: /2/users/by?usernames= (deduped, @ stripped)");
  ok(out.count === 2 && out.users[0].username === "coinbase" && out.users[1].metrics.followers === 10 && out.users[1].metrics.following === null, "x-users-lookup: users shaped, missing metrics null");
  ok(out.notFound.length === 1 && out.notFound[0] === "nosuchuser_xyz", "x-users-lookup: unresolved handles listed in notFound");
  const out2 = await h("x-users-lookup")({ usernames: "coinbase, base" });
  ok(lastUrl.searchParams.get("usernames") === "coinbase,base" && out2.count === 2, "x-users-lookup: comma-separated string accepted");
}

// ----------------------------------------------------------------------------
// Upstream status mapping
// ----------------------------------------------------------------------------
const resetAt = Math.floor(Date.now() / 1000) + 120;
globalThis.fetch = async () => jsonRes(429, { title: "Too Many Requests" }, { "x-rate-limit-reset": String(resetAt) });
await throws(h("x-search-recent")({ query: "x402" }), 503, "429 -> 503 with reset hint", /rate cap.*resets in about 1\d\ds/);
globalThis.fetch = async () => jsonRes(429, {});
await throws(h("x-user")({ username: "coinbase" }), 503, "429 without reset header -> 503 retry shortly", /retry shortly/);
// X's billing answer (402: the deployment's usage credits are spent) is our
// account's state, never the buyer's query: 503 with a Retry-After.
const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
{
  globalThis.fetch = async () => jsonRes(402, { title: "Payment Required", detail: "SECRET-UPSTREAM-TEXT" }, { "retry-after": "900" });
  const e1 = await caught(h("x-search-recent")({ query: "x402" }));
  ok(e1?.statusCode === 503 && e1.retryAfter === 900 && /retry later/.test(e1.message) && !/query syntax/.test(e1.message) && !e1.message.includes("SECRET-UPSTREAM-TEXT"), `402 -> 503 with X's Retry-After (${e1?.statusCode}, ${e1?.retryAfter})`);
  globalThis.fetch = async () => jsonRes(402, {});
  const e2 = await caught(h("x-user")({ username: "coinbase" }));
  ok(e2?.statusCode === 503 && Number.isInteger(e2.retryAfter) && e2.retryAfter > 0, `402 with no Retry-After -> 503 with the default (${e2?.retryAfter})`);
  // 429: Retry-After is read before the window's reset time.
  globalThis.fetch = async () => jsonRes(429, {}, { "retry-after": "42", "x-rate-limit-reset": String(resetAt) });
  const e3 = await caught(h("x-search-recent")({ query: "x402" }));
  ok(e3?.statusCode === 503 && e3.retryAfter === 42 && /about 42s/.test(e3.message), `429 with Retry-After -> 503 naming it (${e3?.retryAfter})`);
  globalThis.fetch = async () => jsonRes(429, { title: "Too Many Requests" }, { "x-rate-limit-reset": String(resetAt) });
  const e4 = await caught(h("x-search-recent")({ query: "x402" }));
  ok(e4?.statusCode === 503 && e4.retryAfter >= 100 && e4.retryAfter <= 120, `CONTROL: 429 with only the reset time -> 503 from it (${e4?.retryAfter})`);
  globalThis.fetch = async () => jsonRes(400, { errors: [{ message: "bad" }] });
  const e5 = await caught(h("x-search-recent")({ query: "((" }));
  ok(e5?.statusCode === 400 && e5.retryAfter === undefined, "CONTROL: an upstream 400 is still the buyer's 400, with no Retry-After");
}
globalThis.fetch = async () => jsonRes(401, { title: "Unauthorized" });
await throws(h("x-user")({ username: "coinbase" }), 503, "401 -> 503 not configured", /not configured/);
globalThis.fetch = async () => jsonRes(403, { title: "Forbidden", detail: "SECRET-UPSTREAM-TEXT" });
await throws(h("x-tweet")({ id: "1" }), 503, "403 -> 503 not configured", /not configured/);
globalThis.fetch = async () => jsonRes(404, { title: "Not Found", detail: "SECRET-UPSTREAM-TEXT" });
await throws(h("x-user")({ username: "nobody_here" }), 404, "404 -> 404");
globalThis.fetch = async () => jsonRes(400, { errors: [{ message: "SECRET-UPSTREAM-TEXT" }] });
await throws(h("x-search-recent")({ query: "((" }), 400, "upstream 400 -> 400 (bad query syntax)", /check the query syntax/);
globalThis.fetch = async () => jsonRes(500, { detail: "SECRET-UPSTREAM-TEXT" });
await throws(h("x-search-recent")({ query: "x402" }), 502, "500 -> 502");
globalThis.fetch = async () => jsonRes(503, {});
await throws(h("x-users-lookup")({ usernames: ["coinbase"] }), 502, "503 -> 502");
globalThis.fetch = async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); };
await throws(h("x-search-recent")({ query: "x402" }), 503, "deadline -> 503 naming the upstream and the step");
globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new Error("bad json"); } });
await throws(h("x-search-recent")({ query: "x402" }), 502, "non-JSON 200 -> 502");
// Upstream bodies are never relayed
{
  const msgs = [];
  for (const st of [400, 403, 404, 500]) {
    globalThis.fetch = async () => jsonRes(st, { errors: [{ message: "SECRET-UPSTREAM-TEXT" }], detail: "SECRET-UPSTREAM-TEXT" });
    try { await h("x-search-recent")({ query: "x402" }); } catch (e) { msgs.push(e.message); }
  }
  ok(msgs.length === 4 && msgs.every((m) => !m.includes("SECRET-UPSTREAM-TEXT")), "upstream error bodies never reach the buyer message");
}
// The timeline's resolve hop maps the same way
globalThis.fetch = async () => jsonRes(404, {});
await throws(h("x-user-tweets")({ username: "nobody_here" }), 404, "x-user-tweets: unknown username -> 404 at the resolve hop");

// ----------------------------------------------------------------------------
globalThis.fetch = realFetch;
if (stashed === undefined) delete process.env.X_BEARER_TOKEN; else process.env.X_BEARER_TOKEN = stashed;

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

// --- daily upstream spend cap (2026-09-06): the prepaid X balance is shared with our own posts --
{
  const { estimateXReadUsd, actualXReadUsd, xDataSpendStatus, _xSpendReset, _xSpendBook } = await import("../src/tools/x-data-kit.js");
  let p = 0, f = 0; const ok = (c, m) => { if (c) { p++; console.log(`ok - cap: ${m}`); } else { f++; console.error(`FAIL - cap: ${m}`); } };
  // X's card from the private table; every figure below is derived from it.
  const P = upstreamCosts().vendor.x.postRead, U = upstreamCosts().vendor.x.userRead;
  const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;
  ok(near(estimateXReadUsd("/tweets/search/recent", { max_results: 10 }), 10 * P), "10 posts estimate 10 post reads");
  ok(near(estimateXReadUsd("/users/by", { usernames: "a,b,c" }), 3 * U), "3 users estimate 3 user reads");
  ok(near(estimateXReadUsd("/tweets/123"), P) && near(estimateXReadUsd("/users/by/username/x"), U), "single post / single user");
  ok(near(actualXReadUsd("/tweets/search/recent", { data: [1, 2, 3] }), 3 * P) && actualXReadUsd("/tweets/search/recent", { data: [] }) === 0, "actual bills per item returned, an empty page costs nothing");
  // Cap at 12 post reads with 4 already booked: a 5-post estimate fits, a 10-post one does not.
  process.env.X_BEARER_TOKEN = "test-bearer"; process.env.X_DATA_DAILY_MAX_USD = String(12 * P);
  // The refusing ceiling is the hard one; held at the alarm ceiling here so this block reads one figure (scripts/test-x-data-ceilings.js covers the two apart).
  process.env.X_DATA_DAILY_HARD_MAX_USD = String(12 * P);
  _xSpendReset(); _xSpendBook(4 * P);
  const realFetch = globalThis.fetch; let fetched = 0; globalThis.fetch = async () => { fetched++; return new Response(JSON.stringify({ data: [{ id: "1" }] }), { status: 200, headers: { "content-type": "application/json" } }); };
  try {
    const r1 = await __test.xGet("/tweets/search/recent", { max_results: 5 }); // 4P + 5P <= 12P -> allowed, books 1P actual
    ok(Array.isArray(r1.data) && fetched === 1 && near(xDataSpendStatus().spentUsd, 5 * P, 1e-4), "under the cap: fetched, booked the actual");
    let threw = null; try { await __test.xGet("/tweets/search/recent", { max_results: 10 }); } catch (e) { threw = e; } // 5P + 10P > 12P -> refused before fetch
    ok(threw?.statusCode === 503 && /usage cap/.test(threw.message) && !/\$\d/.test(threw.message) && fetched === 1, "over the cap: 503 before any fetch, names the cap");
    ok(xDataSpendStatus().refusedToday === 1 && xDataSpendStatus().status === "capped", "status counts the refusal and reads capped, though booked spend is under the cap");
    process.env.X_DATA_DAILY_MAX_USD = "0"; threw = null; try { await __test.xGet("/tweets/1"); } catch (e) { threw = e; }
    ok(threw?.statusCode === 503 && fetched === 1, "cap 0 refuses every read; it never disables the guard");
    process.env.X_DATA_DAILY_MAX_USD = "junk"; _xSpendReset(); _xSpendBook(0.99); threw = null; try { await __test.xGet("/tweets/search/recent", { max_results: 10 }); } catch (e) { threw = e; }
    ok(threw?.statusCode === 503, "a malformed cap reads as the $1 default, never as disabled");
  } finally { globalThis.fetch = realFetch; delete process.env.X_BEARER_TOKEN; delete process.env.X_DATA_DAILY_MAX_USD; delete process.env.X_DATA_DAILY_HARD_MAX_USD; _xSpendReset(); }
  console.log(`cap: ${p} passed, ${f} failed`); if (f) process.exitCode = 1;
}

// --- the estimate is reserved before the call: concurrent reads cannot overshoot the cap --
{
  const { estimateXReadUsd, xDataSpendStatus, _xSpendReset } = await import("../src/tools/x-data-kit.js");
  let p = 0, f = 0; const ok = (c, m) => { if (c) { p++; console.log(`ok - reserve: ${m}`); } else { f++; console.error(`FAIL - reserve: ${m}`); } };
  const est = estimateXReadUsd("/tweets/search/recent", { max_results: 10 });
  process.env.X_BEARER_TOKEN = "test-bearer";
  process.env.X_DATA_DAILY_MAX_USD = String(est * 1.01);
  process.env.X_DATA_DAILY_HARD_MAX_USD = String(est * 1.01);
  const realFetch = globalThis.fetch; let fetched = 0;
  const page = () => new Response(JSON.stringify({ data: Array.from({ length: 10 }, (_, i) => ({ id: String(1e10 + i), text: "t" })), meta: {} }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    _xSpendReset();
    globalThis.fetch = async () => { fetched++; await new Promise((r) => setTimeout(r, 30)); return page(); };
    const rs = await Promise.allSettled(Array.from({ length: 6 }, () => __test.xGet("/tweets/search/recent", { max_results: 10 })));
    ok(rs.filter((r) => r.status === "fulfilled").length === 1 && fetched === 1, `with room for one read, six concurrent reads send one upstream call (sent ${fetched})`);
    ok(xDataSpendStatus().spentUsd <= xDataSpendStatus().capUsd + 1e-4, "booked spend stays inside the cap");
    // A clean 4xx releases the reservation; a 5xx and a timeout keep it.
    for (const [label, reply, keep] of [
      ["400", () => new Response("{}", { status: 400 }), false],
      ["404", () => new Response("{}", { status: 404 }), false],
      ["429", () => new Response("{}", { status: 429 }), false],
      ["500", () => new Response("{}", { status: 500 }), true],
      ["timeout", () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); }, true],
    ]) {
      _xSpendReset();
      globalThis.fetch = async () => reply();
      await __test.xGet("/tweets/search/recent", { max_results: 10 }).catch(() => {});
      const spent = xDataSpendStatus().spentUsd;
      ok(keep ? spent > 0 : spent === 0, `${label}: reservation ${keep ? "kept" : "released"}`);
    }
    // A 200 corrects the reservation to the actual items returned.
    _xSpendReset();
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    await __test.xGet("/tweets/search/recent", { max_results: 10 });
    ok(xDataSpendStatus().spentUsd === 0, "an empty page corrects the reservation down to zero");
  } finally { globalThis.fetch = realFetch; delete process.env.X_BEARER_TOKEN; delete process.env.X_DATA_DAILY_MAX_USD; delete process.env.X_DATA_DAILY_HARD_MAX_USD; _xSpendReset(); }
  console.log(`reserve: ${p} passed, ${f} failed`); if (f) process.exitCode = 1;
}

// --- expanded objects are billed (X notice 2026-11-05): includes.* metered at the card rate of their kind --
{
  const { estimateXReadUsd, actualXReadUsd, xDataSpendStatus, _xSpendReset, xToolWorstCases } = await import("../src/tools/x-data-kit.js");
  let p = 0, f = 0; const ok = (c, m) => { if (c) { p++; console.log(`ok - expansions: ${m}`); } else { f++; console.error(`FAIL - expansions: ${m}`); } };
  const P = upstreamCosts().vendor.x.postRead, U = upstreamCosts().vendor.x.userRead;
  const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;
  const AUTHOR = { expansions: "author_id", "user.fields": "username,name,verified" };
  // Estimate: the worst case is one expanded author per post requested.
  ok(near(estimateXReadUsd("/tweets/search/recent", { max_results: 10, ...AUTHOR }), 10 * P + 10 * U), "search estimate: 10 posts plus up to 10 expanded authors");
  ok(near(estimateXReadUsd("/users/1/tweets", { max_results: 5, ...AUTHOR }), 5 * P + U), "timeline estimate: 5 posts plus the one author they all share");
  ok(near(estimateXReadUsd("/tweets/1", AUTHOR), P + U), "tweet estimate: one post plus its author");
  ok(near(estimateXReadUsd("/tweets/1", { expansions: "author_id,referenced_tweets.id" }), 2 * P + U), "a referenced-post expansion is priced as a post read");
  ok(near(estimateXReadUsd("/tweets/1", { expansions: "attachments.media_keys" }), P + Math.max(P, U)), "an unknown expansion is priced at the dearer read");
  // Actual: every object under includes.users / includes.tweets is billed.
  const page = { data: [{ id: "1" }, { id: "2" }, { id: "3" }], includes: { users: [{ id: "a" }, { id: "b" }], tweets: [{ id: "9" }] } };
  ok(near(actualXReadUsd("/tweets/search/recent", page), 3 * P + 2 * U + P), "actual counts 3 posts, 2 expanded users, 1 expanded post");
  ok(near(actualXReadUsd("/tweets/search/recent", { data: [{ id: "1" }] }), P), "no includes adds nothing");
  ok(near(actualXReadUsd("/users/by/username/x", { data: { id: "1" }, includes: { tweets: [{ id: "2" }] } }), U + P), "a user read with an expanded post bills both");
  // Booked through the handler: the search fixture returns 2 posts and 1 expanded user.
  process.env.X_BEARER_TOKEN = "test-bearer";
  const realFetch = globalThis.fetch; let fetched = 0, lastUrl = null;
  const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  try {
    _xSpendReset();
    globalThis.fetch = async (url) => { fetched++; lastUrl = new URL(String(url)); return reply({ data: [{ id: "11", author_id: "7" }, { id: "12", author_id: "7" }], includes: { users: [{ id: "7", username: "u7" }] }, meta: {} }); };
    await X_DATA_TOOLS.find((t) => t.slug === "x-search-recent").handler({ query: "x402" });
    ok(lastUrl.searchParams.get("expansions") === null, "search sends no author expansion (its page fits its price without author reads)");
    ok(near(xDataSpendStatus().spentUsd, 2 * P + U, 1e-4), "search books what X returns, an included user among it");
    // The daily cap refuses a read whose worst case passes it only once its expansions are counted.
    process.env.X_DATA_DAILY_MAX_USD = String(10 * P + 5 * U);
    process.env.X_DATA_DAILY_HARD_MAX_USD = String(10 * P + 5 * U);
    _xSpendReset(); fetched = 0;
    let threw = null; try { await __test.xGet("/tweets/search/recent", { max_results: 10, ...AUTHOR }); } catch (e) { threw = e; }
    ok(threw?.statusCode === 503 && /usage cap/.test(threw.message) && fetched === 0, "cap: a read that fits without its expansions but not with them is refused before any fetch");
    ok(xDataSpendStatus().spentUsd === 0 && xDataSpendStatus().refusedToday === 1, "cap: the refusal books nothing");
    await __test.xGet("/tweets/search/recent", { max_results: 10 });
    ok(fetched === 1, "cap: the same read without the expansion fits");
    // The margin helper prices the expansions each tool sends.
    const worst = (slug) => xToolWorstCases(slug).map((c) => c.usd);
    ok(near(worst("x-tweet")[0], P), "x-tweet worst case: one post, no expansion");
    const sc = xToolWorstCases("x-search-recent");
    ok(sc.length === 2 && near(sc[0].usd, 10 * P) && sc[1].body.authors === true && near(sc[1].usd, 10 * P + 10 * U), "search worst cases: the page of posts alone, and with authors one expanded author per post");
    ok(near(worst("x-user-tweets")[0], 10 * P) && near(worst("x-user-tweets")[1], 10 * P + U), "timeline worst cases: a page by id, and a page plus the resolve hop by username");
  } finally { globalThis.fetch = realFetch; delete process.env.X_BEARER_TOKEN; delete process.env.X_DATA_DAILY_MAX_USD; delete process.env.X_DATA_DAILY_HARD_MAX_USD; _xSpendReset(); }
  console.log(`expansions: ${p} passed, ${f} failed`); if (f) process.exitCode = 1;
}
