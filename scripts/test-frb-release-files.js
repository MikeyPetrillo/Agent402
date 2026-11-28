// The Federal Reserve Board release reader (src/tools/us-macro-series.js):
// H.6, H.10 and H.15 come from each release's own XML file, the file the
// Board keeps once it removes the Data Download Program's packages.
// Offline, from committed extracts of the Board's files:
//   1. each release's XML extract reads to the rows the Data Download
//      Program's package gave for the same series and dates (recorded in
//      scripts/fixtures/frb-ddp-package-sample.json), whole or in small
//      pieces, deflated or stored;
//   2. a day or month the file marks ND, NA or NC (-9999) is not a value, a
//      series no ID reads is not held, a name listed twice is read once;
//   3. a document type declaration (where entities are defined), a member
//      that inflates past its bound, one whose directory lists it past the
//      bound, a series element past FRB_SERIES_MAX_BYTES and a series left
//      open are refused (503);
//   4. every release address is the release page's own file, and no module
//      names the program's Output.aspx or Choose.aspx path.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildZip } from "./lib/zip-build.js";
import * as M from "../src/tools/us-macro-series.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = (f) => readFileSync(`${root}scripts/fixtures/${f}`, "utf8");
const recorded = JSON.parse(fixture("frb-ddp-package-sample.json"));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 1-2: the release files read to the package's rows
for (const rel of ["H6", "H10", "H15"]) {
  const r = M.FRB_RELEASES[rel];
  const xml = fixture(`frb-${rel.toLowerCase()}-sample.xml`);
  const want = recorded[rel];
  const cols = Object.keys(want);
  const got = await M.readZipMember(buildZip([{ name: `${rel}_struct.xml`, text: "<x/>", stored: true }, { name: r.member, text: xml }]), r.member, M.frbXmlScanner(r.what, { only: cols }), r.xmlMax, r.what);
  ok(same(Object.keys(got).sort(), [...cols].sort()), `${rel}: only the series asked for are held (${Object.keys(got).join(",")})`);
  for (const c of cols) ok(want[c].length > 0 && same(got[c], want[c]), `${rel} ${c}: the release file gives the package's ${want[c].length} rows, same dates and values (${got[c]?.length} read)`);
  const stored = await M.readZipMember(buildZip([{ name: r.member, text: xml, stored: true }]), r.member, M.frbXmlScanner(r.what, { only: cols }), r.xmlMax, r.what);
  ok(same(stored, got), `${rel}: a stored (uncompressed) member reads the same`);
  const pieces = await caught((async () => { const sc = M.frbXmlScanner(r.what, { only: cols }); for (let i = 0; i < xml.length; i += 7) sc.push(xml.slice(i, i + 7)); const v = sc.end(); if (!same(v, got)) throw new Error("differs"); })());
  ok(pieces === null, `${rel}: the file read seven characters at a time reads the same (tags split across pieces) (${pieces?.message || "same"})`);
  ok(Object.values(got).flat().every((o) => o.value !== -9999 && Number.isFinite(o.value)), `${rel}: no -9999 placeholder is read as a value`);
}
{
  const h10 = fixture("frb-h10-sample.xml");
  ok(/OBS_STATUS="ND" OBS_VALUE="-9999"/.test(h10), "the H.10 extract carries no-data days, as the Board's file does");
  const since = M.frbXmlScanner("H.10", { only: ["RXI$US_N.B.EU"], since: "2026-11-01" });
  since.push(h10);
  const rows = since.end()["RXI$US_N.B.EU"];
  ok(rows.length > 0 && rows.every((x) => x.date >= "2026-11-01") && rows.length < recorded.H10["RXI$US_N.B.EU"].length, `the H.10 read keeps the years served and none before (${rows.length} rows from ${rows[0]?.date})`);
  const v0 = M.frbXmlScanner("H.10", { only: null });
  v0.push(h10);
  const all = v0.end();
  ok("V0.JRXWTFB_N.B" in all && !same(all["V0.JRXWTFB_N.B"], all["JRXWTFB_N.B"]), "a prefixed series name (V0.) is its own series, never the index it resembles");
  const h6 = M.parseH6Xml(fixture("frb-h6-sample.xml"));
  ok(same(h6["M1.M"], recorded.H6["M1.M"]), "M1, which the H.6 file lists in two data sets, is read once, from its first listing");
}

// 3: refusals
const H6 = M.FRB_RELEASES.H6;
const h6Xml = fixture("frb-h6-sample.xml");
const refused = (e) => e?.statusCode === 503;
{
  const laughs = h6Xml.replace("<message:MessageGroup", '<!DOCTYPE m [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]>\n<message:MessageGroup').replace(/OBS_VALUE="[^"]*"/, 'OBS_VALUE="&c;"');
  const e = await caught(M.readZipMember(buildZip([{ name: H6.member, text: laughs }]), H6.member, M.frbXmlScanner(H6.what), H6.xmlMax, H6.what));
  ok(refused(e), `a file with entity definitions is refused before any series is read (${e?.statusCode})`);
  const split = M.frbXmlScanner(H6.what);
  const at = laughs.indexOf("<!DOC") + 3;
  const e2 = await caught((async () => { split.push(laughs.slice(0, at)); split.push(laughs.slice(at)); return split.end(); })());
  ok(refused(e2), `a declaration split across two pieces is refused too (${e2?.statusCode})`);
  const late = await caught((async () => { const s = M.frbXmlScanner(H6.what); s.push(h6Xml.replace("</message:MessageGroup>", '<!ENTITY x "y"></message:MessageGroup>')); return s.end(); })());
  ok(refused(late), `an entity definition after the series is refused (${late?.statusCode})`);
  ok(M.parseH6Xml(h6Xml)["M2.M"].length > 0, "the same file without them reads");
}
{
  const listed = await caught(M.readZipMember(buildZip([{ name: H6.member, text: h6Xml, claimSize: 2048 }]), H6.member, M.frbXmlScanner(H6.what), 4096, H6.what));
  ok(refused(listed), `a member that inflates past the bound whatever its directory lists is refused (${listed?.statusCode})`);
  const claimed = await caught(M.readZipMember(buildZip([{ name: H6.member, text: "<x/>", claimSize: H6.xmlMax + 1 }]), H6.member, M.frbXmlScanner(H6.what), H6.xmlMax, H6.what));
  ok(refused(claimed), `a member its directory lists past the bound is refused unread (${claimed?.statusCode})`);
  const storedBig = await caught(M.readZipMember(buildZip([{ name: H6.member, text: h6Xml, stored: true, claimSize: 10 }]), H6.member, M.frbXmlScanner(H6.what), 4096, H6.what));
  ok(refused(storedBig), `a stored member past the bound is refused (${storedBig?.statusCode})`);
  const obs = '      <frb:Obs OBS_STATUS="A" OBS_VALUE="1" TIME_PERIOD="2026-01-31" />\n';
  const piece = obs.repeat(Math.ceil((1024 * 1024) / obs.length));
  const oversize = (name) => caught((async () => {
    const s = M.frbXmlScanner(H6.what, { only: ["M2.M"] });
    s.push(`<frb:DataSet>\n<kf:Series SERIES_NAME="${name}">\n`);
    for (let n = 0; n <= M.FRB_SERIES_MAX_BYTES / piece.length + 1; n++) s.push(piece);
    s.push("</kf:Series>\n");
    s.push(h6Xml);
    return s.end();
  })());
  const e3 = await oversize("M2.M"), e4 = await oversize("RIFSPFF_N.B");
  ok(refused(e3) && refused(e4), `a series element past FRB_SERIES_MAX_BYTES is refused, read or not (${e3?.statusCode}, ${e4?.statusCode})`);
  const open = await caught((async () => { const s = M.frbXmlScanner(H6.what); s.push(h6Xml.slice(0, h6Xml.lastIndexOf("</kf:Series>"))); return s.end(); })());
  ok(refused(open), `a file that ends inside a series element is refused (${open?.statusCode})`);
  const longTag = await caught((async () => { const s = M.frbXmlScanner(H6.what); s.push(`<kf:Series ${"A".repeat(20000)}`); return s.end(); })());
  ok(refused(longTag), `an open tag that never closes is refused (${longTag?.statusCode})`);
  const none = await caught((async () => { const s = M.frbXmlScanner(H6.what, { only: ["NOPE.M"] }); s.push(h6Xml); return s.end(); })());
  ok(refused(none), `a file without the series asked for is refused (${none?.statusCode})`);
}

// 4: the addresses
for (const [rel, r] of Object.entries(M.FRB_RELEASES)) {
  const lower = rel.toLowerCase();
  ok(r.url === `https://www.federalreserve.gov/releases/${lower}/data/FRB_${lower}_xml.zip` && r.member === `${rel}_data.xml`, `${rel} reads the XML file linked on its release page (${r.url})`);
}
ok(M.FED_DDP_PACKAGE_READS.length === 0, `no release is read from the Data Download Program (${M.FED_DDP_PACKAGE_READS.join(", ") || "none"})`);
{
  const walk = (d) => readdirSync(root + d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(m?js|json)$/.test(e.name) ? [`${d}/${e.name}`] : []);
  const named = walk("src").filter((f) => /datadownload\/(?:Output|Choose)\.aspx/i.test(readFileSync(root + f, "utf8")));
  ok(named.length === 0, `no src/ module names the Data Download Program's Output.aspx or Choose.aspx path (${named.join(", ") || "none"})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
