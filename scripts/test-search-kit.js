// Brave-search-kit tests — same shape as test-macro-kit.js and test-edgar-kit.js:
// strict on input validation (offline, deterministic) and tolerant of upstream
// errors on live calls. Fails only if an assertion breaks or if every live call
// fails (which would mean our integration is broken, not Brave's).
//
// Notes:
// - The validation block always runs — no key, no network required.
// - Live calls are OPT-IN via BRAVE_LIVE_TEST=1. A `[test]` CI run firing one
//   live call per route in the block would burn the search subscription on
//   every commit, for coverage the daily paid-canary already has post-deploy.
//   Local devs and special verification runs can still set BRAVE_LIVE_TEST=1
//   alongside BRAVE_API_KEY to exercise the real integration.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { SEARCH_TOOLS, answerUsageReport, cleanSnippet } from "../src/tools/search.js";
import { waitUntil } from "./lib/wait-until.js";

const h = (slug) => SEARCH_TOOLS.find((t) => t.slug === slug).handler;
let assertFail = 0, liveOk = 0, liveErr = 0;
const ok = (c, m) => { if (c) console.log(`ok - ${m}`); else { assertFail++; console.error(`ASSERT FAIL - ${m}`); } };

// --- deterministic validation (no network, no key required) ---
// Each row asserts the handler throws a 400 Error on bad input. The 503
// "not configured" path only triggers AFTER input validation passes, so even
// without BRAVE_API_KEY these are exercised cleanly.
for (const [slug, args, label] of [
  ["search", {}, "search rejects missing q"],
  ["search", { q: "   " }, "search rejects empty q (whitespace)"],
  ["search-lite", {}, "search-lite rejects missing q"],
  ["search-lite", { q: "x402", count: 6 }, "search-lite rejects a count above 5"],
  ["search-news", {}, "search-news rejects missing q"],
  ["search-news", { q: "" }, "search-news rejects empty q"],
  ["search-images", {}, "search-images rejects missing q"],
  ["search-videos", {}, "search-videos rejects missing q"],
  ["search-videos", { q: "  " }, "search-videos rejects empty q (whitespace)"],
  ["search-suggest", {}, "search-suggest rejects missing q"],
]) {
  try { await h(slug)(args); ok(false, label); }
  catch (e) { ok(e.statusCode === 400, label + ` (got ${e.statusCode})`); }
}

// --- snippets reach the buyer as plain text with an ISO publishedAt (stubbed
// upstream: no key spent, no network) ---
{
  const realFetch = globalThis.fetch, realKey = process.env.BRAVE_API_KEY;
  process.env.BRAVE_API_KEY = "stub-not-a-real-key";
  const row = { title: "Stablecoins &amp; the <strong>GENIUS</strong> Act", url: "https://example.org/a", description: "Issuers <strong>must</strong> back &quot;one-to-one&quot; it&#39;s", age: "2 days ago", page_age: "2026-09-22T16:45:39" };
  globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).includes("/news/") ? { results: [{ ...row, meta_url: { hostname: "example.org" } }] } : { web: { results: [row, { title: "no age", url: "https://example.org/b" }] } }),
    { status: 200, headers: { "content-type": "application/json" } });
  try {
    const w = await h("search")({ q: "stablecoin regulation", count: 2 });
    ok(w.results[0].title === "Stablecoins & the GENIUS Act" && w.results[0].description === "Issuers must back \"one-to-one\" it's",
      "search strips the index's <strong> highlight and decodes entities in title and snippet");
    ok(w.results[0].publishedAt === "2026-09-22T16:45:39.000Z" && w.results[0].age === "2 days ago", "search carries publishedAt (ISO, UTC) beside the prose age");
    ok(w.results[1].publishedAt === null && w.results[1].description === null, "a row with no page_age or snippet reads null, never a guess");
    const n = await h("search-news")({ q: "stablecoin regulation" });
    ok(n.results[0].description.indexOf("<") === -1 && n.results[0].publishedAt === "2026-09-22T16:45:39.000Z" && n.results[0].source === "example.org",
      "search-news gets the same plain-text snippet and publishedAt");
    const l = await h("search-lite")({ q: "stablecoin regulation", count: 1 });
    ok(l.results[0].title === "Stablecoins & the GENIUS Act" && !("publishedAt" in l.results[0]), "search-lite snippets are cleaned too and keep their three documented fields");
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = realKey;
  }
}

// --- word limit, per-query multi-search results, and a cut-off answer stream
// (stubbed upstream: no key spent, no network) ---
{
  const realFetch = globalThis.fetch, realKey = process.env.BRAVE_API_KEY, realAns = process.env.BRAVE_ANSWERS_API_KEY;
  process.env.BRAVE_API_KEY = "stub-not-a-real-key";
  delete process.env.BRAVE_ANSWERS_API_KEY;
  let calls = 0;
  const long = Array.from({ length: 51 }, (_, k) => `w${k}`).join(" ");
  const fifty = Array.from({ length: 50 }, (_, k) => `w${k}`).join(" ");
  const web = () => new Response(JSON.stringify({ web: { results: [{ title: "t", url: "https://example.org/", description: "d" }] } }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    globalThis.fetch = async () => { calls++; return web(); };
    let e = await h("search")({ q: long }).catch((x) => x);
    ok(e?.statusCode === 400 && /50/.test(e.message) && calls === 0, "search: a query over 50 words is a 400 before any upstream call");
    const fine = await h("search")({ q: fifty }).catch((x) => x);
    ok(Array.isArray(fine?.results) && calls === 1, "search: exactly 50 words still goes upstream");
    calls = 0;
    e = await h("multi-search")({ queries: ["a", "b", long] }).catch((x) => x);
    ok(e?.statusCode === 400 && /queries\[2\]/.test(e.message) && calls === 0, "multi-search: one query over 50 words is a 400 naming it, before any upstream call");

    calls = 0;
    globalThis.fetch = async (url) => { calls++; return new URL(String(url)).searchParams.get("q") === "bad" ? new Response("{}", { status: 500 }) : web(); };
    const part = await h("multi-search")({ queries: ["good one", "bad", "good two"] });
    ok(part.searches.length === 3 && part.searches[0].count === 1 && part.searches[2].count === 1, "multi-search: the queries that succeeded are returned");
    ok(part.searches[1].count === 0 && /HTTP 500/.test(part.searches[1].error || ""), "multi-search: the failed query carries its own error");
    ok(part.totalResults === 2 && calls === 3, "multi-search: totals count only what came back");
    globalThis.fetch = async () => new Response("{}", { status: 500 });
    e = await h("multi-search")({ queries: ["x", "y"] }).catch((x) => x);
    ok(e?.statusCode === 502, "multi-search: every query failing is still a failed (uncharged) call");
    calls = 0;
    e = await h("multi-search")({ queries: ["", "  "] }).catch((x) => x);
    ok(e?.statusCode === 400 && calls === 0, "multi-search: only empty queries is a 400 before any upstream call, never a charged 200");
    ok(/every query fails is not charged/.test(SEARCH_TOOLS.find((t) => t.slug === "multi-search").description), "multi-search: the description discloses that a partial answer is charged");

    const sse = (body) => async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    globalThis.fetch = sse('data: {"choices":[{"delta":{"content":"partial"}}]}\ndata: {"error":{"message":"upstream failed"}}\n');
    e = await h("answer")({ q: "what is x402" }).catch((x) => x);
    ok(e?.statusCode === 502, "answer: a stream carrying an error event is a 502, never a charged answer");
    globalThis.fetch = sse('data: [DONE]\n');
    e = await h("answer")({ q: "what is x402" }).catch((x) => x);
    ok(e?.statusCode === 502, "answer: a stream with no answer text is a 502");
    globalThis.fetch = sse('data: {"choices":[{"delta":{"content":"x402 is a payment protocol."}}]}\n');
    ok((await h("answer")({ q: "what is x402" })).answer === "x402 is a payment protocol.", "answer: a stream that closes without [DONE] but carries an answer is served");
    globalThis.fetch = sse('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n');
    const longQ = Array.from({ length: 60 }, (_, k) => `w${k}`).join(" ");
    ok((await h("answer")({ q: longQ })).answer === "ok", "answer: a 60-word question is not held to the search word limit");
    globalThis.fetch = sse('data: {"choices":[{"delta":{"content":"x402 is a payment protocol."}}]}\ndata: [DONE]\n');
    const a = await h("answer")({ q: "what is x402" });
    ok(a.answer === "x402 is a payment protocol.", "answer: a complete stream still answers");

    // The upstream's own usage tag: metered privately, never in the answer (made-up figures).
    const usage = (total) => `<usage>${JSON.stringify({ "X-Request-Tokens-In": 10, "X-Request-Total-Cost": total })}</usage>`;
    const say = (text) => sse(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\ndata: [DONE]\n`);
    const settled = async (n) => { await waitUntil(() => answerUsageReport().calls >= n); return answerUsageReport(); };
    ok(answerUsageReport().calls === 0 && answerUsageReport().averageUsd === null, "answer usage: an answer with no usage tag records nothing");
    globalThis.fetch = say(`first.${usage(1)}${usage(2)}`);
    const u1 = await h("answer")({ q: "what is x402" });
    ok(u1.answer === "first." && !/usage|cost/i.test(JSON.stringify(u1)), "answer usage: the tag never reaches the caller");
    await settled(1);
    globalThis.fetch = say(`second.${usage(4)}`);
    await h("answer")({ q: "what is x402" });
    const rep = await settled(2);
    ok(rep.calls === 2 && rep.averageUsd === 3 && rep.daily.length >= 1, `answer usage: each call's last total is kept and averaged (${JSON.stringify(rep)})`);
    for (const bad of ["<usage>{not json</usage>", "<usage>", usage("x")]) { globalThis.fetch = say(`ok.${bad}`); await h("answer")({ q: "what is x402" }); }
    await new Promise((r) => setTimeout(r, 50));
    ok(answerUsageReport().calls === 2, "answer usage: a tag that does not parse, or names no figure, records nothing and the call is answered");

    // The served cap: the upstream documents no output cap, so the route holds
    // max_tokens itself (four characters per token), reads the stream to its
    // end and still meters the usage tag that comes after the cut.
    {
      const { answerAccumulator, ANSWER_MAX_TOKENS, ANSWER_CHARS_PER_TOKEN } = await import("../src/tools/search.js");
      const cite = (n) => `<citation>${JSON.stringify({ url: `https://example.org/${n}`, snippet: "s", number: n })}</citation>`;
      const frames = (deltas) => sse(deltas.map((d) => `data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n`).join("") + "data: [DONE]\n");
      const word = "alpha beta gamma delta ";
      let sent = null;
      const stream = frames([word.repeat(5), cite(1), word.repeat(40), cite(2), word.repeat(40), usage(5)]);
      globalThis.fetch = async (url, init) => { sent = JSON.parse(init.body); return stream(); };
      const cut = await h("answer")({ q: "what is x402", max_tokens: 64 });
      ok(cut.truncated === true && cut.maxTokens === 64 && cut.answer.length <= 64 * ANSWER_CHARS_PER_TOKEN && cut.answer.length > 64 * ANSWER_CHARS_PER_TOKEN * 0.7, `answer: a long answer is cut at the caller's cap and says so in fields (${cut.answer.length} chars)`);
      ok(/(?:alpha|beta|gamma|delta)$/.test(cut.answer), "answer: the cut lands on a word boundary");
      ok(cut.citations.length === 1 && cut.citations[0].url === "https://example.org/1", "answer: a citation past the cut is left out, one before it is kept");
      ok(sent?.max_tokens === 64, "answer: the cap still rides upstream as a hint");
      const rep3 = await settled(3);
      ok(rep3.calls === 3 && Math.abs(rep3.averageUsd - 11 / 3) < 1e-3, `answer: the usage tag after the cut is still metered (${JSON.stringify(rep3)})`);
      globalThis.fetch = frames(["x402 is a payment protocol.", cite(1)]);
      const whole = await h("answer")({ q: "what is x402" });
      ok(whole.answer === "x402 is a payment protocol." && !("truncated" in whole) && !("maxTokens" in whole) && whole.citations.length === 1, "control: an answer under the cap is served whole with no truncated field");
      globalThis.fetch = async (url, init) => { sent = JSON.parse(init.body); return frames(["ok"])(); };
      await h("answer")({ q: "what is x402" });
      ok(sent?.max_tokens === ANSWER_MAX_TOKENS, "answer: with no max_tokens the route's most is the cap and the hint");
      const acc = answerAccumulator(10);
      acc.push("0123456789abc"); acc.push(`${cite(3)}more`); acc.push(usage(1));
      ok(acc.truncated && acc.content === `0123456789${usage(1)}`, "answerAccumulator: text past the cap and citations after it are dropped; the usage tag is kept");
      const acc2 = answerAccumulator(10);
      acc2.push(`ab${cite(4)}cd`);
      ok(!acc2.truncated && acc2.content === `ab${cite(4)}cd`, "control: text and tags under the cap are kept as sent");
    }
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = realKey;
    if (realAns !== undefined) process.env.BRAVE_ANSWERS_API_KEY = realAns;
  }
}

// --- live calls (tolerant of missing key / upstream rate-limiting) ---
async function live(slug, args, check, label) {
  try {
    const r = await h(slug)(args);
    if (check(r)) { liveOk++; console.log(`ok - ${label}: ${JSON.stringify(r).slice(0, 140)}`); }
    else { assertFail++; console.error(`ASSERT FAIL - ${label}: unexpected shape ${JSON.stringify(r).slice(0, 240)}`); }
  } catch (e) {
    liveErr++;
    console.warn(`warn - ${label}: upstream error (${e.statusCode || "?"}) ${e.message} — tolerated`);
  }
}

// Live calls are opt-in: without the flag this block spends nothing, which is
// why a route may be added here freely. The daily paid-canary
// (scripts/paid-canary.js) already exercises the real integration post-deploy
// and is the system-of-record for "the search upstream still works".
if (process.env.BRAVE_LIVE_TEST === "1") {
  // "agent402" is a high-uniqueness brand string that should hit our own site as
  // one of the top results — a useful smoke that Brave's index is fresh and
  // our parsing pulls the documented fields.
  await live("search", { q: "agent402.tools", count: 3 },
    (r) => r.query === "agent402.tools" && Array.isArray(r.results) && r.results.length > 0 && typeof r.results[0].title === "string" && typeof r.results[0].url === "string",
    "search agent402.tools count=3");

  // search-lite reads the same /web/search body as `search` and keeps three
  // fields of it. Only a live call proves that parse against the real body:
  // everything else covering this tool is stubbed. It must honour an explicit
  // count and carry no `age`, which is the difference a buyer pays less for.
  await live("search-lite", { q: "x402 payment protocol", count: 2 },
    (r) => r.query === "x402 payment protocol" && Array.isArray(r.results) && r.results.length > 0 && r.results.length <= 2
      && r.count === r.results.length && r.untrustedContent === true
      && r.results.every((x) => typeof x.url === "string" && !("age" in x)),
    "search-lite x402 payment protocol count=2");

  // Freshness filter exercises the optional knob. "Federal Reserve" is a
  // near-guaranteed news producer; pw (past week) should always return hits.
  await live("search-news", { q: "Federal Reserve", count: 5, freshness: "pw" },
    (r) => r.query === "Federal Reserve" && Array.isArray(r.results) && r.results.length > 0 && r.results.every((x) => typeof x.url === "string"),
    "search-news Federal Reserve freshness=pw");

  // Image search with strict safesearch (default). A landmark query is a stable
  // smoke — every result should include both a thumbnail and a source page URL.
  await live("search-images", { q: "golden gate bridge", count: 3 },
    (r) => r.query === "golden gate bridge" && Array.isArray(r.results) && r.results.length > 0 && r.results.every((x) => typeof x.thumbnail === "string" && typeof x.source === "string"),
    "search-images golden gate bridge count=3");

  // Video search — verified live against the current subscription 2026-07-13
  // (videos/search returned real results). Every result should carry a video
  // page URL; duration/creator ride best-effort from the video sub-object.
  await live("search-videos", { q: "agent payments", count: 3 },
    (r) => r.query === "agent payments" && Array.isArray(r.results) && r.results.length > 0 && r.results.every((x) => typeof x.url === "string"),
    "search-videos agent payments count=3");

  // Suggest (Wikipedia opensearch) should expand a prefix into completions. We do not assert any
  // specific suggestion (the source can re-rank), just that we get a non-empty array
  // of strings.
  await live("search-suggest", { q: "agent4", count: 5 },
    (r) => r.query === "agent4" && Array.isArray(r.suggestions) && r.suggestions.length > 0 && r.suggestions.every((s) => typeof s === "string"),
    "search-suggest agent4 count=5");
} else {
  console.log("(skipping live Brave calls — set BRAVE_LIVE_TEST=1 to enable; paid-canary covers post-deploy verification)");
}

console.log(`\nvalidation asserts failed: ${assertFail} | live ok: ${liveOk} | live upstream-errors (tolerated): ${liveErr}`);
// Soft-fail mode: validation asserts are the always-on gate. Live calls only
// fail the suite when BRAVE_LIVE_TEST=1 was explicitly requested AND the key is
// set AND every live call failed — that combination genuinely means a broken
// Snippets are decoded before tags are stripped, so an escaped tag never comes back out as markup.
for (const [input, want] of [["a <strong>b</strong> &amp; c", "a b & c"], ["&lt;iframe src=x&gt;&lt;/iframe&gt;hi", "hi"], ["2 < 3 and 5 > 4", "2 < 3 and 5 > 4"], ["<<b>script>x", "x"]]) {
  const got = cleanSnippet(input);
  if (got !== want) { assertFail++; console.error(`FAIL cleanSnippet(${JSON.stringify(input)}) = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
}
// integration. Without the opt-in we trust the paid-canary's daily live check.
const liveOptIn = process.env.BRAVE_LIVE_TEST === "1";
const keyConfigured = !!process.env.BRAVE_API_KEY;
if (assertFail > 0 || (liveOptIn && keyConfigured && liveOk === 0)) { console.error("search-kit: FAILED"); process.exit(1); }
console.log("search-kit: OK");
