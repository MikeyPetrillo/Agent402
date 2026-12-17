// The filer-written EDGAR documents (13F information tables, Form 4 and 144
// ownership forms, primary documents) are read under a byte cap and parsed in
// time linear in the document, the large ones off the serving thread under a
// deadline. Offline: every SEC read is a stub.
//
//   1. CONTROL: a normal 13F table gives exactly the rows the previous regular
//      expressions gave (fixture and fuzz), end to end through
//      get13fHoldings and the edgar-13f-holdings route; the linear readers
//      agree with the expressions they replace on random documents.
//   2. A crafted table (unclosed <infoTable> starts, a block of unclosed
//      fields) parses in milliseconds, and get13fHoldings on it and on a
//      large well-formed table keeps the event loop turning.
//   3. A table over EDGAR_13F_MAX_BYTES is refused 422: from index.json's
//      declared size before any read, from Content-Length before the body,
//      and by count while streaming. More rows than any real table: 422.
//   4. A parse past its deadline is refused 422 and its worker replaced.
//   5. Form 4, Form 144, the ticker pack's streaming holder scan and the
//      filing watch's document text stay bounded on crafted documents.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { gapMeter, leastOurs } from "./lib/ours-clock.js";

process.env.EDGAR_13F_MAX_BYTES = "3000000";

const kit = await import("../src/tools/edgar-kit.js");
const { parseForm4 } = await import("../src/tools/insider-flow-kit.js");
const { parseForm144, fetchDocText } = await import("../src/tools/filing-watch-kit.js");
const { scanInfoTableForIssuer } = await import("../src/tools/ticker-pack-kit.js");
const X = await import("../src/tools/edgar-xml.js").catch(() => null);
const OFF = await import("../src/tools/edgar-offthread.js").catch(() => null);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// A turn that held the thread is read by the meter's next tick: let that tick
// run (it is due before this timer) before the reading is taken.
const stopAfterTick = async (meter) => { await new Promise((r) => setTimeout(r, 20)); return meter.stop(); };

// ---- the previous readers, verbatim, as the reference ----
function refPick(re, str) { const m = str.match(re); return m ? m[1].trim() : null; }
function refChild(parent, tagName) {
  return refPick(new RegExp(`<(?:[A-Za-z0-9_]+:)?${tagName}>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${tagName}>`, "i"), parent);
}
function refParse13f(xml, reportDate) {
  const mult = typeof reportDate !== "string" ? 1000 : reportDate >= "2023-01-03" ? 1 : 1000;
  const blockRe = /<(?:[A-Za-z0-9_]+:)?infoTable>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?infoTable>/gi;
  const rows = [];
  for (const m of xml.matchAll(blockRe)) {
    const block = m[1];
    const rawValue = refChild(block, "value");
    const shrs = refChild(block, "sshPrnamt");
    const valNum = rawValue != null ? Number(rawValue) : null;
    rows.push({
      issuer: refChild(block, "nameOfIssuer"), titleOfClass: refChild(block, "titleOfClass"), cusip: refChild(block, "cusip"),
      valueUsd: valNum != null ? valNum * mult : null, valueRaw: valNum, shares: shrs != null ? Number(shrs) : null,
      sharesOrPrincipalAmountType: refChild(block, "sshPrnamtType"), putCall: refChild(block, "putCall"),
      investmentDiscretion: refChild(block, "investmentDiscretion"),
      votingSole: refChild(block, "Sole") != null ? Number(refChild(block, "Sole")) : null,
      votingShared: refChild(block, "Shared") != null ? Number(refChild(block, "Shared")) : null,
      votingNone: refChild(block, "None") != null ? Number(refChild(block, "None")) : null,
    });
  }
  return rows;
}
const refTag = (xml, name) => { const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? m[1] : ""; };
const refBlocks = (xml, name) => [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);

// ---- fixtures ----
const row = (i, p = "") => `
  <${p}infoTable>
    <${p}nameOfIssuer>ISSUER ${i} INC</${p}nameOfIssuer>
    <${p}titleOfClass>COM</${p}titleOfClass>
    <${p}cusip>${String(100000000 + i)}</${p}cusip>
    <${p}value>${1000 + (i * 37) % 9973}</${p}value>
    <${p}shrsOrPrnAmt>
      <${p}sshPrnamt>${10 * i}</${p}sshPrnamt>
      <${p}sshPrnamtType>${i % 11 === 0 ? "PRN" : "SH"}</${p}sshPrnamtType>
    </${p}shrsOrPrnAmt>${i % 7 === 0 ? `
    <${p}putCall>Put</${p}putCall>` : ""}
    <${p}investmentDiscretion>${i % 3 ? "SOLE" : "DFND"}</${p}investmentDiscretion>
    <${p}votingAuthority>
      <${p}Sole>${i}</${p}Sole>
      <${p}Shared>0</${p}Shared>
      <${p}None>${i % 5}</${p}None>
    </${p}votingAuthority>
  </${p}infoTable>`;
const table = (n, p = "") => `<?xml version="1.0" encoding="UTF-8"?>\n<${p}informationTable xmlns${p ? `:${p.slice(0, -1)}` : ""}="http://www.sec.gov/edgar/document/thirteenf/informationtable">${Array.from({ length: n }, (_, i) => row(i + 1, p)).join("")}\n</${p}informationTable>\n`;

// ---- 1. CONTROL: identical rows ----
{
  const fixtures = [table(40), table(25, "ns1:"), table(10).replace(/infoTable>/g, "INFOTABLE>").replace(/<value>/g, "<VALUE>").replace(/<\/value>/g, "</Value>"), ""];
  for (const [k, xml] of fixtures.entries()) {
    for (const d of ["2025-02-14", "2022-11-10", undefined]) {
      ok(same(kit.parse13fInformationTable(xml, d), refParse13f(xml, d)), `CONTROL: fixture ${k} (${d ?? "no date"}) parses to the previous rows`);
    }
  }
  // Fuzz: documents built from the tags the readers look for, unbalanced.
  const toks = ["<infoTable>", "</infoTable>", "<ns1:infoTable>", "</ns1:infoTable>", "<INFOTABLE>", "<value>", "</value>", "<ns:value>", "</x:value>", "<Sole>", "</Sole>", "<cusip>", "</cusip>",
    "<nameOfIssuer>", "</nameOfIssuer>", "<a:b:infoTable>", "<infoTable >", "<>", "<", ">", " 12 ", "abc", "\n", "<infoTablex>", "</infoTable", "<1_:Shared>", "</1_:Shared>"];
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  let agree13f = 0, agreeHelpers = 0, cases = 0;
  const xmlTags = ["<x>", "</x>", "<x a=1>", "<x\n>", "<xy>", "<x/>", "<", ">", "<>", "t", " ", "<<", "</x", "<x b>"];
  for (let c = 0; c < 3000; c++) {
    let doc = "";
    for (let j = rnd(40); j > 0; j--) doc += toks[rnd(toks.length)];
    if (same(kit.parse13fInformationTable(doc, "2024-01-01"), refParse13f(doc, "2024-01-01"))) agree13f++;
    let small = "";
    for (let j = rnd(30); j > 0; j--) small += xmlTags[rnd(xmlTags.length)];
    if (X) {
      const a = X.exactElementText(small, "x") === refTag(small, "x");
      const b = same(X.exactElements(small, "x"), refBlocks(small, "x"));
      const r = X.replaceAngleTags(small, " ") === small.replace(/<[^>]+>/g, " ");
      const n = X.prefixedElement(doc, "value") === refChild(doc, "value");
      if (a && b && r && n) agreeHelpers++;
    }
    cases++;
  }
  ok(agree13f === cases, `CONTROL: ${agree13f}/${cases} random documents parse to the previous rows`);
  ok(X && agreeHelpers === cases, `the linear readers agree with the expressions they replace on ${agreeHelpers}/${cases} random documents`);
}

// ---- stub SEC ----
const CIK = 1234567;
const PAD = String(CIK).padStart(10, "0");
const ACC = "0001234567-25-000001";
const ACC_DIR = ACC.replace(/-/g, "");
let TABLE = table(40);
let declaredSize = null;      // index.json size; null = the real length
let sendLength = true;        // Content-Length on the table
const reads = [];
const realFetch = globalThis.fetch;
const COVER = "<edgarSubmission><isConfidentialOmitted>false</isConfidentialOmitted><tableEntryTotal>40</tableEntryTotal></edgarSubmission>";
function bodyOf(text, { length = true, chunk = 65_536 } = {}) {
  const buf = Buffer.from(text, "utf8");
  let at = 0, sent = 0;
  const stream = new ReadableStream({
    pull(ctrl) {
      if (at >= buf.length) { ctrl.close(); return; }
      const part = buf.subarray(at, Math.min(buf.length, at + chunk));
      at += part.length; sent += part.length;
      ctrl.enqueue(new Uint8Array(part));
    },
  });
  const headers = new Headers({ "content-type": "application/xml" });
  if (length) headers.set("content-length", String(buf.length));
  const res = new Response(stream, { status: 200, headers });
  res.sentBytes = () => sent;
  return res;
}
let lastTableRes = null;
globalThis.fetch = async (input) => {
  const u = new URL(typeof input === "string" ? input : input.url ?? String(input));
  reads.push(u.pathname);
  if (u.pathname === `/submissions/CIK${PAD}.json`) {
    return Response.json({ cik: PAD, name: "EXAMPLE CAPITAL LLC", filings: { recent: { form: ["13F-HR"], accessionNumber: [ACC], filingDate: ["2025-02-14"], reportDate: ["2024-12-31"], primaryDocument: ["primary_doc.xml"] }, files: [] } });
  }
  if (u.pathname === `/Archives/edgar/data/${CIK}/${ACC_DIR}/index.json`) {
    const size = declaredSize ?? Buffer.byteLength(TABLE);
    return Response.json({ directory: { item: [{ name: "primary_doc.xml", size: "4000" }, { name: "informationtable.xml", size: String(size) }] } });
  }
  if (u.pathname === `/Archives/edgar/data/${CIK}/${ACC_DIR}/informationtable.xml`) { lastTableRes = bodyOf(TABLE, { length: sendLength }); return lastTableRes; }
  if (u.pathname === `/Archives/edgar/data/${CIK}/${ACC_DIR}/primary_doc.xml`) return bodyOf(COVER);
  return new Response("not found", { status: 404 });
};
const tableReads = () => reads.filter((p) => p.endsWith("/informationtable.xml")).length;
const route = kit.EDGAR_TOOLS.find((t) => t.slug === "edgar-13f-holdings");

// CONTROL end to end: the holdings are the previous parse, sorted by value.
{
  const r = await kit.get13fHoldings({ cik: String(CIK) });
  const want = refParse13f(TABLE, "2025-02-14").sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  ok(r && same(r.holdings, want) && r.totalHoldings === 40 && r.totalValueUsd === want.reduce((a, x) => a + x.valueUsd, 0), "CONTROL: get13fHoldings answers the previous rows, order and totals for a normal table");
  const out = await route.handler({ cik: String(CIK), limit: 5 });
  ok(same(out.holdings, want.slice(0, 5)) && out.returned === 5 && out.informationTableUrl.endsWith("/informationtable.xml"), "CONTROL: the edgar-13f-holdings route answers the previous top rows");
}

// ---- 2. crafted tables stay linear and off the serving thread ----
{
  const unclosed = "<informationTable>" + "<infoTable>".repeat(110_000) + "</informationTable>"; // 1.2 MB of unclosed starts
  const t1 = leastOurs(() => kit.parse13fInformationTable(unclosed, "2025-01-01"), { attempts: 2, enough: 300, giveUp: 2_000 });
  ok(t1.ms < 300 && t1.value.length === 0, `1.2 MB of unclosed <infoTable> starts parses in ${t1.ms.toFixed(0)} ms (bound 300) to no rows`);
  const wide = "<infoTable>" + "<value>".repeat(60_000) + "<cusip>".repeat(60_000) + "</infoTable>"; // one block, 0.8 MB of unclosed fields
  const t2 = leastOurs(() => kit.parse13fInformationTable(wide, "2025-01-01"), { attempts: 2, enough: 300, giveUp: 2_000 });
  ok(t2.ms < 300 && t2.value.length === 1 && t2.value[0].valueRaw === null, `a block of 120,000 unclosed fields parses in ${t2.ms.toFixed(0)} ms (bound 300)`);

  TABLE = unclosed;
  let meter = gapMeter(2);
  let r = null, err = null;
  try { r = await kit.get13fHoldings({ cik: String(CIK) }); } catch (e) { err = e; }
  let g = await stopAfterTick(meter);
  ok(g.worst < 100 && r && r.totalHoldings === 0, `get13fHoldings on 1.2 MB of unclosed starts: worst event-loop turn ${g.worst.toFixed(0)} ms (bound 100), ${err ? `threw ${err.message}` : "answered"}`);

  TABLE = table(3_600); // ~2.6 MB, well formed
  meter = gapMeter(2);
  r = null; err = null;
  try { r = await kit.get13fHoldings({ cik: String(CIK) }); } catch (e) { err = e; }
  g = await stopAfterTick(meter);
  const want = refParse13f(TABLE, "2025-02-14").sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  ok(r && same(r.holdings, want), `CONTROL: a 2.6 MB table (3,600 rows) answers the previous rows${err ? ` (threw ${err.message})` : ""}`);
  ok(g.worst < 100, `get13fHoldings on a 2.6 MB table: worst event-loop turn ${g.worst.toFixed(0)} ms (bound 100)`);
}

// ---- 3. byte and row caps ----
{
  TABLE = table(8_000); // ~3.6 MB, over the 3 MB cap set above
  const before = tableReads();
  let e1 = null;
  try { await kit.get13fHoldings({ cik: String(CIK) }); } catch (e) { e1 = e; }
  ok(e1?.statusCode === 422 && /over the 3\.0 MB/.test(e1.message) && tableReads() === before, `a table index.json declares over the cap is refused 422 before any read (${e1?.statusCode} ${e1?.message?.slice(0, 90)})`);

  declaredSize = 1000; // the index understates; Content-Length tells the truth
  let e2 = null;
  try { await kit.get13fHoldings({ cik: String(CIK) }); } catch (e) { e2 = e; }
  ok(e2?.statusCode === 422 && /over the 3\.0 MB/.test(e2.message) && (lastTableRes?.sentBytes() ?? Infinity) <= 65_536, `a table whose Content-Length is over the cap is refused 422 with no more than one chunk read (${lastTableRes?.sentBytes()} bytes)`);

  sendLength = false; // and no length at all: counted while streaming
  let e3 = null;
  try { await kit.get13fHoldings({ cik: String(CIK) }); } catch (e) { e3 = e; }
  ok(e3?.statusCode === 422 && /larger than 3\.0 MB/.test(e3.message) && (lastTableRes?.sentBytes() ?? Infinity) <= 3_000_000 + 2 * 65_536, `a table streamed past the cap is refused 422 once the cap is passed (${lastTableRes?.sentBytes()} bytes read of ${Buffer.byteLength(TABLE)})`);
  declaredSize = null; sendLength = true;

  if (OFF) {
    const empty = "<infoTable></infoTable>".repeat(OFF.EDGAR_13F_MAX_ROWS + 1);
    let e4 = null;
    try { await OFF.parse13fOffThread(Buffer.from(empty), "2025-01-01"); } catch (e) { e4 = e; }
    ok(e4?.statusCode === 422 && /more than 200000 holdings/.test(e4.message), `a table of ${OFF.EDGAR_13F_MAX_ROWS + 1} rows is refused 422 (${e4?.message?.slice(0, 90)})`);
  } else ok(false, "the EDGAR parse pool (src/tools/edgar-offthread.js) exists");
}

// ---- 4. the deadline ends a parse and its worker ----
if (OFF) {
  OFF.__setEdgarParseDeadlineForTest(300);
  const slow = "<!--".repeat(60_000); // quadratic for the comment strip: seconds of work
  const meter = gapMeter(2);
  const t0 = performance.now();
  let e = null;
  try { await OFF.docToTextOffThread(slow); } catch (x) { e = x; }
  const took = performance.now() - t0;
  const g = await stopAfterTick(meter);
  ok(e?.statusCode === 422 && /did not finish parsing within 0\.3 s/.test(e.message) && took < 1_500, `a parse past its deadline is refused 422 in ${took.toFixed(0)} ms (${e?.message})`);
  ok(g.worst < 100, `the serving thread kept turning meanwhile (worst ${g.worst.toFixed(0)} ms)`);
  OFF.__setEdgarParseDeadlineForTest(null);
  const after = await OFF.docToTextOffThread("<p>Revenue grew</p><!-- note -->");
  ok(after === "Revenue grew", `the next parse runs on a fresh worker (${JSON.stringify(after)})`);
} else ok(false, "the EDGAR parse pool (src/tools/edgar-offthread.js) exists");

// ---- 5. the other filer-written documents ----
{
  const f4 = `<ownershipDocument><issuer><issuerName>EXAMPLE CORP</issuerName><issuerCik>0000000001</issuerCik></issuer>${"<rptOwnerName>".repeat(40_000)}${"<nonDerivativeTransaction x".repeat(20_000)}</ownershipDocument>`;
  const t4 = leastOurs(() => parseForm4(f4), { attempts: 2, enough: 150, giveUp: 2_000 });
  ok(t4.ms < 150 && t4.value.issuer === "EXAMPLE CORP", `a Form 4 of 60,000 unclosed tags (${(f4.length / 1e3).toFixed(0)} KB) parses in ${t4.ms.toFixed(0)} ms (bound 150)`);
  const f144 = `<edgarSubmission><issuerName>EXAMPLE${"<a".repeat(100_000)}</issuerName></edgarSubmission>`;
  const t144 = leastOurs(() => parseForm144(f144), { attempts: 2, enough: 150, giveUp: 2_000 });
  ok(t144.ms < 150 && t144.value?.issuer?.startsWith("EXAMPLE"), `a Form 144 field of 100,000 unclosed "<" parses in ${t144.ms.toFixed(0)} ms (bound 150)`);

  const crafted = "<informationTable>" + "<ns1:infoTable>".repeat(40_000) + "</informationTable>"; // 600 KB
  const state = { want: "EXAMPLE", cusip6: null };
  const meter = gapMeter(2);
  const scan = await scanInfoTableForIssuer("https://www.sec.gov/x/it.xml", state, { fetchImpl: async () => bodyOf(crafted), reportDate: "2025-01-01" });
  const g = await stopAfterTick(meter);
  ok(g.worst < 100 && scan.rows.length === 0, `the ticker pack's streaming scan of 600 KB of unclosed starts: worst turn ${g.worst.toFixed(0)} ms (bound 100)`);
  const normal = table(30);
  // Row 7 names the issuer; its CUSIP's first six digits then match every
  // later row (all of the fixture's CUSIPs share them).
  const want = refParse13f(normal, "2025-01-01").slice(6);
  const scan2 = await scanInfoTableForIssuer("https://www.sec.gov/x/it.xml", { want: "ISSUER 7", cusip6: null }, { fetchImpl: async () => bodyOf(normal, { chunk: 333 }), reportDate: "2025-01-01" });
  ok(same(scan2.rows, want) && scan2.totalRows === 30, `CONTROL: the streaming scan keeps the issuer's rows as before (${scan2.rows.length} kept of ${scan2.totalRows})`);

  const doc = "<html><body>" + "<!--".repeat(60_000) + "</body></html>";
  const meter2 = gapMeter(2);
  let d = null, de = null;
  try { d = await fetchDocText("https://www.sec.gov/Archives/edgar/data/1/2/a.htm", { maxBytes: 8_000_000, maxChars: 24_000, fetchImpl: async () => bodyOf(doc) }); } catch (x) { de = x; }
  const g2 = await stopAfterTick(meter2);
  ok(g2.worst < 100, `the filing watch's text of 240 KB of unclosed comments: worst turn ${g2.worst.toFixed(0)} ms (bound 100), ${de ? `refused: ${de.message}` : `${d?.text?.length} chars`}`);
}

// A value a filer wrapped in CDATA reads as its text; a plain value and a
// value that only mentions CDATA mid-text read unchanged.
if (X) {
  ok(X.prefixedElement("<ns1:nameOfIssuer><![CDATA[MARSH & MCLENNAN COS INC]]></ns1:nameOfIssuer>", "nameOfIssuer") === "MARSH & MCLENNAN COS INC", "a CDATA-wrapped issuer name reads as its text");
  ok(X.prefixedElement("<nameOfIssuer>APPLE INC</nameOfIssuer>", "nameOfIssuer") === "APPLE INC", "control: a plain issuer name reads unchanged");
  ok(X.prefixedElement("<nameOfIssuer>A <![CDATA[x]]> B</nameOfIssuer>", "nameOfIssuer") === "A <![CDATA[x]]> B", "control: a section inside other text is not unwrapped");
}

globalThis.fetch = realFetch;
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
