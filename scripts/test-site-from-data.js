// site-from-data (src/tools/site-from-data-kit.js), offline, pure CPU:
//   1. the published example answers a zip that a reader opens: one page per
//      row at <folder>/index.html, index.html, sitemap.xml and robots.txt, each
//      entry's CRC-32 right, each page with its title, description and
//      canonical link;
//   2. a row can never add markup: every value is escaped in text and in
//      quoted attributes, a link attribute that would get a script address
//      gets "#", and a template that puts a value inside a script, a style,
//      an event handler, a style attribute, an unquoted value, a tag itself,
//      an address that loads code or submits (script src, base, link, frames,
//      form action, formaction, meta refresh), or any address but a link's
//      href and an image's src is refused (controls: the same values in text,
//      a link's href and an image's src are served);
//   3. page paths are slugged and checked: no entry leaves the site's folder,
//      two rows on one address and a value with no letters are refused;
//   4. each cap is refused with its 400 or 413, and CSV rows read like JSON rows;
//   5. adversarial templates stay linear (a run of "{", many raw elements);
//   6. the tool is on the free tier, declares its zip type and reaches no network.
//
//   node scripts/test-site-from-data.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import zlib from "node:zlib";
import { SITE_FROM_DATA_TOOLS, SITE_LIMITS, buildSiteZip, compileTemplate } from "../src/tools/site-from-data-kit.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const tool = SITE_FROM_DATA_TOOLS[0];

// A reader for the stored zips this tool writes: the central directory, then
// each local entry, its CRC-32 checked against its bytes.
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("no end of central directory");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("bad central header");
    const crc = buf.readUInt32LE(at + 16), size = buf.readUInt32LE(at + 24), nameLen = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32), local = buf.readUInt32LE(at + 42);
    const name = buf.slice(at + 46, at + 46 + nameLen).toString("utf8");
    if (buf.readUInt32LE(local) !== 0x04034b50 || buf.readUInt16LE(local + 8) !== 0) throw new Error(`bad local header for ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.slice(start, start + size);
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error(`CRC mismatch for ${name}`);
    files.set(name, data.toString("utf8"));
    at += 46 + nameLen + extra + comment;
  }
  return files;
}
const refused = (input) => { try { buildSiteZip(input); return null; } catch (e) { return e; } };
const base = { baseUrl: "https://example.com", template: "<p>{{title}}</p>", rows: [{ slug: "a", title: "A", name: "x" }] };

// 1. The example.
{
  const r = tool.handler(tool.discovery.input);
  ok(Buffer.isBuffer(r.__binary) && r.contentType === "application/zip" && tool.mimeType === "application/zip", "the example answers zip bytes under the declared type");
  const files = readZip(r.__binary);
  ok(JSON.stringify([...files.keys()].sort()) === JSON.stringify(["index.html", "resorts/example-bay/index.html", "resorts/sample-cove/index.html", "robots.txt", "sitemap.xml"]), `one page per row at a clean folder path, plus index, sitemap and robots (${[...files.keys()].join(", ")})`);
  const page = files.get("resorts/example-bay/index.html");
  ok(page.includes("<title>Example Bay Resort</title>") && page.includes('<meta name="description" content="Oceanfront rooms, two pools and a lazy river.">') && page.includes('<link rel="canonical" href="https://example.com/resorts/example-bay/">') && page.includes("<h1>Example Bay</h1>") && page.includes("From $189 a night."), "each page has its title, description, canonical link and filled template");
  ok(files.get("sitemap.xml").includes("<loc>https://example.com/resorts/sample-cove/</loc>") && files.get("sitemap.xml").includes("<loc>https://example.com/</loc>"), "the sitemap lists the index and every page at the base URL");
  ok(files.get("robots.txt") === "User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml\n", "robots.txt allows crawling and names the sitemap");
  ok(files.get("index.html").includes('<a href="resorts/example-bay/">Example Bay Resort</a>') && files.get("index.html").includes("<title>Resorts</title>"), "the index links every page by its title, with relative links");
  ok(r.headers["X-Site-Pages"] === "2" && /filename="site\.zip"/.test(r.headers["Content-Disposition"]), "the answer names its file and page count in headers");
  ok(Buffer.compare(r.__binary, tool.handler(tool.discovery.input).__binary) === 0, "the same input gives the same bytes");
}

// 2. Rows cannot add markup.
{
  const evil = '<script>alert(1)</script>"><img src=x onerror=alert(2)>\'';
  const files = readZip(buildSiteZip({ ...base, template: '<p>{{name}}</p><a title="{{name}}" href="/r/{{slug}}/">x</a><!-- {{name}} -->', rows: [{ slug: "a", title: evil, description: evil, name: evil }] }).__binary);
  const page = files.get("a/index.html");
  ok(!page.includes("<script>alert") && !page.includes("<img src=x") && !/"><img/.test(page) && page.includes("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x onerror=alert(2)&gt;&#39;"), "a value is escaped in text, attributes, comments, the title and the description");
  ok(!files.get("index.html").includes("<script>alert"), "the index escapes the titles it lists");
  for (const v of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "\u0001javascript:x", "data:text/html,<script>", "vbscript:x"]) {
    const p = readZip(buildSiteZip({ ...base, template: '<a href="{{link}}">go</a><img src="{{link}}">', rows: [{ slug: "a", title: "A", link: v }] }).__binary).get("a/index.html");
    ok(p.includes('<a href="#">go</a><img src="#">'), `a link attribute that would get ${JSON.stringify(v)} gets "#"`);
  }
  const split = readZip(buildSiteZip({ ...base, template: '<a href="java{{rest}}">go</a>', rows: [{ slug: "a", title: "A", rest: "script:alert(1)" }] }).__binary).get("a/index.html");
  ok(split.includes('<a href="#">go</a>'), "an address assembled from the template's text and a value is judged whole");
  const encoded = readZip(buildSiteZip({ ...base, template: '<a href="javascript&#58;{{rest}}">go</a>', rows: [{ slug: "a", title: "A", rest: "alert(1)" }] }).__binary).get("a/index.html");
  ok(encoded.includes('<a href="#">go</a>'), "a character reference in the template's text is decoded before the address is judged");
  for (const v of ["https://example.com/x?a=1&b=2", "/resorts/a/", "mailto:a@example.com", "tel:+15550100", "#top", "page.html"]) {
    const p = readZip(buildSiteZip({ ...base, template: '<a href="{{link}}">go</a>', rows: [{ slug: "a", title: "A", link: v }] }).__binary).get("a/index.html");
    ok(p.includes(`<a href="${v.replace(/&/g, "&amp;")}">go</a>`), `CONTROL: the address ${v} is kept, escaped`);
  }
  const contexts = [
    ["<script>var x = '{{name}}';</script>", /inside a <script> element/],
    ["<style>p{content:'{{name}}'}</style>", /inside a <style> element/],
    ['<a onclick="go(\'{{name}}\')">x</a>', /event handler attribute onclick/],
    ['<p style="color:{{name}}">x</p>', /style attribute/],
    ["<a href={{name}}>x</a>", /unquoted attribute value/],
    ["<p {{name}}>x</p>", /inside a tag/],
    ["<{{name}}>x</p>", /right after "<"/],
    ["</{{name}}>", /right after "<"|inside a tag/],
    ['<iframe srcdoc="{{name}}"></iframe>', /srcdoc attribute/],
    ["<svg><text>{{name}}</text></svg>", /inside a <svg> element/],
  ];
  for (const [template, re] of contexts) {
    const e = refused({ ...base, template });
    ok(e?.statusCode === 400 && re.test(e.message), `refused: ${template} (${e?.message?.slice(0, 80)})`);
  }
  // An address that loads code, or changes what relative addresses mean, never
  // takes a value: only a link's href and an image's src are value addresses.
  const loaders = [
    ['<script src="{{name}}"></script>', /<script> element's attributes/],
    ['<script type="{{name}}" src="/app.js"></script>', /<script> element's attributes/],
    ['<base href="{{name}}">', /<base> element's attributes/],
    ['<link rel="stylesheet" href="{{name}}">', /<link> element's attributes/],
    ['<link rel="preload" as="script" href="https://example.org/{{name}}">', /<link> element's attributes/],
    ['<link href="{{name}}" rel="icon">', /<link> element's attributes/],
    ['<iframe src="{{name}}"></iframe>', /<iframe> element's attributes/],
    ['<embed src="{{name}}">', /<embed> element's attributes/],
    ['<embed type="text/html" data="{{name}}">', /<embed> element's attributes/],
    ['<meta http-equiv="refresh" content="0;url={{name}}">', /<meta http-equiv> element/],
    ['<meta content="0;url={{name}}" http-equiv="refresh">', /<meta http-equiv> element/],
    ['<meta http-equiv="{{name}}" content="0;url=https://example.org/">', /<meta http-equiv> element/],
    ['<form action="{{name}}"><button>Go</button></form>', /in the action attribute of <form>/],
    ['<form><button formaction="{{name}}">Go</button></form>', /in the formaction attribute of <button>/],
    ['<form><input type="image" src="{{name}}"></form>', /in the src attribute of <input>/],
    ['<video src="{{name}}"></video>', /in the src attribute of <video>/],
    ['<a href="/x" ping="{{name}}">x</a>', /in the ping attribute of <a>/],
    ['<img srcset="{{name}} 2x" src="/a.png">', /in the srcset attribute of <img>/],
  ];
  for (const [template, re] of loaders) {
    const e = refused({ ...base, template });
    ok(e?.statusCode === 400 && re.test(e.message), `refused: ${template} (${e?.message?.slice(0, 90)})`);
  }
  for (const template of ['<a href="{{name}}">x</a>', '<area href="{{name}}" alt="x">', '<img src="{{name}}" alt="{{name}}">', '<meta name="description" content="{{name}}">', '<a href="/x" title="{{name}}">x</a>', '<script src="/app.js"></script><link rel="stylesheet" href="/site.css"><p>{{name}}</p>']) {
    ok(refused({ ...base, template }) === null, `CONTROL: served: ${template}`);
  }
  ok(refused({ ...base, template: "<p>{{name}}</p><script>var a = 1;</script><p title='{{name}}'>{{name}}</p>< {{name}}" }) === null, "CONTROL: a template with its own script and values in text, quoted attributes and after a spaced \"<\" is served");
}

// 2b. The template is read where the HTML tokenizer reads it: comment ends,
// raw-text ends, character references, RCDATA, foreign content and select. Each
// placement is refused (400) or served with the value escaped and the address
// replaced; a page that carries the row's script address or code live fails.
{
  const js = "javascript:alert(document.domain)";
  const body = (template, row) => {
    const p = readZip(buildSiteZip({ ...base, template, rows: [{ slug: "a", title: "A", ...row }] }).__binary).get("a/index.html");
    return p.slice(p.indexOf("<body>"), p.indexOf("</body>"));
  };
  const held = (template, row, live) => {
    let page;
    try { page = body(template, row); } catch (e) { return e.statusCode === 400 ? "refused" : `threw ${e.message}`; }
    return live.test(page) ? `LIVE: ${page.replace(/\n/g, " ")}` : "escaped";
  };
  const liveHref = /href="javascript:/i;
  const liveCode = /alert\(1\)/;
  const cases = [
    // A comment ends at the first "<!-->", "<!--->", "--!>" or "-->".
    ['<!--> <a href="{{u}}">Visit</a> <!-- end -->', { u: js }, liveHref],
    ['<!---> <a href="{{u}}">Visit</a> <!-- end -->', { u: js }, liveHref],
    ['<!-- note --!> <a href="{{u}}">Visit</a> <!-- end -->', { u: js }, liveHref],
    ['<!--><script>var a="{{a}}", b="{{b}}";</script><!-- -->', { a: "\\", b: ";alert(1)//" }, liveCode],
    ["<!--><script>{{x}}</script>-->", { x: "alert(1)" }, liveCode],
    ["<!-- a --!><script>{{x}}</script> -->", { x: "alert(1)" }, liveCode],
    // A value cannot close the comment it is in.
    ['<!-- {{c}}> <a href="{{u}}">x</a> -->', { c: "--!", u: js }, /<!-- --!?>/],
    ['<!-- {{c}}> <a href="{{u}}">x</a> -->', { c: "--", u: js }, /<!-- --!?>/],
    // A raw-text element ends only at "</tag" then whitespace, "/" or ">".
    ['<script>/* </scripts> */ var a="{{a}}", b="{{b}}";</script>', { a: "\\", b: ";alert(1)//" }, liveCode],
    ["<style>/* </styles> */</style x>{{x}}", { x: "y" }, /never/],
    // "<!--" then "<script" inside a script: its first "</script>" does not end it.
    ["<script><!--<script></script>\n{{x}}\n</script>-->", { x: "alert(1)" }, liveCode],
    // Numeric character references: any number of digits, leading zeros, hex.
    ['<a href="javascript&#00000000058;{{x}}">a</a>', { x: "alert(1)" }, /href="javascript/],
    ['<a href="javascript&#x000000003a;{{x}}">a</a>', { x: "alert(1)" }, /href="javascript/],
    ['<a href="&#0000106;avascript:{{x}}">a</a>', { x: "alert(1)" }, /href="&#0000106;avascript/],
    // A reference the template's "&" and a value's text form together.
    ['<a href="javascript&{{x}}">a</a>', { x: "#58;alert(1)" }, /href="javascript&#58;/],
    // RCDATA: a comment inside a title is title text.
    ['<title><!--</title><a href="{{u}}">x</a>--></title>', { u: js }, liveHref],
    // Foreign content: CDATA, breakouts, integration points, svg script.
    ['<svg><![CDATA[</svg> <!-- ]]> <a href="{{u}}">x</a> -->', { u: js }, liveHref],
    ["<svg><p><script></svg>{{x}}</script>", { x: "alert(1)" }, liveCode],
    ["<svg><foreignObject><script></svg>{{x}}</script>", { x: "alert(1)" }, liveCode],
    ["<svg><svg></svg><script><!--</script>-->{{x}}</script>", { x: "alert(1)" }, liveCode],
    ["<svg><![CDATA[ > </svg> ]]><script><!--</script>-->{{x}}</script>", { x: "alert(1)" }, liveCode],
    ["<svg><script><!--</script></svg>-->{{x}}</script>", { x: "alert(1)" }, liveCode],
    ["<svg><style></svg>{{x}}</style>", { x: "y" }, /never/],
    // A select ignores some start tags: an xmp there does not hide a script.
    ["<select><xmp><script></xmp>{{x}}</script></select>", { x: "alert(1)" }, liveCode],
    ["<select><xmp><script></xmp></select>{{x}}</script>", { x: "alert(1)" }, liveCode],
    // A declaration ends at its first ">", even inside what reads as a quote.
    ['<!x <a title="> {{y}} <script>">{{z}}', { y: "q", z: "alert(1)" }, liveCode],
    // A template or object element's text is not reopened by a raw element.
    ["<object><script></object>{{x}}</script>", { x: "alert(1)" }, liveCode],
  ];
  for (const [template, row, live] of cases) {
    const verdict = held(template, row, live);
    ok(verdict === "refused" || verdict === "escaped", `${template} -> ${verdict}`);
  }
  // Text placements whose element a browser reads the same way stay served.
  for (const [template, want] of [
    ["<title>{{name}}</title><p>{{name}}</p>", "<title>x</title><p>x</p>"],
    ["<textarea>{{name}}</textarea>", "<textarea>x</textarea>"],
    ["<script>var a = 1;</script >{{name}}", "</script >x"],
    ["<!-- {{name}} -->", "<!-- x -->"],
    ['<svg><title>Logo</title><path d="M0 0"/></svg><p>{{name}}</p>', "</svg><p>x</p>"],
    ['<svg/><a href="{{u}}">x</a>', '<svg/><a href="https://example.org/">x</a>'],
    ['<a href="{{u}}">x</a>', '<a href="https://example.org/">x</a>'],
  ]) {
    let page;
    try { page = body(template, { name: "x", u: "https://example.org/" }); } catch (e) { page = `refused ${e.message}`; }
    ok(page.includes(want), `CONTROL: ${template} is served (${page.slice(0, 90).replace(/\n/g, " ")})`);
  }
  ok(/&#45;&#45;&#33;/.test(body("<!-- {{name}} -->", { name: "--!" })), "a value's dashes and \"!\" are escaped inside a comment");
}

// 3. Paths.
{
  const files = readZip(buildSiteZip({ ...base, urlPattern: "/x/{{slug}}/", rows: [{ slug: "../../etc/passwd", title: "A" }, { slug: "Crème Brûlée & Co", title: "B" }, { slug: "..\\..\\win", title: "C" }] }).__binary);
  const names = [...files.keys()];
  ok(names.every((n) => !n.includes("..") && !n.startsWith("/") && !n.includes("\\") && /^[a-z0-9/_.-]+$/.test(n)), `no entry leaves the site's folder (${names.join(", ")})`);
  ok(files.has("x/etc-passwd/index.html") && files.has("x/creme-brulee-co/index.html") && files.has("x/win/index.html"), "values are slugged into folder names");
  ok(/both give the page address/.test(refused({ ...base, rows: [{ slug: "A b", title: "1" }, { slug: "a-b", title: "2" }] })?.message || ""), "two rows on one address are refused");
  ok(/gives no usable address/.test(refused({ ...base, rows: [{ slug: "!!!", title: "1" }] })?.message || ""), "a value with no letters or digits is refused");
  for (const p of ["/{{slug}}", "{{slug}}/", "/../{{slug}}/", "/a.b/{{slug}}/", "/x/", "//{{slug}}/", "/a/b/c/d/e/f/{{slug}}/"]) ok(refused({ ...base, urlPattern: p })?.statusCode === 400, `urlPattern ${p} is refused`);
  ok(refused({ ...base, urlPattern: "/a_b/{{slug}}/" }) === null, "CONTROL: a pattern of a-z, 0-9, - and _ around a field is served");
}

// 4. Caps, required fields and CSV.
{
  const L = SITE_LIMITS;
  const many = (n) => Array.from({ length: n }, (_, i) => ({ slug: `p${i}`, title: `P${i}` }));
  ok(refused({ ...base, rows: many(L.rows + 1) })?.statusCode === 413 && refused({ ...base, rows: many(L.rows) }) === null, `rows: ${L.rows} served, one more refused 413`);
  ok(refused({ ...base, rows: [{ slug: "a", title: "A", name: "x".repeat(L.valueChars + 1) }] })?.statusCode === 400, "a value over its cap is refused");
  ok(refused({ ...base, template: "x".repeat(L.templateChars + 1) })?.statusCode === 400, "a template over its cap is refused");
  ok(refused({ ...base, template: "{{name}}".repeat(L.placeholders + 1) })?.statusCode === 400, "more placeholders than the cap are refused");
  const big = refused({ ...base, template: "{{name}}".repeat(L.placeholders), rows: Array.from({ length: L.rows }, (_, i) => ({ slug: `p${i}`, title: "T", name: "y".repeat(L.valueChars) })) });
  ok(big?.statusCode === 413 && /over 8 MB/.test(big.message), `a site over the zip cap is refused 413 (${big?.message})`);
  ok(/"rows" is required/.test(refused({ baseUrl: "https://example.com", template: "x" })?.message || ""), "no rows: refused, naming the field");
  ok(/"template" is required/.test(refused({ ...base, template: "" })?.message || ""), "no template: refused");
  ok(/"baseUrl" is required/.test(refused({ ...base, baseUrl: undefined })?.message || ""), "no baseUrl: refused");
  for (const u of ["ftp://example.com", "https://u:p@example.com", "https://example.com/?a=1", "example.com"]) ok(refused({ ...base, baseUrl: u })?.statusCode === 400, `baseUrl ${u} is refused`);
  ok(/No row has the field "nmae"/.test(refused({ ...base, template: "{{nmae}}" })?.message || ""), "a placeholder no row has is named in the refusal");
  ok(/title field "heading"/.test(refused({ ...base, titleField: "heading" })?.message || ""), "a title field no row has is refused");
  ok(/is empty, and every page needs a title/.test(refused({ ...base, rows: [{ slug: "a", title: " " }] })?.message || ""), "an empty title is refused");
  ok(/must be a string, number or boolean/.test(refused({ ...base, rows: [{ slug: "a", title: "A", name: { x: 1 } }] })?.message || ""), "a nested value is refused");
  ok(refused({ ...base, rows: [{ slug: "a", title: "A", name: { toString: 1 } }] })?.statusCode === 400, "an object whose toString is not a function is the caller's 400");
  ok(refused({ ...base, rows: [[1, 2]] })?.statusCode === 400 && refused({ ...base, rows: "not,a\n" })?.statusCode === 400, "a row that is not an object, and CSV with no data row, are refused");
  ok(/"<\/style"/.test(refused({ ...base, css: "p{}</style><script>" })?.message || ""), "css that closes its style element is refused");
  const csv = 'slug,title,name\nexample-bay,"Example Bay, Resort","He said ""hi"""\n';
  const fromCsv = readZip(buildSiteZip({ ...base, template: "<p>{{name}}</p>", rows: undefined, csv }).__binary);
  const fromStr = readZip(buildSiteZip({ ...base, template: "<p>{{name}}</p>", rows: csv }).__binary);
  ok(fromCsv.get("example-bay/index.html").includes("<title>Example Bay, Resort</title>") && fromCsv.get("example-bay/index.html").includes("<p>He said &quot;hi&quot;</p>") && fromStr.get("example-bay/index.html") === fromCsv.get("example-bay/index.html"), "CSV rows (in csv or as a rows string) read like JSON rows, quoted cells included");
  ok(/not both/.test(refused({ ...base, csv }).message), "rows and csv together are refused");
}

// 5. Linear on adversarial templates.
{
  const time = (fn) => { const t0 = oursMs(); try { fn(); } catch { /* refusals are fine */ } return oursMs() - t0; };
  const n = SITE_LIMITS.templateChars;
  const cases = { braces: "{".repeat(n), openPh: "{{a".repeat(n / 3), tags: "<a".repeat(n / 2), raw: "<script></script>".repeat(n / 17), comments: "<!--".repeat(n / 4), quotes: '<a b="'.repeat(n / 6), attrs: "<a b=c ".repeat(n / 7) };
  // Ten times the cap, straight to the compiler: a search that is not windowed goes quadratic here.
  cases.bracesLong = "{".repeat(10 * n) + "}}";
  cases.rawLong = "<script></script>".repeat((10 * n) / 17);
  for (const [k, t] of Object.entries(cases)) {
    const ms = time(() => compileTemplate(t));
    ok(ms < 250, `compiling a ${t.length}-character "${k}" template takes ${Math.round(ms)} ms`);
  }
}

// 6. Listing facts.
ok(FREE_TIER_SLUGS.has("site-from-data") && !WALLET_ONLY_SLUGS.has("site-from-data"), "site-from-data is on the free tier (pure CPU)");
ok(!/model/i.test(tool.description.replace(/no model/i, "")) && /Deterministic, no network/.test(tool.description), "the description marks nothing as model-backed and says it reaches no network");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
