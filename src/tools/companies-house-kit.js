// UK company register lookups on the Companies House public data API
// (api.company-information.service.gov.uk): a company's profile, a search by
// name, its officers, its persons with significant control and its filing
// history. One upstream read per call, paced under the API's own limit
// (src/tools/companies-house-rate.js).
//
// TERMS (read 2026-12-12). Companies House: "We impose no rules or
// requirements on how the information on the public register is used";
// commercial reuse is allowed, and the reuser stays responsible for data
// protection law. The API needs a key (HTTP Basic, the key as the user name
// and an empty password) and allows 600 requests in five minutes per key.
// Offered only while COMPANIES_HOUSE_API_KEY is set (src/companies-house-switch.js).
//
// PEOPLE. Officers and persons with significant control are personal data on
// a public register. These tools answer only what the register publishes for
// them, and less: a name, role, appointment and resignation dates,
// nationality, country of residence, occupation, the service address the
// register shows, and the month and year of birth (the register publishes no
// day, and a day is never passed on even if one arrived). The register's
// internal person numbers and appointment links are not passed on. A protected
// (super-secure) person with significant control is answered as the register
// shows it: the kind and the statement, with no name. The filing history
// names no person: a filing's values are passed on only from a list of
// non-personal keys (dates, share capital, a charge number, the registered
// office's old and new address), so an appointment or a change of a
// person's details answers its type and dates without the officer's or
// person's name or date of birth (filingValues below).
import { getJson } from "./enrich-kit.js";
import { partialFields } from "../partial-answer.js";
import { sourceField } from "./source-field.js";
import { markResaleCleared } from "../resale-terms.js";
import { underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { chPaced, CH_API_HOST } from "./companies-house-rate.js";
import { companiesHouseKey, companiesHouseNotOffered } from "../companies-house-switch.js";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const API = `https://${CH_API_HOST}`;
const SITE = "https://find-and-update.company-information.service.gov.uk";
const UPSTREAM = "Companies House";
export const CH_LICENSE = Object.freeze({
  source: "Companies House public register (UK)",
  sourceSite: "https://find-and-update.company-information.service.gov.uk",
});

export const LIMIT_MAX = 100;
const LIMIT_DEFAULT = 25;
const START_MAX = 10_000;
const NUMBER_MAX = 8;

const str = (v) => (typeof v === "string" && v.trim() !== "" ? v : null);
const bool = (v) => (typeof v === "boolean" ? v : null);
const int = (v) => (Number.isInteger(v) ? v : null);

/** A company number as the register writes it: eight characters, digits
 *  zero-padded; a two-letter prefix (SC, NI, OC, ...) keeps six digits. */
export function takeCompanyNumber(raw) {
  const given = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  if (given.length > NUMBER_MAX) throw bad(`"number" is at most ${NUMBER_MAX} characters`);
  const s = given.replace(/\s+/g, "").toUpperCase();
  if (/^\d{1,8}$/.test(s)) return s.padStart(8, "0");
  const m = /^([A-Z]{2})(\d{1,6})$/.exec(s);
  if (m) return m[1] + m[2].padStart(6, "0");
  if (/^[A-Z0-9]{8}$/.test(s)) return s;
  throw bad('"number" must be a UK company number: up to 8 digits (00445790), or two letters and up to 6 digits (SC123456)');
}
function takeLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return LIMIT_DEFAULT;
  const n = typeof raw === "number" ? raw : /^\d{1,3}$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > LIMIT_MAX) throw bad(`"limit" must be a whole number from 1 to ${LIMIT_MAX}`);
  return n;
}
function takeStart(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = typeof raw === "number" ? raw : /^\d{1,5}$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > START_MAX) throw bad(`"start" must be a whole number from 0 to ${START_MAX}`);
  return n;
}
function takeFlag(raw, name) {
  if (raw === undefined || raw === null || raw === "") return false;
  if (raw === true || raw === "true" || raw === "1") return true;
  if (raw === false || raw === "false" || raw === "0") return false;
  throw bad(`"${name}" must be true or false`);
}
const FILING_CATEGORIES = Object.freeze(["accounts", "address", "annual-return", "capital", "change-of-name", "confirmation-statement", "incorporation", "liquidation", "miscellaneous", "mortgage", "officers", "resolution", "persons-with-significant-control", "insolvency", "gazette", "dissolution"]);
function takeCategory(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const c = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!FILING_CATEGORIES.includes(c)) throw bad(`"category" must be one of ${FILING_CATEGORIES.join(", ")}`);
  return c;
}

/** One paced, authenticated read. A 404 is returned to the caller to judge. */
async function read(path) {
  const key = companiesHouseKey();
  if (!key) throw companiesHouseNotOffered();
  const auth = `Basic ${Buffer.from(`${key}:`).toString("base64")}`;
  try {
    return await chPaced(() => getJson(`${API}${path}`, UPSTREAM, { Authorization: auth }));
  } catch (err) {
    // The source's own rate limit: retryable, with the window's tail as the wait.
    if (err?.statusCode === 503 && !err.retryAfter) err.retryAfter = 30;
    throw err;
  }
}
const notFound = (number) => bad(`No company with number ${number} is on the Companies House register.`, 404);

const address = (a) => {
  if (!a || typeof a !== "object") return null;
  const lines = [a.care_of && `c/o ${a.care_of}`, a.po_box && `PO Box ${a.po_box}`, a.premises, a.address_line_1, a.address_line_2].filter((x) => typeof x === "string" && x.trim());
  return { lines, locality: str(a.locality), region: str(a.region), postalCode: str(a.postal_code), country: str(a.country) };
};
/** Month and year of birth only: a day is never passed on. */
const birthMonth = (d) => (d && typeof d === "object" && int(d.year) ? { month: int(d.month), year: int(d.year) } : null);
const companyUrl = (number) => `${SITE}/company/${number}`;

export function companyProfile(c) {
  const acc = c.accounts && typeof c.accounts === "object" ? c.accounts : {};
  const cs = c.confirmation_statement && typeof c.confirmation_statement === "object" ? c.confirmation_statement : null;
  const ard = acc.accounting_reference_date;
  return {
    number: String(c.company_number),
    name: str(c.company_name),
    status: str(c.company_status),
    statusDetail: str(c.company_status_detail),
    type: str(c.type),
    subtype: str(c.subtype),
    jurisdiction: str(c.jurisdiction),
    incorporatedOn: str(c.date_of_creation),
    ceasedOn: str(c.date_of_cessation),
    registeredOffice: address(c.registered_office_address),
    registeredOfficeInDispute: bool(c.registered_office_is_in_dispute),
    sicCodes: Array.isArray(c.sic_codes) ? c.sic_codes.filter((x) => typeof x === "string") : [],
    previousNames: Array.isArray(c.previous_company_names)
      ? c.previous_company_names.filter((p) => p && typeof p === "object").map((p) => ({ name: str(p.name), from: str(p.effective_from), to: str(p.ceased_on) }))
      : [],
    accounts: {
      referenceDate: ard && typeof ard === "object" ? { day: Number(ard.day) || null, month: Number(ard.month) || null } : null,
      lastMadeUpTo: str(acc.last_accounts?.made_up_to),
      lastType: str(acc.last_accounts?.type),
      nextMadeUpTo: str(acc.next_made_up_to),
      nextDue: str(acc.next_due),
      overdue: bool(acc.overdue),
    },
    confirmationStatement: cs ? { lastMadeUpTo: str(cs.last_made_up_to), nextMadeUpTo: str(cs.next_made_up_to), nextDue: str(cs.next_due), overdue: bool(cs.overdue) } : null,
    hasCharges: bool(c.has_charges),
    hasInsolvencyHistory: bool(c.has_insolvency_history),
    sourceUrl: companyUrl(String(c.company_number)),
  };
}
/** The input checks of uk-company, run before payment and before any source is read. */
function readUkCompanyInput(input) {
  const number = takeCompanyNumber(input?.number);
  return { number };
}

export async function ukCompany(input) {
  const { number } = readUkCompanyInput(input);
  const { status, data } = await read(`/company/${number}`);
  if (status === 404) throw notFound(number);
  sourceField(data, "company_number", "text", UPSTREAM);
  return { found: true, company: companyProfile(data), ...CH_LICENSE, fetchedAt: new Date().toISOString() };
}
/** The input checks of uk-company-search, run before payment and before any source is read. */
function readUkCompanySearchInput(input) {
  const q = typeof input?.q === "string" ? input.q.trim() : "";
  if (!q) throw bad('Missing "q": a company name, or part of one');
  if (q.length > 160) throw bad('"q" is capped at 160 characters');
  const limit = takeLimit(input?.limit);
  const start = takeStart(input?.start);
  return { q, limit, start };
}

export async function ukCompanySearch(input) {
  const { q, limit, start } = readUkCompanySearchInput(input);
  const { status, data } = await read(`/search/companies?q=${encodeURIComponent(q)}&items_per_page=${limit}&start_index=${start}`);
  const rows = status === 404 ? [] : sourceField(data, "items", "list", UPSTREAM);
  const total = status === 404 ? 0 : int(data?.total_results) ?? rows.length;
  const companies = rows.filter((r) => r && typeof r === "object" && typeof r.company_number === "string").slice(0, limit).map((r) => ({
    number: r.company_number,
    name: str(r.title),
    status: str(r.company_status),
    type: str(r.company_type),
    incorporatedOn: str(r.date_of_creation),
    ceasedOn: str(r.date_of_cessation),
    address: str(r.address_snippet),
    sourceUrl: companyUrl(r.company_number),
  }));
  return { query: q, start, companies, ...paging(start, companies.length, total), ...CH_LICENSE, fetchedAt: new Date().toISOString() };
}

/** The partial-answer fields for a page from `start`, with the next page's start. */
function paging(start, returned, total) {
  const remaining = Math.max(total - start, 0);
  return { ...partialFields(remaining, returned), totalOnRegister: total, nextStart: start + returned < total && returned > 0 ? start + returned : null };
}

/** Paging for current officers only: the register's rows from `start` are read
 *  `read` at a time and the resigned ones dropped, so the next page starts after
 *  the rows read, and the count that matched is the register's current-officer
 *  count on a first page (a later page cannot know how many remain). */
function currentPaging(start, read, returned, total, activeCount) {
  const more = start + read < total;
  const matched = !more ? returned : Math.max(returned + 1, start === 0 && activeCount !== null ? activeCount : 0);
  return { ...partialFields(matched, returned), totalOnRegister: total, nextStart: more && read > 0 ? start + read : null };
}

/** A corporate officer's or owner's registration details, as the register gives them. */
const corporateId = (i) => ({ legalForm: str(i.legal_form), legalAuthority: str(i.legal_authority), countryRegistered: str(i.country_registered), placeRegistered: str(i.place_registered), registrationNumber: str(i.registration_number) });
export function officerRow(o) {
  return {
    name: str(o.name),
    role: str(o.officer_role),
    appointedOn: str(o.appointed_on),
    resignedOn: str(o.resigned_on),
    nationality: str(o.nationality),
    countryOfResidence: str(o.country_of_residence),
    occupation: str(o.occupation),
    birthMonth: birthMonth(o.date_of_birth),
    serviceAddress: address(o.address),
    ...(o.identification && typeof o.identification === "object" ? { identification: corporateId(o.identification) } : {}),
  };
}
/** The input checks of uk-company-officers, run before payment and before any source is read. */
function readUkCompanyOfficersInput(input) {
  const number = takeCompanyNumber(input?.number);
  const limit = takeLimit(input?.limit);
  const start = takeStart(input?.start);
  const includeResigned = takeFlag(input?.includeResigned, "includeResigned");
  return { number, limit, start, includeResigned };
}

export async function ukCompanyOfficers(input) {
  const { number, limit, start, includeResigned } = readUkCompanyOfficersInput(input);
  // The API's published parameters have no status filter, so every page holds
  // current and resigned officers alike; a resigned one (resigned_on set) is
  // dropped here unless the caller asked for them. `start` and nextStart count
  // the register's rows, so a page can hold fewer officers than `limit`.
  const { status, data } = await read(`/company/${number}/officers?items_per_page=${limit}&start_index=${start}`);
  // The register answers an unknown number with an empty list and no links.
  if (status === 404 || (data && typeof data === "object" && !data.links?.self && !(int(data.total_results) > 0))) throw notFound(number);
  const rows = sourceField(data, "items", "list", UPSTREAM).filter((r) => r && typeof r === "object").slice(0, limit);
  const kept = includeResigned ? rows : rows.filter((r) => !str(r.resigned_on));
  const officers = kept.map(officerRow);
  const total = int(data.total_results) ?? rows.length;
  return {
    number, includeResigned, start, officers,
    ...(includeResigned ? paging(start, officers.length, total) : currentPaging(start, rows.length, officers.length, total, int(data.active_count))),
    counts: { active: int(data.active_count), resigned: int(data.resigned_count), inactive: int(data.inactive_count) },
    sourceUrl: `${companyUrl(number)}/officers`,
    ...CH_LICENSE, fetchedAt: new Date().toISOString(),
  };
}

const PSC_SECURE = "super-secure-person-with-significant-control";
export function pscRow(p) {
  const kind = str(p.kind);
  const base = { kind, notifiedOn: str(p.notified_on), ceasedOn: str(p.ceased_on), ceased: bool(p.ceased) };
  if (kind === PSC_SECURE || kind === "super-secure-beneficial-owner") return { ...base, statement: str(p.description) };
  const row = { ...base, name: str(p.name), naturesOfControl: Array.isArray(p.natures_of_control) ? p.natures_of_control.filter((x) => typeof x === "string") : [] };
  if (/^individual/.test(kind || "")) {
    Object.assign(row, { nationality: str(p.nationality), countryOfResidence: str(p.country_of_residence), birthMonth: birthMonth(p.date_of_birth) });
  }
  if (p.identification && typeof p.identification === "object") {
    row.identification = corporateId(p.identification);
  }
  row.serviceAddress = address(p.address);
  return row;
}
/** The input checks of uk-company-psc, run before payment and before any source is read. */
function readUkCompanyPscInput(input) {
  const number = takeCompanyNumber(input?.number);
  const limit = takeLimit(input?.limit);
  const start = takeStart(input?.start);
  return { number, limit, start };
}

export async function ukCompanyPsc(input) {
  const { number, limit, start } = readUkCompanyPscInput(input);
  const { status, data } = await read(`/company/${number}/persons-with-significant-control?items_per_page=${limit}&start_index=${start}`);
  if (status === 404 || (data && typeof data === "object" && !data.links?.self && !(int(data.total_results) > 0))) throw notFound(number);
  const rows = sourceField(data, "items", "list", UPSTREAM);
  const persons = rows.filter((r) => r && typeof r === "object").slice(0, limit).map(pscRow);
  const total = int(data.total_results) ?? persons.length;
  return {
    number, start, persons,
    ...paging(start, persons.length, total),
    counts: { active: int(data.active_count), ceased: int(data.ceased_count) },
    sourceUrl: `${companyUrl(number)}/persons-with-significant-control`,
    ...CH_LICENSE, fetchedAt: new Date().toISOString(),
  };
}

// The filing values passed on: a date (a key that ends in _date, or `date`,
// with a YYYY-MM-DD value), the share capital (figure and currency only), a
// charge number and the registered office's old and new address. Every other
// key is dropped: officer_name, psc_name, date_of_birth and the free text of an
// older filing's description, which can name a person.
const FILING_DATE_KEY = /^(?:[a-z]+_)*date$/;
const FILING_TEXT_KEYS = new Set(["charge_number", "old_address", "new_address"]);
export function filingValues(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === "date_of_birth") continue;
    if (FILING_DATE_KEY.test(k) && typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val)) out[k] = val;
    else if (FILING_TEXT_KEYS.has(k) && str(val)) out[k] = val;
    else if (k === "capital" && Array.isArray(val)) {
      const rows = val.filter((c) => c && typeof c === "object").map((c) => ({ figure: str(c.figure), currency: str(c.currency) })).filter((c) => c.figure || c.currency);
      if (rows.length) out.capital = rows;
    }
  }
  return Object.keys(out).length ? out : null;
}

export function filingRow(number, f) {
  const id = str(f.transaction_id);
  return {
    date: str(f.date),
    type: str(f.type),
    category: str(f.category),
    subcategory: str(f.subcategory),
    description: str(f.description),
    descriptionValues: filingValues(f.description_values),
    actionDate: str(f.action_date),
    pages: int(f.pages),
    transactionId: id,
    documentUrl: id && f.links?.document_metadata ? `${SITE}/company/${number}/filing-history/${encodeURIComponent(id)}/document?format=pdf&download=0` : null,
  };
}
/** The input checks of uk-company-filings, run before payment and before any source is read. */
function readUkCompanyFilingsInput(input) {
  const number = takeCompanyNumber(input?.number);
  const limit = takeLimit(input?.limit);
  const start = takeStart(input?.start);
  const category = takeCategory(input?.category);
  return { number, limit, start, category };
}

export async function ukCompanyFilings(input) {
  const { number, limit, start, category } = readUkCompanyFilingsInput(input);
  const { status, data } = await read(`/company/${number}/filing-history?items_per_page=${limit}&start_index=${start}${category ? `&category=${category}` : ""}`);
  if (status === 404) throw notFound(number);
  const rows = sourceField(data, "items", "list", UPSTREAM);
  const filings = rows.filter((r) => r && typeof r === "object").slice(0, limit).map((f) => filingRow(number, f));
  const total = int(data.total_count) ?? filings.length;
  return {
    number, category, start, filings,
    ...paging(start, filings.length, total),
    sourceUrl: `${companyUrl(number)}/filing-history`,
    ...CH_LICENSE, fetchedAt: new Date().toISOString(),
  };
}

const NUMBER_PROP = { type: "string", maxLength: NUMBER_MAX, description: "UK company number: up to 8 digits (zero-padded), or two letters and up to 6 digits (SC, NI, OC, ...)" };
const LIMIT_PROP = { type: "number", description: `Most rows to return, 1-${LIMIT_MAX} (default ${LIMIT_DEFAULT})` };
const START_PROP = { type: "number", description: "Row to start from, for the next page (default 0; nextStart in an answer)" };
const TAGS = ["data", "company", "uk", "united-kingdom", "companies-house", "business-register", "company-register", "kyc", "kyb", "registry"];
const SOURCE_TAIL = "Data from the Companies House public register.";
// The published examples read one public-sector partnership, Local Partnerships
// LLP (OC346845), whose members and controllers are public bodies, so no
// example names a person.
const EX_NUMBER = "OC346845";
const EX_PAGE = `${SITE}/company/${EX_NUMBER}`;
const UK_ADDR = { lines: ["18 Smith Square"], locality: "London", region: null, postalCode: "SW1P 3HZ", country: "England" };

export const COMPANIES_HOUSE_TOOLS = [
  {
    route: "GET /api/uk-company",
    name: "UK company profile (Companies House)",
    slug: "uk-company",
    category: "data",
    price: "$0.003",
    description: `A UK company's register profile by company number. Returns its name, status, type, jurisdiction, incorporation and cessation dates, registered office, SIC codes, previous names, accounts and confirmation statement dates (last, next due, overdue), and charge and insolvency flags, with a link to the register page. ?number=OC346845. ${SOURCE_TAIL}`,
    tags: [...TAGS, "company-profile", "sic"],
    aliases: ["companies-house-company", "uk-company-profile"],
    upstreamHosts: ["api.company-information.service.gov.uk"],
    discovery: {
      input: { number: EX_NUMBER },
      inputSchema: { properties: { number: NUMBER_PROP }, required: ["number"] },
      output: {
        example: {
          found: true,
          company: {
            number: EX_NUMBER, name: "LOCAL PARTNERSHIPS LLP", status: "active", statusDetail: null, type: "llp", subtype: null, jurisdiction: "england-wales",
            incorporatedOn: "2009-07-01", ceasedOn: null, registeredOffice: UK_ADDR, registeredOfficeInDispute: false, sicCodes: [],
            previousNames: [],
            accounts: { referenceDate: { day: 31, month: 3 }, lastMadeUpTo: "2026-03-31", lastType: "full", nextMadeUpTo: "2027-03-31", nextDue: "2027-12-31", overdue: false },
            confirmationStatement: { lastMadeUpTo: "2026-06-30", nextMadeUpTo: "2027-06-30", nextDue: "2027-07-14", overdue: false },
            hasCharges: false, hasInsolvencyHistory: false,
            sourceUrl: EX_PAGE,
          },
          ...CH_LICENSE,
          fetchedAt: "2026-12-12T15:00:00.000Z",
        },
      },
    },
    validateInput: readUkCompanyInput,
    handler: ukCompany,
  },
  {
    route: "GET /api/uk-company-search",
    name: "UK company search (Companies House)",
    slug: "uk-company-search",
    category: "data",
    price: "$0.003",
    description: `Search the UK company register by name. Returns matching companies, paged, each with its number, name, status, type, incorporation and cessation dates and address, and how many matched on the register. ?q=local%20partnerships&limit=10. ${SOURCE_TAIL}`,
    tags: [...TAGS, "company-search", "search"],
    aliases: ["companies-house-search"],
    upstreamHosts: ["api.company-information.service.gov.uk"],
    discovery: {
      input: { q: "local partnerships", limit: 1 },
      inputSchema: {
        properties: { q: { type: "string", maxLength: 160, description: "A company name, or part of one" }, limit: LIMIT_PROP, start: START_PROP },
        required: ["q"],
      },
      output: {
        example: {
          query: "local partnerships", start: 0,
          companies: [
            { number: EX_NUMBER, name: "LOCAL PARTNERSHIPS LLP", status: "active", type: "llp", incorporatedOn: "2009-07-01", ceasedOn: null, address: "18 Smith Square, London, England, SW1P 3HZ", sourceUrl: EX_PAGE },
          ],
          returned: 1, matched: 10000, complete: false, truncated: true, totalOnRegister: 10000, nextStart: 1,
          ...CH_LICENSE,
          fetchedAt: "2026-12-12T15:00:00.000Z",
        },
      },
    },
    validateInput: readUkCompanySearchInput,
    handler: ukCompanySearch,
  },
  {
    route: "GET /api/uk-company-officers",
    name: "UK company officers (Companies House)",
    slug: "uk-company-officers",
    category: "data",
    price: "$0.003",
    description: `The officers on a UK company's register entry, by company number. Directors, secretaries and members, current ones by default (resigned ones on request), each with the name, role, appointment and resignation dates, nationality, country of residence, occupation, service address and month and year of birth, as the register publishes them (no day of birth); a corporate officer adds its registration details. Paged by the register's rows, so a page of current officers can hold fewer than the limit. ?number=OC346845. ${SOURCE_TAIL}`,
    tags: [...TAGS, "officers", "directors", "company-officers"],
    aliases: ["companies-house-officers", "uk-company-directors"],
    upstreamHosts: ["api.company-information.service.gov.uk"],
    discovery: {
      input: { number: EX_NUMBER, limit: 1 },
      inputSchema: {
        properties: { number: NUMBER_PROP, limit: LIMIT_PROP, start: START_PROP, includeResigned: { type: "boolean", description: "Include resigned officers (default false: current officers only)" } },
        required: ["number"],
      },
      output: {
        example: {
          number: EX_NUMBER, includeResigned: false, start: 0,
          officers: [{
            name: "COMMISSIONERS OF HER MAJESTY'S TREASURY", role: "corporate-llp-designated-member", appointedOn: "2010-08-01", resignedOn: null, nationality: null, countryOfResidence: null, occupation: null, birthMonth: null,
            serviceAddress: { lines: ["1 Horse Guards Road"], locality: "London", region: null, postalCode: "SW1A 2HQ", country: null },
          }],
          returned: 1, matched: 3, complete: false, truncated: true, totalOnRegister: 6, nextStart: 1,
          counts: { active: 3, resigned: 3, inactive: 0 },
          sourceUrl: `${EX_PAGE}/officers`,
          ...CH_LICENSE,
          fetchedAt: "2026-12-12T15:00:00.000Z",
        },
      },
    },
    validateInput: readUkCompanyOfficersInput,
    handler: ukCompanyOfficers,
  },
  {
    route: "GET /api/uk-company-psc",
    name: "UK persons with significant control (Companies House)",
    slug: "uk-company-psc",
    category: "data",
    price: "$0.003",
    description: `A UK company's persons with significant control (beneficial owners), by company number. Each has its kind (an individual, a corporate entity, a legal person or a protected person) and notified and ceased dates. Every kind but a protected one adds its name, natures of control and service address; an individual adds nationality, country of residence and month and year of birth (no day), a company or legal person adds its registration details. A protected person's row carries the register's statement in place of a name. Paged. ?number=OC346845. ${SOURCE_TAIL}`,
    tags: [...TAGS, "psc", "beneficial-ownership", "ubo", "ownership"],
    aliases: ["companies-house-psc", "uk-beneficial-owners"],
    upstreamHosts: ["api.company-information.service.gov.uk"],
    discovery: {
      input: { number: EX_NUMBER, limit: 1 },
      inputSchema: { properties: { number: NUMBER_PROP, limit: LIMIT_PROP, start: START_PROP }, required: ["number"] },
      output: {
        example: {
          number: EX_NUMBER, start: 0,
          persons: [{
            kind: "legal-person-person-with-significant-control", notifiedOn: "2016-07-01", ceasedOn: null, ceased: false,
            name: "The Commissioners Of Her Majesty's Treasury",
            naturesOfControl: ["voting-rights-25-to-50-percent-limited-liability-partnership", "significant-influence-or-control-limited-liability-partnership", "right-to-share-surplus-assets-25-to-50-percent-limited-liability-partnership"],
            identification: { legalForm: "Government Department", legalAuthority: "N/A", countryRegistered: null, placeRegistered: null, registrationNumber: null },
            serviceAddress: { lines: ["1 Horse Guards Road"], locality: "London", region: null, postalCode: "SW1A 2HQ", country: "England" },
          }],
          returned: 1, matched: 2, complete: false, truncated: true, totalOnRegister: 2, nextStart: 1,
          counts: { active: 2, ceased: 0 },
          sourceUrl: `${EX_PAGE}/persons-with-significant-control`,
          ...CH_LICENSE,
          fetchedAt: "2026-12-12T15:00:00.000Z",
        },
      },
    },
    validateInput: readUkCompanyPscInput,
    handler: ukCompanyPsc,
  },
  {
    route: "GET /api/uk-company-filings",
    name: "UK company filing history (Companies House)",
    slug: "uk-company-filings",
    category: "data",
    price: "$0.003",
    description: `A UK company's filing history by company number, newest first. Optionally one category (accounts, confirmation-statement, officers, ...); each filing has its date, form type, category, description code and values, page count and a link to the document on the register. Paged. ?number=OC346845&category=accounts. ${SOURCE_TAIL}`,
    tags: [...TAGS, "filings", "filing-history", "accounts"],
    aliases: ["companies-house-filings", "uk-filing-history"],
    upstreamHosts: ["api.company-information.service.gov.uk"],
    discovery: {
      input: { number: EX_NUMBER, category: "accounts", limit: 1 },
      inputSchema: {
        properties: { number: NUMBER_PROP, category: { type: "string", enum: [...FILING_CATEGORIES], description: "Only filings in this category" }, limit: LIMIT_PROP, start: START_PROP },
        required: ["number"],
      },
      output: {
        example: {
          number: EX_NUMBER, category: "accounts", start: 0,
          filings: [{
            date: "2026-12-04", type: "AA", category: "accounts", subcategory: null, description: "accounts-with-accounts-type-full", descriptionValues: { made_up_date: "2026-03-31" },
            actionDate: "2026-03-31", pages: 53, transactionId: "MzU1OTA4NDc5OGFkaXF6a2N4",
            documentUrl: `${EX_PAGE}/filing-history/MzU1OTA4NDc5OGFkaXF6a2N4/document?format=pdf&download=0`,
          }],
          returned: 1, matched: 17, complete: false, truncated: true, totalOnRegister: 17, nextStart: 1,
          sourceUrl: `${EX_PAGE}/filing-history`,
          ...CH_LICENSE,
          fetchedAt: "2026-12-12T15:00:00.000Z",
        },
      },
    },
    validateInput: readUkCompanyFilingsInput,
    handler: ukCompanyFilings,
  },
];

// Companies House: "We impose no rules or requirements on how the information
// on the public register is used." The entity tools are cleared for a paid
// answer through a third party; the two that answer people's details
// (officers, persons with significant control) are not marked, so they are
// sold on this server's own routes only. The filings tool is cleared because
// it passes on no person's name or date of birth (filingValues).
markResaleCleared(COMPANIES_HOUSE_TOOLS, ["uk-company", "uk-company-search", "uk-company-filings"], "the Companies House public register");

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(COMPANIES_HOUSE_TOOLS, PAYMENT_WINDOW_BUDGET_MS);
