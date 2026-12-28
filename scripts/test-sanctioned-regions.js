// Sanctioned regions (src/sanctioned-regions.js) and the sanctions events
// store (src/sanctions-events.js).
//
// Unit: the location verdict reads Cloudflare's headers only when trusted,
// blocks the country set and the occupied regions of Ukraine, and lets the
// exempt paths through. Store: events are kept in full, the report word reads
// due until an operator marks them filed, and the ten-year prune never drops
// an unfiled event.
//
// Server (paid mode, a stub facilitator that counts every call): a paid
// request with a payment header through the CDN from a blocked country is
// answered 451 with charged:false and the facilitator is never asked to verify
// or settle; the SAME request from an allowed country does reach /verify (the
// live control); a request whose CF-IPCountry did not come through the
// authenticated CDN path is not blocked; /health and /terms answer from a
// blocked country; the refused payment is on the operator view and the
// status word reads due until it is marked filed.
import "./lib/offline-stores.js";
import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";

const dir = mkdtempSync(join(tmpdir(), "sanctions-events-"));
process.env.SANCTIONS_EVENTS_FILE = join(dir, "events.jsonl");
delete process.env.SANCTIONS_GEO_BLOCK;
delete process.env.SANCTIONS_GEO_COUNTRIES;
delete process.env.SANCTIONS_GEO_CHOICE_COUNTRIES;

const geo = await import("../src/sanctioned-regions.js");
const { bodyPaymentHeaders } = await import("../src/body-payment.js");
const { NOT_CHARGED } = await import("../src/not-charged.js");
const ev = await import("../src/sanctions-events.js");

let pass = 0;
let srv = null, facilitator = null;
const fail = (m) => { console.error("FAIL:", m); if (srv) for (const l of srv.log().split("\n").slice(-25)) console.error("  server:", l.slice(0, 300)); srv?.child.kill("SIGKILL"); facilitator?.close(); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// ---- unit: the verdict
const req = (h, path = "/api/x") => ({ headers: h, path, method: "GET", header: (n) => h[n.toLowerCase()] });
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR" }), { trusted: true })?.country === "IR", "Iran is blocked when the header is trusted");
for (const c of ["CU", "KP"]) ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": c }), { trusted: true })?.country === c, `${c} is blocked`);
// The default set is the three countries the code names a program for, and
// nothing else: Syria is served like any other country.
ok(geo.DEFAULT_SANCTIONED_COUNTRIES.join() === "CU,IR,KP" && [...geo.sanctionedCountries({})].join() === "CU,IR,KP" && [...geo.PROGRAM_COUNTRIES].join() === "CU,IR,KP", "the default refused countries are Cuba, Iran and North Korea, each under a named program");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "SY" }), { trusted: true }) === null && geo.sanctionedLocationOf(req({ "cf-ipcountry": "SY", "cf-region-code": "DI", "cf-region": "Damascus" }), { trusted: true }) === null, "Syria is served by default, whatever its region headers say");
// An operator re-adds a country by naming the whole list (it replaces the default).
{
  const readded = geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" });
  ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "SY" }), { trusted: true, countries: readded })?.country === "SY" && ["CU", "IR", "KP"].every((c) => geo.sanctionedLocationOf(req({ "cf-ipcountry": c }), { trusted: true, countries: readded })?.country === c), "SANCTIONS_GEO_COUNTRIES=CU,IR,KP,SY refuses Syria again beside the defaults");
  ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR" }), { trusted: true, countries: geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "SY" }) }) === null, "the list replaces the default: a list of one country refuses that country only");
}
// Which refusals are the operator's own choice: a whole country on the choice
// list (Syria, plus SANCTIONS_GEO_CHOICE_COUNTRIES). Any other added country
// is recorded. A program country, and any refusal that names a region, never is one.
ok(geo.blockedByChoice("SY") && geo.blockedByChoice("sy") && [...geo.choiceCountries({})].join() === "SY" && geo.BUILT_IN_CHOICE_COUNTRIES.join() === "SY", "Syria is blocked by choice when an operator adds it, and by default nothing else is");
ok(!geo.blockedByChoice("RU", null) && !geo.blockedByChoice("VE") && !geo.blockedByChoice("ve") && !geo.blockedByChoice("ZZ"), "a country on no choice list is never counted only: its refusal is recorded");
{
  const named = geo.choiceCountries({ SANCTIONS_GEO_CHOICE_COUNTRIES: "ve, RU ,CU,IR,KP,Venezuela,," });
  ok([...named].sort().join() === "RU,SY,VE" && geo.blockedByChoice("VE", null, named) && geo.blockedByChoice("ru", null, named), "SANCTIONS_GEO_CHOICE_COUNTRIES names more countries blocked by choice");
  ok(!geo.blockedByChoice("CU", null, named) && !geo.blockedByChoice("IR", null, named) && !geo.blockedByChoice("KP", null, named), "a program country named on the choice list stays a program country");
  ok(!geo.blockedByChoice("UA", "UA-43", geo.choiceCountries({ SANCTIONS_GEO_CHOICE_COUNTRIES: "UA,RU" })) && !geo.blockedByChoice("RU", "UA-43", geo.choiceCountries({ SANCTIONS_GEO_CHOICE_COUNTRIES: "UA,RU" })), "an occupied region is never blocked by choice, even with its country on the choice list");
  ok(!geo.blockedByChoice("SY", null, null) && !geo.blockedByChoice("SY", null, ["SY"]), "a choice list that is not a set counts nothing as a choice (the record is kept)");
}
ok(!geo.blockedByChoice("IR", null, new Set(["IR"])) && geo.blockedByChoice("SY", null, new Set(["SY"])), "a program country is never a choice, even on a choice list handed in");
ok(!geo.blockedByChoice("CU") && !geo.blockedByChoice("IR") && !geo.blockedByChoice("KP") && !geo.blockedByChoice("ir"), "a program country is never blocked by choice");
ok(!geo.blockedByChoice("UA", "UA-43") && !geo.blockedByChoice("RU", "UA-43") && !geo.blockedByChoice(null, "UA-14") && !geo.blockedByChoice(null) && !geo.blockedByChoice("") && !geo.blockedByChoice(undefined, null), "a refusal that names an occupied region, or no country, is never blocked by choice");
ok(["CU", "ir", "SY", "VE", ""].map((c) => geo.refusedCountryKind(c, {})).join() === "program,program,choice,other,other" && geo.refusedCountryKind("VE", { SANCTIONS_GEO_CHOICE_COUNTRIES: "VE" }) === "choice" && geo.refusedCountryKind("CU", { SANCTIONS_GEO_CHOICE_COUNTRIES: "CU" }) === "program", "a refused country is a program country, a choice, or neither");
// The program list is a list of its own: a country added to the default set
// later is not a program country until its program is cited there.
{
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/sanctioned-regions.js", import.meta.url), "utf8");
  const decl = /export const PROGRAM_COUNTRIES = ([^\n]+)/.exec(source)?.[1] || "";
  ok(decl !== "" && !/DEFAULT_SANCTIONED_COUNTRIES/.test(decl) && /\["CU", "IR", "KP"\]/.test(decl), "PROGRAM_COUNTRIES is written out, never derived from the default set");
  ok(geo.DEFAULT_SANCTIONED_COUNTRIES.every((c) => geo.PROGRAM_COUNTRIES.has(c)) && geo.BUILT_IN_CHOICE_COUNTRIES.every((c) => !geo.PROGRAM_COUNTRIES.has(c) && !geo.DEFAULT_SANCTIONED_COUNTRIES.includes(c)), "every default country is a program country, and no built-in choice country is a default or a program country");
  const prose = source.replace(/\n\/\/ ?/g, " ");
  ok(/Executive Order 14312 of June 30, 2025/.test(prose) && /90 FR 29395/.test(source) && /31 CFR part 542/.test(source) && /90 FR 41505/.test(source) && /91 FR 55965/.test(source) && /91 FR 80862/.test(source), "the reason Syria is not a default is cited where the default is set");
  // What remains for Syria is worded as its source words it: the BIS rule
  // keeps destination-based controls, so the header never says no country rule remains.
  ok(/What remains is not a comprehensive embargo:/.test(prose) && !/not a country rule/.test(prose) && /keeps Syria in Country Groups D:3 and D:4/.test(prose) && /advanced computing items to or within Syria/.test(prose), "the header says what remains for Syria as the cited rule does (no comprehensive embargo; destination-based controls stay)");
}
// The country lists as written: an entry that is not two letters is dropped,
// and the boot says which position (never the value).
{
  ok(JSON.stringify(geo.parseCountryList("CU,IR,KP,SYR")) === JSON.stringify({ codes: ["CU", "IR", "KP"], dropped: [4] }) && JSON.stringify(geo.parseCountryList(" cu , ir,,KP,CU, ")) === JSON.stringify({ codes: ["CU", "IR", "KP"], dropped: [] }) && JSON.stringify(geo.parseCountryList(undefined)) === JSON.stringify({ codes: [], dropped: [] }), "a country list reads its two-letter codes once each, skips blanks, and counts what it drops");
  for (const [value, want] of [["CU,IR,KP,SYR", "CU,IR,KP"], ["Syria", "CU,IR,KP"], ["CU;IR;KP;SY", "CU,IR,KP"], ["CU,IR,KP,SY", "CU,IR,KP,SY"]]) ok([...geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: value })].join() === want, `CONTROL: SANCTIONS_GEO_COUNTRIES=${value} still resolves to ${want}`);
  const warned = (env) => { const lines = []; const out = geo.warnGeoCountryLists({ env, log: (l) => lines.push(l) }); return { lines, out }; };
  const one = warned({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SYR" });
  ok(one.lines.length === 1 && one.out.length === 1 && /SANCTIONS_GEO_COUNTRIES: entry 4 /.test(one.lines[0]) && /NOT refused/.test(one.lines[0]) && !/SYR/.test(one.lines[0]), "a dropped entry is warned about at boot by its position, never its value");
  const two = warned({ SANCTIONS_GEO_COUNTRIES: "CU, Iran ,KP,S1" });
  ok(two.lines.length === 2 && /entries 2, 4 /.test(two.lines[0]) && !/Iran|S1/.test(two.lines.join()) && /leaves out IR, /.test(two.lines[1]), "several dropped entries are named together (and the program country that entry lost is named as left out)");
  for (const value of ["Syria", "CU;IR;KP;SY"]) { const w = warned({ SANCTIONS_GEO_COUNTRIES: value }); ok(w.lines.length === 1 && /holds no two-letter country code/.test(w.lines[0]) && /default set CU,IR,KP is refused instead/.test(w.lines[0]) && !w.lines[0].includes(value), `a list with no usable entry (${value}) warns that the default set is refused instead`); }
  for (const env of [{}, { SANCTIONS_GEO_COUNTRIES: "" }, { SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" }, { SANCTIONS_GEO_COUNTRIES: " cu, ir ,kp, " }, { SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE", SANCTIONS_GEO_CHOICE_COUNTRIES: "VE" }]) ok(warned(env).lines.length === 0, `CONTROL: a well-formed setting warns of nothing (${JSON.stringify(env)})`);
  const ch = warned({ SANCTIONS_GEO_CHOICE_COUNTRIES: "VE,Venezuela,CU" });
  ok(ch.lines.length === 3 && /SANCTIONS_GEO_CHOICE_COUNTRIES: entry 2 /.test(ch.lines[0]) && /still recorded/.test(ch.lines[0]) && /SANCTIONS_GEO_CHOICE_COUNTRIES: entry 3 /.test(ch.lines[1]) && /stays a program country/.test(ch.lines[1]) && !/Venezuela/.test(ch.lines.join()), "the choice list warns of a dropped entry and of a program country, by position");
  // A choice entry the country list does not refuse does nothing: said, by position.
  ok(/SANCTIONS_GEO_CHOICE_COUNTRIES: entry 1 \(counted from 1\) names a country SANCTIONS_GEO_COUNTRIES does not refuse; it changes nothing/.test(ch.lines[2]) && !/\bVE\b/.test(ch.lines[2]), "a choice entry the country list does not refuse is warned about, by position");
  {
    const lone = warned({ SANCTIONS_GEO_CHOICE_COUNTRIES: "VE" });
    ok(lone.lines.length === 1 && /entry 1 .*does not refuse/.test(lone.lines[0]), "a choice list alone names a country the default set does not refuse: one warning");
    const mixed = warned({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,RU", SANCTIONS_GEO_CHOICE_COUNTRIES: "ru, ve ,BY" });
    ok(mixed.lines.length === 1 && /SANCTIONS_GEO_CHOICE_COUNTRIES: entries 2, 3 \(counted from 1\) name countries SANCTIONS_GEO_COUNTRIES does not refuse; they change nothing/.test(mixed.lines[0]), "only the choice entries the list does not refuse are named");
    ok(/entry 3 .*does not refuse/.test(warned({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,RU,VE", SANCTIONS_GEO_CHOICE_COUNTRIES: "RU,VE,SY" }).lines.join("\n")), "Syria named as a choice while the list does not refuse it is said the same way");
    ok(warned({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,RU,VE,SY", SANCTIONS_GEO_CHOICE_COUNTRIES: "RU,VE,SY" }).lines.length === 0 && warned({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,RU", SANCTIONS_GEO_CHOICE_COUNTRIES: " ru " }).lines.length === 0, "CONTROL: a choice entry that is on the country list warns of nothing");
  }
  // The list REPLACES the default set: one that leaves out a program country
  // no longer refuses it. The boot names the countries left out (this code's
  // own constants), and the verdict is unchanged.
  {
    const onlySy = warned({ SANCTIONS_GEO_COUNTRIES: "SY" });
    ok(onlySy.lines.length === 1 && /SANCTIONS_GEO_COUNTRIES replaces the default set and leaves out CU, IR, KP, under a comprehensive US sanctions program: those countries are NOT refused/.test(onlySy.lines[0]) && /name the defaults too, as in CU,IR,KP,SY/.test(onlySy.lines[0]), "a list that drops every program country is warned about at boot, each one named");
    const noKp = warned({ SANCTIONS_GEO_COUNTRIES: "cu, IR,SY" });
    ok(noKp.lines.length === 1 && /leaves out KP, under a comprehensive US sanctions program: that country is NOT refused/.test(noKp.lines[0]) && !/CU, |IR, /.test(noKp.lines[0].split(":")[0]), "a list that drops one program country names that one");
    const droppedToo = warned({ SANCTIONS_GEO_COUNTRIES: "CU,Iran,KP" });
    ok(droppedToo.lines.length === 2 && /entry 2 .*NOT refused/.test(droppedToo.lines[0]) && /leaves out IR, /.test(droppedToo.lines[1]) && !/Iran/.test(droppedToo.lines.join()), "a program country lost to a malformed entry is named as left out, beside the dropped entry's position");
    ok([...geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "SY" })].join() === "SY" && geo.sanctionedLocationOf(req({ "cf-ipcountry": "CU" }), { trusted: true, countries: geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "SY" }) }) === null, "CONTROL: the warning changes no verdict (the list still replaces the default set)");
    for (const value of ["CU,IR,KP", "kp,ir,cu", "CU,IR,KP,SY,VE", "Syria"]) ok(!warned({ SANCTIONS_GEO_COUNTRIES: value }).lines.some((l) => /leaves out/.test(l)), `CONTROL: a list that names every program country, or falls back to the default set, is not warned about as leaving one out (${value})`);
    const offToo = warned({ SANCTIONS_GEO_BLOCK: "off", SANCTIONS_GEO_COUNTRIES: "SY" });
    ok(offToo.lines.length === 1 && /leaves out CU, IR, KP/.test(offToo.lines[0]), "the same warning with the block off: the checkouts still read the list");
  }
  // A two-letter entry no country carries is accepted by the parser and would
  // refuse nobody while /terms names it: warned about by position.
  {
    for (const [value, hidden] of [["CU,IR,KP,UK", /\bUK\b/], ["CU,IR,KP,ZZ", /ZZ/], ["CU,IR,KP,QQ", /QQ/]]) {
      const w = warned({ SANCTIONS_GEO_COUNTRIES: value });
      ok(w.lines.length === 1 && /SANCTIONS_GEO_COUNTRIES: entry 4 \(counted from 1\) is two letters but not a country code this server knows/.test(w.lines[0]) && /GB for the United Kingdom/.test(w.lines[0]) && !hidden.test(w.lines[0]), `a two-letter entry no country carries is warned about by position (${value})`);
      ok([...geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: value })].join() === value, `CONTROL: ${value} still resolves as written (the warning changes nothing)`);
    }
    const two = warned({ SANCTIONS_GEO_COUNTRIES: "UK,CU,IR,KP,zz" });
    ok(two.lines.length === 1 && /entries 1, 5 \(counted from 1\) are two letters/.test(two.lines[0]), "several such entries are named together");
    for (const value of ["CU,IR,KP,GB", "CU,IR,KP,XK", "CU,IR,KP,VE,SY,RU,UA,BY", "cu,ir,kp,gb"]) ok(warned({ SANCTIONS_GEO_COUNTRIES: value }).lines.length === 0, `CONTROL: real country codes warn of nothing (${value})`);
  }
  // With the block off no request is refused by region, so the fallback line does not say the default set is refused.
  {
    const off = warned({ SANCTIONS_GEO_BLOCK: "off", SANCTIONS_GEO_COUNTRIES: "Syria" });
    ok(off.lines.length === 1 && /holds no two-letter country code/.test(off.lines[0]) && !/is refused instead/.test(off.lines[0]) && /the default set CU,IR,KP is read instead \(SANCTIONS_GEO_BLOCK is off, so no request is refused by region/.test(off.lines[0]), "block off: the fallback warning says the default set is read, not refused");
    ok(/default set CU,IR,KP is refused instead/.test(warned({ SANCTIONS_GEO_BLOCK: "on", SANCTIONS_GEO_COUNTRIES: "Syria" }).lines[0]), "CONTROL: block on, the fallback warning still says the default set is refused instead");
  }
  ok(/\bwarnGeoCountryLists\(\);/.test(serverSource()), "server.js warns of a dropped country list entry at boot");
}
// An occupied region is read before the whole-country match: with UA or RU on
// the operator's list its refusal still carries the region code.
{
  const withRu = geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,RU" });
  const withUa = geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,UA" });
  const at = (h, countries) => geo.sanctionedLocationOf(req(h), { trusted: true, countries });
  ok(JSON.stringify(at({ "cf-ipcountry": "RU", "cf-region": "Crimea" }, withRu)) === JSON.stringify({ country: "RU", region: "UA-43" }), "RU on the list: Crimea filed under RU is still the region UA-43");
  ok(JSON.stringify(at({ "cf-ipcountry": "UA", "cf-region-code": "43" }, withUa)) === JSON.stringify({ country: "UA", region: "UA-43" }) && at({ "cf-ipcountry": "UA", "cf-region": "Donetsk Oblast" }, withUa)?.region === "UA-14", "UA on the list: an occupied region is still its code, by code or by name");
  ok(JSON.stringify(at({ "cf-ipcountry": "RU", "cf-region": "Moscow" }, withRu)) === JSON.stringify({ country: "RU", region: null }) && JSON.stringify(at({ "cf-ipcountry": "UA", "cf-region-code": "30" }, withUa)) === JSON.stringify({ country: "UA", region: null }) && JSON.stringify(at({ "cf-ipcountry": "UA" }, withUa)) === JSON.stringify({ country: "UA", region: null }), "CONTROL: the rest of a listed RU or UA is a whole-country refusal with no region");
  ok(JSON.stringify(at({ "cf-ipcountry": "UA", "cf-region-code": "43, 30" }, withUa)) === JSON.stringify({ country: "UA", region: null, regionUnreadable: true }), "UA on the list with an unreadable region code is refused as the whole country, and says its region could not be read");
  ok(JSON.stringify(at({ "cf-ipcountry": "UA", "cf-region": [1, 2] }, withUa)) === JSON.stringify({ country: "UA", region: null, regionUnreadable: true }) && JSON.stringify(at({ "cf-ipcountry": "RU", "cf-region": [1, 2] }, withRu)) === JSON.stringify({ country: "RU", region: null, regionUnreadable: true }), "UA or RU on the list with an unreadable region name: the same refusal, marked");
  ok(JSON.stringify(at({ "cf-ipcountry": "RU", "cf-region-code": "43, 30", "cf-region": "Moscow" }, withRu)) === JSON.stringify({ country: "RU", region: null }) && JSON.stringify(at({ "cf-ipcountry": "IR", "cf-region-code": "43, 30", "cf-region": [1, 2] }, withRu)) === JSON.stringify({ country: "IR", region: null }), "CONTROL: a subdivision header that could not decide the verdict (a code in Russia, anything in Iran) marks nothing");
  ok(JSON.stringify(at({ "cf-ipcountry": "UA", "cf-region-code": "43, 30" }, geo.sanctionedCountries({}))) === JSON.stringify({ country: null, region: null, unreadable: true }) && JSON.stringify(at({ "cf-ipcountry": "RU", "cf-region": [1, 2] }, geo.sanctionedCountries({}))) === JSON.stringify({ country: null, region: null, unreadable: true }), "CONTROL: with UA and RU off the list, the same headers are an unreadable location, as before");
  ok(JSON.stringify(at({ "cf-ipcountry": "IR", "cf-region": "Crimea" }, withRu)) === JSON.stringify({ country: "IR", region: null }), "CONTROL: a region name never changes another country's refusal");
}
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR" }), { trusted: false }) === null, "an untrusted CF-IPCountry is never read");
// A header far longer than any location value is unreadable without being split.
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "US" + " ".repeat(100) }), { trusted: true })?.unreadable === true, "an over-long CF-IPCountry is unreadable");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "US, US" }), { trusted: true }) === null, "an identical duplicate within the bound still reads as that value");
// A blank location header is no location sent, never unreadable: a paying buyer is not refused for it.
for (const blank of ["", "  "]) {
  ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": blank }), { trusted: true }) === null, `a blank CF-IPCountry (${JSON.stringify(blank)}) reads as no location, not unreadable`);
  ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "UA", "cf-region-code": blank }), { trusted: true }) === null, `UA with a blank region code (${JSON.stringify(blank)}) is served`);
}
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "US" }), { trusted: true }) === null, "an allowed country passes");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "XX" }), { trusted: true }) === null && geo.sanctionedLocationOf(req({ "cf-ipcountry": "T1" }), { trusted: true }) === null, "unknown (XX) and Tor (T1) are not blocked");
for (const code of ["43", "40", "14", "09", "UA-43"]) ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "UA", "cf-region-code": code }), { trusted: true }) !== null, `Ukraine region ${code} is blocked`);
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "UA", "cf-region-code": "30" }), { trusted: true }) === null, "the rest of Ukraine (Kyiv, 30) passes");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "RU", "cf-region": "Crimea" }), { trusted: true }) !== null, "Crimea filed under another country code is blocked by name");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "RU", "cf-region": "Republic of Crimea" }), { trusted: true })?.region === "UA-43", "a region found by name is recorded as its code, never the header's text");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "UA", "cf-region-code": "14" }), { trusted: true })?.region === "UA-14", "a Ukraine region is its ISO 3166-2 code");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR", "cf-region-code": "<script>" }), { trusted: true })?.region === null, "a region header that is not a code is dropped");
// A whole country: only the country is kept; a subdivision header (the caller's network to vary) is not.
for (const code of ["23", "THR", "IR-07", "ZZ9"]) ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR", "cf-region-code": code }), { trusted: true })?.region === null, `a country refusal keeps no subdivision (${code})`);
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "RU", "cf-region": "Moscow" }), { trusted: true }) === null, "the rest of Russia is not blocked here (not a comprehensive program)");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "CU" }), { trusted: true, countries: geo.sanctionedCountries({ SANCTIONS_GEO_COUNTRIES: "IR" }) }) === null, "SANCTIONS_GEO_COUNTRIES replaces the country set");
// A location header Cloudflare set holds one value; a repeat (Node joins it
// with ", "), an array or a malformed value proves no location.
for (const h of [{ "cf-ipcountry": "IR, US" }, { "cf-ipcountry": "US, IR" }, { "cf-ipcountry": ["IR", "US"] }, { "cf-ipcountry": "IRN" }, { "cf-ipcountry": "U S" }, { "cf-ipcountry": "UA", "cf-region-code": "30, 43" }, { "cf-ipcountry": "UA", "cf-region-code": ["43", "30"] }, { "cf-ipcountry": "UA", "cf-region": ["Kyiv", 7] }]) {
  ok(geo.sanctionedLocationOf(req(h), { trusted: true })?.unreadable === true, `a joined, repeated or malformed location header is unreadable (${JSON.stringify(h)})`);
  ok(geo.sanctionedLocationOf(req(h), { trusted: false }) === null, `an untrusted joined header is never read (${JSON.stringify(h)})`);
}
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR, IR" }), { trusted: true })?.country === "IR" && geo.sanctionedLocationOf(req({ "cf-ipcountry": ["ir", "IR"] }), { trusted: true })?.country === "IR", "copies of one blocked value read as that value");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "US, US" }), { trusted: true }) === null, "copies of one allowed value read as that value");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "UA", "cf-region-code": "43, 43" }), { trusted: true })?.region === "UA-43", "copies of one blocked region code read as that code");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "UA", "cf-region": ["Kyiv", "Crimea"] }), { trusted: true })?.region === "UA-43", "repeated region names are scanned together");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "US", "cf-region-code": "TX, CA" }), { trusted: true }) === null && geo.sanctionedLocationOf(req({ "cf-ipcountry": "DE", "cf-region-code": "<b>" }), { trusted: true }) === null, "a subdivision header outside the countries it can decide changes nothing");
ok(geo.sanctionedLocationOf(req({ "cf-ipcountry": "IR, US", "cf-region-code": "43" }), { trusted: true })?.unreadable === true, "a joined country is unreadable whatever the region says");
// Live control: the single values Cloudflare sends read as today.
for (const [h, want] of [[{ "cf-ipcountry": "US" }, null], [{ "cf-ipcountry": "GB", "cf-region-code": "ENG", "cf-region": "England" }, null], [{ "cf-ipcountry": "UA", "cf-region-code": "30", "cf-region": "Kyiv City" }, null], [{ "cf-ipcountry": "XX" }, null], [{ "cf-ipcountry": "T1" }, null], [{}, null]]) {
  ok(geo.sanctionedLocationOf(req(h), { trusted: true }) === want, `a single clean Cloudflare value is served as before (${JSON.stringify(h)})`);
}

// ---- unit: the middleware
const run = (mw, r) => new Promise((resolve) => {
  const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, json(b) { resolve({ status: this.statusCode, body: b, headers: this.headers }); } };
  mw(r, res, () => resolve({ status: "next" }));
});
{
  const recorded = [];
  const logged = [];
  const mw = geo.sanctionedRegionsMiddleware({ env: {}, bodyPayment: bodyPaymentHeaders, record: (e) => recorded.push(e), log: (l) => logged.push(l) });
  const a = await run(mw, { ...req({ "cf-ipcountry": "KP" }), viaCdn: true });
  ok(a.status === 451 && a.body.charged === false && a.body.reason === "unavailable_in_region" && a.headers["cache-control"] === "no-store", "a blocked request is answered 451, charged:false, no-store");
  ok(!/sanction|ofac|treasury/i.test(JSON.stringify(a.body)), "the 451 body is neutral");
  ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }, "/health"), viaCdn: true })).status === "next", "/health answers from anywhere");
  ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }, "/terms"), viaCdn: true })).status === "next", "/terms answers from anywhere");
  ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }, "/privacy"), viaCdn: true })).status === "next", "/privacy answers from anywhere");
  for (const p of ["/dpa", "/accessibility"]) ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }, p), viaCdn: true })).status === "next", `${p} answers from anywhere (a legal page)`);
  ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }), viaCdn: false })).status === "next", "a request that did not come through the CDN is not blocked on its own header");
  ok(recorded.length === 0, "a blocked request with no payment is counted, not stored");
  await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": "e30=" }), viaCdn: true });
  await new Promise((r) => setTimeout(r, 20));
  ok(recorded.length === 1 && recorded[0].aggregate === true && recorded[0].kind === "unproven-refusal" && recorded[0].reason === "before-verify" && !("payer" in recorded[0]), "a blocked request whose payment proves no payer is passed on as an aggregate count, with no address");
  recorded.length = 0;
  // Paid route classes are never exempt; the legal pages' own assets are.
  for (const p of ["/mcp", "/v1/chat/completions", "/api/uuid", "/api/decide/execute", "/ref/whois", "/aws/uuid", "/fonts/../server.js", "/fonts/x.js", "/terms/x", "/health/x"]) {
    ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }, p), viaCdn: true })).status === 451, `${p} is refused from a blocked region (never exempt)`);
  }
  for (const p of ["/fonts/geist-400-latin.woff2", "/logo.svg", "/favicon.svg", "/favicon.ico"]) {
    ok((await run(mw, { ...req({ "cf-ipcountry": "KP" }, p), viaCdn: true })).status === "next", `${p} answers from anywhere (a legal page's asset)`);
  }
  const off = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_BLOCK: "off" } });
  ok((await run(off, { ...req({ "cf-ipcountry": "IR" }), viaCdn: true })).status === "next", "SANCTIONS_GEO_BLOCK=off turns the block off");
  const v = geo.sanctionedRegionsView({});
  ok(v.refused >= 2 && v.refusedWithPayment === 1 && v.aggregated.unverified === 1 && v.eventsRecorded === 0 && v.byCountry.KP >= 1 && v.regionHeaders === "absent", "the operator view counts refusals, the unverified payment as counted only, and says region headers are absent");
  ok(!/sanction|IR|KP|UA-/.test(logged.join(" ").replace(/\[sanctions-geo\]/g, "")), `the refusal log line names no location (${logged[0] || "none"})`);
  // An unreadable location: a paid request is refused, an unpaid one served,
  // and a request off the CDN path is never read.
  {
    const before = geo.sanctionedRegionsView({});
    const paid = await run(mw, { ...req({ "cf-ipcountry": "IR, US", "payment-signature": "e30=" }), viaCdn: true });
    ok(paid.status === 451 && paid.body.reason === "location_unreadable" && paid.body.charged === false && paid.body.error.includes(NOT_CHARGED) && paid.headers["cache-control"] === "no-store", `a paid request with a joined CF-IPCountry is refused 451 location_unreadable, charged false (${JSON.stringify(paid.body)})`);
    ok(!/sanction|ofac|treasury/i.test(JSON.stringify(paid.body)), "the unreadable-location 451 body is neutral");
    const arr = await run(mw, { ...req({ "cf-ipcountry": ["US", "IR"], "payment-signature": "e30=" }), viaCdn: true });
    ok(arr.status === 451 && arr.body.reason === "location_unreadable", "a paid request with a repeated CF-IPCountry array is refused");
    const tempo = await run(mw, { ...req({ "cf-ipcountry": "UA", "cf-region-code": "43, 30", authorization: "Payment abc" }), viaCdn: true });
    ok(tempo.status === 451 && tempo.body.reason === "location_unreadable", "a paid MPP request with a joined region code in Ukraine is refused");
    // The scheme as the gates read it: any case, any whitespace after it.
    let schemeRefused = 0;
    for (const auth of ["payment abc", "PAYMENT abc", "pAyMeNt abc", "Payment\tabc", "payment   abc"]) {
      const r = await run(mw, { ...req({ "cf-ipcountry": "IR, US", authorization: auth }), viaCdn: true });
      if (r.status === 451 && r.body.reason === "location_unreadable") schemeRefused++;
      else ok(false, `an unreadable location refuses a paid request whose scheme is written ${JSON.stringify(auth)} (${r.status})`);
    }
    ok(schemeRefused === 5, "an unreadable location refuses a paid MPP request whatever the scheme's case or spacing");
    ok((await run(mw, { ...req({ "cf-ipcountry": "IR, US", authorization: "Paymentx abc" }), viaCdn: true })).status === "next" && (await run(mw, { ...req({ "cf-ipcountry": "IR, US", authorization: "Payment" }), viaCdn: true })).status === "next", "control: `Paymentx abc` and a bare `Payment` are not a payment");
    ok(geo.isPaymentScheme("payment x") && geo.isPaymentScheme("Payment\tx") && !geo.isPaymentScheme("Paymentx y") && !geo.isPaymentScheme(undefined) && !geo.isPaymentScheme("Bearer payment x"), "isPaymentScheme: the scheme word in any case, then whitespace");
    const credits = await run(mw, { ...req({ "cf-ipcountry": "IR, US", authorization: `Bearer a402_${"q".repeat(40)}` }), viaCdn: true });
    ok(credits.status === 451 && credits.body.reason === "location_unreadable", "a prepaid credits call with a joined CF-IPCountry is refused like any paid request");
    ok((await run(mw, { ...req({ "cf-ipcountry": "IR, US" }), viaCdn: true })).status === "next", "an unpaid request with a joined CF-IPCountry is served");
    ok((await run(mw, { ...req({ "cf-ipcountry": "IR, US", "payment-signature": "e30=" }), viaCdn: false })).status === "next", "a paid request off the CDN path with a joined CF-IPCountry is served (never read)");
    ok((await run(mw, { ...req({ "cf-ipcountry": "US", "cf-region-code": "TX", "payment-signature": "e30=" }), viaCdn: true })).status === "next", "a paid request with one clean Cloudflare value is served (live control)");
    ok((await run(mw, { ...req({ "cf-ipcountry": "IR, IR" }), viaCdn: true })).body?.reason === "unavailable_in_region", "copies of one blocked country are refused as that country");
    // The same payment carried in a JSON-RPC body (/mcp, /a2a), judged once the body is parsed.
    {
      const x402 = { x402Version: 2, accepted: { network: "eip155:8453" }, payload: { signature: "0x00" } };
      const push = Buffer.from(JSON.stringify({ challenge: { method: "tempo" }, payload: { type: "hash", hash: "0x" + "ab".repeat(32) } })).toString("base64url");
      const call = (_meta) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: {}, ...(_meta ? { _meta } : {}) } });
      const both = async (headers, body, viaCdn = true) => {
        const rq = { ...req(headers, "/mcp"), viaCdn, method: "POST" };
        const first = await run(mw, rq);
        if (first.status !== "next") return { ...first, stage: "headers" };
        rq.body = body;
        return run(mw.afterBody, rq);
      };
      const at = geo.sanctionedRegionsView({}).unreadableLocation, joined = { "cf-ipcountry": "IR, US" };
      const refused = (r) => r.status === 451 && r.body.reason === "location_unreadable" && r.headers["cache-control"] === "no-store";
      const bodies = { "an MCP x402 payment": call({ "x402/payment": x402 }), "one inside a batch": [call(), call({ "x402/payment": x402 })], "an MPP credential": call({ "org.paymentauth/credential": "Payment abc" }), "an A2A payment": { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { metadata: { "x402.payment.payload": x402 } } } } };
      for (const [what, body] of Object.entries(bodies)) { const r = await both(joined, body); ok(refused(r) && r.body.charged === false, `an unreadable location refuses ${what} carried in the body (${r.status})`); }
      const moved = await both(joined, call({ "org.paymentauth/credential": `Payment ${push}` }));
      ok(refused(moved) && moved.body.transferClaimed === false && !("charged" in moved.body), "a push transfer named in the body is refused with the push wording");
      ok(refused(await both({ ...joined, authorization: `Bearer a402m_${"q".repeat(40)}` }, call())), "a tool call that spends a connected credits balance is refused like a credits key");
      ok((await both(joined, call())).status === "next" && (await both(joined, undefined)).status === "next" && (await both(joined, { params: { _meta: null, message: 7 } })).status === "next", "a body with no payment is served");
      ok((await both({ "cf-ipcountry": "US" }, bodies["an MCP x402 payment"])).status === "next" && (await both(joined, bodies["an MCP x402 payment"], false)).status === "next", "control: a readable location, and a request off the CDN path, are served");
      ok(geo.sanctionedRegionsMiddleware({ env: {} }).afterBody === undefined && /const sanctionedRegionsGate = sanctionedRegionsMiddleware\(\{\n  bodyPayment: bodyPaymentHeaders,/.test(serverSource()), "the server hands the gate its body reader, and without one there is no second look to mount");
      ok((await run(off.afterBody, { ...req(joined), viaCdn: true, body: bodies["an MCP x402 payment"] })).status === "next", "the switch turns this off too");
      const now2 = geo.sanctionedRegionsView({}).unreadableLocation;
      ok(now2.refused - at.refused === 6 && now2.served - at.served === 3, `they are counted as refused, once each (${JSON.stringify([at, now2])})`);
      before.unreadableLocation.refused += 6; before.unreadableLocation.served += 3;
    }
    const after = geo.sanctionedRegionsView({});
    ok(after.unreadableLocation.refused - before.unreadableLocation.refused === 9 && after.unreadableLocation.served - before.unreadableLocation.served === 3, `the operator view counts unreadable locations, refused and served (${JSON.stringify(after.unreadableLocation)})`);
    ok(after.refused - before.refused === 1 && after.refusedWithPayment === before.refusedWithPayment, "an unreadable location is not counted as a region refusal");
    await new Promise((r) => setTimeout(r, 20));
    recorded.length = 0;
  }
}

// ---- a Tempo push credential: the money moved before the request arrived
{
  const { Credential } = await import("mppx");
  const push = (hash) => Credential.serialize({ challenge: { id: "c1", realm: "r", method: "tempo", intent: "charge", request: { amount: "10000", currency: "0x20c0000000000000000000000000000000000000", recipient: "0x000000000000000000000000000000000000dead" } }, payload: { type: "hash", hash } });
  const H1 = `0x${"ab".repeat(32)}`, H2 = `0x${"cd".repeat(32)}`;
  ok(geo.pushCredentialHashOf({ headers: { authorization: push(H1) } }) === H1, "a push credential's transaction hash is read");
  ok(geo.pushCredentialHashOf({ headers: { authorization: "Payment x" } }) === null && geo.pushCredentialHashOf({ headers: {} }) === null, "anything else names no push transaction");
  const recorded = [];
  const senders = { [H1]: "0x1111111111111111111111111111111111111111", [H2]: null };
  const mw = geo.sanctionedRegionsMiddleware({ env: {}, record: (e) => recorded.push(e), pushSender: async (r) => senders[geo.pushCredentialHashOf(r)] ?? null, log: () => {} });
  const a = await run(mw, { ...req({ "cf-ipcountry": "IR", authorization: push(H1) }), viaCdn: true });
  ok(a.status === 451 && a.body.charged === undefined && a.body.transferClaimed === false && a.body.reason === "unavailable_in_region", "a push credential's 451 carries transferClaimed:false and no charged:false");
  ok(!a.body.error.includes(NOT_CHARGED) && /not claimed/.test(a.body.error), `the push 451 does not say nothing was charged (${a.body.error})`);
  await new Promise((r) => setTimeout(r, 20));
  ok(recorded.length === 1 && recorded[0].payer === senders[H1] && recorded[0].pushHash === H1 && recorded[0].country === "IR", "the push transfer is recorded with the sender the chain shows, keyed on its hash");
  await run(mw, { ...req({ "cf-ipcountry": "IR", authorization: push(H1) }), viaCdn: true });
  await new Promise((r) => setTimeout(r, 20));
  ok(recorded.length === 2 && recorded[1].payer === senders[H1] && recorded[1].pushHash === H1, "the same push transfer sent again is passed on again, as the same payer and hash (the store adds an attempt to its row)");
  await run(mw, { ...req({ "cf-ipcountry": "IR", authorization: push(H2) }), viaCdn: true });
  await new Promise((r) => setTimeout(r, 20));
  ok(recorded.length === 3 && recorded[2].aggregate === true && recorded[2].kind === "unproven-refusal" && !recorded[2].payer, "a push transfer whose sender the chain does not show is an aggregate count, with no address");
  // The scheme in another case or spacing is the same credential: refused as
  // a push, never told nothing was charged, and recorded.
  {
    const n0 = recorded.length;
    const variants = [push(H1).replace(/^Payment /, "payment "), push(H1).replace(/^Payment /, "PAYMENT\t"), push(H1).replace(/^Payment /, "pAyment   ")];
    ok(variants.every((v) => !v.startsWith("Payment ")) && variants.every((v) => geo.pushCredentialHashOf({ headers: { authorization: v } }) === H1), "a push credential's hash is read whatever the scheme's case or spacing");
    for (const v of variants) {
      const r = await run(mw, { ...req({ "cf-ipcountry": "IR", authorization: v }), viaCdn: true });
      ok(r.status === 451 && r.body.transferClaimed === false && r.body.charged === undefined && !r.body.error.includes(NOT_CHARGED), `a push credential written ${JSON.stringify(v.slice(0, 10))} is answered as a push transfer`);
    }
    await new Promise((r) => setTimeout(r, 20));
    ok(recorded.length === n0 + 3 && recorded.slice(n0).every((e) => e.payer === senders[H1] && e.pushHash === H1), `and each is recorded with its sender (${recorded.length - n0} of 3)`);
    const ctl = await run(mw, { ...req({ "cf-ipcountry": "IR", authorization: push(H1).replace(/^Payment /, "Paymentx ") }), viaCdn: true });
    await new Promise((r) => setTimeout(r, 20));
    ok(ctl.status === 451 && ctl.body.charged === false && recorded.length === n0 + 3, "control: `Paymentx <credential>` is not a payment: refused as unpaid, nothing recorded");
    recorded.length = n0;
  }
  // By default Syria is served: the request goes on to the payment gates.
  const H3 = `0x${"ef".repeat(32)}`;
  senders[H3] = "0x3333333333333333333333333333333333333333";
  const syDefault = await run(mw, { ...req({ "cf-ipcountry": "SY", authorization: push(H3) }), viaCdn: true });
  await new Promise((r) => setTimeout(r, 20));
  ok(syDefault.status === "next" && recorded.length === 3, "a push payment from Syria is served by default and nothing is recorded");
  // A country an operator added by choice: refused the same way, counted, never a report,
  // even when the chain shows the sender. A program country beside it is recorded as before.
  {
    const choice = [];
    const choiceMw = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" }, record: (e) => choice.push(e), pushSender: async (r) => senders[geo.pushCredentialHashOf(r)] ?? null, log: () => {} });
    const countedBefore = geo.sanctionedRegionsView({}).countedOnly.nonProgram;
    const sy = await run(choiceMw, { ...req({ "cf-ipcountry": "SY", authorization: push(H3) }), viaCdn: true });
    await new Promise((r) => setTimeout(r, 20));
    ok(sy.status === 451 && sy.body.transferClaimed === false && sy.body.reason === "unavailable_in_region" && choice.length === 0 && geo.sanctionedRegionsView({}).countedOnly.nonProgram === countedBefore + 1, "a push transfer from a country blocked by choice (SY re-added) is refused the same way, counted, and never recorded as a report");
    const ir = await run(choiceMw, { ...req({ "cf-ipcountry": "IR", authorization: push(H3) }), viaCdn: true });
    await new Promise((r) => setTimeout(r, 20));
    ok(ir.status === 451 && choice.length === 1 && choice[0].payer === senders[H3] && choice[0].country === "IR", "control: the same transfer from a program country is still recorded with its sender");
    const ua = await run(choiceMw, { ...req({ "cf-ipcountry": "UA", "cf-region-code": "43", authorization: push(`0x${"12".repeat(32)}`) }), viaCdn: true });
    await new Promise((r) => setTimeout(r, 20));
    ok(ua.status === 451 && choice.length === 2 && choice[1].aggregate === true && choice[1].kind === "unproven-refusal" && choice[1].region === "UA-43" && geo.sanctionedRegionsView({}).countedOnly.nonProgram === countedBefore + 1, "control: a paid refusal from an occupied region of Ukraine is still passed on to the record, never counted as a choice");
  }
  // The x402 payment's 451 is unchanged.
  const x = await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": "e30=" }), viaCdn: true });
  ok(x.body.charged === false && x.body.error.includes(NOT_CHARGED), "an x402 payment's 451 still says nothing was charged");
}

// ---- the server's own push reader: only a transfer that paid THIS server
// (a challenge we issued, the chain's transfer to our Tempo payTo in our
// currency) is recorded, with the chain's sender and value. A credential that
// names a transfer to anyone else, or a challenge we did not issue, is
// counted only (the probe: a stranger's transfer named from a blocked region).
{
  const { Credential, Challenge } = await import("mppx");
  const { keccak256, toBytes } = await import("viem");
  const { ourTempoPushTransfer } = await import("../src/mpp-tempo.js");
  const { TRANSFER_WITH_MEMO_TOPIC } = await import("../src/tempo-confirm.js");
  const SECRET = "geo-push-test-secret", REALM = "geo.test";
  const OURS = "0x00000000000000000000000000000000000a11ce", STRANGER = "0x00000000000000000000000000000000000beef0";
  const TOKEN = "0x20c0000000000000000000000000000000000000", OTHER_TOKEN = "0x20c0000000000000000000000000000000000009";
  const VICTIM = "0x7777777777777777777777777777777777777777", BUYER = "0x2222222222222222222222222222222222222222";
  const saved = { r: process.env.TEMPO_RECIPIENT_ADDRESS, c: process.env.TEMPO_CURRENCY };
  process.env.TEMPO_RECIPIENT_ADDRESS = OURS; process.env.TEMPO_CURRENCY = "pathusd"; // TOKEN below
  const pad = (a) => `0x${a.slice(2).padStart(64, "0")}`;
  const memoFor = (id) => `0x${keccak256(toBytes("mpp")).slice(2, 10)}01${"0".repeat(40)}${keccak256(toBytes(id)).slice(2, 16)}`;
  const minted = (recipient = OURS, currency = TOKEN, amount = "10000") => Challenge.from({ realm: REALM, method: "tempo", intent: "charge", expires: new Date(Date.now() + 300_000).toISOString(), request: { amount, currency, recipient, decimals: 6, methodDetails: { chainId: 4217 } }, secretKey: SECRET });
  const forged = (recipient = STRANGER) => ({ id: "attacker-known-challenge", realm: REALM, method: "tempo", intent: "charge", expires: new Date(Date.now() + 300_000).toISOString(), request: { amount: "10000", currency: TOKEN, recipient, methodDetails: { chainId: 4217 } } });
  const credOf = (challenge, hash) => Credential.serialize({ challenge, payload: { type: "hash", hash } });
  // The chain, by hash: each receipt holds one TransferWithMemo log.
  const chain = new Map();
  const onChain = (hash, { token = TOKEN, from, to, id, value }) => chain.set(hash, { status: "0x1", logs: [{ address: token, topics: [TRANSFER_WITH_MEMO_TOPIC, pad(from), pad(to), memoFor(id)], data: `0x${BigInt(value).toString(16).padStart(64, "0")}` }] });
  const reads = [];
  const fetchImpl = async (_u, init) => { const h = JSON.parse(init.body).params[0]; reads.push(h); return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: chain.get(h) ?? null })); };
  const reader = (r) => ourTempoPushTransfer(String(r.headers.authorization), { secretKey: SECRET, realm: REALM, rpcUrl: "http://stub", fetchImpl });
  // Rows naming a payer, apart from the aggregate counts (which name none).
  const recorded = [], aggregated = [];
  const mw = geo.sanctionedRegionsMiddleware({ env: {}, record: (e) => (e.aggregate ? aggregated : recorded).push(e), pushSender: reader, log: () => {} });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const send = async (auth) => { const a = await run(mw, { ...req({ "cf-ipcountry": "IR", authorization: auth }), viaCdn: true }); await settle(); return a; };

  // The probe: a forged challenge naming a stranger's transfer is never recorded.
  const P = `0x${"ab".repeat(32)}`;
  onChain(P, { from: VICTIM, to: STRANGER, id: "attacker-known-challenge", value: 10000 });
  const pr = await send(credOf(forged(), P));
  ok(pr.status === 451 && pr.body.transferClaimed === false && recorded.length === 0 && aggregated.length === 1 && !aggregated[0].payer, "a push credential naming a transfer to someone else (a challenge we did not issue) is refused, never a row naming an address, and counted in the aggregate");
  ok(reads.length === 0, "a challenge we did not issue is refused before any chain read");
  // A forged challenge that names OUR payTo (HMAC fails) is not recorded either.
  const F = `0x${"ac".repeat(32)}`;
  onChain(F, { from: VICTIM, to: OURS, id: "attacker-known-challenge", value: 10000 });
  await send(credOf(forged(OURS), F));
  ok(recorded.length === 0, "a challenge naming our payTo whose id does not HMAC-verify is never recorded");
  // A challenge we minted for a stranger's address (never happens, but the
  // recipient check is its own) is not recorded.
  const S = `0x${"ad".repeat(32)}`;
  const chS = minted(STRANGER);
  onChain(S, { from: VICTIM, to: STRANGER, id: chS.id, value: 10000 });
  await send(credOf(chS, S));
  ok(recorded.length === 0, "a challenge whose recipient is not our Tempo payTo is never recorded");
  // Our challenge, but the chain's transfer paid someone else or another token.
  const W = `0x${"ae".repeat(32)}`, T = `0x${"af".repeat(32)}`;
  const chW = minted(), chT = minted(OURS, OTHER_TOKEN);
  onChain(W, { from: VICTIM, to: STRANGER, id: chW.id, value: 10000 });
  onChain(T, { token: OTHER_TOKEN, from: VICTIM, to: OURS, id: chT.id, value: 10000 });
  await send(credOf(chW, W)); await send(credOf(chT, T));
  ok(recorded.length === 0, "our challenge with a transfer to someone else, or in a currency we do not offer, is never recorded");
  // The live control: our challenge, a transfer to our payTo in our currency.
  // The event carries the chain's sender and value (more than the challenge
  // asked), never the credential's own amount.
  const G = `0x${"b0".repeat(32)}`;
  const chG = minted();
  onChain(G, { from: BUYER, to: OURS, id: chG.id, value: 12345 });
  await send(credOf(chG, G));
  ok(recorded.length === 1 && recorded[0].payer === BUYER && recorded[0].pushHash === G && recorded[0].amount === "12345" && recorded[0].asset === TOKEN, `a transfer that paid this server is recorded with the chain's sender and value (${JSON.stringify(recorded[0] ? { payer: recorded[0].payer, amount: recorded[0].amount, asset: recorded[0].asset } : null)})`);
  if (saved.r === undefined) delete process.env.TEMPO_RECIPIENT_ADDRESS; else process.env.TEMPO_RECIPIENT_ADDRESS = saved.r;
  if (saved.c !== undefined) process.env.TEMPO_CURRENCY = saved.c; else delete process.env.TEMPO_CURRENCY;
}

// ---- the agent surfaces document the 451 while the block is on, and only then
{
  const { openapiSpec } = await import("../src/pages.js");
  const { llmsTxt } = await import("../src/seo.js");
  const { KIT } = await import("../src/tools/kit.js");
  const t = KIT.find((x) => x.slug === "uuid") || KIT[0];
  const opOf = () => openapiSpec("https://example.test", { [t.route]: t }).paths[t.route.split(" ")[1]]?.[t.route.split(" ")[0].toLowerCase()];
  const on451 = opOf()?.responses?.["451"]?.description || "";
  ok(/unavailable_in_region/.test(on451) && /before any payment is verified or settled/.test(on451), `/openapi.json: a paid operation documents the 451 (${t.slug})`);
  ok(/- Regions: a request from a region this service does not serve is answered `451` \(reason `unavailable_in_region`\)/.test(llmsTxt("https://example.test", {})), "/llms.txt names the 451 and its reason");
  const prior = process.env.SANCTIONS_GEO_BLOCK;
  process.env.SANCTIONS_GEO_BLOCK = "off";
  try {
    ok(!opOf()?.responses?.["451"] && !/unavailable_in_region/.test(llmsTxt("https://example.test", {})), "with the block off, neither surface names the 451");
  } finally { if (prior === undefined) delete process.env.SANCTIONS_GEO_BLOCK; else process.env.SANCTIONS_GEO_BLOCK = prior; }
}

// ---- the geo-payment gate. As the server mounts it (no `verify`: the 451 comes before any payment
// is verified), an x402 payment, signed or not, names no address: it is counted. The gate's bounds
// apply to the one payment this layer proves (a Tempo push transfer the chain shows), exercised
// below with a stand-in for that chain read.
{
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const PAY_TO = "0x000000000000000000000000000000000000dEaD";
  const accept = { scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  const TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
  const outerFile = process.env.SANCTIONS_EVENTS_FILE;
  process.env.SANCTIONS_EVENTS_FILE = join(mkdtempSync(join(tmpdir(), "geo-gate-")), "events.jsonl");
  ev.__resetSanctionsEventsForTests();
  geo.__resetSanctionedRegionsForTests();
  // The server's own record callback shape (src/server.js): an aggregate, or the proven payer's event.
  const recordGeo = ({ req: r, payer, country, region, aggregate, kind, reason }) => (aggregate
    ? ev.recordSanctionsAggregate({ kind, reason, rail: "x402", route: `${r.method} ${r.path}`, country, region })
    : ev.recordSanctionsEvent({ kind: "geo-payment", address: payer, rail: "x402", route: `${r.method} ${r.path}`, ip: r.ip, country, region }));
  ev.__resetSanctionsEventLimitsForTests();
  // The chain read stand-in: a header registered here is a transfer the chain shows.
  const proven = new Map();
  const signed = async (account) => { const h = `proof-${randomBytes(12).toString("hex")}`; proven.set(h, { payer: account.address, nonce: h }); return h; };
  const mw = geo.sanctionedRegionsMiddleware({ env: {}, log: () => {}, verify: async (r) => proven.get(r.headers?.["payment-signature"]) ?? null, record: recordGeo });
  // As the server mounts it: no verify.
  const prodMw = geo.sanctionedRegionsMiddleware({ env: {}, log: () => {}, record: recordGeo });
  const rowsOf = async () => (await ev.sanctionsEventsOperatorView({ recent: 1000 })).recent;
  const own = async () => (await rowsOf()).filter((r) => !r.aggregate);
  const aggOf = async (kind) => (await rowsOf()).filter((r) => r.aggregate && r.kind === kind);
  // 500 forged payments (a stated address, no valid signature; and the MPP form) from one client.
  const victim = privateKeyToAccount(generatePrivateKey());
  const forged = Buffer.from(JSON.stringify({ x402Version: 2, accepted: accept, payload: { signature: "0x" + "11".repeat(65), authorization: { from: victim.address, to: PAY_TO, value: "10000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "22".repeat(32) } } })).toString("base64");
  for (let i = 0; i < 500; i++) {
    const h = i % 2 ? { "payment-signature": forged } : { authorization: "Payment x" };
    await run(mw, { ...req({ "cf-ipcountry": "IR", ...h }), ip: "203.0.113.9", viaCdn: true });
  }
  await new Promise((r) => setTimeout(r, 50));
  const un = await aggOf("unproven-refusal");
  ok(ev.sanctionsReportStatus() === "clear" && (await own()).length === 0 && un.length === 1 && un[0].count === 500 && un[0].country === "IR" && un[0].address === null && !JSON.stringify(un).includes(victim.address.slice(2, 12)), `500 forged payments from a blocked region: no row naming an address, all 500 in the hour's unproven aggregate (${un[0]?.count}); the word stays clear`);
  // A payment genuinely signed by its payer, as the server sees it: before verification, so no row.
  {
    const { privateKeyToAccount: pk, generatePrivateKey: gk } = await import("viem/accounts");
    const realBuyer = pk(gk());
    const TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
    const t = Math.floor(Date.now() / 1000);
    const authorization = { from: realBuyer.address, to: PAY_TO, value: "10000", validAfter: String(t - 60), validBefore: String(t + 300), nonce: `0x${randomBytes(32).toString("hex")}` };
    const signature = await realBuyer.signTypedData({ domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: accept.asset }, types: TYPES, primaryType: "TransferWithAuthorization", message: { ...authorization, value: 10000n, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } });
    const realHdr = Buffer.from(JSON.stringify({ x402Version: 2, accepted: accept, payload: { signature, authorization } })).toString("base64");
    const before = un[0].count;
    const r = await run(prodMw, { ...req({ "cf-ipcountry": "IR", "payment-signature": realHdr }), ip: "203.0.113.30", viaCdn: true });
    await new Promise((res) => setTimeout(res, 50));
    const un2 = await aggOf("unproven-refusal");
    ok(r.status === 451 && (await own()).length === 0 && un2[0].count === before + 1 && un2[0].byReason["before-verify"] >= 1, "a genuinely signed x402 payment from a blocked region, as the server mounts the gate: refused 451, no row naming its signer, counted");
  }
  // One genuinely signed payment: one event, naming the signer.
  const buyer = privateKeyToAccount(generatePrivateKey());
  const hdr = await signed(buyer);
  await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": hdr }), ip: "203.0.113.10", viaCdn: true });
  await new Promise((r) => setTimeout(r, 50));
  let rows = await own();
  ok(rows.length === 1 && rows[0].address?.toLowerCase() === buyer.address.toLowerCase() && rows[0].country === "IR" && rows[0].attempts === 1 && ev.sanctionsReportStatus() === "due", "a payment the chain proves (the stand-in) is recorded once, naming its sender; the word reads due");
  // The same payment again: an attempt on its row, never a second row, never dropped.
  for (let i = 0; i < 3; i++) await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": hdr }), ip: "203.0.113.10", viaCdn: true });
  await new Promise((r) => setTimeout(r, 50));
  rows = await own();
  ok(rows.length === 1 && rows[0].attempts === 4, `the same payment re-sent adds an attempt each time (${rows[0]?.attempts} attempts on ${rows.length} row)`);
  // One client: at most GEO_EVENTS_PER_CLIENT_DAY rows of its own a day; the rest in the hour's aggregate.
  for (let i = 0; i < geo.GEO_EVENTS_PER_CLIENT_DAY + 4; i++) await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": await signed(privateKeyToAccount(generatePrivateKey())) }), ip: "203.0.113.11", viaCdn: true });
  await new Promise((r) => setTimeout(r, 100));
  rows = await own();
  let gAgg = await aggOf("geo-payment");
  ok(rows.filter((r) => r.ip === "203.0.113.11").length === geo.GEO_EVENTS_PER_CLIENT_DAY && gAgg.length === 1 && gAgg[0].count === 4 && gAgg[0].byReason["client-bound"] === 4 && gAgg[0].report === "rejected" && gAgg[0].country === "IR", `one client records ${geo.GEO_EVENTS_PER_CLIENT_DAY} rows a day; the other 4 are counted in the hour's geo-payment aggregate (${gAgg[0]?.count})`);
  // 120 fresh wallets rotating inside one IPv6 /64: one client. Its overflow is counted, and a
  // later genuine list hit is recorded in full (list hits share no budget with geo rows).
  const before64 = (await own()).length;
  for (let i = 0; i < 120; i++) await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": await signed(privateKeyToAccount(generatePrivateKey())) }), ip: `2001:db8:7:9:${(i + 1).toString(16)}::1`, viaCdn: true });
  await new Promise((r) => setTimeout(r, 100));
  gAgg = await aggOf("geo-payment");
  ok((await own()).length - before64 === geo.GEO_EVENTS_PER_CLIENT_DAY && gAgg[0].byReason["client-bound"] === 4 + 120 - geo.GEO_EVENTS_PER_CLIENT_DAY, `120 wallets from one /64: ${geo.GEO_EVENTS_PER_CLIENT_DAY} rows, the other ${120 - geo.GEO_EVENTS_PER_CLIENT_DAY} in the aggregate count (${gAgg[0].byReason["client-bound"] - 4})`);
  const hit = await ev.recordSanctionsEvent({ kind: "screen-hit", address: "0x" + "5e".repeat(20), rail: "x402", route: "POST /api/hash", ip: "2001:db8:7:9::99" });
  ok(hit?.kind === "screen-hit" && (await own()).some((r) => r.id === hit.id), "a genuine list hit afterwards, from the same /64, is recorded");
  // An IPv4-mapped spelling is the IPv4 client.
  const mappedBefore = (await own()).length;
  for (let i = 0; i < geo.GEO_EVENTS_PER_CLIENT_DAY + 2; i++) await run(mw, { ...req({ "cf-ipcountry": "IR", "payment-signature": await signed(privateKeyToAccount(generatePrivateKey())) }), ip: i % 2 ? "198.51.100.77" : "::ffff:198.51.100.77", viaCdn: true });
  await new Promise((r) => setTimeout(r, 100));
  ok((await own()).length - mappedBefore === geo.GEO_EVENTS_PER_CLIENT_DAY, "an IPv4 address and its IPv4-mapped spelling are one client");
  // The hourly bound: past it, new proven payments are counted in the aggregate.
  const hourGate = geo.createGeoPaymentGate({ verify: async () => ({ payer: "0x" + randomBytes(20).toString("hex"), nonce: "0x01" }), perHour: 3 });
  const outs = [];
  for (let i = 0; i < 5; i++) outs.push(await hourGate({ req: { ip: `192.0.2.${i}` }, country: "CU", region: null }));
  ok(outs.slice(0, 3).every((o) => o.payer && !o.aggregate) && outs.slice(3).every((o) => o.aggregate && o.kind === "geo-payment" && o.reason === "hour-bound" && !o.payer), "past the hourly bound, a proven payment is an aggregate count (no address), never dropped");
  rows = await own();
  // Syria is served by default: nothing refused, counted or recorded.
  const before = rows.length;
  const syServed = await run(mw, { ...req({ "cf-ipcountry": "SY", "payment-signature": await signed(privateKeyToAccount(generatePrivateKey())) }), ip: "203.0.113.12", viaCdn: true });
  await new Promise((r) => setTimeout(r, 50));
  ok(syServed.status === "next" && (await own()).length === before && geo.sanctionedRegionsView({}).countedOnly.nonProgram === 0 && !("SY" in geo.sanctionedRegionsView({}).byCountry), "a verified payment from SY is served by default: no refusal, count or record");
  // A country the operator re-added by choice, not a program: refused, counted, never reported.
  const choiceMw = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" }, log: () => {}, verify: async (r) => proven.get(r.headers?.["payment-signature"]) ?? null, record: recordGeo });
  const sy = await run(choiceMw, { ...req({ "cf-ipcountry": "SY", "payment-signature": await signed(privateKeyToAccount(generatePrivateKey())) }), ip: "203.0.113.12", viaCdn: true });
  await new Promise((r) => setTimeout(r, 50));
  ok(sy.status === 451 && (await own()).length === before && geo.sanctionedRegionsView({}).countedOnly.nonProgram === 1 && geo.sanctionedRegionsView({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" }).countries.join() === "CU,IR,KP,SY", "with SY re-added, a verified payment from SY is refused and counted, never recorded as a report");
  // File mode appends one line per event (never rewrites the file for a new one).
  const { readFileSync: rf } = await import("node:fs");
  const fileLines = rf(process.env.SANCTIONS_EVENTS_FILE, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  ok(fileLines.length === (await rowsOf()).length && fileLines.some((l) => l.aggregate && l.count === 501) && fileLines.some((l) => l.attempts === 4), "file mode holds one line per row, with the attempt and aggregate counts");
  process.env.SANCTIONS_EVENTS_FILE = outerFile;
  ev.__resetSanctionsEventsForTests();
}

// ---- a country an operator adds: recorded unless it is blocked by choice, and an occupied
// region is recorded whatever list its country is on (the reviewer's two cases).
{
  const paid = (h) => ({ ...req({ ...h, "payment-signature": "e30=" }), ip: "203.0.113.9", viaCdn: true });
  const rig = (env) => { const rows = []; return { rows, mw: geo.sanctionedRegionsMiddleware({ env, record: (e) => rows.push(e), log: () => {} }) }; };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const counted = () => geo.sanctionedRegionsView({}).countedOnly.nonProgram;
  for (const [list, headers, label] of [["CU,IR,KP,RU", { "cf-ipcountry": "RU", "cf-region": "Crimea" }, "RU on the list, Crimea filed under RU"], ["CU,IR,KP,UA", { "cf-ipcountry": "UA", "cf-region-code": "43" }, "UA on the list, region code 43"]]) {
    for (const choice of [undefined, "RU,UA"]) {
      const { rows, mw } = rig({ SANCTIONS_GEO_COUNTRIES: list, ...(choice ? { SANCTIONS_GEO_CHOICE_COUNTRIES: choice } : {}) });
      const before = counted();
      const out = await run(mw, paid(headers));
      await settle();
      ok(out.status === 451 && rows.length === 1 && rows[0].aggregate === true && rows[0].kind === "unproven-refusal" && rows[0].region === "UA-43" && counted() === before, `${label}${choice ? ", both named as a choice" : ""}: the paid refusal is recorded with its region, never counted as a choice`);
    }
  }
  {
    const { rows, mw } = rig({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE" });
    const before = counted();
    const out = await run(mw, paid({ "cf-ipcountry": "VE" }));
    await settle();
    ok(out.status === 451 && out.body.charged === false && rows.length === 1 && rows[0].country === "VE" && rows[0].region === null && rows[0].kind === "unproven-refusal" && counted() === before, "an added country on no choice list (VE): its paid refusal is recorded, as a program country's is");
    ok(geo.sanctionedRegionsView({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE" }).countriesByChoice.length === 0 && geo.sanctionedRegionsView({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE,SY" }).countriesByChoice.join() === "SY" && geo.sanctionedRegionsView({}).countriesByChoice.length === 0, "the operator view names which listed countries are counted only");
  }
  {
    const { rows, mw } = rig({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE", SANCTIONS_GEO_CHOICE_COUNTRIES: "VE" });
    const before = counted();
    const out = await run(mw, paid({ "cf-ipcountry": "VE" }));
    await settle();
    ok(out.status === 451 && out.body.charged === false && rows.length === 0 && counted() === before + 1, "the same country named in SANCTIONS_GEO_CHOICE_COUNTRIES: refused the same way, counted, not recorded");
    const ir = await run(mw, paid({ "cf-ipcountry": "IR" }));
    await settle();
    ok(ir.status === 451 && rows.length === 1 && rows[0].country === "IR" && counted() === before + 1, "CONTROL: a program country beside it is still recorded");
    const { rows: r2, mw: mw2 } = rig({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP", SANCTIONS_GEO_CHOICE_COUNTRIES: "CU,IR,KP" });
    for (const c of ["CU", "IR", "KP"]) await run(mw2, paid({ "cf-ipcountry": c }));
    await settle();
    ok(r2.length === 3 && counted() === before + 1, "a program country named on the choice list is still recorded");
    const served = await run(mw, paid({ "cf-ipcountry": "DE" }));
    ok(served.status === "next", "CONTROL: a country on no list is served, with or without the choice list");
  }
  // A listed UA or RU named a choice, whose region header cannot be read: it
  // may be an occupied region, so the paid refusal is recorded, never counted only.
  for (const [list, choice, headers, label] of [
    ["CU,IR,KP,UA", "UA", { "cf-ipcountry": "UA", "cf-region-code": "43, 30" }, "UA a choice, region code sent twice"],
    ["CU,IR,KP,UA", "UA", { "cf-ipcountry": "UA", "cf-region": [1, 2] }, "UA a choice, region name unreadable"],
    ["CU,IR,KP,RU", "RU", { "cf-ipcountry": "RU", "cf-region": [1, 2] }, "RU a choice, region name unreadable"],
  ]) {
    const { rows, mw } = rig({ SANCTIONS_GEO_COUNTRIES: list, SANCTIONS_GEO_CHOICE_COUNTRIES: choice });
    const before = counted();
    const out = await run(mw, paid(headers));
    await settle();
    ok(out.status === 451 && out.body.reason === "unavailable_in_region" && out.body.charged === false && rows.length === 1 && rows[0].aggregate === true && rows[0].kind === "unproven-refusal" && rows[0].country === list.slice(-2) && rows[0].region === null && counted() === before, `${label}: the paid refusal is recorded, never counted as a choice`);
  }
  {
    // The held Lightning invoice of the same request is a recorded geo-payment too.
    const rows = [];
    const mw = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,UA", SANCTIONS_GEO_CHOICE_COUNTRIES: "UA" }, record: (e) => rows.push(e), log: () => {}, lightningHold: async () => true });
    const ln = (h) => ({ ...req({ ...h, authorization: `L402 ${"a".repeat(40)}:${"b".repeat(64)}` }), ip: "203.0.113.9", viaCdn: true });
    const before = counted();
    const out = await run(mw, ln({ "cf-ipcountry": "UA", "cf-region-code": "43, 30" }));
    await settle();
    ok(out.status === 451 && out.body.held === true && rows.length === 1 && rows[0].kind === "geo-payment" && rows[0].reason === "held-invoice" && rows[0].country === "UA" && counted() === before, "a held Lightning invoice from a listed UA with an unreadable region is recorded, never counted as a choice");
    const rowsBefore = rows.length, countedBefore = counted();
    const rest = await run(mw, ln({ "cf-ipcountry": "UA", "cf-region-code": "30" }));
    await settle();
    ok(rest.status === 451 && rest.body.held === true && rows.length === rowsBefore && counted() === countedBefore + 1, "CONTROL: the same from the rest of a UA named a choice, its region readable, is counted only");
  }
  {
    const { rows, mw } = rig({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,UA,RU", SANCTIONS_GEO_CHOICE_COUNTRIES: "UA,RU" });
    const before = counted();
    const a = await run(mw, paid({ "cf-ipcountry": "UA", "cf-region-code": "30" }));
    const b = await run(mw, paid({ "cf-ipcountry": "RU", "cf-region": "Moscow" }));
    const c = await run(mw, paid({ "cf-ipcountry": "RU", "cf-region-code": "43, 30", "cf-region": "Moscow" }));
    await settle();
    ok([a, b, c].every((o) => o.status === 451) && rows.length === 0 && counted() === before + 3, "CONTROL: the rest of a UA or RU named a choice, its deciding headers readable, is still counted only");
    const noChoice = rig({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,UA" });
    await run(noChoice.mw, paid({ "cf-ipcountry": "UA", "cf-region-code": "43, 30" }));
    await settle();
    ok(noChoice.rows.length === 1 && noChoice.rows[0].country === "UA" && counted() === before + 3, "CONTROL: a listed UA on no choice list was recorded already, and still is");
  }
  // What the configuration reference says of an added country is what the
  // code does: only a PAID refusal is recorded, and Syria is counted only
  // without being named in SANCTIONS_GEO_CHOICE_COUNTRIES.
  {
    const { rows, mw } = rig({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE,SY" });
    const before = counted();
    const unpaid = await run(mw, { ...req({ "cf-ipcountry": "VE" }), ip: "203.0.113.9", viaCdn: true });
    await settle();
    ok(unpaid.status === 451 && rows.length === 0 && counted() === before, "an unpaid refusal from an added country is counted by country in memory and never recorded");
    const sy = await run(mw, paid({ "cf-ipcountry": "SY" }));
    await settle();
    ok(sy.status === 451 && rows.length === 0 && counted() === before + 1, "a paid refusal from a re-added Syria is counted only with SANCTIONS_GEO_CHOICE_COUNTRIES unset");
    const { readFileSync } = await import("node:fs");
    const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const reference = JSON.parse(read("docs/configuration.json"));
    const text = Object.values(reference).map((g) => g?.SANCTIONS_GEO_COUNTRIES).find((v) => typeof v === "string") ?? reference.SANCTIONS_GEO_COUNTRIES ?? "";
    const WRONG = /A refusal from an added country is recorded unless SANCTIONS_GEO_CHOICE_COUNTRIES names it/;
    const RIGHT = /A paid request refused from an added country is recorded unless the country is Syria or SANCTIONS_GEO_CHOICE_COUNTRIES names it/;
    ok(RIGHT.test(text) && !WRONG.test(text), "docs/configuration.json: an added country's record is worded as the code keeps it (paid requests; Syria counted only)");
    ok(RIGHT.test(read("docs/configuration.md")) && !WRONG.test(read("docs/configuration.md")), "docs/configuration.md carries the same sentence");
    const choiceText = Object.values(reference).map((g) => g?.SANCTIONS_GEO_CHOICE_COUNTRIES).find((v) => typeof v === "string") ?? reference.SANCTIONS_GEO_CHOICE_COUNTRIES ?? "";
    ok(/a paid request refused from Cuba, Iran or North Korea is always recorded/.test(choiceText) && !/Cuba, Iran and North Korea are always recorded/.test(choiceText), "docs/configuration.json: the choice variable says a paid refusal is what is recorded");
    // .env.example is a short generated starter file (scripts/gen-self-host-docs.js):
    // it names no sanctions setting, so it cannot say this another way.
    const example = read(".env.example").replace(/\n# ?/g, " ");
    ok(!/SANCTIONS_GEO_COUNTRIES/.test(example) && !/A refusal from a country you add is recorded/.test(example) && /leaves out CU, IR or KP/.test(text), ".env.example carries no wording of its own for it, and the reference says a list without a default no longer refuses it");
  }
}

// ---- the block's provenance: on with no way to prove a request came through the CDN, it never
// fires; the boot says so and the public word reads attention (never under FREE_MODE).
{
  const SECRET16 = "a".repeat(16);
  ok(geo.geoBlockProvenance({}) === "unproven" && geo.geoBlockProvenance({ CDN_PROXY: "on" }) === "unproven" && geo.geoBlockProvenance({ CDN_ORIGIN_SECRET: SECRET16 }) === "unproven", "the block on with CDN_PROXY or CDN_ORIGIN_SECRET unset cannot fire");
  ok(geo.geoBlockProvenance({ CDN_PROXY: "on", CDN_ORIGIN_SECRET: SECRET16 }) === "ok" && geo.geoBlockProvenance({ SANCTIONS_GEO_BLOCK: "off" }) === "off", "with both set it can; with the block off it is off");
  ok(geo.sanctionsReportWord("clear", {}) === "attention" && geo.sanctionsReportWord("unknown", {}) === "attention", "the public word reads attention while the block cannot fire");
  ok(geo.sanctionsReportWord("due", {}) === "due", "a report due still reads due");
  ok(geo.sanctionsReportWord("clear", { CDN_PROXY: "on", CDN_ORIGIN_SECRET: SECRET16 }) === "clear" && geo.sanctionsReportWord("clear", { SANCTIONS_GEO_BLOCK: "off" }) === "clear", "CONTROL: with provenance, or the block off, the word is the store's");
  ok(geo.sanctionsReportWord("clear", { FREE_MODE: "true" }) === "clear", "a FREE_MODE instance (no payments) is not paged for it");
  const lines = [];
  ok(geo.warnGeoBlockProvenance({ env: {}, log: (l) => lines.push(l) }) === "unproven" && lines.length === 1 && /CDN_PROXY or CDN_ORIGIN_SECRET is unset/.test(lines[0]), "the boot logs one warning naming the two settings");
  lines.length = 0;
  geo.warnGeoBlockProvenance({ env: { CDN_PROXY: "on", CDN_ORIGIN_SECRET: SECRET16 }, log: (l) => lines.push(l) });
  ok(lines.length === 0, "CONTROL: no warning with both set");
  const server = serverSource();
  ok(/\bwarnGeoBlockProvenance\(\);/.test(server) && /sanctionsReportWord\(sanctionsReportStatus\(\)\)/.test(server), "server.js warns at boot and publishes the word through sanctionsReportWord");
  const mount = server.slice(server.indexOf("const sanctionedRegionsGate = sanctionedRegionsMiddleware({"), server.indexOf("const sanctionedRegionsGate = sanctionedRegionsMiddleware({") + 4000);
  ok(mount.length > 100 && !/^\s*verify:/m.test(mount.slice(0, mount.indexOf("pushSender:"))) && !/verifiedGeoPayer/.test(server), "server.js mounts the regional block with no x402 verify: a payment refused before verification names no address");
}

// ---- varying the subdivision header of a whole blocked country opens no new aggregate row
{
  ev.__resetSanctionsEventLimitsForTests();
  const before = (await ev.sanctionsEventsOperatorView({ recent: 1000 })).recent.filter((r) => r.aggregate).length;
  const mw2 = geo.sanctionedRegionsMiddleware({ env: {}, log: () => {}, verify: async () => null,
    record: ({ req: r, country, region, aggregate, kind, reason }) => (aggregate ? ev.recordSanctionsAggregate({ kind, reason, rail: "x402", route: `${r.method} ${r.path}`, country, region }) : null) });
  for (let i = 0; i < 60; i++) await run(mw2, { ...req({ "cf-ipcountry": "IR", "cf-region-code": String(i).padStart(2, "0"), "payment-signature": "e30=" }), viaCdn: true });
  await new Promise((r) => setTimeout(r, 50));
  const aggRows = (await ev.sanctionsEventsOperatorView({ recent: 1000 })).recent.filter((r) => r.aggregate);
  const ir = aggRows.filter((r) => r.country === "IR");
  ok(aggRows.length - before === 1 && ir.length >= 1 && ir.some((r) => r.region === null && r.count >= 60), `60 refusals from Iran with 60 different subdivision headers: one aggregate row, no subdivision (${aggRows.length - before} new)`);
}

// ---- unit: the store
{
  ev.__resetSanctionsEventsForTests();
  ok(ev.sanctionsReportStatus() === "clear", "an empty store reads clear");
  const mon = Date.UTC(2026, 10, 23, 12); // a Monday
  ok(new Date(ev.addBusinessDays(mon)).toISOString().slice(0, 10) === "2026-12-07", "ten business days from a Monday skip two weekends");
  const a = await ev.recordSanctionsEvent({ kind: "screen-hit", address: "0xAbCdEf0000000000000000000000000000000001", rail: "x402", network: "eip155:8453", amount: "10000", route: "POST /api/x" }, { now: mon });
  ok(a && a.report === "rejected" && a.address === "0xAbCdEf0000000000000000000000000000000001" && a.dueBy.startsWith("2026-12-07"), "a screen hit is kept in full (case preserved) with its report deadline");
  const g = await ev.recordSanctionsEvent({ kind: "geo-payment", country: "ua", region: "UA-43", route: "POST /api/x" }, { now: mon });
  const g2 = await ev.recordSanctionsEvent({ kind: "geo-payment", country: "Iran", region: "Simferopol, 44.95,34.10", route: "POST /api/x" }, { now: mon });
  ok(g.country === "UA" && g.region === "UA-43" && g2.country === null && g2.region === null, "a geo event keeps a country or region only in its code form");
  await ev.markSanctionsEventsFiled({ ids: [g.id, g2.id], reference: "TEST-GEO" });
  ok(ev.sanctionsReportStatus() === "due", "an unfiled reportable event reads due");
  ev.__resetSanctionsEventsForTests();
  ok(ev.sanctionsReportStatus() === "due", "the event survives a reload from the file");
  let threw = null;
  try { await ev.markSanctionsEventsFiled({ all: true, reference: "" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 400, "marking filed needs the filing reference");
  const m = await ev.markSanctionsEventsFiled({ ids: [a.id], reference: "OFAC-RS-12345" });
  ok(m.marked === 1 && ev.sanctionsReportStatus() === "clear", "marked filed, the word reads clear");
  const old = await ev.recordSanctionsEvent({ kind: "blocked-refund", address: "Abc1base58CaseKept", amountUsd: 0.01 }, { now: Date.UTC(2014, 0, 6) });
  const dry = await ev.pruneSanctionsEvents({ now: Date.UTC(2026, 10, 24) });
  ok(dry.due === 0 && dry.removed === 0, "an unfiled reportable event past ten years is never pruned");
  await ev.markSanctionsEventsFiled({ ids: [old.id], reference: "OFAC-RS-1" });
  const dry2 = await ev.pruneSanctionsEvents({ now: Date.UTC(2026, 10, 24) });
  ok(dry2.due === 1 && dry2.removed === 0, "the prune is a dry run by default");
  const real = await ev.pruneSanctionsEvents({ now: Date.UTC(2026, 10, 24), apply: true });
  ok(real.removed === 1 && (await ev.pruneSanctionsEvents({ now: Date.UTC(2026, 10, 24) })).due === 0, "applied, it removes only events past ten years");
  ok(ev.sanctionsRetentionYears({ SANCTIONS_EVENTS_RETENTION_YEARS: "3" }) === 10, "retention never drops below ten years");
  // Held payments: two payments are two rows (each its own amount for the
  // blocked-property report); the same payment again is one row's repeat.
  {
    const t0 = Date.UTC(2026, 11, 7, 15);
    const p1 = await ev.recordSanctionsEvent({ kind: "blocked-payment", country: "CU", amountUsd: 5, route: "credits purchase", paymentRef: "pi_held_1" }, { now: t0 });
    const p2 = await ev.recordSanctionsEvent({ kind: "blocked-payment", country: "CU", amountUsd: 10, route: "credits purchase", paymentRef: "pi_held_2" }, { now: t0 + 1000 });
    const p1b = await ev.recordSanctionsEvent({ kind: "blocked-payment", country: "CU", amountUsd: 5, route: "credits purchase", paymentRef: "pi_held_1" }, { now: t0 + 2000 });
    ok(p1 && p2 && p1.id !== p2.id && p2.amountUsd === 10 && p1b.id === p1.id && p1b.attempts === 2 && p1.report === "blocked", "two held payments from one country are two blocked-property rows; the same payment again is a repeat");
  }
  let bad = null;
  try { bad = await ev.recordSanctionsEvent({ kind: "nope" }); } catch { bad = "threw"; }
  ok(bad === null, "an unknown kind is refused without throwing into the caller");
}

// ---- server: paid mode behind the CDN
const OP = "sanctions-regions-operator-token-0123456789";
const SECRET = "origin-secret-for-sanctions-test-0123";
let verifies = 0, settles = 0;
facilitator = createServer((r, res) => {
  let body = ""; r.on("data", (c) => (body += c)); r.on("end", () => {
    const reply = (s, o) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (r.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (r.url === "/verify") { verifies++; return reply(200, { isValid: false, invalidReason: "invalid_signature" }); }
    if (r.url === "/settle") { settles++; return reply(200, { success: false, errorReason: "invalid", transaction: "", network: "eip155:8453" }); }
    if (r.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, {});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = facilitator.address().port;
try {
  try {
    srv = await bootServer({
      stores: "sanctioned-regions", readyPath: "/health", timeoutMs: 180_000,
      env: { WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", FREE_MODE: "",
        FACILITATOR_URL: `http://127.0.0.1:${FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC}/rpc`,
        CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base", MPP_SECRET_KEY: "",
        X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
        CDN_PROXY: "on", CDN_ORIGIN_SECRET: SECRET, CF_IP_RANGES_EXTRA: "127.0.0.1/32,::1/128",
        AGENT402_OPERATOR_TOKEN: OP, SANCTIONS_EVENTS_FILE: join(dir, "server-events.jsonl"),
        SANCTIONS_GEO_BLOCK: "", SANCTIONS_GEO_COUNTRIES: "", A2A_ENDPOINT: "on" },
    });
  } catch (e) { fail(`server did not boot: ${e.message.slice(0, 1500)}`); }
  const B = srv.url;
  const cdn = (country) => ({ "X-Origin-Auth": SECRET, "CF-Connecting-IP": "203.0.113.9", ...(country ? { "CF-IPCountry": country } : {}) });
  const offer = await fetch(`${B}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", ...cdn("US") }, body: JSON.stringify({ text: "hi" }) });
  ok(offer.status === 402, `an unpaid call from an allowed country gets the 402 offer (got ${offer.status})`);
  const pr = JSON.parse(Buffer.from(offer.headers.get("payment-required") || "", "base64").toString() || "{}");
  const accepted = (pr.accepts || []).find((a) => a.scheme === "exact" && a.network === "eip155:8453");
  ok(!!accepted, "the offer names an exact Base accept");
  const now = Math.floor(Date.now() / 1000);
  const forged = Buffer.from(JSON.stringify({ x402Version: 2, resource: pr.resource, accepted, payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x1111111111111111111111111111111111111111", to: accepted.payTo, value: accepted.amount, validAfter: String(now - 60), validBefore: String(now + 300), nonce: "0x" + randomBytes(32).toString("hex") } } })).toString("base64");
  // A genuinely signed payment (a fresh nonce each), as a buyer's client sends it.
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const buyer = privateKeyToAccount(generatePrivateKey());
  const signedPayment = async () => {
    const authorization = { from: buyer.address, to: accepted.payTo, value: String(accepted.amount), validAfter: String(now - 60), validBefore: String(now + 300), nonce: "0x" + randomBytes(32).toString("hex") };
    const signature = await buyer.signTypedData({ domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: Number(accepted.network.split(":")[1]), verifyingContract: accepted.asset },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "TransferWithAuthorization", message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } });
    return Buffer.from(JSON.stringify({ x402Version: 2, resource: pr.resource, accepted, payload: { signature, authorization } })).toString("base64");
  };
  const paidWith = (payment, country, extra = {}) => fetch(`${B}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": payment, ...cdn(country), ...extra }, body: JSON.stringify({ text: "hi" }) });
  const payment = forged;
  const paid = (country, extra = {}) => paidWith(payment, country, extra);

  for (let i = 0; i < 20; i++) await paid("IR");
  await new Promise((r) => setTimeout(r, 100));
  ok((await (await fetch(`${B}/api/gateway-status`)).json()).sanctionsReport?.status === "clear", "forged payments from a blocked region leave the public word clear (nothing reportable recorded)");
  const blocked = await paidWith(await signedPayment(), "IR");
  const bb = await blocked.json().catch(() => ({}));
  ok(blocked.status === 451 && bb.charged === false, `a paid request from Iran through the CDN is answered 451, charged:false (got ${blocked.status})`);
  ok(verifies === 0 && settles === 0, "the blocked payment was never verified or settled");
  const ukr = await paidWith(await signedPayment(), "UA", { "cf-region-code": "43" });
  ok(ukr.status === 451 && verifies === 0, "a paid request from Crimea is answered 451 before verification");

  const control = await paid("US");
  ok(control.status !== 451 && verifies >= 1, `the same payment from an allowed country reaches /verify (live control: ${control.status}, verifies ${verifies})`);
  const before = verifies;
  const noAuth = await fetch(`${B}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": payment, "CF-IPCountry": "IR", "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify({ text: "hi" }) });
  ok(noAuth.status !== 451 && verifies > before, "a CF-IPCountry without the origin secret is ignored (not blocked by a client's own header)");

  ok((await fetch(`${B}/health`, { headers: cdn("KP") })).status === 200, "/health answers from North Korea");
  ok((await fetch(`${B}/terms`, { headers: cdn("KP") })).status === 200, "/terms answers from North Korea");
  ok((await fetch(`${B}/api/pricing`, { headers: cdn("KP") })).status === 451, "a free route is blocked too");
  // Two CF-IPCountry lines on the wire (the server joins them): a paid
  // request is refused before verification, an unpaid page is served.
  const wire = (path, headers, body) => new Promise((resolve, reject) => {
    const u = new URL(path, B);
    const r = httpRequest({ hostname: u.hostname, port: u.port, path: u.pathname, method: body ? "POST" : "GET", headers }, (res) => { let d = ""; res.on("data", (c) => { d += c; }); res.on("end", () => resolve({ status: res.statusCode, body: d })); });
    r.on("error", reject); if (body) r.write(body); r.end();
  });
  const dupBefore = verifies;
  const dup = await wire("/api/hash", { "Content-Type": "application/json", "PAYMENT-SIGNATURE": payment, ...cdn(null), "CF-IPCountry": ["US", "IR"] }, JSON.stringify({ text: "hi" }));
  ok(dup.status === 451 && JSON.parse(dup.body).reason === "location_unreadable" && verifies === dupBefore, `a paid request with two CF-IPCountry lines is refused 451 before verification (got ${dup.status})`);
  // The same payment in the body of an MCP call and an A2A message.
  const inBody = JSON.parse(Buffer.from(payment, "base64").toString());
  const rpcs = {
    "/mcp": (pay) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "memory-write", params: { key: "k", value: "v" } }, ...(pay ? { _meta: { "x402/payment": inBody } } : {}) } }),
    "/a2a": (pay) => ({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "ROLE_USER", parts: [{ data: { tool: "memory-write", input: { key: "k", value: "v" } } }], ...(pay ? { metadata: { "x402.payment.payload": inBody } } : {}) } } }),
  };
  for (const [path, body] of Object.entries(rpcs)) {
    const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "A2A-Version": "1.0", ...cdn(null) }, v0 = verifies;
    const no = await wire(path, { ...h, "CF-IPCountry": ["US", "IR"] }, JSON.stringify(body(true)));
    ok(no.status === 451 && JSON.parse(no.body).reason === "location_unreadable" && JSON.parse(no.body).charged === false && verifies === v0, `${path}: a payment in the body with two CF-IPCountry lines is refused 451 before verification (${no.status})`);
    ok((await wire(path, { ...h, "CF-IPCountry": ["US", "IR"] }, JSON.stringify(body(false)))).status === 200, `${path}: an unpaid call on that location is served`);
    ok((await wire(path, { ...h, "CF-IPCountry": "US" }, JSON.stringify(body(true)))).status === 200 && verifies > v0, `${path}: control, the same payment from one readable country reaches /verify`);
  }
  ok((await wire("/api/pricing", { ...cdn(null), "CF-IPCountry": ["US", "IR"] })).status === 200, "an unpaid request with two CF-IPCountry lines is served");

  await new Promise((r) => setTimeout(r, 100));
  const status = await (await fetch(`${B}/api/gateway-status`)).json();
  // Every refusal here came before any payment was verified: counted, never a row naming an address.
  ok(status.sanctionsReport?.status === "clear" && Object.keys(status.sanctionsReport).length === 1, `the public status reads one word, clear: nothing refused before verification is a report (${status.sanctionsReport?.status})`);
  const opView = await (await fetch(`${B}/__operator/sanctions-events.json`, { headers: { "X-Operator-Token": OP } })).json();
  ok(opView.unfiled.length === 0 && !opView.recent.some((e) => !e.aggregate), "no row names an address: not the signed payments' signer, not the forged ones' stated address");
  const unAgg = opView.recent.filter((e) => e.aggregate && e.kind === "unproven-refusal");
  const byPlace = Object.fromEntries(unAgg.map((e) => [`${e.country}|${e.region}`, e.count]));
  ok(byPlace["IR|null"] === 21 && byPlace["UA|UA-43"] === 1 && unAgg.every((e) => e.address === null), `the refused payments are counted per country or region code, with no address (${JSON.stringify(byPlace)})`);
  ok(opView.recent.every((e) => !JSON.stringify(e).includes("Crimea") && !("city" in e) && !("latitude" in e)), "no other location value is stored");
  ok(opView.geo.refusedWithPayment === 22 && opView.geo.eventsRecorded === 0 && opView.geo.aggregated.unverified === 22, `the operator view counts the 22 refused payments as counted only (${JSON.stringify(opView.geo.aggregated)})`);
  ok((await fetch(`${B}/__operator/sanctions-events.json`)).status === 404, "the events are not readable without the token");
  ok(settles === 0, "nothing was settled in this run");
} finally {
  await srv?.stop();
  facilitator.close();
}
console.log(`\n${pass} passed`);
