#!/usr/bin/env node
// The alias layer may never change the MEANING of a call.
//
// It exists because 60 days of telemetry showed the buyers who explored the
// catalog and left failed only on 400s, and a third of plausible first attempts
// fail on the parameter NAME alone. It converts those into sales - but a layer
// that guesses wrong turns a correct call into a wrong one silently, which is
// far worse than a 400. These are the three rules that make that impossible.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { applyInputAliases, applyShapeAliases, ignoredShapeParams, requiredFieldAliasesOf, PARAM_ALIASES } from "../src/input-aliases.js";
import { handlerInputOf } from "../src/handler-input.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const def = (required, properties) => ({ discovery: { inputSchema: { required, properties: Object.fromEntries(properties.map((p) => [p, { type: "string" }])) } } });

// --- it works at all -------------------------------------------------------
{
  const i = { domain: "github.com" };
  const filled = applyInputAliases(i, def(["host"], ["host"]));
  ok(i.host === "github.com" && filled.join() === "host", "a required `host` is filled from `domain`");
}
{
  const i = { number: 2026 };
  applyInputAliases(i, def(["value"], ["value"]));
  ok(i.value === 2026, "a required `value` is filled from `number`");
}
{
  const i = { q: "NVDA" };
  applyInputAliases(i, def(["ticker"], ["ticker"]));
  ok(i.ticker === "NVDA", "a required `ticker` is filled from `q`");
}

// --- rule 1: never overwrite, never invent ---------------------------------
{
  const i = { host: "real.example", domain: "decoy.example" };
  applyInputAliases(i, def(["host"], ["host"]));
  ok(i.host === "real.example", "a value the caller sent is never overwritten by a synonym");
}
{
  const i = { number: 5 };
  applyInputAliases(i, def([], ["value"]));
  ok(i.value === undefined, "an OPTIONAL parameter is never invented from a synonym");
}
{
  const i = { host: "" };
  applyInputAliases(i, def(["host"], ["host"]));
  ok(i.host === "", "a tool with no synonym present is left exactly as it was");
}

// --- rule 2: the synonym must not mean something else here -----------------
{
  // A tool that declares BOTH: `domain` is its own parameter, not a spelling
  // of `host`. Taking one for the other would corrupt the call.
  const i = { domain: "example.com" };
  applyInputAliases(i, def(["host"], ["host", "domain"]));
  ok(i.host === undefined, "a synonym that is itself a declared property is NEVER borrowed");
}

// --- rule 3: ambiguity answers 400, it does not guess ----------------------
{
  const i = { hostname: "a.example", domain: "b.example" };
  applyInputAliases(i, def(["host"], ["host"]));
  ok(i.host === undefined, "two candidate synonyms is ambiguity: nothing is filled");
}

// --- shape safety ----------------------------------------------------------
ok(applyInputAliases(null, def(["host"], ["host"])).length === 0, "a null input is handled");
ok(applyInputAliases({}, null).length === 0, "no tool def means no aliasing");
ok(applyInputAliases({ domain: "x" }, { discovery: {} }).length === 0, "a tool with no inputSchema is never aliased");
{
  const i = { domain: "x" };
  applyInputAliases(i, def(["host"], ["host"]));
  const again = applyInputAliases(i, def(["host"], ["host"]));
  ok(again.length === 0 && i.host === "x", "applying twice is idempotent (pricing and serving read one input)");
}

// --- the table itself ------------------------------------------------------
{
  const selfRef = Object.entries(PARAM_ALIASES).filter(([k, v]) => v.includes(k));
  ok(selfRef.length === 0, `no canonical name lists itself as its own synonym (${selfRef.map(([k]) => k).join(",") || "none"})`);
  const dupes = Object.entries(PARAM_ALIASES).filter(([, v]) => new Set(v).size !== v.length);
  ok(dupes.length === 0, "no alias list repeats a name");
}

// --- through the real input construction -----------------------------------
{
  const req = { query: {}, body: { expression: "2+2" } };
  const input = handlerInputOf(req, def(["expr"], ["expr"]));
  ok(input.expr === "2+2", "handlerInputOf fills the alias when given the tool def");
  ok(Array.isArray(req.__aliasedParams) && req.__aliasedParams.includes("expr"), "the fill is recorded on the request for telemetry");
}
{
  // The invariant src/handler-input.js exists to protect: pricing and serving
  // must read ONE object. A quote taken before the def is known must not see a
  // different input than the handler does.
  const req = { query: {}, body: { content: "hello" } };
  const priced = handlerInputOf(req);            // no def yet
  const served = handlerInputOf(req, def(["text"], ["text"]));
  ok(priced === served, "the same object is returned with and without a def");
  ok(served.text === "hello", "the later call with a def fills the alias in place");
}
{
  // An MCP-style envelope and an alias compose: unwrap first, then alias.
  const req = { query: {}, body: { input: { domain: "example.com" } } };
  const input = handlerInputOf(req, def(["host"], ["host"]));
  ok(input.host === "example.com", "an alias inside a {input:{...}} envelope still resolves");
}

// --- second pass (2026-09-19): the table covered 22 of 186 required names ---
// A sweep of every route's own required list found 164 names with no synonym
// at all, across 255 routes. Measured cause: barcode-lookup refused 1,160 of
// 1,180 external calls with its own 400, and `code` mapped only to `source`
// and `src` (aimed at code-running tools), so a caller sending `barcode` or
// `upc` could not be understood. These pin the pairs that matter and, just as
// importantly, the ones rule 2 must REFUSE to apply.
{
  const cases = [
    ["code", "barcode", "barcode-lookup"], ["code", "upc", "barcode-lookup"], ["code", "ean", "barcode-lookup"],
    ["coin", "symbol", "crypto-price"], ["coin", "ticker", "perp-funding"],
    ["hash", "txid", "tx-status"], ["hash", "transaction", "tx-receipt"],
    ["mint", "token", "sol-token-safety"], ["mint", "address", "sol-token-report"],
    ["values", "series", "stats-summary"], ["json", "body", "json-format"],
    ["prompt", "description", "image-gen"], ["html", "markup", "html-table"],
    ["spec", "openapi", "openapi-lint"], ["country", "countryCode", "public-holidays"],
    ["principal", "amount", "loan-payment"], ["years", "term", "bond-price"],
    ["horizon", "periods", "forecast-ses"], ["payload", "claims", "jwt-sign"],
  ];
  let filled = 0;
  for (const [canon, synonym] of cases) {
    const input = { [synonym]: "X" };
    applyInputAliases(input, def([canon], [canon]));
    if (input[canon] === "X") filled++;
  }
  ok(filled === cases.length, `every new pair fills its canonical field (${filled}/${cases.length})`);

  // Rule 2 in the cases that actually occur in the catalog: the synonym is a
  // real, different field on that tool, so the 400 is the better answer.
  const quoted = { currency: "usd" };
  applyInputAliases(quoted, def(["coin"], ["coin", "currency"]));
  ok(quoted.coin === undefined, "coin is NOT filled from `currency` on a tool that declares currency (it is the quote asset there, not the coin)");

  const responses = { text: { format: "json" } };
  applyInputAliases(responses, def(["input"], ["input", "text"]));
  ok(responses.input === undefined, "input is NOT filled from `text` on the Responses wire, where `text` is its own field");

  // Rule 1 and rule 3 still hold over the widened table.
  const present = { code: "737628064502", barcode: "0000" };
  applyInputAliases(present, def(["code"], ["code"]));
  ok(present.code === "737628064502", "a required field the caller DID send is never overwritten by a synonym");

  const two = { barcode: "1", upc: "2" };
  applyInputAliases(two, def(["code"], ["code"]));
  ok(two.code === undefined, "two matching synonyms is ambiguity, so the 400 stands rather than a guess");
}

// --- request shapes (2026-09-24): common search and page-contents field names ---
// Agents that switch base URL keep sending the field names they already use.
// These fill OPTIONAL fields and list-shaped ones, scoped by slug, under the
// same three rules; unmapped fields are named back in `ignoredParams`.
{
  const { applyShapeAliases, ignoredShapeParams, shapeRefusal, SHAPE_ALIASES } = await import("../src/input-aliases.js");
  const { withIgnoredParams, preValidateInput } = await import("../src/handler-input.js");
  const { withDomainFilter } = await import("../src/tools/search.js");
  const tool = (slug, required, properties) => ({ slug, ...def(required, properties) });
  const SEARCH = tool("search", ["q"], ["q", "count", "freshness"]);
  const LITE = tool("search-lite", ["q"], ["q", "count"]);
  const IMAGES = tool("search-images", ["q"], ["q", "count", "safesearch", "country"]);
  const EXTRACT = tool("extract", ["url"], ["url"]);
  const SITEMAP = tool("site-map", ["url"], ["url", "limit", "includeSubdomains", "search"]);

  // fills
  for (const alt of ["numResults", "num_results", "maxResults", "max_results", "num", "limit"]) {
    const i = { q: "x", [alt]: 7 };
    applyShapeAliases(i, SEARCH);
    ok(i.count === 7, `search: \`${alt}\` fills the optional \`count\``);
  }
  {
    const req = { query: {}, body: { query: "fed", numResults: 3 } };
    const input = handlerInputOf(req, LITE);
    ok(input.q === "fed" && input.count === 3, "through handlerInputOf: `query` -> q (required table) and `numResults` -> count (shape table)");
  }
  {
    const i = { q: "x", include_domains: ["a.com"], exclude_domains: "b.com" };
    applyShapeAliases(i, SEARCH);
    ok(Array.isArray(i.includeDomains) && i.includeDomains[0] === "a.com" && i.excludeDomains === "b.com", "snake-case domain lists reach includeDomains / excludeDomains");
  }
  {
    const i = { urls: ["https://example.com/a"] };
    applyShapeAliases(i, EXTRACT);
    ok(i.url === "https://example.com/a", "extract: a one-element `urls` list fills `url`");
    const j = { urls: ["https://example.com/a"] };
    applyShapeAliases(j, SITEMAP);
    ok(j.url === "https://example.com/a", "site-map: a one-element `urls` list fills `url`");
  }

  // rule 1: never overwrite, never invent
  {
    const i = { q: "x", count: 2, numResults: 9 };
    applyShapeAliases(i, SEARCH);
    ok(i.count === 2, "a `count` the caller sent is never overwritten by numResults");
    ok(ignoredShapeParams(i, SEARCH).includes("numResults"), "...and the unused numResults is named in ignoredParams");
  }
  {
    const i = { url: "https://real.example/", urls: ["https://decoy.example/"] };
    applyShapeAliases(i, EXTRACT);
    ok(i.url === "https://real.example/", "a `url` the caller sent is never replaced by `urls`");
    ok(shapeRefusal({ url: "https://a.example/", urls: ["x", "y"] }, EXTRACT) === null, "a caller who sent `url` is served it even beside a longer `urls`");
  }
  {
    const i = { q: "x", numResults: 4 };
    applyShapeAliases(i, tool("answer", ["q"], ["q"]));
    ok(i.count === undefined, "an unscoped tool gets no shape aliases at all");
    const j = { q: "x", numResults: 4 };
    applyShapeAliases(j, tool("search", ["q"], ["q"]));
    ok(j.count === undefined, "a scoped tool that does not declare `count` never has it invented");
    const k = { q: "x", include_domains: ["a.com"] };
    applyShapeAliases(k, IMAGES);
    ok(k.includeDomains === undefined && ignoredShapeParams(k, IMAGES).includes("include_domains"), "image search takes no domain list: not filled, named as ignored");
  }

  // rule 2: a synonym the tool declares means something else there
  {
    const i = { url: "https://x.example", limit: 5 };
    applyShapeAliases(i, tool("search", ["q"], ["q", "count", "limit"]));
    ok(i.count === undefined, "`limit` is not borrowed for `count` on a tool that declares its own `limit`");
  }

  // rule 3: ambiguity fills nothing and reports both
  {
    const i = { q: "x", numResults: 3, max_results: 8 };
    applyShapeAliases(i, SEARCH);
    ok(i.count === undefined, "two count synonyms is ambiguity: nothing is filled");
    const ig = ignoredShapeParams(i, SEARCH);
    ok(ig.includes("numResults") && ig.includes("max_results"), "...and both are named in ignoredParams rather than guessed between");
  }

  // arrays of URLs
  {
    const many = { urls: ["https://a.example/", "https://b.example/"] };
    applyShapeAliases(many, EXTRACT);
    ok(many.url === undefined, "several `urls` never fill `url` (no silent first-of-many)");
    const msg = shapeRefusal(many, EXTRACT);
    ok(typeof msg === "string" && /reads one per call/.test(msg) && /\/api\/find/.test(msg), "several `urls` get a self-explaining refusal pointing at the multi-URL search");
    const pv = preValidateInput(EXTRACT, { query: {}, body: { urls: ["https://a.example/", "https://b.example/"] } });
    ok(pv?.status === 400 && /reads one per call/.test(pv.body.error), "preValidateInput answers the same refusal before any payment round trip");
    const nonString = { urls: [{ url: "https://a.example/" }] };
    applyShapeAliases(nonString, EXTRACT);
    ok(nonString.url === undefined, "a one-element list that is not a URL string is not guessed at");
    ok(shapeRefusal({ urls: ["https://a.example/"] }, EXTRACT) === null, "a one-element list is never refused");
  }

  // unmapped fields: accepted, not applied, named
  {
    const i = { q: "x", type: "neural", startPublishedDate: "2026-01-01", useAutoprompt: true };
    ok(ignoredShapeParams(i, SEARCH).join() === "startPublishedDate,type,useAutoprompt", "search: date/type/autoprompt fields are named as ignored");
    ok(ignoredShapeParams({ url: "u", formats: ["markdown"], onlyMainContent: true }, EXTRACT).length === 0, "extract: markdown-only formats and onlyMainContent:true are what the tool does, so nothing is reported");
    ok(ignoredShapeParams({ url: "u", formats: ["markdown", "html"], onlyMainContent: false }, EXTRACT).join() === "formats,onlyMainContent", "extract: an html format or onlyMainContent:false is named as not applied");
    ok(ignoredShapeParams({ q: "x", type: "auto" }, tool("dns", ["name"], ["name", "type"])).length === 0, "a tool outside the scoped sets never reports ignoredParams");
    ok(ignoredShapeParams({ date: "2026-01-02" }, tool("treasury-yield-curve", [], [])).join() === "date", "a latest-only tool names a date it did not read");
    ok(ignoredShapeParams({ from: "USD", to: "EUR", date: "2020-01-02" }, tool("fx-rate", ["from", "to"], ["from", "to", "amount"])).join() === "date", "fx-rate too, and never its own from and to");
    ok(ignoredShapeParams({ days: 5, startDate: "2026-01-01" }, tool("treasury-yield-history", [], ["days", "maturity"])).join() === "startDate", "a declared count of days is not named, a start date is");
    ok(ignoredShapeParams({ seriesId: "DGS10", start: "2026-01-01", order: "desc" }, tool("us-macro-series", ["seriesId"], ["seriesId", "startDate", "endDate", "limit", "order"])).join() === "start", "us-macro-series names a window field it does not read");
    ok(ignoredShapeParams({ q: "x", type: "news" }, tool("search", ["q"], ["q", "type"])).length === 0, "a field the tool declares is never reported as ignored");
  }
  {
    const req = { query: {}, body: { q: "x", type: "neural" } };
    handlerInputOf(req, SEARCH);
    const result = { query: "x", count: 0, results: [] };
    const sent = withIgnoredParams(result, req);
    ok(sent !== result && sent.ignoredParams?.join() === "type" && result.ignoredParams === undefined, "withIgnoredParams adds the field on a COPY (the cached result stays caller-neutral)");
    ok(withIgnoredParams(result, { query: {}, body: {} }) === result, "no ignored fields = the result object unchanged");
    ok(withIgnoredParams([1, 2], req).length === 2 && !("ignoredParams" in withIgnoredParams([1], req)), "an array answer passes through");
  }
  {
    // Memo-hit path: the gate prices without a def, the dispatcher serves with one.
    const req = { query: {}, body: { query: "x", num_results: 2 } };
    const priced = handlerInputOf(req);
    const served = handlerInputOf(req, LITE);
    ok(priced === served && served.count === 2 && served.q === "x", "one object for pricing and serving: the later call with the def fills shape aliases in place");
  }

  // the table itself
  {
    const self = SHAPE_ALIASES.flatMap((e) => Object.entries({ ...(e.fill || {}), ...(e.arrayOfOne || {}) })).filter(([k, v]) => v.includes(k));
    ok(self.length === 0, "no shape canonical lists itself as its own synonym");
  }

  // the domain filter the search handlers apply
  {
    const one = withDomainFilter("rate decision", { includeDomains: ["https://Reuters.com/"] });
    ok(one.q === "rate decision site:reuters.com" && one.domainFilter.includeDomains[0] === "reuters.com", "one include domain becomes a site: operator (scheme, case and slash normalised)");
    const two = withDomainFilter("q", { includeDomains: "a.com,b.org", excludeDomains: '["c.net"]' });
    ok(two.q === "q (site:a.com OR site:b.org) -site:c.net", "several includes are OR'd; excludes are -site:; comma and JSON-array strings both parse");
    ok(withDomainFilter("q", {}).domainFilter === null && withDomainFilter("q", {}).q === "q", "no lists = the query untouched");
    const throws = (i, re) => { try { withDomainFilter("q", i); return false; } catch (e) { return e.statusCode === 400 && re.test(e.message); } };
    ok(throws({ includeDomains: ["a.com/blog"] }, /not a hostname/), "a path is refused 400, never approximated");
    ok(throws({ includeDomains: Array.from({ length: 11 }, (_, n) => `d${n}.com`) }, /at most 10/), "more than 10 domains is refused 400");
    ok(throws({ includeDomains: ["a.com"], excludeDomains: ["a.com"] }, /both/), "a domain in both lists is refused 400");
    try { withDomainFilter("x".repeat(395), { includeDomains: ["example.com"] }); ok(false, "an over-long filtered query is refused"); }
    catch (e) { ok(e.statusCode === 400 && /400 characters/.test(e.message), "an over-long filtered query is refused 400"); }
  }
}

// A synonym is only safe when it names the same KIND of value. Every tool that
// requires `image` reads base64 bytes, so a URL-shaped synonym would pass a
// link to a field that cannot fetch one (and the tool page would advertise it).
{
  const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
  const { BARCODE_TOOLS } = await import("../src/tools/barcode-kit.js");
  const URLISH = /url|uri|src|href|link/i;
  let checked = 0;
  for (const t of [...IMAGE_TOOLS, ...BARCODE_TOOLS]) {
    const s = t.discovery?.inputSchema || {};
    for (const name of s.required || []) {
      const d = String(s.properties?.[name]?.description || "");
      if (!/base64/i.test(d)) continue;
      checked++;
      const bad = (PARAM_ALIASES[name] || []).filter((a) => URLISH.test(a));
      ok(bad.length === 0, `${t.slug}.${name} reads base64, so no URL-shaped synonym is accepted (found ${bad.join(", ") || "none"})`);
    }
  }
  ok(checked >= 4, `the base64 image fields were found and checked (${checked})`);
  const img = def(["image"], ["image", "width"]);
  const sent = { imageUrl: "https://example.com/a.png" };
  applyInputAliases(sent, img);
  ok(sent.image === undefined, "an imageUrl is not copied into a base64 image field");
  const sent2 = { file: "iVBORw0KGgo=" };
  applyInputAliases(sent2, img);
  ok(sent2.image === "iVBORw0KGgo=", "file still fills a missing base64 image field");
}

// --- the edit route's reference pictures: `images` is `image`'s other name ---
{
  const edit = { slug: "v1-images-edit", discovery: { inputSchema: { properties: { prompt: { type: "string" }, image: { type: "string" } }, required: ["prompt", "image"] } } };
  ok((requiredFieldAliasesOf(edit).image || []).includes("images"), "v1-images-edit publishes images as an accepted name for image (x-agent402-input-aliases)");
  const one = { prompt: "x", images: ["a", "b"] };
  ok(applyShapeAliases(one, edit).includes("image") && one.image === one.images && ignoredShapeParams(one, edit).length === 0, "images alone fills image with the same list and is not reported ignored");
  const both = { prompt: "x", image: "a", images: ["b"] };
  ok(applyShapeAliases(both, edit).length === 0 && both.image === "a" && ignoredShapeParams(both, edit).includes("images"), "images beside image is not read and is named ignored");
  const animate = { slug: "image-animate", discovery: { inputSchema: { properties: { prompt: { type: "string" }, image: { type: "string" } }, required: ["prompt", "image"] } } };
  const ctl = { prompt: "x", images: ["a"] };
  ok(!(requiredFieldAliasesOf(animate).image || []).includes("images") && applyShapeAliases(ctl, animate).length === 0 && ctl.image === undefined, "control: another tool that requires image gets no images alias");
}

// --- a URL past the cap is the caller's 400, in every tool (src/url-input-cap.js)
{
  const { shapeRefusal } = await import("../src/input-aliases.js");
  const { URL_INPUT_MAX_CHARS: MAX, isUrlField } = await import("../src/url-input-cap.js");
  const PACK = { slug: "skill-content-extraction" }, PARSE = { slug: "url-parse" };
  const long = "http://a.example/" + "a.".repeat(49_000);
  const atCap = "http://a.example/" + "x".repeat(MAX - "http://a.example/".length);
  const m = shapeRefusal({ urls: ["https://ok.example/", long] }, PACK);
  ok(typeof m === "string" && m.startsWith('"urls[1]" is ') && m.includes(MAX.toLocaleString("en-US")), `a list entry past the cap is refused with the field named (${m?.slice(0, 60)})`);
  ok(/^"url" is /.test(shapeRefusal({ url: long }, PARSE) || "") && /^"imageUrl" is /.test(shapeRefusal({ imageUrl: long }, { slug: "x" }) || "") && /^"callback_url" is /.test(shapeRefusal({ callback_url: long }, {}) || ""),
    "a single URL field past the cap is refused in any tool, whatever its URL-named field (url, imageUrl, callback_url)");
  // Controls: at the cap, a data: URL of any length, and a long value in a
  // field that does not name a URL are all answered as before.
  ok(atCap.length === MAX && shapeRefusal({ url: atCap }, PARSE) === null && shapeRefusal({ urls: [atCap] }, PACK) === null, `control: a URL of exactly ${MAX} characters is not refused`);
  ok(shapeRefusal({ url: "data:image/png;base64," + "A".repeat(200_000) }, { slug: "image-ocr" }) === null, "control: a data: URL (a picture's bytes) is left to the tool's own size rule");
  ok(shapeRefusal({ text: long, html: long, curl: long }, PARSE) === null && !isUrlField("curl") && !isUrlField("hurl") && isUrlField("pageUrls"), "control: a long value in a field that names no URL is not read");
  ok(shapeRefusal({ urls: ["https://a.example/", "https://b.example/"] }, { slug: "extract" })?.includes("reads one per call"), "control: the one-URL tools' list refusal still answers");
  // A plural field's string is the documented newline- or comma-separated
  // list: each URL in it is held to the cap, never the list's whole length.
  const list = Array.from({ length: 120 }, (_, i) => `https://example.com/articles/2026/12/some-long-article-slug-number-${i}`);
  for (const [sep, name] of [["\n", "newline"], [",", "comma"], [", ", "comma and space"], ["\u3000", "ideographic space"]]) {
    const joined = list.join(sep);
    ok(joined.length > MAX && shapeRefusal({ urls: joined }, PACK) === null, `a ${joined.length}-character ${name}-separated list of 120 URLs is not refused`);
  }
  const nineK = "https://a.example/" + "a".repeat(9000 - "https://a.example/".length);
  for (const [v, name] of [[nineK, "alone"], [`https://b.example/\n${nineK}`, "after a short one"], [`${list.slice(0, 3).join(",")},${nineK},https://c.example/`, "inside a comma list"], ["https://a.example/" + "a\u0001".repeat(4600), "joined by a control character the packs do not split on"]]) {
    const m = shapeRefusal({ urls: v }, PACK);
    ok(typeof m === "string" && m.startsWith('"urls" holds a URL ') && m.includes(MAX.toLocaleString("en-US")), `control: one URL past the cap in a list string is still refused, ${name} (${m?.slice(0, 50)})`);
  }
  // The list's whole length is bounded first, in constant time: a body of
  // megabytes in a plural field is refused before any part of it is walked.
  {
    const { URL_LIST_MAX_CHARS } = await import("../src/url-input-cap.js");
    const huge = "https://a.example/ " + "a\u00a0".repeat(2_000_000);
    const { oursMs } = await import("./lib/ours-clock.js");
    const t0 = oursMs();
    const m = shapeRefusal({ urls: huge }, PACK);
    const ms = oursMs() - t0;
    ok(typeof m === "string" && m.includes("a list of URLs sent as one string may be at most") && ms < 20, `a ${huge.length}-character list string is refused whole without a walk (${ms.toFixed(1)} ms: ${m?.slice(0, 60)})`);
    const atList = Array.from({ length: Math.floor(URL_LIST_MAX_CHARS / 100) }, (_, i) => `https://example.com/${String(i).padStart(78, "p")}`).join("\n").slice(0, URL_LIST_MAX_CHARS);
    ok(atList.length <= URL_LIST_MAX_CHARS && shapeRefusal({ urls: atList }, PACK) === null, `control: a ${atList.length}-character list at the bound is read part by part and not refused`);
  }
  // An entry of a URL list is a string: any other kind (a list inside the
  // list, an object, a number, null) is the caller's 400 naming the entry, at
  // the first one and in constant time, never turned to text or walked.
  {
    const nested = shapeRefusal({ urls: [[nineK]] }, PACK);
    ok(nested === '"urls[0]" must be a URL string', `a URL past the cap inside a nested list is refused (${nested?.slice(0, 50)})`);
    ok(shapeRefusal({ urls: [["https://a.example/", "https://b.example/"]] }, PACK) === '"urls[0]" must be a URL string', "a nested list of short URLs is refused, naming the entry");
    for (const [v, name] of [[5, "a number"], [null, "null"], [{ href: "https://a.example/" }, "an object"], [true, "a boolean"]]) {
      ok(shapeRefusal({ urls: ["https://a.example/", "https://b.example/", "https://c.example/", v, 7] }, PACK) === '"urls[3]" must be a URL string', `an entry that is ${name} is refused at the first one, naming it`);
    }
    ok(shapeRefusal({ imageUrls: ["https://a.example/x.png", {}] }, { slug: "image-describe" }) === '"imageUrls[1]" must be a URL string', "any URL list field is read the same way (imageUrls)");
    // 12 MB of nested empty lists (60 deep, as a body inside the depth bound
    // parses) is refused at its first entry, with no join and no walk.
    const deep = "[".repeat(60) + "]".repeat(60);
    const body = `{"urls":[${Array.from({ length: Math.floor(12 * 1048576 / (deep.length + 1)) }, () => deep).join(",")}]}`;
    const input = JSON.parse(body);
    const { oursMs } = await import("./lib/ours-clock.js");
    const t0 = oursMs();
    const m = shapeRefusal(input, PACK);
    const ms = oursMs() - t0;
    ok(body.length > 12_000_000 && m === '"urls[0]" must be a URL string' && ms < 5, `a ${(body.length / 1048576).toFixed(1)} MB body of nested empty lists is refused at its first entry (${ms.toFixed(2)} ms)`);
    // Controls: a list of URL strings, a long list of short URL strings and a
    // URL string list with a data: URL are answered as before.
    ok(shapeRefusal({ urls: ["https://a.example/", "https://b.example/"] }, PACK) === null, "control: a list of URL strings is not refused");
    const many = Array.from({ length: 20_000 }, (_, i) => `https://example.com/p/${i}`);
    const t1 = oursMs();
    const manyAnswer = shapeRefusal({ urls: many }, PACK);
    ok(manyAnswer === null && oursMs() - t1 < 20, "control: a list of 20,000 short URL strings is not refused");
    ok(shapeRefusal({ urls: ["https://a.example/x.png", "data:image/png;base64," + "A".repeat(20_000)] }, { slug: "images-to-pdf" }) === null, "control: a data: URL string in a URL list is left to the tool's own size rule");
    ok(shapeRefusal({ urls: list.join("\n") }, PACK) === null && shapeRefusal({ url: { href: "x" } }, PARSE) === null, "control: a list string, and a URL field that is not a list or a string, are left to the tool");
  }
  ok(/^"url" is 8,409 /.test(shapeRefusal({ url: list.join("\n") }, PARSE) || ""), "control: a singular URL field is read whole, list separators and all");
  ok(shapeRefusal({ urls: "https://x.example/ data:image/png;base64," + "A,".repeat(9000) }, PACK) === null, "control: a data: URL in a list string, commas and all, is left to the tool's own size rule");
  // The cap is stated where a caller reads the schema (/openapi.json): on a
  // URL field that takes no data: URL, on each item of a URL list, and never
  // on a list string, a field that takes a data: URL or a field named for no URL.
  const { urlCapSchema, urlCapProperties } = await import("../src/url-input-cap.js");
  const { openapiRequestBody } = await import("../src/openapi-request.js");
  const plain = { type: "string", description: "Public http(s) URL" };
  ok(urlCapSchema("url", plain).maxLength === MAX && plain.maxLength === undefined && urlCapSchema("imageUrl", plain).maxLength === MAX, "a URL field states the cap, and the input schema is not changed");
  ok(urlCapSchema("url", { ...plain, maxLength: 2048 }).maxLength === 2048 && urlCapSchema("url", { ...plain, maxLength: 20_000 }).maxLength === MAX, "a tighter stated cap is kept; a looser one reads the cap");
  ok(urlCapSchema("urls", { type: "array", items: { type: "string" } }).items.maxLength === MAX && urlCapSchema("urls", { type: "array" }).items.maxLength === MAX, "a list of URLs states the cap on each item");
  const ctlSchemas = [["url", { type: "string", description: "public image URL, or a data: URL, read inline" }], ["urls", { type: "array", description: "image URLs (a data: URL in the list is read inline)" }], ["urls", { type: "string", description: "Newline- or comma-separated list of URLs" }], ["text", { type: "string" }], ["url", { type: "object" }], ["urls", { type: "array", items: { type: "object" } }]];
  ok(ctlSchemas.every(([k, v]) => urlCapSchema(k, v) === v), "control: a field that takes a data: URL, a list string, a field named for no URL and a URL field of another type state nothing");
  const body = openapiRequestBody({ inputSchema: { properties: { url: plain, text: { type: "string" } }, required: ["url"] }, input: { url: "https://example.com" } });
  const props = body.content["application/json"].schema.properties;
  ok(props.url.maxLength === MAX && props.text.maxLength === undefined && body.content["application/json"].example.url === "https://example.com" && urlCapProperties(null) === null, "the published request body states the cap on its URL field, with its example unchanged");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
