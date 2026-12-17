// The UK company register tools (src/tools/companies-house-kit.js), offline:
// the Companies House API answered by a stubbed fetch, plus one keyless boot.
// Pins the key handling (HTTP Basic, never in a URL; no key = 503 not-offered
// before any read, unlisted), the people fields (month and year of birth only,
// never a day; no internal person numbers), the unknown-number 404s, the
// partial-answer fields, the source's 429 as a retryable 503, the paced starts
// (src/tools/companies-house-rate.js) and that only the kit and the pace name
// the API host.
//
//   node scripts/test-companies-house.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { COMPANIES_HOUSE_TOOLS, ukCompany, ukCompanySearch, ukCompanyOfficers, ukCompanyPsc, ukCompanyFilings, takeCompanyNumber, LIMIT_MAX } from "../src/tools/companies-house-kit.js";
import { CH_API_HOST, createChPace, chBusyError, CH_STARTS_PER_WINDOW_TOTAL, CH_WINDOW_MS, CH_SOURCE_PER_WINDOW, CH_SOURCE_WINDOW_MS, _resetChPaceForTests } from "../src/tools/companies-house-rate.js";
import { COMPANIES_HOUSE_SLUGS, companiesHouseEnabled } from "../src/companies-house-switch.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { envGatedTools } from "./published-slugs.js";
import { bootPaidServer } from "./lib/paid-boot.js";
import { fileURLToPath } from "node:url";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };
const rejects = async (p, status, m) => { let e = null; try { await p; } catch (x) { e = x; } ok(e && Number(e.statusCode) === status, `${m} (got ${e?.statusCode}: ${e?.message})`); return e; };
console.warn = () => {};

const KEY = "test-key-0123";
process.env.COMPANIES_HOUSE_API_KEY = KEY;

const realFetch = globalThis.fetch;
const seen = [];
let reply = () => ({ status: 404, json: {} });
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const h = new Headers(init.headers || {});
  seen.push({ host: u.host, path: u.pathname, search: u.searchParams, auth: h.get("authorization"), url: String(url) });
  const body = reply(u);
  return new Response(JSON.stringify(body.json), { status: body.status, headers: { "content-type": "application/json", ...(body.headers || {}) } });
};
const call = async (fn, input) => { _resetChPaceForTests(); return fn(input); };

// ---- catalog envelope --------------------------------------------------------
ok(COMPANIES_HOUSE_TOOLS.length > 0 && COMPANIES_HOUSE_TOOLS.every((t) => /^GET \/api\/uk-company/.test(t.route) && t.category === "data"), "every tool is a GET under /api/uk-company*");
ok(COMPANIES_HOUSE_TOOLS.every((t) => COMPANIES_HOUSE_SLUGS.has(t.slug)) && COMPANIES_HOUSE_SLUGS.size === COMPANIES_HOUSE_TOOLS.length, "the switch lists exactly the kit's slugs");
ok(COMPANIES_HOUSE_TOOLS.every((t) => WALLET_ONLY_SLUGS.has(t.slug) && !FREE_TIER_SLUGS.has(t.slug)), "every tool reaches the network: wallet-only, never on the free tier");
ok(COMPANIES_HOUSE_TOOLS.every((t) => JSON.stringify(t.upstreamHosts) === JSON.stringify([CH_API_HOST])), "every tool declares the API host");
const company = COMPANIES_HOUSE_TOOLS.find((t) => t.slug === "company-registry") || null;
ok(company === null, "no slug collides with the existing company-registry tool");
const kitSrc = readFileSync(new URL("../src/tools/companies-house-kit.js", import.meta.url), "utf8");
ok((kitSrc.match(/upstreamHosts: \["api\.company-information\.service\.gov\.uk"\]/g) || []).length === 5, "upstreamHosts is a literal list in each definition");
const gated = new Set((await envGatedTools()).map((t) => t.slug));
ok([...COMPANIES_HOUSE_SLUGS].every((s) => gated.has(s)), "the route lists count the tools as key-gated (published-slugs envGatedTools)");
ok(companiesHouseEnabled({ COMPANIES_HOUSE_API_KEY: "k" }) && !companiesHouseEnabled({}) && !companiesHouseEnabled({ COMPANIES_HOUSE_API_KEY: "  " }), "the switch is on only with a non-blank key");

// ---- /privacy reads the switch ---------------------------------------------------
// The sentences naming Companies House (what the tools return, what they send
// it, the public-register basis) are on the page only while the tools are
// offered; the X posts and the legal basis for them stay either way.
{
  const { privacyPage } = await import("../src/privacy.js");
  const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const before = process.env.COMPANIES_HOUSE_API_KEY;
  process.env.COMPANIES_HOUSE_API_KEY = "";
  const off = text(privacyPage("https://agent402.example"));
  process.env.COMPANIES_HOUSE_API_KEY = "test-key";
  const on = text(privacyPage("https://agent402.example"));
  if (before === undefined) delete process.env.COMPANIES_HOUSE_API_KEY; else process.env.COMPANIES_HOUSE_API_KEY = before;
  ok(!/Companies House|uk-company|register entries/.test(off), "privacy: with no key the page names neither Companies House nor its tools");
  ok(/persons with significant control on the UK Companies House register/.test(on) && /send the company number or search text to the Companies House API/.test(on) && /public posts and public register entries about people/.test(on), "privacy: with the key the page names the register data, what the tools send and its legal basis");
  ok(/legitimate interest in giving access to public information, for the public posts/.test(off) && /such as posts on X/.test(off), "control: the X posts and their legal basis are on the page either way");
}

// ---- company numbers -----------------------------------------------------------
ok(takeCompanyNumber("445790") === "00445790" && takeCompanyNumber(6) === "00000006" && takeCompanyNumber("sc 1234") === "SC001234" && takeCompanyNumber("OC123456") === "OC123456", "numbers are zero-padded and upper-cased");
await rejects(call(ukCompany, { number: "../search" }), 400, "a path in the number is refused before any read");
await rejects(call(ukCompany, { number: "123456789" }), 400, "a nine-digit number is refused");
ok(seen.length === 0, "nothing was read for refused input");

// ---- profile --------------------------------------------------------------------
const PROFILE = {
  company_number: "00445790", company_name: "EXAMPLE PLC", company_status: "active", type: "plc", jurisdiction: "england-wales", date_of_creation: "1947-11-27",
  registered_office_address: { address_line_1: "1 High Street", locality: "London", postal_code: "EC1A 1AA", country: "England" },
  sic_codes: ["47110"], previous_company_names: [{ name: "OLD NAME LIMITED", effective_from: "1947-11-27", ceased_on: "1981-12-14" }],
  accounts: { accounting_reference_date: { day: "26", month: "02" }, last_accounts: { made_up_to: "2026-02-28", type: "group" }, next_made_up_to: "2027-02-26", next_due: "2027-08-26", overdue: false },
  confirmation_statement: { last_made_up_to: "2026-06-18", next_made_up_to: "2027-06-18", next_due: "2027-07-02", overdue: false },
  has_charges: false, has_insolvency_history: false, etag: "x", links: { self: "/company/00445790" },
};
reply = (u) => (u.pathname === "/company/00445790" ? { status: 200, json: PROFILE } : { status: 404, json: {} });
const prof = await call(ukCompany, { number: "445790" });
const req0 = seen.at(-1);
ok(req0.host === CH_API_HOST && req0.path === "/company/00445790", "the profile reads /company/<number> on the API host");
ok(req0.auth === `Basic ${Buffer.from(`${KEY}:`).toString("base64")}` && !req0.url.includes(KEY), "HTTP Basic with the key as the user name and an empty password; the key is never in the URL");
ok(prof.company.name === "EXAMPLE PLC" && prof.company.accounts.nextDue === "2027-08-26" && prof.company.confirmationStatement.nextDue === "2027-07-02" && prof.company.sicCodes[0] === "47110", "the profile carries name, accounts and confirmation statement due dates and SIC codes");
ok(prof.company.accounts.referenceDate.day === 26 && prof.company.accounts.referenceDate.month === 2 && prof.company.registeredOffice.postalCode === "EC1A 1AA", "the reference date and registered office are read");
ok(prof.company.sourceUrl === "https://find-and-update.company-information.service.gov.uk/company/00445790" && /Companies House/.test(prof.source), "the answer names the source and links the register page");
await rejects(call(ukCompany, { number: "99999998" }), 404, "an unknown number is a 404 (never charged)");
reply = () => ({ status: 200, json: { error: "x" } });
await rejects(call(ukCompany, { number: "1" }), 502, "a 200 without company_number is the source not answering (502)");

// ---- officers: people fields --------------------------------------------------------
const OFFICERS = {
  links: { self: "/company/00445790/officers" }, total_results: 3, active_count: 2, resigned_count: 1, inactive_count: 0,
  items: [
    { name: "DOE, Jane", officer_role: "director", appointed_on: "2020-01-01", nationality: "British", country_of_residence: "United Kingdom", occupation: "Director",
      date_of_birth: { day: 17, month: 3, year: 1963 }, person_number: "115149590001", address: { premises: "1", address_line_1: "High Street", locality: "London", postal_code: "EC1A 1AA" },
      links: { self: "/company/00445790/appointments/abc", officer: { appointments: "/officers/xyz/appointments" } }, etag: "e" },
    { name: "ROE, Sam", officer_role: "secretary", appointed_on: "2021-02-02", address: { address_line_1: "High Street" } },
    { name: "EXAMPLE SECRETARIES LIMITED", officer_role: "corporate-secretary", appointed_on: "2022-03-03", identification: { legal_form: "Limited Company", registration_number: "01234567" } },
  ],
};
reply = (u) => (u.pathname === "/company/00445790/officers" ? { status: 200, json: OFFICERS } : { status: 404, json: {} });
const off = await call(ukCompanyOfficers, { number: "00445790", limit: 2 });
const offReq = seen.at(-1);
const corpOff = (await call(ukCompanyOfficers, { number: "00445790", limit: 3 })).officers[2];
ok(corpOff.identification?.registrationNumber === "01234567" && corpOff.birthMonth === null, "a corporate officer carries its registration details and no birth fields");
ok(!offReq.search.has("filter") && offReq.search.get("items_per_page") === "2" && offReq.search.get("start_index") === "0", "officers are read with the API's published parameters only (no filter), paged");
const jane = off.officers[0];
ok(jane.birthMonth && jane.birthMonth.month === 3 && jane.birthMonth.year === 1963 && !("day" in jane.birthMonth), "an officer's birth is month and year only, even when the source sent a day");
const offText = JSON.stringify(off);
ok(!offText.includes("115149590001") && !offText.includes("/officers/xyz") && !offText.includes("appointments/abc") && !/"day":17/.test(offText), "no person number, appointment link or day of birth reaches the answer");
ok(off.returned === 2 && off.matched === 3 && off.truncated === true && off.nextStart === 2 && off.counts.resigned === 1, "a capped officer list says so in fields, with the next page's start");
// Resigned officers come back from the register on the same pages; a current
// list drops them here, and includeResigned (the control) keeps every row.
const MIXED = {
  links: { self: "/company/00445790/officers" }, total_results: 4, active_count: 2, resigned_count: 2, inactive_count: 0,
  items: [
    { name: "CURRENT ONE LIMITED", officer_role: "corporate-director", appointed_on: "2020-01-01" },
    { name: "GONE ONE LIMITED", officer_role: "corporate-director", appointed_on: "2010-01-01", resigned_on: "2015-01-01" },
    { name: "CURRENT TWO LIMITED", officer_role: "corporate-secretary", appointed_on: "2021-01-01" },
    { name: "GONE TWO LIMITED", officer_role: "corporate-secretary", appointed_on: "2011-01-01", resigned_on: "2016-01-01" },
  ],
};
reply = (u) => (u.pathname === "/company/00445790/officers" ? { status: 200, json: { ...MIXED, items: MIXED.items.slice(Number(u.searchParams.get("start_index")), Number(u.searchParams.get("start_index")) + Number(u.searchParams.get("items_per_page"))) } } : { status: 404, json: {} });
const cur = await call(ukCompanyOfficers, { number: "00445790" });
ok(cur.officers.map((o) => o.name).join("|") === "CURRENT ONE LIMITED|CURRENT TWO LIMITED" && cur.officers.every((o) => o.resignedOn === null), "a current list drops every row with resigned_on");
ok(cur.complete === true && cur.matched === 2 && cur.nextStart === null && cur.totalOnRegister === 4, "a current list that read every register row is complete");
const allRows = await call(ukCompanyOfficers, { number: "00445790", includeResigned: "true" });
ok(!seen.at(-1).search.has("filter") && allRows.officers.length === 4 && allRows.officers.filter((o) => o.resignedOn).length === 2 && allRows.complete === true, "control: includeResigned keeps the resigned rows");
const p1 = await call(ukCompanyOfficers, { number: "00445790", limit: 2 });
ok(p1.officers.length === 1 && p1.officers[0].name === "CURRENT ONE LIMITED" && p1.nextStart === 2 && p1.truncated === true && p1.matched === 2, "a current page counts the register's rows: two read, one kept, the next page starts after both");
const p2 = await call(ukCompanyOfficers, { number: "00445790", limit: 2, start: 2 });
ok(p2.officers.length === 1 && p2.officers[0].name === "CURRENT TWO LIMITED" && p2.nextStart === null && p2.complete === true, "the last current page holds the remaining current officer and ends the list");
reply = () => ({ status: 200, json: { items: [], links: {}, total_results: 0, etag: "" } });
await rejects(call(ukCompanyOfficers, { number: "99999998" }), 404, "the register's empty, linkless list for an unknown number is a 404");
reply = () => ({ status: 200, json: { items: [], links: { self: "/company/00000006/officers" }, total_results: 0 } });
const none = await call(ukCompanyOfficers, { number: "6" });
ok(none.officers.length === 0 && none.complete === true, "control: a real company with no current officers answers an empty, complete list");
await rejects(call(ukCompanyOfficers, { number: "1", limit: LIMIT_MAX + 1 }), 400, `a limit over ${LIMIT_MAX} is refused`);

// ---- persons with significant control -------------------------------------------------
const PSC = {
  links: { self: "/company/00519500/persons-with-significant-control" }, total_results: 3, active_count: 3, ceased_count: 0,
  items: [
    { kind: "individual-person-with-significant-control", name: "Mr John Smith", nationality: "British", country_of_residence: "England", date_of_birth: { day: 2, month: 5, year: 1970 },
      natures_of_control: ["ownership-of-shares-25-to-50-percent"], notified_on: "2016-04-06", address: { address_line_1: "High Street" }, links: { self: "/x" } },
    { kind: "corporate-entity-person-with-significant-control", name: "Holding Limited", natures_of_control: ["voting-rights-75-to-100-percent"], notified_on: "2016-04-06",
      identification: { legal_form: "Limited By Shares", registration_number: "00243011", country_registered: "England" } },
    { kind: "super-secure-person-with-significant-control", description: "super-secure-persons-with-significant-control", name: "should not appear", ceased: false },
  ],
};
reply = (u) => (u.pathname === "/company/00519500/persons-with-significant-control" ? { status: 200, json: PSC } : { status: 404, json: {} });
const psc = await call(ukCompanyPsc, { number: "519500" });
const [ind, corp, secure] = psc.persons;
ok(ind.birthMonth.month === 5 && ind.birthMonth.year === 1970 && !("day" in ind.birthMonth) && ind.nationality === "British", "an individual PSC: nationality and month and year of birth, never a day");
ok(corp.identification.registrationNumber === "00243011" && !("birthMonth" in corp), "a corporate PSC carries its registration details and no birth fields");
ok(secure.statement && !("name" in secure) && !JSON.stringify(psc).includes("should not appear"), "a protected PSC is answered as the register shows it, with no name");
ok(psc.complete === true && psc.counts.active === 3, "a whole PSC list is complete");
// The description says what each kind of row carries: a protected row has no
// name, so it may not promise one for every row (the rows above are the proof).
const pscDesc = COMPANIES_HOUSE_TOOLS.find((t) => t.slug === "uk-company-psc").description;
ok(!/Each has its kind \([^)]*\), name/.test(pscDesc) && /protected person's row carries the register's statement in place of a name/.test(pscDesc), "the PSC description promises a name only for rows that carry one");
// The published examples name no person: every officer and controller in them is a body.
const exRows = COMPANIES_HOUSE_TOOLS.flatMap((t) => [...(t.discovery.output.example.officers || []), ...(t.discovery.output.example.persons || [])]);
ok(exRows.length === 2 && exRows.every((r) => r.birthMonth == null && !/^individual/.test(r.kind || "") && !/^(?:director|secretary|llp-member|llp-designated-member)$/.test(r.role || "")), "the published officer and PSC examples are bodies, never a person");

// ---- search and filings ----------------------------------------------------------------
reply = (u) => (u.pathname === "/search/companies" ? { status: 200, json: { total_results: 356, items: [{ company_number: "00445790", title: "EXAMPLE PLC", company_status: "active", company_type: "plc", date_of_creation: "1947-11-27", address_snippet: "1 High Street, London" }] } } : { status: 404, json: {} });
const s = await call(ukCompanySearch, { q: "example & co", limit: 1 });
ok(seen.at(-1).search.get("q") === "example & co" && s.companies[0].number === "00445790" && s.matched === 356 && s.truncated === true && s.nextStart === 1, "search encodes the query and marks a page of a longer result");
await rejects(call(ukCompanySearch, { q: " " }), 400, "an empty search is refused");
reply = () => ({ status: 200, json: { total_results: 0 } });
await rejects(call(ukCompanySearch, { q: "x" }), 502, "a search answer without items is the source not answering (502)");
reply = (u) => (u.pathname === "/company/00445790/filing-history" ? { status: 200, json: { total_count: 55, items: [{ transaction_id: "MzUz", type: "AA", date: "2026-07-25", category: "accounts", description: "accounts-with-accounts-type-group", description_values: { made_up_date: "2026-02-28" }, pages: 236, links: { document_metadata: "https://document-api.example/doc" } }] } } : { status: 404, json: {} });
const f = await call(ukCompanyFilings, { number: "00445790", category: "accounts", limit: 1 });
ok(seen.at(-1).search.get("category") === "accounts" && f.filings[0].documentUrl === "https://find-and-update.company-information.service.gov.uk/company/00445790/filing-history/MzUz/document?format=pdf&download=0" && f.matched === 55, "filings: the category filter, a public document link and the total");
await rejects(call(ukCompanyFilings, { number: "1", category: "everything" }), 400, "an unknown filing category is refused");
// An officer appointment's filing carries the person's name and full date of
// birth in its values; the answer passes on its type and dates and neither the
// name nor any part of the birth date. The accounts filing above is the control:
// its made-up date is passed on.
reply = (u) => (u.pathname === "/company/00445790/filing-history" ? { status: 200, json: { total_count: 2, items: [
  { transaction_id: "QVBQ", type: "AP01", date: "2026-03-02", category: "officers", subcategory: "appointments", description: "appointment-of-director-company-with-name-date", description_values: { officer_name: "Ms Jane Example SMITH", appointment_date: "2026-03-01", date_of_birth: "1970-05-17" }, pages: 2 },
  { transaction_id: "UFND", type: "PSC01", date: "2026-03-03", category: "persons-with-significant-control", description: "notification-of-a-person-with-significant-control", description_values: { psc_name: "Mr John EXAMPLE", notification_date: "2026-03-01", date_of_birth: { day: 17, month: 5, year: 1970 } }, pages: 2 },
  { transaction_id: "TEdD", type: "288a", date: "2001-01-02", category: "officers", description: "legacy", description_values: { description: "New director appointed: John Example" }, pages: 1 },
  { transaction_id: "U0gw", type: "SH01", date: "2026-04-01", category: "capital", description: "capital-allotment-shares", description_values: { date: "2026-03-30", capital: [{ figure: "1,000", currency: "GBP", holder: "J Smith" }] }, pages: 3 },
] } } : { status: 404, json: {} });
{
  const p = await call(ukCompanyFilings, { number: "00445790", limit: 4 });
  const [ap, psc, legacy, cap] = p.filings;
  const all = JSON.stringify(p.filings);
  ok(!/SMITH|EXAMPLE|John|1970|"day"|"05-17"|officer_name|psc_name|date_of_birth/.test(all), `filings: no officer or person name and no part of a date of birth is passed on (${all.slice(0, 160)})`);
  ok(ap.descriptionValues?.appointment_date === "2026-03-01" && psc.descriptionValues?.notification_date === "2026-03-01" && ap.type === "AP01", "filings: an appointment keeps its type and dates");
  ok(legacy.descriptionValues === null, "filings: an older filing's free text, which can name a person, is not passed on");
  ok(JSON.stringify(cap.descriptionValues) === JSON.stringify({ date: "2026-03-30", capital: [{ figure: "1,000", currency: "GBP" }] }), "filings: share capital keeps its figure and currency only");
  ok(f.filings[0].descriptionValues?.made_up_date === "2026-02-28", "control: an accounts filing's made-up date is passed on");
}

// ---- the source's limit, and no key -----------------------------------------------------
reply = () => ({ status: 429, json: {} });
const lim = await rejects(call(ukCompany, { number: "1" }), 503, "the source's 429 is a retryable 503");
ok(Number(lim.retryAfter) > 0, `...with Retry-After (${lim.retryAfter})`);
delete process.env.COMPANIES_HOUSE_API_KEY;
const before = seen.length;
const off503 = await rejects(call(ukCompany, { number: "1" }), 503, "with no key a call is 503 not-offered");
ok(off503.notOffered === true && seen.length === before, "...and nothing is read");
process.env.COMPANIES_HOUSE_API_KEY = KEY;

// ---- the pace ------------------------------------------------------------------------------
ok(CH_STARTS_PER_WINDOW_TOTAL * (CH_SOURCE_WINDOW_MS / CH_WINDOW_MS) <= CH_SOURCE_PER_WINDOW * 0.85, "the steady pace stays well under the source's 600 in five minutes");
{
  let t = 0;
  const pace = createChPace({ perSecond: 3, windowMs: 1000, maxWaitMs: 400, now: () => t, callerOf: () => "a", leftSignalOf: () => null, paidOf: () => false, pendingOf: () => null, armedOf: () => false });
  const starts = [];
  for (let i = 0; i < 3; i++) await pace.paced(async () => starts.push(i));
  ok(starts.length === 3, "starts inside the window's allowance run at once");
  let err = null;
  try { await pace.paced(async () => starts.push(3)); } catch (e) { err = e; }
  ok(err && err.statusCode === 503 && err.retryAfter > 0 && /Companies House is busy/.test(err.message) && starts.length === 3, "a start the window cannot fit in its wait is the pace's own 503, naming Companies House, nothing read");
  t = 1001;
  await pace.paced(async () => starts.push(4));
  ok(starts.length === 4, "control: once the window rolls the next start runs");
  ok(chBusyError().attribution === "ours", "the busy refusal is attributed to this server, not the source");
}

// ---- only the kit and the pace name the host ---------------------------------------------------
{
  const allowed = new Set(["src/tools/companies-house-kit.js", "src/tools/companies-house-rate.js"]);
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== "generated") walk(p); continue; }
      if (!p.endsWith(".js")) continue;
      const rel = p.slice(p.indexOf("src/"));
      if (!allowed.has(rel) && readFileSync(p, "utf8").includes(CH_API_HOST)) offenders.push(rel);
    }
  };
  walk(fileURLToPath(new URL("../src", import.meta.url)));
  ok(offenders.length === 0, `only the kit and its pace name the API host (others: ${offenders.join(", ") || "none"})`);
}

// ---- a keyless boot: unlisted and 503 ahead of payment -----------------------------------------
{
  globalThis.fetch = realFetch;
  const srv = await bootPaidServer({ label: "companies-house", env: { COMPANIES_HOUSE_API_KEY: "" } });
  try {
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const slugs = new Set((pricing.endpoints || []).map((e) => e.slug));
    ok(slugs.size > 300 && [...COMPANIES_HOUSE_SLUGS].every((s) => !slugs.has(s)), "with no key no tool is listed on /api/pricing");
    const r = await fetch(`${srv.url}/api/uk-company?number=00445790`);
    const b = await r.json();
    ok(r.status === 503 && b.error === "not-offered" && b.slug === "uk-company" && !r.headers.get("payment-required"), `with no key the route answers a free 503 not-offered, no payment challenge (got ${r.status})`);
    const ctl = await fetch(`${srv.url}/api/company-registry?country=FR&q=552081317`);
    ok(ctl.status === 402, `control: a listed paid tool still answers its 402 (got ${ctl.status})`);
  } finally { await srv.stop(); }
}

console.log(`OK: ${pass} passed`);
process.exit(0);
