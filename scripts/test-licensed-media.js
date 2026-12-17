// licensed-media-search (src/tools/licensed-media-kit.js), offline: Wikimedia
// Commons is stubbed at fetch and names resolve in-process.
//   1. each row carries the license, author and credit line its file page
//      records, with plain links; the type, width and license filters apply;
//   2. a file whose categories or title name nudity or a sexual act is left
//      out and counted, and a word with another meaning is not;
//   3. the caller's text never becomes a search keyword or a wildcard;
//   4. a short page says so in fields and nextOffset continues it with no file
//      skipped or repeated;
//   5. a search after a slow one waits; one after a quick one does not;
//   6. a 429, an outage and a refused search are 5xx, never a charged 200;
//   7. a busy search is read once more after a pause: busy then rows is a 200,
//      busy twice is a 503 with Retry-After and sourceOutage, a parameter
//      error is unchanged, and no second read starts past the run's ceiling.
//
//   node scripts/test-licensed-media.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import { stubGuardResolver, offlineGuardAnswer } from "./lib/guard-resolver-stub.js";
import { LICENSED_MEDIA_TOOLS, SEARCH_REST, BUSY_RETRY, isBusyCode, licenseClassOf, MEDIA_MAX_FILES } from "../src/tools/licensed-media-kit.js";
import { toolErrorFields } from "../src/tool-error-fields.js";
import { toolErrorRetryAfter } from "../src/rate-limit.js";
import { withRunCeiling } from "../src/run-ceiling.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const tool = LICENSED_MEDIA_TOOLS[0];

const file = (index, title, over = {}, meta = {}) => ({
  index, title: `File:${title}`,
  imageinfo: [{
    mime: "image/jpeg", width: 4000, height: 3000, size: 1234,
    url: `https://upload.wikimedia.org/wikipedia/commons/a/aa/${title.replace(/ /g, "_")}?utm_source=x`,
    thumburl: `https://thumb.wikimedia.org/wikipedia/commons/thumb/a/aa/${title.replace(/ /g, "_")}/960px.jpg?utm_source=x`,
    descriptionurl: `https://commons.wikimedia.org/wiki/File:${title.replace(/ /g, "_")}`,
    extmetadata: Object.fromEntries(Object.entries({ Artist: "<a href=\"//x\">Ann &amp; Bo</a>", License: "cc-by-4.0", LicenseShortName: "CC BY 4.0", LicenseUrl: "https://creativecommons.org/licenses/by/4.0", AttributionRequired: "true", Categories: "Lighthouses", ...meta }).map(([k, value]) => [k, { value }])),
    ...over,
  }],
});
const LIBRARY = [
  file(1, "Share alike.jpg", {}, { License: "cc-by-sa-4.0", LicenseShortName: "CC BY-SA 4.0" }),
  file(2, "Credit only.jpg"),
  file(3, "Figure.jpg", {}, { Categories: "Beaches|Nude women standing outdoors" }),
  file(4, "Naked mole-rat.jpg", {}, { Categories: "Heterocephalus glaber|Sexual dimorphism", License: "pd", LicenseShortName: "Public domain", AttributionRequired: "false", LicenseUrl: "", Artist: "" }),
  file(5, "No license line.jpg", {}, { LicenseShortName: "" }),
  file(6, "Asks for a credit.jpg", {}, { Attribution: "<i>Harbor</i> by Cy Dee", Restrictions: "personality|trademarked" }),
  file(7, "Erotic print.jpg"),
  file(8, "Free.jpg", {}, { License: "cc0", LicenseShortName: "CC0" }),
];
let mode = null;
let asked = null;
let busyLeft = 0;
let busyCode = "cirrussearch-too-busy-error";
const sentAt = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const u = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  asked = { host: u.host, ...Object.fromEntries(u.searchParams) };
  if (mode === "slow") await new Promise((r) => setTimeout(r, 60));
  sentAt.push(Date.now());
  if (typeof mode === "number") return new Response("busy", { status: mode });
  if (mode === "refused") return json({ error: { code: "search-error", info: "no" } });
  if (mode === "badvalue") return json({ error: { code: "badvalue", info: "Unrecognized value" } });
  // Busy for the first `busyLeft` reads, then the library.
  if (busyLeft > 0) { busyLeft--; return json({ error: { code: busyCode, info: "Search is currently too busy. Please try again later." } }); }
  const from = Number(asked.gsroffset), to = from + Number(asked.gsrlimit);
  // Pages come back in no set order; the index holds the rank.
  const pages = LIBRARY.slice(from, to).reverse();
  return json({ ...(pages.length ? { query: { pages } } : {}), ...(to < LIBRARY.length ? { continue: { gsroffset: to } } : {}) });
};
const undoDns = stubGuardResolver(offlineGuardAnswer);
const run = (input) => tool.handler({ q: "lighthouse", ...input });
const status = (input) => run(input).then(() => 200, (e) => e.statusCode || 500);

try {
  ok(WALLET_ONLY_SLUGS.has(tool.slug) && tool.upstreamHosts.join() === "commons.wikimedia.org", "wallet-only, with its one host declared");
  ok(/Wikimedia Commons/.test(tool.description), "the description names the service behind it");

  const all = await run({});
  const names = all.files.map((f) => f.title);
  ok(names.join("|") === "Share alike|Credit only|Naked mole-rat|Asks for a credit|Free", `rank order kept; explicit and unlicensed files left out (${names.join("|")})`);
  ok(all.explicitLeftOut === 2 && all.complete === true && !("nextOffset" in all), "left-out files are counted and a whole result says complete");
  const [sa, by, pd, own] = all.files;
  ok(sa.licenseFamily === "share-alike" && by.licenseFamily === "attribution" && pd.licenseFamily === "public-domain", "license families read from the file page's code");
  ok(by.creditLine === "\"Credit only\" by Ann & Bo, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons" && by.creditRequired === true, `the credit line is text, ready to paste (${by.creditLine})`);
  ok(own.creditLine === "Harbor by Cy Dee, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons" && own.restrictions.join() === "personality,trademarked", "a credit the page asks for is used, and its restrictions ride along");
  ok(pd.author === null && pd.licenseUrl === null && pd.creditRequired === false, "what a page does not record is null");
  ok(![by.url, by.previewUrl, by.pageUrl].some((u) => u.includes("?")), "links carry no tracking parameters");
  ok(all.source.name === "Wikimedia Commons" && all.note.includes("file page"), "the answer names its source and what the license line is");

  // The uploader wrote these fields: escaped markup comes back as text.
  const kept = LIBRARY.splice(0, LIBRARY.length, file(1, "Pier &lt;img src=x onerror=alert(1)&gt; one.jpg", {}, { Artist: "&lt;script&gt;alert(1)&lt;/script&gt;Dee &lt;img src=x onerror=alert(2)", Attribution: "&lt;a href=\"javascript:alert(3)\"&gt;Dee&lt;/a&gt; &amp;lt;b&amp;gt;" }));
  const hostile = await run({});
  const relayed = JSON.stringify(hostile.files.map((f) => [f.title, f.author, f.license, f.creditLine]));
  ok(hostile.files.length === 1 && /Dee/.test(relayed) && !/[<>]/.test(relayed), `markup an uploader escaped is not markup in the answer (${relayed})`);
  ok(hostile.untrustedContent === true, "the answer is marked as third-party text");
  LIBRARY.splice(0, LIBRARY.length, ...kept);

  ok((await run({ license: "no-share-alike" })).files.map((f) => f.title).join("|") === "Credit only|Naked mole-rat|Asks for a credit|Free", "no-share-alike keeps credit-only and public domain files");
  ok((await run({ license: "public-domain" })).files.map((f) => f.title).join("|") === "Naked mole-rat|Free", "public-domain keeps only those");
  await run({ type: "video", minWidth: 1920 });
  ok(asked.gsrsearch === "lighthouse filetype:video filew:>=1920", `type and width go to the search (${asked.gsrsearch})`);
  await run({ q: "insource:/(a+)+$/ cat* \\x" });
  ok(asked.gsrsearch === "insource /(a+)+$/ cat x filemime:image/jpeg", `the caller's text is plain words (${asked.gsrsearch})`);

  for (const license of ["any", "no-share-alike"]) {
    const seen = [];
    let offset = 0, pages = 0;
    for (;;) {
      const r = await run({ license, limit: 1, offset });
      pushAll(seen, r.files.map((f) => f.title));
      pages++;
      if (r.nextOffset === undefined) break;
      ok(r.truncated === true && r.matched > r.returned && r.nextOffset > offset, `${license}: a short page says more is there (${r.nextOffset})`);
      offset = r.nextOffset;
      if (pages > 20) break;
    }
    const whole = (await run({ license })).files.map((f) => f.title);
    ok(seen.join("|") === whole.join("|"), `${license}: walking by nextOffset gives each file once (${pages} pages)`);
  }
  const over = await run({ limit: 500 });
  ok(asked.gsrlimit === String(MEDIA_MAX_FILES) && over.requestedExceededMax === true && over.requestedMax === 500, "a limit over the cap is cut and said");

  for (const bad of [{ q: "" }, { q: ":::" }, { q: "a".repeat(201) }, { type: "audio" }, { type: "constructor" }, { license: "free" }, { limit: 0 }, { offset: -1 }, { minWidth: "wide" }]) ok(await status(bad) === 400, `400 for ${JSON.stringify(bad).slice(0, 40)}`);
  for (const [m, want] of [[429, 503], [500, 502], [503, 502], ["refused", 502]]) { mode = m; ok(await status({}) === want, `upstream ${m} answers ${want}`); }
  mode = null;

  // A busy source: one more read after a pause, then a 503 that says so.
  const realBusy = { ...BUSY_RETRY };
  Object.assign(BUSY_RETRY, { pauseMs: 30, readRoomMs: 10 });
  const caught = (input) => run(input).then(() => null, (e) => e);
  let reads = sentAt.length;
  busyLeft = 1;
  const recovered = await run({});
  ok(recovered.files.length === 5 && sentAt.length - reads === 2 && busyLeft === 0, `busy, then rows: one more read after the pause answers 200 (${sentAt.length - reads} reads)`);
  ok(sentAt.at(-1) - sentAt.at(-2) >= 25, `the second read waits the pause (${sentAt.at(-1) - sentAt.at(-2)} ms)`);
  for (const code of ["cirrussearch-too-busy-error", "cirrussearch-regex-too-busy-error", "maxlag", "ratelimited"]) {
    reads = sentAt.length; busyLeft = 2; busyCode = code;
    const e = await caught({});
    const fields = e ? toolErrorFields(e) : {};
    const headers = {};
    if (e) toolErrorRetryAfter({ set: (k, v) => { headers[k] = v; } }, e, e.statusCode);
    ok(e?.statusCode === 503 && fields.sourceOutage === true && fields.hint === "source-busy" && fields.retryAfterSeconds === BUSY_RETRY.retryAfterSeconds && headers["Retry-After"] === String(BUSY_RETRY.retryAfterSeconds) && /search is busy/.test(e.message) && sentAt.length - reads === 2,
      `${code} twice: 503, Retry-After, sourceOutage and a busy message after two reads (${e?.statusCode} ${e?.message} ${JSON.stringify(fields)})`);
  }
  busyLeft = 0; busyCode = "cirrussearch-too-busy-error";
  ok(isBusyCode("cirrussearch-too-busy-error") && !isBusyCode("cirrussearch-backend-error") && !isBusyCode("badvalue") && !isBusyCode("readonly") && !isBusyCode({ code: "maxlag" }), "busy codes are the busy family only");
  // Control: a parameter error is read once and answered as before (502, no mark).
  mode = "badvalue"; reads = sentAt.length;
  let e = await caught({});
  ok(e?.statusCode === 502 && !("sourceOutage" in toolErrorFields(e)) && !("hint" in toolErrorFields(e)) && sentAt.length - reads === 1 && /could not run this search/.test(e.message), `control: a parameter error is one read and the same 502 (${e?.statusCode} ${e?.message})`);
  // Control: another refused search is one read and the same marked 502.
  mode = "refused"; reads = sentAt.length;
  e = await caught({});
  ok(e?.statusCode === 502 && toolErrorFields(e).sourceOutage === true && !("hint" in toolErrorFields(e)) && sentAt.length - reads === 1, "control: a refused search that is not busy is one read and the same marked 502");
  mode = null;
  // No room left under the run's ceiling: no second read starts.
  reads = sentAt.length; busyLeft = 1;
  e = await withRunCeiling(35, () => caught({}));
  ok(e?.statusCode === 503 && toolErrorFields(e).sourceOutage === true && sentAt.length - reads === 1, `under a ceiling with no room for the pause and a read, busy answers 503 at once (${sentAt.length - reads} read)`);
  busyLeft = 0;
  Object.assign(BUSY_RETRY, realBusy);

  const real = { ...SEARCH_REST };
  Object.assign(SEARCH_REST, { slowMs: 40, restMs: 400 });
  const gap = () => sentAt.at(-1) - sentAt.at(-2);
  mode = null; await run({}); await run({});
  ok(gap() < 300, `a search after a quick one goes at once (${gap()} ms)`);
  mode = "slow"; await run({}); mode = null;
  await Promise.all([run({}), run({})]);
  ok(sentAt.at(-2) - sentAt.at(-3) >= 380, `a search after a slow one waits first (${sentAt.at(-2) - sentAt.at(-3)} ms)`);
  Object.assign(SEARCH_REST, real);

  ok(["cc-by-nc-4.0", "cc-by-nc-sa-3.0", "gfdl", "", undefined].every((c) => licenseClassOf(c) === "other") && licenseClassOf("cc-by-sa-3.0-ee") === "share-alike" && licenseClassOf("cc-by-2.5") === "attribution", "a license outside the named families is never read as one of them");
} finally {
  globalThis.fetch = realFetch;
  undoDns?.();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
