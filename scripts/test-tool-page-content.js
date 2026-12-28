// Tool pages (/tools/<slug>) are built from the tool's own def: summary,
// parameters table, example request and response, MCP usage, errors and
// behavior, related tools and a breadcrumb. This pins:
//
//   1. Example strings are HTML-escaped wherever they are rendered. A tool
//      whose example contains `<a href="x">` or `<h1>` once rendered a live
//      link and extra headings (html-entities, html-select, html-strip ...).
//   2. Every catalog tool page has one <h1>, a title of at most 60 characters,
//      a meta description of 120-155 characters, and a meta description no
//      other tool page shares.
//   3. The sections exist on sample pages and carry that tool's own data.
//
//   node scripts/test-tool-page-content.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { IDEM_MAX_BODY_LABEL } from "../src/idempotency-limits.js";
import { bootServer } from "./lib/boot-server.js";
import { paramLimits, toolPage, toolTitle, titleName, toolMetaDescription, relatedTools, powSnippetRequest, displayPrice, categoryPage, objectFieldsSample } from "../src/pages.js";
import { mppOffersFor, mppRailsPhrase } from "../src/mpp-offers.js";
import { creditsSalesEnabled } from "../src/credits-sales.js";
import { stripScripts, stripTags as stripTagsWith } from "./lib/html-text.js";
import { requestExampleOf } from "../src/openapi-request.js";
// Remove every tag, repeating until none remain (one pass can leave a tag
// formed by the text it removed).
const stripTags = (s) => stripTagsWith(s, "");


let pass = 0;
let proc = null;
const fail = (m) => { console.error("FAIL:", m); if (proc) proc.kill("SIGKILL"); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; if (process.env.VERBOSE) console.log(`ok - ${m}`); } else fail(m); };

// The parameters table states what the schema says about each field (allowed
// values, default, range, length, the example's value), escaped, and nothing
// the schema does not say.
ok(paramLimits({ enum: ["md5", "sha256"], default: "sha256" }, "sha256") === "One of <code>md5</code>, <code>sha256</code>. Default <code>sha256</code>.", "a field's allowed values and default come from its schema");
ok(paramLimits({ minimum: 1, maximum: 100 }, 5) === "From 1 to 100. The example sends <code>5</code>.", "a range and the example's value");
ok(paramLimits({ maxLength: 10 }, "<b>") === "Up to 10 characters. The example sends <code>&lt;b&gt;</code>.", "an example value is escaped");
ok(paramLimits({ type: "string", description: "x" }) === "" && paramLimits(null) === "", "a field with no constraint adds nothing");
const decode = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const mainOf = (html) => (html.match(/<main[^>]*>([\s\S]*?)<\/main>/i) || [, html])[1];
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || "");
const descOf = (html) => decode((html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "");
const h1Count = (html) => (html.match(/<h1\b/gi) || []).length;

// 0. An object in the example is described by its field names, whole: a name
//    is never cut mid-word, and names left out are counted in three short
//    words ("and 2 more"), which a narrow cell keeps together on its last line.
{
  const five = { marketCapUsd: 1, turnoverPct: 1, capWeightedChange24hPct: 1, tokensUpSharePct: 1, top10CapSharePct: 1 };
  const s5 = objectFieldsSample(five);
  ok(s5 === "5 fields: marketCapUsd, turnoverPct, capWeightedChange24hPct and 2 more", `a long field list ends on whole names and a count (${s5})`);
  ok(objectFieldsSample({ a: 1 }) === "1 field: a" && objectFieldsSample({ a: 1, bb: 2 }) === "2 fields: a, bb" && objectFieldsSample({}) === "0 fields", "a short list is given whole");
  const eight = Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`k${k}`, k]));
  ok(objectFieldsSample(eight) === "8 fields: k0, k1, k2, k3, k4, k5 and 2 more", "at most six names are listed, and the rest are counted");
  const usage = objectFieldsSample({ promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 });
  ok(usage === "3 fields: promptTokenCount, candidatesTokenCount and 1 more", `a whole list never ends on one long name alone (${usage})`);
  const wide = objectFieldsSample({ ["x".repeat(90)]: 1, y: 2 });
  ok(wide === `2 fields: ${"x".repeat(90)} and 1 more`, "the first name is always given, whatever its length");
  for (const o of [five, eight, { alphaBetaGammaDelta: 1, epsilonZetaEtaTheta: 2, iotaKappaLambdaMu: 3, nuXiOmicronPi: 4 }]) {
    const s = objectFieldsSample(o), keys = Object.keys(o);
    const listed = s.replace(/^\d+ fields?: /, "").replace(/ and \d+ more$/, "").split(", ");
    ok(listed.every((name, k) => name === keys[k]) && !/\.\.\.$/.test(s) && (s.length <= 80 || listed.length === 1), `every listed name is a whole field name, in order (${s})`);
  }
}

// "Try in playground" only where the playground can run the tool (a free,
// proof-of-work tool); a paid tool's page and category card send the reader to
// add it to an agent, the one label /start carries.
{
  const def = { route: "GET /api/fake-pg", method: "GET", path: "/api/fake-pg", slug: "fake-pg", name: "Fake playground tool", category: "chain", price: "$0.002", tags: ["fake"], description: "Returns a thing. Second sentence.", discovery: { inputSchema: { type: "object", properties: {} }, input: {}, output: { example: { a: 1 } } } };
  const paid = toolPage("https://example.test", def, [], { computePayable: false });
  const free = toolPage("https://example.test", def, [], { computePayable: true, powDifficulty: 16 });
  ok(!/\/playground\?slug=/.test(paid) && /<a class="btn btn-secondary btn-sm ml-cta" href="\/start"[^>]*>Add to your agent →<\/a>/.test(paid), "a paid tool's page offers Add to your agent (/start), never the playground");
  ok(/href="\/playground\?slug=fake-pg"[^>]*>Try in playground →/.test(free), "control: a free tool's page keeps Try in playground");
  const { isComputePayable } = await import("../src/pow.js");
  const cat = categoryPage("https://example.test", { "GET /api/fake-pg": def }, "chain") || "";
  ok(!isComputePayable(def) && !/\/playground\?slug=fake-pg/.test(cat) && /href="\/start"[^>]*>add to your agent →/.test(cat), "a paid tool's category card links /start, not the playground");
  const { playgroundPage } = await import("../src/playground.js").catch(() => ({}));
  const js = (await import("node:fs")).readFileSync(new URL("../assets/js/playground.js", import.meta.url), "utf8");
  ok(/getAttribute\('data-credits'\)==='1'/.test(js) && /credits\?' or a credits key':''/.test(js) && /lnk\.href='\/start'/.test(js), "the playground's paid-tool message names credits only from the page's switch and links /start");
  if (typeof playgroundPage === "function") {
    const html = playgroundPage("https://example.test", { "GET /api/fake-pg": def });
    ok(/data-credits="1"/.test(html) === creditsSalesEnabled(), `the playground page marks credits exactly while they are on sale (${creditsSalesEnabled()})`);
    // An unknown ?slug= says so (escaped) instead of silently opening the default.
    const freeDef = { ...def, route: "GET /api/hash", path: "/api/hash", slug: "hash", name: "Hash", price: "$0.001" };
    const cat2 = { "GET /api/fake-pg": def, "GET /api/hash": freeDef };
    const unknown = playgroundPage("https://example.test", cat2, { variant: true, slug: "<b>nope" });
    ok(/<p class="pg-note" role="status">No tool is named <code>&lt;b&gt;nope<\/code>/.test(unknown) && !/<b>nope/.test(unknown), "an unknown ?slug= is named, escaped, in a status note");
    ok(!/class="pg-note"/.test(playgroundPage("https://example.test", cat2, { variant: true, slug: "hash" })) && !/class="pg-note"/.test(playgroundPage("https://example.test", cat2)), "control: a known slug and the bare page carry no note");
    ok(/<label class="pg-label" for="pgSearch">/.test(unknown), "the playground search has a visible label");
    // A paid deep link keeps its tool in the picker (its own group), so the picker is never blank.
    const paidPage = playgroundPage("https://example.test", cat2, { variant: true, slug: "fake-pg" });
    ok(/"slug":"fake-pg"[^}]*"computePayable":false/.test(paidPage.replace(/\s/g, "")) || /"computePayable":false/.test(paidPage), "a paid deep link opens on that tool, marked paid");
    ok(/paidOpen=\(open&&open\.slug&&!open\.computePayable\)\?open:null/.test(js) && /pgrp\.label='Paid: runs from your agent'/.test(js) && /if\(paidOpen\)\{/.test(js), "the playground script lists a paid deep link's tool in the picker");
  }
}

// The page itself: the response table of a rendered tool page gives an object
// field that way, in the cell (the helper alone is not the page).
{
  const totals = { marketCapUsd: 1, turnoverPct: 1, capWeightedChange24hPct: 1, tokensUpSharePct: 1, top10CapSharePct: 1 };
  const def = {
    route: "GET /api/fake-fields", method: "GET", path: "/api/fake-fields", slug: "fake-fields", name: "Fake fields tool",
    category: "crypto", price: "$0.001", tags: ["fake"], description: "Returns totals. Second sentence.",
    discovery: { inputSchema: { type: "object", properties: {} }, input: {}, output: { example: { categoryTotals: totals, pair: { a: 1, bb: 2 }, note: "n".repeat(100) } } },
  };
  const html = toolPage("https://example.test", def, [], {});
  const cellOf = (field) => { const m = new RegExp(`<tr><td><code>${field}</code></td>(?:<td>[^<]*</td>){2}<td>([^<]*)</td></tr>`).exec(html); return m ? decode(m[1]) : null; };
  const cell = cellOf("categoryTotals");
  ok(cell === "5 fields: marketCapUsd, turnoverPct, capWeightedChange24hPct and 2 more" && / and 2 more$/.test(cell), `a rendered tool page gives an object field as whole names and a count (${cell})`);
  ok(cellOf("pair") === "2 fields: a, bb", `a short object is given whole on the page (${cellOf("pair")})`);
  ok(cellOf("note") === "n".repeat(77) + "...", "control: a long string is still cut at 80 on the page");
}

// ---- 1. Offline: a hostile def renders inert. ----
const hostile = {
  route: "POST /api/fake-html", method: "POST", path: "/api/fake-html", slug: "fake-html", name: "Fake <h1>HTML</h1> tool",
  category: "text", price: "$0.001", tags: ["html"],
  description: 'Parses <a href="x">links</a> and <h1>headings</h1>. Second sentence.',
  discovery: {
    inputSchema: { type: "object", properties: { html: { type: "string", description: 'HTML such as <h1>Hi</h1> or <a href="x">' } }, required: ["html"] },
    input: { html: '<h1>Title</h1><a href="x">link</a>' },
    output: { example: { markdown: "# Title", links: ['<a href="x">'], raw: "<h1>Title</h1>" } },
  },
};
for (const computePayable of [true, false]) {
  const html = toolPage("https://example.test", hostile, [], { computePayable, powDifficulty: 16 });
  ok(h1Count(html) === 1, `hostile def (pow=${computePayable}): exactly one <h1>`);
  ok(!/<a href="x"/.test(html) && !/<a href=\\"x\\"/.test(html), `hostile def (pow=${computePayable}): no live <a href="x"> from the example`);
  ok(!/<h1>(Title|headings|Hi|HTML)/.test(html), `hostile def (pow=${computePayable}): example <h1> text is escaped`);
  ok(html.includes("&lt;h1&gt;Title&lt;/h1&gt;"), `hostile def (pow=${computePayable}): example rendered as escaped text`);
}
// The first-call path: on a proof-of-work tool the free call comes before the
// 402 example, in JavaScript and Python; the paid JavaScript sample reads the
// key from AGENT_KEY with the get-a-wallet step under it; a wallet-only tool
// shows its quote from Python. Each Python sample parses (python3 required
// under CI).
{
  const { pythonExample } = await import("../src/pages.js");
  const { execFileSync } = await import("node:child_process");
  const getDef = { ...hostile, route: "GET /api/fake-get", method: "GET", path: "/api/fake-get", slug: "fake-get", discovery: { ...hostile.discovery, input: { text: "a 'quoted' \"value\"" } } };
  for (const def of [hostile, getDef]) {
    const free = toolPage("https://example.test", def, [], { computePayable: true, powDifficulty: 16 });
    const paid = toolPage("https://example.test", def, [], { computePayable: false });
    const at = (h, s) => h.indexOf(s);
    ok(at(free, ">Free call, no wallet<") > 0 && at(free, ">Free call, no wallet<") < at(free, ">Example request<"), `${def.method} proof-of-work page: the free call comes before the 402 example`);
    ok(at(paid, ">Free call, no wallet<") === -1 && at(paid, ">The quote (Python)<") > at(paid, ">Paid call (JavaScript agent)<"), `${def.method} wallet-only page: no free call, and a Python quote after the paid call`);
    for (const h of [free, paid]) {
      ok(decode(h).includes("privateKeyToAccount(process.env.AGENT_KEY)") && !/privateKeyToAccount\(KEY\)/.test(h) && h.includes('href="/start#fund"') && /wallet new/.test(h), `${def.method}: the paid sample reads AGENT_KEY, with the get-a-wallet step`);
    }
    ok(decode(free).includes("import hashlib, json, urllib.request") && decode(free).includes(`/api/pow/challenge?slug=${def.slug}`) && decode(paid).includes('e.headers["PAYMENT-REQUIRED"]'), `${def.method}: each page carries its Python sample`);
    for (const computePayable of [true, false]) {
      const py = pythonExample("https://example.test", def, { computePayable });
      let parsed = null;
      try { execFileSync("python3", ["-c", "import ast,sys; ast.parse(sys.stdin.read())"], { input: py, stdio: ["pipe", "ignore", "pipe"] }); parsed = true; }
      catch (e) { parsed = e.code === "ENOENT" ? (process.env.CI ? false : null) : false; }
      if (parsed !== null) ok(parsed, `${def.method} Python sample (pow ${computePayable}) parses`);
      ok(py.includes(powSnippetRequest("https://example.test", def).url.replace(/\\/g, "\\\\").replace(/"/g, '\\"')) || py.includes(JSON.stringify(powSnippetRequest("https://example.test", def).url)), `${def.method} Python sample (pow ${computePayable}) sends the published request`);
    }
  }
}
// A tool page quotes only its own catalog price: against an odd price a typed
// figure cannot match by coincidence.
{
  const odd = { ...hostile, slug: "odd-price", price: "$0.0137" };
  for (const computePayable of [true, false]) for (const mpp of [true, false]) {
    const text = stripTagsWith(stripScripts(toolPage("https://example.test", odd, [], { computePayable, powDifficulty: 16, mpp }), ""));
    const figures = [...text.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    ok(figures.length > 0 && figures.every((n) => n === 0.0137), `tool page (pow=${computePayable}, mpp=${mpp}) quotes only the catalog price (found ${[...new Set(figures)].join(", ")})`);
  }
}
ok(toolTitle({ name: "A very long tool name that goes on (with a parenthetical) and on and on", price: "$0.001" }).length <= 60, "toolTitle trims long names to 60");
ok(toolTitle({ name: "Hash", price: "$0.001" }) === "Hash API - $0.001/call | Agent402", "toolTitle keeps the short form");
ok(/\$0\.002\/call/.test(toolTitle({ name: "An extremely long name for a tool that will not fit anywhere at all", price: "$0.002" })), "toolTitle never drops the price");
// A cut name backs off past a word that only reads with what was cut.
const DANGLING_END = /\s(?:a|an|the|and|or|of|to|for|in|on|at|by|from|with|vs|against|than|per|via|[$]?\d[\d.,:/%-]*)$/i;
ok(titleName("Weather anomaly against the 1991-2020 normal", 34) === "Weather anomaly", `titleName backs off a preposition, article and number (${titleName("Weather anomaly against the 1991-2020 normal", 34)})`);
ok(titleName("Climate model projection by year, 1950-2050", 27) === "Climate model projection", `titleName backs off a cut that ends on "by" (${titleName("Climate model projection by year, 1950-2050", 27)})`);
ok(titleName("Hash", 2) === "Ha" && titleName("One two", 5) === "One", "titleName keeps a one-word cut");
{
  const d = toolMetaDescription({ ...hostile, description: "Convert JSON to YAML." }, { computePayable: true });
  ok(d.length >= 120 && d.length <= 155, `short description padded into range (${d.length})`);
}
{
  // A quoted route: the lead keeps its whole first sentence, and the price
  // words open their own sentence.
  const quoted = { ...hostile, price: "$0.005", quoteRange: { minUsd: 0.005, maxUsd: 0.12 }, description: "Convert text to speech with the eleven-v4-turbo model, priced per request from the length of the text. The quote is $0.005 plus $0.0575 per 1,000 characters of text, rounded up to the next $0.001." };
  for (const mpp of [true, false]) {
    const d = toolMetaDescription(quoted, { mpp });
    ok(d.startsWith("Convert text to speech with the eleven-v4-turbo model, priced per request from the length of the text. Quoted per request from $0.005 over x402"), `quoted meta description (mpp=${mpp}): whole first sentence, then a capitalized price sentence (${d})`);
  }
}
{
  // A description is cut at a sentence end where one fits, however short the
  // sentence: these two were served cut inside their second sentence
  // ("...; returns." and "...and a plain.").
  const barcode = toolMetaDescription({ ...hostile, price: "$0.001", description: "Decode a barcode or QR code from an image. Send a base64 PNG or JPEG (or a data: URL); returns the decoded text, the symbology and the corner points of every code found in the image, in reading order." }, { computePayable: true });
  ok(barcode.startsWith("Decode a barcode or QR code from an image. $0.001 per call over x402, or free with proof-of-work.") && !/returns\./.test(barcode), `a short first sentence is kept whole and the second is not cut (${barcode})`);
  const render = toolMetaDescription({ ...hostile, price: "$0.003", description: "Scrape a JavaScript page to markdown in a real browser. Use when a page builds its content with JavaScript and a plain fetch returns an empty shell. Returns the rendered text." }, {});
  ok(render.startsWith("Scrape a JavaScript page to markdown in a real browser. $0.003 per call over x402") && !/a plain\./.test(render), `the cut falls on the sentence end (${render})`);
  const two = toolMetaDescription({ ...hostile, price: "$0.001", description: "Scrape a URL to markdown. Use when an agent has a link and needs the article text. Returns the title, the byline, the text and every link found on the page, with the time it was read." }, {});
  ok(two.startsWith("Scrape a URL to markdown. Use when an agent has a link and needs the article text. $0.001 per call"), `every whole sentence that fits is kept (${two})`);
  // "e.g." and a period inside an open parenthesis end nothing.
  const eg = toolMetaDescription({ ...hostile, price: "$0.001", description: "Convert a value between units, e.g. Miles to kilometers (see the unit list. It is long) or pounds to kilograms, with the factor used and the precision asked for in the request body." }, {});
  ok(!/e\.g\. \$/.test(eg) && !/list\. \$/.test(eg), `an abbreviation or a period inside a parenthesis is not a sentence end (${eg})`);
  for (const d of [barcode, render, two, eg]) ok(d.length >= 120 && d.length <= 155, `still 120 to 155 characters (${d.length})`);
}
{
  const tools = [hostile, { ...hostile, slug: "b", tags: ["html"], category: "web" }, { ...hostile, slug: "c", tags: [], category: "math" }];
  const rel = relatedTools(hostile, tools);
  ok(rel.length === 1 && rel[0].slug === "b", "relatedTools keeps category/tag matches and drops unrelated tools");
}

// ---- 1b. Offline: the "Errors and behavior" sentences are true per tool. ----
// Each of these once stated the same thing on every page, true for most tools
// and false for some: settlement on failure (a Tempo push credential settles
// before the tool runs), the method alias (not on a path with both methods),
// the idempotent replay (not for raw bytes), the free-tier and wallet-only
// reasons, and the JSON field table on a tool that answers raw bytes.
{
  const factsOf = (html) => decode(stripTags((html.match(/<ul class="tp-facts">([\s\S]*?)<\/ul>/) || [])[1] || ""));
  const plain = { ...hostile, slug: "plain", method: "GET", path: "/api/plain", discovery: { ...hostile.discovery, input: { text: "a b", n: 2 } } };
  const saved = { k: process.env.TEMPO_API_KEY, r: process.env.TEMPO_RECIPIENT_ADDRESS };
  delete process.env.TEMPO_API_KEY;
  ok(!/Tempo push/.test(factsOf(toolPage("https://example.test", plain, []))), "no Tempo push sentence when Tempo is not offered");
  process.env.TEMPO_API_KEY = "test"; process.env.TEMPO_RECIPIENT_ADDRESS = "0x000000000000000000000000000000000000dEaD";
  ok(/Tempo push credential.*refund owed/.test(factsOf(toolPage("https://example.test", plain, []))), "Tempo push sentence when Tempo is offered on the route");
  ok(!/Tempo push/.test(factsOf(toolPage("https://example.test", { ...plain, identityBound: true }, []))), "no Tempo push sentence on an identity-bound route (no Tempo offer)");
  ok(!/Tempo push/.test(factsOf(toolPage("https://example.test", { ...plain, longRunning: true }, []))), "no Tempo push sentence on a long-running route (no Tempo offer)");
  if (saved.k === undefined) delete process.env.TEMPO_API_KEY; else process.env.TEMPO_API_KEY = saved.k;
  if (saved.r === undefined) delete process.env.TEMPO_RECIPIENT_ADDRESS; else process.env.TEMPO_RECIPIENT_ADDRESS = saved.r;

  ok(/served as this GET/.test(factsOf(toolPage("https://example.test", plain, []))), "method alias sentence when the other method has no route");
  ok(!/served as this GET/.test(factsOf(toolPage("https://example.test", plain, [], { otherMethodRouted: true }))), "no method alias sentence when the other method has its own route");
  ok(!/same 402 quote/.test(factsOf(toolPage("https://example.test", hostile, [], { otherMethodRouted: true }))), "no GET/HEAD alias sentence when GET has its own route");

  const bin = { ...plain, slug: "bin", binaryTypes: ["image/png", "image/jpeg"], discovery: { ...plain.discovery, output: { example: { __note: "returns the image as binary" } } } };
  const binHtml = toolPage("https://example.test", bin, [], { computePayable: true, powDifficulty: 16 });
  ok(!/a JSON object with/.test(binHtml) && !/__note/.test(binHtml), "binary tool: no JSON object claim and no __note shown");
  ok(/raw bytes, not JSON/.test(binHtml) && /image\/jpeg/.test(binHtml), "binary tool: names raw bytes and its content types");
  ok(/replays the first 200 uncharged for 10 minutes/.test(factsOf(binHtml)) && !/does not replay/.test(factsOf(binHtml)), "binary tool: a file is replayed under its Idempotency-Key like any answer");
  ok(factsOf(toolPage("https://example.test", plain, [])).includes(`up to ${IDEM_MAX_BODY_LABEL}.`), "JSON tool: replay scoped by the body ceiling");

  ok(!/pure computation/.test(factsOf(toolPage("https://example.test", plain, [], { computePayable: true, powDifficulty: 16 }))), "free tier sentence makes no pure-computation claim");
  const sq = factsOf(toolPage("https://example.test", { ...hostile, slug: "sql-guard" }, []));
  ok(/pure computation, but it can mint/.test(sq) && !/reaches the network/.test(sq), "sql-guard: wallet-only by policy, not by network");
  const ag = factsOf(toolPage("https://example.test", { ...hostile, slug: "action-gate" }, []));
  ok(/pure computation/.test(ag) && !/reaches the network/.test(ag), "action-gate: wallet-only by policy, not by network");

  // Long-running: the sentence names what the route's 402 offers (x402 on EVM
  // chains, MPP's own offers for that route), never "only EVM exact".
  {
    const lr = { ...plain, slug: "lr", price: "$0.60", longRunning: true };
    const f = factsOf(toolPage("https://example.test", lr, [], { mpp: true }));
    const phrase = mppRailsPhrase(mppOffersFor({ priceUsd: 0.6, longRunning: true }));
    ok(!/only EVM exact/.test(f) && /x402 is offered on EVM chains only/.test(f) && /Tempo is not offered/.test(f), "long-running: x402 on EVM chains, Tempo withheld");
    ok(phrase ? f.includes(`MPP on ${phrase}`) : !/ and MPP on /.test(f), `long-running: the MPP clause is the route's own offers (${phrase || "none here"})`);
    ok(!/MPP on/.test(factsOf(toolPage("https://example.test", lr, [], { mpp: false }))), "long-running: no MPP clause on a server without MPP");
  }
  // A judged route says a model picks the tool, only while the judge is on.
  {
    const j = { ...plain, slug: "judged", judgedChoice: true };
    const saved = { t: process.env.TYPESAFE_API_KEY, o: process.env.OPENROUTER_API_KEY };
    delete process.env.TYPESAFE_API_KEY; delete process.env.OPENROUTER_API_KEY;
    const off = factsOf(toolPage("https://example.test", j, []));
    process.env.TYPESAFE_API_KEY = "test";
    const on = factsOf(toolPage("https://example.test", j, []));
    if (saved.t === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = saved.t;
    if (saved.o !== undefined) process.env.OPENROUTER_API_KEY = saved.o;
    ok(/judgment model picks among the shortlisted tools/.test(on), "judged route: the judgment model is named when the judge is configured");
    ok(!/judgment model/.test(off), "judged route: no judgment sentence when no judge is configured");
  }
  ok(/a different result/.test(factsOf(toolPage("https://example.test", { ...plain, modelBacked: true }, []))) , "model-backed fact says result, not wording");
  // The paid-call snippet keeps the SDK's spend controls on, capped at this
  // tool's own highest price; the credits clause reads the sales switch.
  {
    const page = toolPage("https://example.test", plain, []);
    ok(!/setSpendControls\?\.\(false\)/.test(page) && page.includes('maxAmountPerPayment: &quot;$0.001&quot;'), "paid snippet caps each payment at the tool price");
    const ranged = toolPage("https://example.test", { ...plain, price: "$0.001", quoteRange: { minUsd: 0.001, maxUsd: 2 } }, []);
    ok(ranged.includes('maxAmountPerPayment: &quot;$2.00&quot;'), "paid snippet caps a quoted route at its highest quote");
    const note = decode(stripTags((page.match(/In your AI app[\s\S]*?<p class="tp-sub">([\s\S]*?)<\/p>/) || [])[1] || ""));
    ok(creditsSalesEnabled() ? /AGENT402_CREDITS_KEY/.test(note) : /AGENT402_CREDITS_KEY issued earlier/.test(note), "MCP note: the credits clause follows the sales switch");
    const ib = decode(stripTags(toolPage("https://example.test", { ...plain, identityBound: true }, [])));
    ok(!/from an AGENT402_CREDITS_KEY|or from AGENT402_CREDITS_KEY/.test(ib), "MCP note: no credits clause on an identity-bound tool");
    // A tool no credits key pays (identity-bound, or one that buys from an
    // outside seller with our wallet) names no credits key in its MCP note,
    // which would contradict its own fact line.
    const noteOf = (def) => decode(stripTags((toolPage("https://example.test", def, []).match(/In your AI app[\s\S]*?<p class="tp-sub">([\s\S]*?)<\/p>/) || [])[1] || ""));
    ok(/pays from a wallet/.test(noteOf(plain)) && /AGENT402_CREDITS_KEY/.test(noteOf(plain)), "MCP note: an ordinary paid tool names the wallet and the credits key");
    for (const [what, extra] of [["identity-bound", { identityBound: true }], ["flagged as buying from an outside seller", { paysThirdPartySeller: true }], ["that spends our wallet before settlement", { spendsOwnWallet: true }]]) {
      const n = noteOf({ ...plain, ...extra });
      ok(/pays from a wallet\.$/.test(n) && !/AGENT402_CREDITS_KEY/.test(n), `MCP note: no credits key on a tool ${what} (${n.slice(-60)})`);
    }
  }
  // The connector address: with credits on sale and the connector sign-in on,
  // a paid tool's page gives the credits connector, but a proof-of-work tool's
  // page gives the hosted /mcp, which its note says is free (it once sent the
  // reader of /tools/hash to the paid sign-in).
  {
    const saved = { s: process.env.CREDITS_SALES, o: process.env.MCP_OAUTH };
    const restore = () => { for (const [k, v] of [["CREDITS_SALES", saved.s], ["MCP_OAUTH", saved.o]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
    const addrOf = (html) => decode(stripTags((html.match(/In your AI app<\/h2>([\s\S]*?)<\/pre>/) || [])[1] || "")).trim();
    try {
      process.env.CREDITS_SALES = "on"; process.env.MCP_OAUTH = "on";
      ok(creditsSalesEnabled(), "connector address: credits on sale in this check (the guards table is loaded)");
      const freeAddr = addrOf(toolPage("https://example.test", plain, [], { computePayable: true, powDifficulty: 16 }));
      const paidAddr = addrOf(toolPage("https://example.test", plain, [], { computePayable: false }));
      ok(freeAddr.endsWith("https://example.test/mcp"), `connector address: a proof-of-work tool gives the free hosted /mcp while the credits connector is on (${freeAddr})`);
      ok(paidAddr.endsWith("https://example.test/mcp/credits"), `connector address: a paid tool gives the credits connector while it is on (${paidAddr})`);
      delete process.env.MCP_OAUTH;
      const paidOff = addrOf(toolPage("https://example.test", plain, [], { computePayable: false }));
      ok(paidOff.endsWith("https://example.test/mcp"), `connector address: a paid tool gives the hosted /mcp while the sign-in is off (${paidOff})`);
    } finally { restore(); }
  }
  // A lead cut to its budget ends at a clause boundary, with every parenthesis closed, never inside a phrase.
  {
    const leadOfPage = (description) => decode(stripTags((toolPage("https://example.test", { ...plain, description }, []).match(/<p class="(?:ml-ph-[\w-]+ )*tp-lead">([\s\S]*?)<\/p>/) || [])[1] || ""));
    const long = "OpenAI-compatible chat completions, base tier: point any OpenAI SDK at base_url https://agent402.tools/v1 and pay per call over x402 or MPP (the 402 lists every accepted rail), no API key, no signup, no card on file, no monthly plan, no minimum spend and no contract of any kind at all.";
    const lead = leadOfPage(long);
    ok(/\.\.\.$/.test(lead) && /(accepted rail\)|no API key|no signup|no card on file|no monthly plan)\.\.\.$/.test(lead), `a cut lead ends at a clause boundary (${lead.slice(-50)})`);
    ok((lead.match(/\(/g) || []).length === (lead.match(/\)/g) || []).length, "a cut lead closes every parenthesis it opens");
    const flat = leadOfPage(`${Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ")}.`);
    ok(/word\d+\.\.\.$/.test(flat), "a sentence with no clause boundary is still cut at a word");
  }
  ok(displayPrice("$3.3") === "$3.30" && displayPrice("$0.010") === "$0.01" && displayPrice("$0.001") === "$0.001" && displayPrice("$0.500") === "$0.50" && displayPrice("$2") === "$2.00", "displayPrice: one display form for catalog prices");
  {
    const one = categoryPage("https://example.test", { "GET /api/one": { name: "One", slug: "one", category: "chain", price: "$0.002", description: "d", tags: [] } }, "chain");
    ok(/1 tool in this category/.test(stripTags(one)) && !/1 tools/.test(one), "a one-tool category says 1 tool");
  }

  const r = powSnippetRequest("https://example.test", plain);
  ok(r.url === "https://example.test/api/plain?text=a+b&n=2", `GET PoW snippet carries the documented input (${r.url})`);
  ok(powSnippetRequest("https://example.test", hostile).url === "https://example.test/api/fake-html", "POST PoW snippet URL has no query string");
}

// The snippet's spend cap does what its comment says, in the SDK the snippet
// imports: a quote at the cap is paid, one atomic unit above it is refused.
{
  const { x402Client } = await import("@x402/core/client");
  const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
  const { privateKeyToAccount } = await import("viem/accounts");
  const client = new x402Client();
  client.setSpendControls?.({ maxAmountPerPayment: "$0.001" });
  registerExactEvmScheme(client, { signer: privateKeyToAccount("0x" + "11".repeat(32)) });
  const req = (amount) => ({ scheme: "exact", network: "eip155:8453", amount: String(amount), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "22".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } });
  const pay = async (a) => { try { return !!(await client.createPaymentPayload({ x402Version: 2, resource: { url: "https://example.test/a" }, accepts: [req(a)] })); } catch { return false; } };
  ok(await pay(1000) === true, "spend cap: a quote at the tool price is signed");
  ok(await pay(1001) === false, "spend cap: a quote above the tool price is refused");
}

// ---- 2 + 3. Booted: every catalog page. ----
try {
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  const srv = await bootServer({ stores: "tool-page-content", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off" } });
  proc = srv.child;
  const BASE = srv.url;
  ok(srv.port > 0, "server booted");

  for (const slug of ["html-entities", "html-links", "html-select", "html-to-markdown", "html-strip"]) {
    const html = await (await fetch(`${BASE}/tools/${slug}`)).text();
    ok(h1Count(html) === 1, `/tools/${slug}: exactly one <h1>`);
    ok(!/<a href=\\?"x\\?"/.test(html), `/tools/${slug}: no live link from an example string`);
  }

  // The served pages: a route-execute tier says credits and cards do not pay
  // it and names no credits key; an ordinary paid tool names one.
  {
    const noteIn = (html) => decode(stripTags((html.match(/In your AI app[\s\S]*?<p class="tp-sub">([\s\S]*?)<\/p>/) || [])[1] || ""));
    const tier = await (await fetch(`${BASE}/tools/route-execute`)).text();
    ok(/prepaid credits and cards do not pay it/.test(decode(stripTags(tier))), "/tools/route-execute: the fact line says credits and cards do not pay it");
    ok(/pays from a wallet\.$/.test(noteIn(tier)) && !/AGENT402_CREDITS_KEY/.test(noteIn(tier)), `/tools/route-execute: the MCP note names no credits key (${noteIn(tier).slice(-70)})`);
    const normal = await (await fetch(`${BASE}/tools/extract`)).text();
    ok(/AGENT402_CREDITS_KEY/.test(noteIn(normal)), "/tools/extract: the MCP note names the credits key");
  }
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const list = (Array.isArray(pricing) ? pricing : pricing.tools || pricing.endpoints || []).filter((t) => t.slug);
  ok(list.length >= 400, `catalog listed (${list.length})`);
  const seen = new Map();
  for (const t of list) {
    const html = await (await fetch(`${BASE}/tools/${t.slug}`)).text();
    const title = titleOf(html), desc = descOf(html);
    ok(h1Count(html) === 1, `/tools/${t.slug}: one <h1>`);
    ok(title.length > 0 && title.length <= 60, `/tools/${t.slug}: title <= 60 (${title.length}: ${title})`);
    {
      const shown = title.split(" API - ")[0];
      ok(shown === t.name || !DANGLING_END.test(shown), `/tools/${t.slug}: a cut title name ends on a whole word group (${shown})`);
    }
    ok(desc.length >= 120 && desc.length <= 155, `/tools/${t.slug}: description 120-155 (${desc.length})`);
    ok(!seen.has(desc), `/tools/${t.slug}: description not shared with /tools/${seen.get(desc)}`);
    seen.set(desc, t.slug);
  }

  for (const slug of ["http-headers", "password", "iban-validate", "uuid-validate", "edgar-company-lookup", "hash", "weather-forecast", "dns-lookup"]) {
    const html = await (await fetch(`${BASE}/tools/${slug}`)).text();
    const main = mainOf(html);
    const def = list.find((t) => t.slug === slug);
    for (const h of ["Parameters", "Example request", "Example response", "In your AI app", "Errors and behavior", "Related tools"]) {
      ok(main.includes(`>${h}</h2>`), `/tools/${slug}: has "${h}" section`);
    }
    ok(main.includes(def.price), `/tools/${slug}: summary names the price`);
    // The example answer the catalog publishes is on the page whether or not
    // the tool can be tried free: a wallet-only tool has no other way to show
    // what a paid call returns (its 402 body carries the same example in the
    // mirrored offer, extensions.bazaar.info.output.example).
    {
      const doc = await (await fetch(`${BASE}/openapi.json?tool=${slug}`)).json();
      const example = Object.values(Object.values(doc.paths || {})[0] || {})[0]?.responses?.[200]?.content?.["application/json"]?.example || {};
      const keys = Object.keys(example);
      const from = main.indexOf(">Example response</h2>");
      const next = main.indexOf("<h2", from);
      const block = from < 0 ? "" : main.slice(from, next < 0 ? undefined : next);
      ok(keys.length > 0 && keys.every((k) => block.includes(`&quot;${k}&quot;`)), `/tools/${slug} (${def.computePayable ? "free tier" : "wallet-only"}): the example response shows every top-level field of the published example (${keys.slice(0, 4).join(", ")})`);
    }
    ok(main.includes(`&quot;slug&quot;: &quot;${slug}&quot;`), `/tools/${slug}: MCP example carries the slug`);
    const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1].replace(/\\u003c/g, "<")));
    const crumbs = ld.find((b) => b["@type"] === "BreadcrumbList");
    ok(crumbs && crumbs.itemListElement.length === 4, `/tools/${slug}: BreadcrumbList with four levels`);
    ok(/\/tools\/category\//.test(crumbs.itemListElement[2].item), `/tools/${slug}: breadcrumb links the category page`);
    const offer = ld.find((b) => b.offers)?.offers;
    ok(offer && offer.priceCurrency === "USD" && `$${offer.price}` === def.price, `/tools/${slug}: Offer price matches the catalog`);
    ok(!ld.some((b) => b["@type"] === "FAQPage"), `/tools/${slug}: no FAQPage without visible Q&A`);
  }

  // ---- 4. Booted: the per-tool claims on real routes, and /openapi.json. ----
  {
    const factsOf = (html) => decode(stripTags((html.match(/<ul class="tp-facts">([\s\S]*?)<\/ul>/) || [])[1] || ""));
    const page = async (slug) => (await fetch(`${BASE}/tools/${slug}`)).text();
    // /api/memory carries both a GET and a POST route, so the method alias never runs there.
    for (const slug of ["memory-read", "memory-write"]) {
      const f = factsOf(await page(slug));
      ok(!/served as this GET/.test(f) && !/same 402 quote/.test(f), `/tools/${slug}: no method-alias sentence on a path with both methods`);
    }
    for (const slug of ["qr", "image-resize", "image-convert", "image-thumbnail", "screenshot"]) {
      const html = await page(slug);
      ok(/raw bytes, not JSON/.test(html) && !/a JSON object with/.test(html) && !/__note/.test(html), `/tools/${slug}: described as raw bytes`);
      ok(/replays the first 200 uncharged/.test(factsOf(html)) && !/does not replay/.test(factsOf(html)), `/tools/${slug}: a file is replayed under its key like any answer`);
    }
    for (const slug of ["feedback-summary", "seller-trust", "x402-market-pulse"]) {
      const f = factsOf(await page(slug));
      if (f) ok(!/pure computation/.test(f), `/tools/${slug}: no pure-computation claim on a tool that reads server state`);
    }
    for (const slug of ["sql-guard", "action-gate"]) {
      ok(!/reaches the network or stored state/.test(factsOf(await page(slug))), `/tools/${slug}: wallet-only reason is the policy, not network`);
    }

    const spec = await (await fetch(`${BASE}/openapi-full.json`)).json();
    const g = spec.info["x-guidance"];
    ok(!/Every \/api\/\* and \/v1\/\*/.test(g) && /x-price/.test(g), "x-guidance scopes pay-per-call to priced operations");
    ok(!/buy at \/credits/.test(g), "x-guidance does not send agents to buy credits");
    ok(!/Every endpoint is paid/.test(spec.info.description), "info.description makes no every-endpoint claim");
    const ops = [];
    for (const [p, item] of Object.entries(spec.paths)) for (const [m, op] of Object.entries(item)) ops.push({ p, m, op });
    const opOf = (slug) => ops.find((o) => o.op.operationId === slug || o.op.operationId === `${slug}Get`);
    for (const slug of ["memory-write", "memory-read", "research", "dossier"]) {
      const o = opOf(slug);
      if (!o) continue;
      ok(!/Solana|Stellar|Algorand/.test(o.op.description), `/openapi-full.json ${slug}: EVM-only route names no non-EVM rail`);
    }
    const hash = opOf("hash");
    ok(hash && /Solana/.test(hash.op.description), "/openapi-full.json hash: a route on every rail still names them");
    const img = opOf("image-resize");
    ok(img && img.op.responses[200].content["image/jpeg"] && !img.op.responses[200].content["application/json"], "/openapi-full.json image-resize: 200 is binary per content type");

    // An example whose output shows a found/success result must not be fed a
    // placeholder all-zero hash, which can only answer not-found.
    const ZERO = /0x0{64}\b/;
    for (const o of ops) {
      const ex = o.op.responses?.[200]?.content?.["application/json"]?.example;
      if (!ex || typeof ex !== "object") continue;
      if (!(ex.status === "success" || ex.found === true || ex.settled === true)) continue;
      const input = JSON.stringify(requestExampleOf(o.op)?.example ?? (o.op.parameters || []).map((p) => p.example));
      ok(!ZERO.test(input), `/openapi.json ${o.op.operationId}: success-shaped example is not fed an all-zero hash`);
    }
  }

  console.log(`\n${pass} passed`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.stack || e.message);
}
