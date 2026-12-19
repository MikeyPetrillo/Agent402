// Gov-data kit — live US public-domain data, keyless and deterministic. These
// are the data.gov-ecosystem sources agents actually want at runtime:
//   gov-data            search 300k+ datasets on catalog.data.gov (Catalog API v4)
//   weather-alerts      active NWS alerts by state (api.weather.gov)
//   earthquakes         USGS real-time earthquake feed
//   drug-recalls        FDA drug recall/enforcement (openFDA)
//   food-recalls        FDA food recall/enforcement (openFDA)
//   drug-adverse-events top FAERS adverse reactions for a drug (openFDA)
//   vin-decode          decode a VIN (NHTSA vPIC)
//   vehicle-recalls     NHTSA safety recalls by make/model/year
//   device-recalls      FDA medical-device recall/enforcement (openFDA)
//   drug-label          FDA drug labeling sections by name or NDC (openFDA)
//   drug-ndc            FDA NDC directory by NDC or name (openFDA)
//   device-510k         FDA 510(k) clearances (openFDA)
//   device-adverse-events FDA device MDR counts, top problems, newest reports (openFDA)
//   drug-shortages      FDA drug shortage list by drug, category or status (openFDA)
//   drug-orange-book    FDA Orange Book products, patents and exclusivity (openFDA)
//   college-lookup      US colleges via the Dept of Ed College Scorecard
//   fec-candidates      US federal election candidates (FEC)
//   federal-awards      US federal contract awards (USAspending, POST search)
//   geo-lookup          lat/lon -> county/state/census block (Census geocoder, FCC fallback)
//   fema-disasters      FEMA disaster declarations by state (openFEMA)
// All documented public APIs serving public-domain data; no scraping. gov-data,
// College Scorecard + FEC use the api.data.gov key (DATA_GOV_API_KEY, DEMO_KEY
// fallback); the rest are keyless. (Treasury debt/rates live in macro-kit; don't
// dup here.)
import { attribute, creditAnswers, withCredit, FEMA_NOTICE, USGS_CREDIT, CENSUS_CREDIT, OPENFDA_CREDIT } from "../data-attribution.js";
import { sourceField } from "./source-field.js";
import { safeFetch } from "./fetch-guard.js";
import { withoutTags } from "../linear-text.js";
import { markEndsAtCeiling, ceilingPassed, withoutRunCeiling, waitToCeiling } from "../run-ceiling.js";
import { noteSourceRead } from "../read-time.js";
import { partialFields, clampFields } from "../partial-answer.js";
import { markResaleCleared } from "../resale-terms.js";
import { notChargedHere } from "../not-charged.js";

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// Catalog API v4 descriptions are often HTML; strip tags for the notes field.
function plainNotes(html) {
  return withoutTags(String(html ?? "")).replace(/\s+/g, " ").trim().slice(0, 240);
}

// DCAT distributions use format and/or mediaType, and either downloadURL or
// accessURL. Normalize to the {format, url} shape buyers already expect.
function dcatResources(dists) {
  const list = Array.isArray(dists) ? dists : [];
  return list
    .map((r) => ({
      format: r.format || (typeof r.mediaType === "string" ? r.mediaType.split("/").pop() : null) || null,
      url: r.downloadURL || r.accessURL || null,
    }))
    .filter((r) => r.url);
}

async function getJson(url, opts = {}) {
  let html;
  // Retry once — data.gov and weather.gov intermittently 404/502 on first
  // attempt then succeed immediately. Without this, Bazaar registration and
  // paid-canary fail on the same tools every run.
  //
  // 504 added 2026-08-12: this condition never covered a plain timeout, so
  // any tool whose upstream took a hair over safeFetch's fixed 15s window
  // (vehicle-recalls/NHTSA, fec-candidates/FEC — both observed live in CI,
  // ~10-16s responses) got zero retries while 422/502 got one. The upstream
  // wasn't dead, this loop just didn't give it the same second chance.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { isAnswer404: _isAnswer404, ...fetchOpts } = opts;
      ({ html } = await safeFetch(url, { maxBytes: 5 * 1024 * 1024, ...fetchOpts, ownUpstream: true }));
      break;
    } catch (e) {
      // An upstream 404 is an ANSWER for openFDA (no matches) - never retried,
      // and the upstream code rides on the re-labelled error so
      // getJsonAllowEmpty can read it (it was lost here until 2026-08-27).
      // No second attempt once a run's ceiling has passed (src/run-ceiling.js; never on a direct route).
      // A caller that names which 404 is an answer (opts.isAnswer404) has every
      // other 404 retried once like any upstream failure.
      const answer404 = e.upstreamStatus === 404 && (opts.isAnswer404 ? opts.isAnswer404(e) : true);
      if (attempt === 0 && !ceilingPassed() && !answer404 && (e.statusCode === 422 || e.statusCode === 502 || e.statusCode === 504)) continue;
      if (e.statusCode === 422) {
        const relabelled = Object.assign(bad(e.message, 502), { upstreamStatus: e.upstreamStatus });
        // The refusal's body head stays readable (non-enumerable, as the guard set it).
        if (e.upstreamBody != null) Object.defineProperty(relabelled, "upstreamBody", { value: e.upstreamBody, enumerable: false });
        throw relabelled;
      }
      throw e;
    }
  }
  try {
    return JSON.parse(html);
  } catch {
    throw bad("Upstream returned non-JSON", 502);
  }
}

// openFDA returns HTTP 404 with {error:{code:"NOT_FOUND"}} when a query simply
// has no matches - that is an empty result, not an outage, and it reads as
// null so the tool returns count:0. ONLY that body is "no matches": any other
// 404 (an edge or proxy page, a truncated or non-JSON body, another error
// code) is the upstream failing, and reading it as "no matches" told a buyer
// a product had no recalls while the source was not answering. So it is
// retried once and then thrown as a 502 naming the host (never charged). A 200
// whose body carries no `results` array is the same failure.
// fetch-guard re-labels an upstream 4xx as OUR 422 and keeps the upstream code
// in `upstreamStatus` and, when asked, the head of its body in `upstreamBody`.
export function isOpenFdaNoMatch(e) {
  if (!(e?.statusCode === 404 || e?.upstreamStatus === 404)) return false;
  try { return JSON.parse(String(e.upstreamBody ?? ""))?.error?.code === "NOT_FOUND"; } catch { return false; }
}
const openFdaFailure = (url, what, upstreamStatus) => {
  let host = "the source"; try { host = new URL(url).hostname; } catch { /* keep the generic name */ }
  return Object.assign(bad(`${host} ${what} - an upstream issue, not your input.${notChargedHere()} Retry shortly.`, 502), { ...(upstreamStatus ? { upstreamStatus } : {}), attribution: "upstream" });
};
async function getJsonAllowEmpty(url, opts = {}) {
  let data;
  try {
    data = await getJson(url, { ...opts, errorBodyMaxBytes: 2048, isAnswer404: isOpenFdaNoMatch });
  } catch (e) {
    if (isOpenFdaNoMatch(e)) return null;
    if (e?.statusCode === 404 || e?.upstreamStatus === 404) throw openFdaFailure(url, "answered HTTP 404 without its no-match body", 404);
    throw e;
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.results)) throw openFdaFailure(url, "answered without a results list", null);
  return data;
}

// FDA dates are YYYYMMDD strings; render as ISO YYYY-MM-DD (null if unparseable).
export const fdaDate = (s) => (/^\d{8}$/.test(s || "") ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s || null);


// openFDA enforcement row -> our shape. `full` (set by in-process composites
// such as recall-report) lifts the per-field caps: the public $0.004 tools keep
// them small, but a report that quotes "the FDA reason wording" must not
// reproduce a sentence cut at 220 chars as if it were complete (measured:
// 20 of 20 insulin-pump reasons exceed 220; the NDC sits at the END of drug
// product descriptions and was the part cut). Also carried: the lot list
// (code_info - what a reader checks a bottle against), the event id (117
// losartan RECORDS are 51 recall EVENTS), termination date and quantity.
const cut = (v, n) => (v == null ? null : String(v).replace(/\s+/g, " ").slice(0, n));
export function recallRow(r, full = false) {
  const n = (short, long) => (full ? long : short);
  return {
    firm: r.recalling_firm ?? null,
    classification: r.classification ?? null,
    status: r.status ?? null,
    reason: cut(r.reason_for_recall ?? "", n(220, 1500)),
    product: cut(r.product_description ?? "", n(180, 900)),
    distribution: cut(r.distribution_pattern, n(120, 900)),
    recallInitiated: fdaDate(r.recall_initiation_date),
    recallNumber: r.recall_number ?? null,
    eventId: r.event_id ?? null,
    terminated: fdaDate(r.termination_date),
    lots: full ? cut(r.code_info, 1500) : undefined,
    quantity: full ? cut(r.product_quantity, 200) : undefined,
    voluntary: full ? (r.voluntary_mandated ?? null) : undefined,
  };
}
// openFDA returns rows in RELEVANCE order unless told otherwise; a "most recent
// recall" read off an unsorted page is wrong (measured: losartan's newest was
// 2024-05-07 Ongoing, absent from the unsorted top 20 which ended in 2022).
const FDA_SORT = "&sort=recall_initiation_date:desc";

// Full-name → USPS 2-letter code lookup. Lets weather-alerts accept "California"
// instead of forcing the agent to know "CA". Includes the 50 states plus DC and
// the inhabited territories (the NWS area endpoint covers all of them).
// Territories and marine-adjacent areas NWS accepts beside the 50 states + DC.
const NWS_EXTRA_AREAS = new Set([
  "PR", "VI", "GU", "AS", "MP", "DC", "PW", "FM", "MH",
  // NWS marine areas (api.weather.gov `area` accepts these too; GM/PZ verified live 2026-09-06)
  "AM", "AN", "AP", "GM", "LC", "LE", "LH", "LM", "LO", "LS", "PH", "PK", "PM", "PS", "PZ", "SL",
]);
const STATE_NAME_TO_CODE = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO",
  montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH",
  oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC",
  "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
  "district of columbia": "DC", "puerto rico": "PR", "u.s. virgin islands": "VI",
  guam: "GU", "american samoa": "AS", "northern mariana islands": "MP",
};

const KNOWN_STATE_CODES = new Set(Object.values(STATE_NAME_TO_CODE));

// openFDA: keyless is 1,000 req/day/IP (shared by every tool on this host and
// the recall monitor's probes); OPENFDA_API_KEY raises it to 120k/day. Appended
// as a query param only when set - never logged (the URL is never surfaced).
const openFdaKeyParam = () => (process.env.OPENFDA_API_KEY ? `&api_key=${encodeURIComponent(process.env.OPENFDA_API_KEY.trim())}` : "");
// ---- openFDA reference reads (labels, NDC directory, 510(k), device MDRs) --
// Terms (open.fda.gov/terms, read 2026-10-14): openFDA content is public
// domain under CC0, "You can copy, modify, distribute, and perform the work,
// even for commercial purposes, all without asking permission." The one
// carve-out on these endpoints is GMDN device nomenclature (licensed from The
// GMDN Agency, no commercial use without its license): every row below is
// built from an explicit field list, none of which is a GMDN field, so GMDN
// content can never ride through. Personal fields openFDA carries (a 510(k)
// contact's name and street address, MDR reporter and contact names) are
// likewise never copied. MDR narratives appear only as one bounded excerpt.
const FDA_DISCLAIMER = "openFDA data is unvalidated and is not medical advice; do not rely on it to make decisions regarding medical care.";
// A search term rides inside a quoted openFDA phrase: drop what would close
// the phrase or escape it, collapse whitespace, cap the length.
export function fdaTerm(raw, field, max = 100) {
  const s = String(raw ?? "").replace(/["\\\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "";
  if (s.length > max) throw bad(`"${field}" is too long (max ${max} characters)`);
  return s;
}
const fdaSearch = (clauses, joiner) => encodeURIComponent(clauses.join(` ${joiner} `));
// NDC: labeler-product (product NDC) or labeler-product-package, hyphenated
// the way the FDA lists them (4-4, 5-3, 5-4 plus an optional 1-2 digit package).
const NDC_RE = /^\d{4,5}-\d{3,4}(-\d{1,2})?$/;
export function takeNdc(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (!NDC_RE.test(s)) throw bad('"ndc" must be a hyphenated NDC as the FDA lists it, e.g. "58151-155" (product) or "58151-155-77" (package)');
  return s;
}
// One label section: SPL text arrays joined, whitespace collapsed, capped.
// `chars` is the full length, so a cut section is never read as complete.
export function labelSection(arr, maxChars) {
  const list = Array.isArray(arr) ? arr : arr == null ? [] : [arr];
  const text = list.map((x) => String(x ?? "")).join(" ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return { text: text.slice(0, maxChars), chars: text.length, truncated: text.length > maxChars };
}
const first = (v) => (Array.isArray(v) ? v[0] ?? null : v ?? null);
const capList = (v, n) => (Array.isArray(v) ? v.slice(0, n).map(String) : []);
export function labelRow(r, maxChars) {
  const o = r?.openfda || {};
  return {
    brandName: first(o.brand_name),
    genericName: first(o.generic_name),
    manufacturer: first(o.manufacturer_name),
    productType: first(o.product_type),
    routes: capList(o.route, 10),
    applicationNumber: first(o.application_number),
    productNdc: capList(o.product_ndc, 10),
    productNdcCount: Array.isArray(o.product_ndc) ? o.product_ndc.length : 0,
    splSetId: r?.set_id ?? first(o.spl_set_id),
    effectiveDate: fdaDate(r?.effective_time),
    version: r?.version ?? null,
    sections: {
      boxedWarning: labelSection(r?.boxed_warning, maxChars),
      indications: labelSection(r?.indications_and_usage, maxChars),
      dosage: labelSection(r?.dosage_and_administration, maxChars),
      contraindications: labelSection(r?.contraindications, maxChars),
      // PLR-format labels carry "warnings and precautions"; older labels "warnings".
      warnings: labelSection(r?.warnings_and_cautions ?? r?.warnings, maxChars),
    },
    url: r?.set_id ? `https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=${encodeURIComponent(r.set_id)}` : null,
  };
}
export function ndcRow(r) {
  const pk = Array.isArray(r?.packaging) ? r.packaging : [];
  return {
    productNdc: r?.product_ndc ?? null,
    brandName: r?.brand_name ?? null,
    genericName: r?.generic_name ?? null,
    labeler: r?.labeler_name ?? null,
    dosageForm: r?.dosage_form ?? null,
    routes: capList(r?.route, 10),
    productType: r?.product_type ?? null,
    marketingCategory: r?.marketing_category ?? null,
    applicationNumber: r?.application_number ?? null,
    activeIngredients: (Array.isArray(r?.active_ingredients) ? r.active_ingredients : []).slice(0, 20).map((a) => ({ name: a?.name ?? null, strength: a?.strength ?? null })),
    pharmClass: capList(r?.pharm_class, 10),
    marketingStartDate: fdaDate(r?.marketing_start_date),
    listingExpirationDate: fdaDate(r?.listing_expiration_date),
    finished: typeof r?.finished === "boolean" ? r.finished : null,
    packaging: pk.slice(0, 10).map((p) => ({ packageNdc: p?.package_ndc ?? null, description: cut(p?.description, 200), marketingStartDate: fdaDate(p?.marketing_start_date), sample: typeof p?.sample === "boolean" ? p.sample : null })),
    packagingCount: pk.length,
  };
}
export function k510Row(r) {
  const o = r?.openfda || {};
  const k = r?.k_number ?? null;
  return {
    kNumber: k,
    applicant: r?.applicant ?? null,
    deviceName: cut(r?.device_name, 200),
    productCode: r?.product_code ?? null,
    classificationName: o.device_name ?? null,
    deviceClass: o.device_class ?? null,
    regulationNumber: o.regulation_number ?? null,
    medicalSpecialty: o.medical_specialty_description ?? r?.advisory_committee_description ?? null,
    decisionDate: r?.decision_date ?? null,
    decision: r?.decision_description ?? null,
    decisionCode: r?.decision_code ?? null,
    dateReceived: r?.date_received ?? null,
    clearanceType: r?.clearance_type ?? null,
    statementOrSummary: r?.statement_or_summary || null,
    thirdPartyReview: r?.third_party_flag === "Y" ? true : r?.third_party_flag === "N" ? false : null,
    applicantCity: r?.city || null, applicantState: r?.state || null, applicantCountry: r?.country_code || null,
    url: k ? `https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=${encodeURIComponent(k)}` : null,
  };
}
// ---- openFDA drug shortages and the Orange Book ------------------------------
// Both public domain under openFDA's CC0 terms (read again 2026-11-20); neither
// endpoint carries GMDN content. A shortage row's contact_info is the
// company's phone line and is never copied; dates there are US-style
// MM/DD/YYYY, read as ISO days.
export const usDate = (s) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s ?? "").trim());
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null;
};
// The status words FDA uses on the shortage list, keyed by their lower case.
export const SHORTAGE_STATUSES = Object.freeze({ current: "Current", resolved: "Resolved", "to be discontinued": "To Be Discontinued" });
export function shortageRow(r) {
  const o = r?.openfda || {};
  return {
    genericName: cut(r?.generic_name, 300),
    brandNames: capList(o.brand_name, 5),
    status: r?.status ?? null,
    availability: r?.availability ?? null,
    company: r?.company_name ?? null,
    presentation: cut(r?.presentation, 300),
    dosageForm: r?.dosage_form ?? null,
    packageNdc: r?.package_ndc ?? null,
    therapeuticCategories: capList(r?.therapeutic_category, 10),
    reason: cut(r?.shortage_reason, 300),
    relatedInfo: cut(r?.related_info, 500),
    resolvedNote: cut(r?.resolved_note, 300),
    updateType: r?.update_type ?? null,
    updateDate: usDate(r?.update_date),
    initialPostingDate: usDate(r?.initial_posting_date),
    discontinuedDate: usDate(r?.discontinued_date),
    applicationNumber: first(o.application_number),
  };
}
export const ORANGE_PATENTS_MAX = 20;
const APP_TYPES = { N: "NDA", A: "ANDA" };
export function orangeBookRow(r) {
  const p = Array.isArray(r?.products) ? r.products[0] || {} : {};
  const patents = Array.isArray(r?.patents) ? r.patents : [];
  const excl = Array.isArray(r?.exclusivity) ? r.exclusivity : Array.isArray(r?.exclusivities) ? r.exclusivities : [];
  const flag = (v) => (v === true ? true : null);
  return {
    brandName: p.brand_name ?? null,
    activeIngredients: (Array.isArray(p.active_ingredients) ? p.active_ingredients : []).slice(0, 20).map((a) => ({ name: a?.name ?? null, strength: a?.strength ?? null })),
    dosageForm: p.dosage_form ?? null,
    route: p.route ?? null,
    applicant: p.application_full_name ?? p.application_name ?? null,
    applicationType: APP_TYPES[p.application_type] ?? p.application_type ?? null,
    applicationNumber: p.application_number ? `${p.application_type || ""}${p.application_number}` : null,
    productNumber: r?.product_number ?? null,
    marketingStatus: p.marketing_status ?? null,
    teCodes: capList(p.therapeutic_equivalence_codes, 10),
    referenceListedDrug: typeof p.reference_listed_drug === "boolean" ? p.reference_listed_drug : null,
    referenceStandard: typeof p.reference_standard === "boolean" ? p.reference_standard : null,
    approvalDate: fdaDate(r?.approval_date),
    patents: patents.slice(0, ORANGE_PATENTS_MAX).map((x) => ({
      patentNumber: x?.patent_number ?? null,
      expirationDate: fdaDate(x?.expiration_date),
      drugSubstance: flag(x?.drug_substance_flag),
      drugProduct: flag(x?.drug_product_flag),
      useCode: x?.patent_use_code ?? null,
      submissionDate: fdaDate(x?.patent_submission_date),
    })),
    patentCount: patents.length,
    exclusivities: excl.slice(0, 20).map((x) => ({ code: x?.exclusivity_code ?? null, expirationDate: fdaDate(x?.exclusivity_expiration_date) })),
  };
}
export const MDR_EXCERPT_CHARS = 280;
export function mdrRow(r) {
  const d = Array.isArray(r?.device) ? r.device[0] || {} : {};
  const texts = Array.isArray(r?.mdr_text) ? r.mdr_text : [];
  const desc = texts.find((t) => /description of event/i.test(String(t?.text_type_code || ""))) || texts[0] || null;
  const full = desc ? String(desc.text ?? "").replace(/\s+/g, " ").trim() : "";
  return {
    reportNumber: r?.report_number ?? null,
    mdrReportKey: r?.mdr_report_key ?? null,
    dateReceived: fdaDate(r?.date_received),
    dateOfEvent: fdaDate(r?.date_of_event),
    eventType: r?.event_type ?? null,
    brandName: d.brand_name || null,
    genericName: d.generic_name || null,
    manufacturer: d.manufacturer_d_name || r?.manufacturer_name || null,
    productCode: d.device_report_product_code || null,
    deviceClass: d.openfda?.device_class ?? null,
    problems: capList(r?.product_problems, 10),
    excerpt: full ? full.slice(0, MDR_EXCERPT_CHARS) : null,
    excerptChars: full.length,
    excerptTruncated: full.length > MDR_EXCERPT_CHARS,
  };
}
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// The two OpenFEMA datasets fema-disasters reads, each named with its
// version as the terms ask an answer to cite it.
const FEMA_SUMMARIES_ENDPOINT = "https://www.fema.gov/api/open/v2/DisasterDeclarationsSummaries";
const FEMA_WEB_ENDPOINT = "https://www.fema.gov/api/open/v1/FemaWebDisasterDeclarations";
const femaCitation = (endpoint, accessed) => ({ disclaimer: FEMA_NOTICE, endpoint, accessed });
/** The input checks of fema-disasters, run before payment and before any source is read. */
function readFemaDisastersInput(i) {
  const raw = String(i.state ?? "").trim();
  let st = raw.toUpperCase();
  if (!/^[A-Z]{2}$/.test(st)) {
    const code = Object.hasOwn(STATE_NAME_TO_CODE, raw.toLowerCase()) ? STATE_NAME_TO_CODE[raw.toLowerCase()] : null;
    if (code) st = code;
    else throw bad(`"state" must be a two-letter US state code (e.g. CA) or full state name. Got "${raw}".`);
  }
  return { st };
}
/** The input checks of geo-lookup, run before payment and before any source is read. */
function readGeoLookupInput(i) {
  const lat = Number(i.lat), lon = Number(i.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw bad('"lat" and "lon" must be valid coordinates (lat -90..90, lon -180..180)');
  }
  return { lat, lon };
}
/** The input checks of federal-awards, run before payment and before any source is read. */
function readFederalAwardsInput(i) {
  const q = String(i.q ?? "").trim();
  if (!q) throw bad('"q" (keyword) is required');
  return { q };
}
/** The input checks of fec-candidates, run before payment and before any source is read. */
function readFecCandidatesInput(i) {
  const q = String(i.q ?? i.name ?? "").trim();
  if (!q) throw bad('"q" (candidate name) is required');
  return { q };
}
/** The input checks of college-lookup, run before payment and before any source is read. */
function readCollegeLookupInput(i) {
  const name = String(i.name ?? i.q ?? "").trim();
  if (!name) throw bad('"name" is required');
  return { name };
}
/** The input checks of drug-orange-book, run before payment and before any source is read. */
function readDrugOrangeBookInput(i) {
  const rawApp = String(i.applicationNumber ?? "").trim().toUpperCase().replace(/^(NDA|ANDA)\s*/, (m) => m[0]);
  if (rawApp && !/^[NA]?\d{6}$/.test(rawApp)) throw bad('"applicationNumber" must be six digits with an optional N or A prefix, e.g. N213051');
  const app = rawApp.replace(/^[NA]/, "");
  const name = app ? "" : fdaTerm(i.name ?? i.q, "name");
  if (!app && !name) throw bad('"name" (brand or active ingredient) or "applicationNumber" is required');
  return { rawApp, app, name };
}
/** The input checks of drug-shortages, run before payment and before any source is read. */
function readDrugShortagesInput(i) {
  const name = fdaTerm(i.name ?? i.q, "name");
  const category = fdaTerm(i.category, "category");
  const rawStatus = String(i.status ?? "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (rawStatus && !SHORTAGE_STATUSES[rawStatus]) throw bad('"status" must be current, resolved or to be discontinued');
  const status = rawStatus ? SHORTAGE_STATUSES[rawStatus] : "";
  if (!name && !category) throw bad('"name" (generic or brand drug name) or "category" (therapeutic category) is required');
  return { name, category, status };
}
/** The input checks of device-adverse-events, run before payment and before any source is read. */
function readDeviceAdverseEventsInput(i) {
  const device = fdaTerm(i.device ?? i.q, "device");
  const brand = fdaTerm(i.brand, "brand");
  const manufacturer = fdaTerm(i.manufacturer, "manufacturer");
  const pc = String(i.productCode ?? "").trim().toUpperCase();
  if (pc && !/^[A-Z]{3}$/.test(pc)) throw bad('"productCode" must be a three-letter FDA product code, e.g. LZG');
  const since = String(i.since ?? "").trim();
  if (since && (!ISO_DAY_RE.test(since) || Number.isNaN(Date.parse(since)))) throw bad('"since" must be a date, YYYY-MM-DD');
  if (!device && !brand && !manufacturer && !pc) throw bad('one of "device", "brand", "productCode" or "manufacturer" is required');
  return { device, brand, manufacturer, pc, since };
}
/** The input checks of device-510k, run before payment and before any source is read. */
function readDevice510kInput(i) {
  const applicant = fdaTerm(i.applicant, "applicant");
  const deviceName = fdaTerm(i.deviceName ?? i.q, "deviceName");
  const pc = String(i.productCode ?? "").trim().toUpperCase();
  if (pc && !/^[A-Z]{3}$/.test(pc)) throw bad('"productCode" must be a three-letter FDA product code, e.g. LZG');
  const kn = String(i.kNumber ?? "").trim().toUpperCase();
  if (kn && !/^K\d{6}$/.test(kn)) throw bad('"kNumber" must look like K233210 (K plus six digits)');
  if (!applicant && !deviceName && !pc && !kn) throw bad('one of "applicant", "productCode", "kNumber" or "deviceName" is required');
  return { applicant, deviceName, pc, kn };
}
/** The input checks of drug-ndc, run before payment and before any source is read. */
function readDrugNdcInput(i) {
  const ndc = takeNdc(i.ndc);
  const name = ndc ? "" : fdaTerm(i.name ?? i.q, "name");
  if (!ndc && !name) throw bad('"ndc" (hyphenated product or package NDC) or "name" is required');
  return { ndc, name };
}
/** The input checks of drug-label, run before payment and before any source is read. */
function readDrugLabelInput(i) {
  const ndc = takeNdc(i.ndc);
  const name = ndc ? "" : fdaTerm(i.name ?? i.q ?? i.drug, "name");
  if (!ndc && !name) throw bad('"name" (brand or generic drug name) or "ndc" is required');
  return { ndc, name };
}
/** The input checks of device-recalls, run before payment and before any source is read. */
function readDeviceRecallsInput(i) {
  const q = String(i.q ?? "").trim();
  if (!q) throw bad('"q" (device name or product term) is required');
  return { q };
}
/** The input checks of vehicle-recalls, run before payment and before any source is read. */
function readVehicleRecallsInput(i) {
  const make = String(i.make ?? "").trim();
  const model = String(i.model ?? "").trim();
  const year = parseInt(i.year, 10);
  if (!make || !model || !Number.isFinite(year)) throw bad('"make", "model", and "year" are all required');
  return { make, model, year };
}
/** The input checks of vin-decode, run before payment and before any source is read. */
function readVinDecodeInput(i) {
  const vin = String(i.vin ?? "").trim();
  if (!vin || !/^[A-Za-z0-9*]{6,17}$/.test(vin)) throw bad('"vin" must be a 6-17 character VIN (letters, digits, * wildcards)');
  return { vin };
}
/** The input checks of drug-adverse-events, run before payment and before any source is read. */
function readDrugAdverseEventsInput(i) {
  const drug = String(i.drug ?? i.q ?? "").trim();
  if (!drug) throw bad('"drug" is required');
  return { drug };
}
/** The input checks of food-recalls, run before payment and before any source is read. */
function readFoodRecallsInput(i) {
  const q = String(i.q ?? "").trim();
  if (!q) throw bad('"q" (product or reason term) is required');
  return { q };
}
/** The input checks of drug-recalls, run before payment and before any source is read. */
function readDrugRecallsInput(i) {
  const q = String(i.q ?? i.drug ?? "").trim();
  if (!q) throw bad('"q" (drug name or product term) is required');
  return { q };
}
/** The rows an earthquakes answer lists from the feed's features: those at
 *  or above `minMagnitude` (every row when null), the first `limit` of them,
 *  with the total that matched and whether the list was cut. Pure; exported for tests. */
export function pickQuakes(features, { minMagnitude = null, limit = QUAKE_DEFAULT_LIMIT } = {}) {
  const matching = minMagnitude === null ? features : features.filter((f) => Number.isFinite(f?.properties?.mag) && f.properties.mag >= minMagnitude);
  const quakes = matching.slice(0, limit).map((f) => ({
    mag: f.properties?.mag ?? null,
    place: f.properties?.place ?? null,
    time: f.properties?.time ? new Date(f.properties.time).toISOString() : null,
    depthKm: f.geometry?.coordinates?.[2] ?? null,
    lon: f.geometry?.coordinates?.[0] ?? null,
    lat: f.geometry?.coordinates?.[1] ?? null,
    url: f.properties?.url ?? null,
  }));
  return { count: quakes.length, total: matching.length, ...partialFields(matching.length, quakes.length), quakes };
}
/** The input checks of earthquakes, run before payment and before any source is read. */
// The USGS summary feeds come in fixed magnitude buckets. A numeric minimum
// reads the smallest bucket that holds every quake at or above it, then
// filters the rows to the number asked for.
const QUAKE_BUCKETS = ["significant", "4.5", "2.5", "1.0", "all"];
// The month feeds of the two smallest buckets pass getJson's 5 MiB default
// (about 6 and 8 MB), so this feed has a bound of its own.
export const QUAKE_FEED_MAX_BYTES = 16 * 1024 * 1024;
// One read of a feed serves every call for it: calls made while it is being
// read wait for that read, and its rows (only the fields an answer uses) are
// kept for QUAKE_FEED_KEEP_MS. At most one entry per feed, 20 in all. The read
// runs under no one caller's ceiling: each caller waits only to its own, and the
// read is ended when the last of them has left, so none outlives its callers.
// After a failed read the callers that joined it share one more.
export const QUAKE_FEED_KEEP_MS = 60_000;
const quakeFeeds = new Map(); // feed -> { at, rows } or { reading }
/** Tests: forget every kept feed. */
export function __clearQuakeFeedsForTest() { quakeFeeds.clear(); }
function startQuakeRead(feed) {
  const end = new AbortController();
  const entry = { waiting: 0, end };
  quakeFeeds.set(feed, entry);
  entry.reading = withoutRunCeiling(async () => {
    try {
      const data = await getJson(`https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/${feed}.geojson`, { maxBytes: QUAKE_FEED_MAX_BYTES, signal: end.signal });
      const rows = sourceField(data, "features", "list", "The USGS earthquake feed").map((f) => ({
        properties: { mag: f?.properties?.mag, place: f?.properties?.place, time: f?.properties?.time, url: f?.properties?.url },
        geometry: { coordinates: f?.geometry?.coordinates },
      }));
      const kept = { at: Date.now(), rows };
      if (quakeFeeds.get(feed) === entry) quakeFeeds.set(feed, kept);
      return kept;
    } catch (e) {
      if (quakeFeeds.get(feed) === entry) quakeFeeds.delete(feed);
      throw e;
    }
  });
  entry.reading.catch(() => {}); // every caller may have left at its ceiling
  return entry;
}
async function waitForQuakeRead(feed, entry) {
  entry.waiting++;
  try { return await waitToCeiling(entry.reading); } finally {
    if (--entry.waiting === 0 && quakeFeeds.get(feed) === entry) { quakeFeeds.delete(feed); entry.end.abort(); }
  }
}
async function quakeFeed(feed) {
  const now = Date.now();
  for (const [k, e] of quakeFeeds) if (e.rows && now - e.at >= QUAKE_FEED_KEEP_MS) quakeFeeds.delete(k);
  for (let again = false; ; again = true) {
    const held = quakeFeeds.get(feed);
    try {
      const kept = held?.rows ? held : await waitForQuakeRead(feed, held || startQuakeRead(feed));
      noteSourceRead(kept.at); // the answer's fetchedAt is when USGS was read
      return kept.rows;
    } catch (e) {
      // The caller that started the read has had its try; one that joined it has one more.
      if (held && !again && !e?.ceilingCut) continue;
      throw Object.assign(new Error(e.message), e); // a copy: the error is shared
    }
  }
}
export const QUAKE_DEFAULT_LIMIT = 20;
export const QUAKE_MAX_LIMIT = 100;
const blankInput = (v) => v === undefined || v === null || v === "";
/** The feed bucket that covers every quake of magnitude `n` or more. */
export function quakeBucketFor(n) {
  return n >= 4.5 ? "4.5" : n >= 2.5 ? "2.5" : n >= 1 ? "1.0" : "all";
}
/** The input checks of earthquakes, run before payment and before any source is read. Exported for tests. */
export function readEarthquakesInput(i) {
  const raw = blankInput(i.minMag) ? "4.5" : String(i.minMag).trim().toLowerCase();
  let minMagnitude = null;
  if (!blankInput(i.minMagnitude)) {
    minMagnitude = Number(i.minMagnitude);
    if (!Number.isFinite(minMagnitude) || minMagnitude < -2 || minMagnitude > 10) throw bad('"minMagnitude" must be a number from -2 to 10, for example 5');
  }
  let mag = raw;
  if (!QUAKE_BUCKETS.includes(raw)) {
    const n = Number(raw);
    if (!/^-?\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(n) || n < -2 || n > 10) throw bad('"minMag" must be significant, 4.5, 2.5, 1.0, all, or a number such as 5 (or use "minMagnitude")');
    if (minMagnitude === null) minMagnitude = n;
    mag = quakeBucketFor(n);
  }
  if (minMagnitude !== null && mag !== "significant") {
    const need = quakeBucketFor(minMagnitude);
    // The bucket read must hold every quake the minimum asks for.
    if (QUAKE_BUCKETS.indexOf(need) > QUAKE_BUCKETS.indexOf(mag)) mag = need;
  }
  const period = blankInput(i.period) ? "day" : String(i.period).trim().toLowerCase();
  if (!["hour", "day", "week", "month"].includes(period)) throw bad('"period" must be hour, day, week, or month');
  let limit = QUAKE_DEFAULT_LIMIT;
  if (!blankInput(i.limit)) {
    limit = Math.trunc(Number(i.limit));
    if (!Number.isFinite(limit) || limit < 1) throw bad(`"limit" must be a whole number from 1 to ${QUAKE_MAX_LIMIT}`);
    limit = Math.min(limit, QUAKE_MAX_LIMIT);
  }
  return { mag, period, minMagnitude, limit };
}
/** The input checks of weather-alerts, run before payment and before any source is read. */
function readWeatherAlertsInput(i) {
  // Accept `area`, `state`, OR `region`, and the full state name in any
  // of them. Agents almost always send "California" instead of "CA".
  const raw = String(i.area ?? i.state ?? i.region ?? "").trim();
  let area = raw.toUpperCase();
  if (!/^[A-Z]{2}$/.test(area)) {
    const code = Object.hasOwn(STATE_NAME_TO_CODE, raw.toLowerCase()) ? STATE_NAME_TO_CODE[raw.toLowerCase()] : null;
    if (code) area = code;
    else throw bad(`"area" must be a two-letter US state code (e.g. CA) or full state name. Got "${raw}".`);
  }
  // NWS answers HTTP 400 for a code it does not know ("ZZ"), which getJson
  // relays as a 502 the buyer cannot act on (corpus, 2026-09-06).
  if (!Object.values(STATE_NAME_TO_CODE).includes(area) && !NWS_EXTRA_AREAS.has(area)) throw bad(`"area" ${area} is not a US state, territory or marine area code NWS knows (e.g. CA, TX, PR, GU, GM)`);
  return { area };
}
/** The input checks of gov-data, run before payment and before any source is read. */
function readGovDataInput(i) {
  const q = String(i.q ?? "").trim();
  if (!q) throw bad('"q" is required');
  return { q };
}

export const GOV_TOOLS = [
  {
    route: "GET /api/gov-data", name: "US gov dataset search", slug: "gov-data", aliases: ["us-gov-dataset-search", "dataset-search", "data-gov"], category: "data", price: "$0.002",
    description:
      "Search 300,000+ US government datasets on catalog.data.gov (Catalog API): titles, publishing org, formats, and direct resource URLs, the index agents need before fetching public data. ?q=electric+vehicles&rows=5.",
    tags: ["data.gov", "datasets", "open-data", "government", "catalog"],
    discovery: {
      input: { q: "electric vehicle charging stations", rows: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Search query" },
          rows: { type: "number", description: "Results to return, 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "electric vehicle charging stations", totalFound: 5,
          results: [{ title: "Electric Vehicle Charging Stations", organization: "Town of Cary, North Carolina", datasetUrl: "https://catalog.data.gov/dataset/…", formats: ["json", "csv"], resources: [{ format: "csv", url: "https://…" }] }],
        },
      },
    },
    validateInput: readGovDataInput,
    handler: async (i) => {
      const { q } = readGovDataInput(i);
      const rows = Math.min(Math.max(parseInt(i.rows, 10) || 5, 1), 20);
      // data.gov retired the CKAN Action API (catalog.data.gov/api/3 and the
      // api.gsa.gov/.../datagov/v3 proxy both 404 — the proxy still names
      // catalog-old.data.gov). Current surface is Catalog API v4:
      // https://api.gsa.gov/technology/datagov/v4/search (docs:
      // resources.data.gov/catalog-api/). Needs X-Api-Key; DATA_GOV_API_KEY on
      // Railway, DEMO_KEY fallback for keyless boots.
      const key = process.env.DATA_GOV_API_KEY || "DEMO_KEY";
      const data = await getJson(
        `https://api.gsa.gov/technology/datagov/v4/search?q=${encodeURIComponent(q)}&per_page=${rows}`,
        { headers: { "x-api-key": key } },
      );
      // v4 shape is { results, after?, sort } — no CKAN success envelope, and
      // no catalog-wide count (cursor pagination). Missing results → 502.
      if (!Array.isArray(data?.results)) {
        throw bad("data.gov is not returning results right now (upstream outage) - retry later", 502);
      }
      const results = data.results;
      return {
        query: q,
        // v4 has no total hit count; report this page's size (hasMore when
        // the cursor says more pages exist).
        totalFound: results.length,
        hasMore: Boolean(data.after),
        note: "totalFound is the size of this page: data.gov's v4 catalog API publishes no catalog-wide hit count; hasMore says whether another page exists",
        results: results.map((d) => {
          const resources = dcatResources(d.dcat?.distribution).slice(0, 3);
          return {
            title: d.title,
            organization: d.organization?.name ?? d.publisher ?? null,
            notes: plainNotes(d.description ?? d.dcat?.description),
            datasetUrl: d.slug ? `https://catalog.data.gov/dataset/${d.slug}` : null,
            formats: [...new Set(resources.map((r) => r.format).filter(Boolean))],
            resources,
          };
        }),
      };
    },
  },
  {
    route: "GET /api/weather-alerts", name: "US weather alerts", slug: "weather-alerts", category: "data", price: "$0.002",
    description:
      "Active National Weather Service alerts for a US state as clean JSON: event, severity, headline, affected areas, onset, ends (when the event is expected to end) and expires (when the alert message itself expires and is replaced; it can come before the event ends). Live government data, no key. ?area=CA.",
    tags: ["weather", "alerts", "nws", "noaa", "government"],
    discovery: {
      input: { area: "CA" },
      inputSchema: { properties: { area: { type: "string", description: "Two-letter US state/territory code, e.g. CA, TX, FL" } }, required: ["area"] },
      output: { example: { area: "CA", count: 2, alerts: [{ event: "Red Flag Warning", severity: "Severe", headline: "…", areas: "…", onset: "2026-06-12T12:00:00-07:00", ends: "2026-06-13T20:00:00-07:00", expires: "2026-06-12T20:00:00-07:00" }] } },
    },
    validateInput: readWeatherAlertsInput,
    handler: async (i) => {
      const { area } = readWeatherAlertsInput(i);
      const data = await getJson(`https://api.weather.gov/alerts/active?area=${area}`);
      const alerts = sourceField(data, "features", "list", "The National Weather Service").slice(0, 20).map((f) => ({
        event: f.properties?.event ?? null,
        severity: f.properties?.severity ?? null,
        headline: f.properties?.headline ?? null,
        areas: f.properties?.areaDesc ?? null,
        onset: f.properties?.onset ?? null,
        // ends: when the event itself is expected to end (NWS may leave it
        // null); expires: when this alert message lapses and is reissued,
        // which can come before the event ends.
        ends: f.properties?.ends ?? null,
        expires: f.properties?.expires ?? null,
      }));
      return { area, count: alerts.length, alerts, source: "api.weather.gov (NWS, public domain)" };
    },
  },
  {
    route: "GET /api/earthquakes", name: "Recent earthquakes (USGS)", slug: "earthquakes", category: "data", price: "$0.001",
    description:
      "Real-time USGS earthquake feed: magnitude, place, time, depth, coordinates. Live government data, no key. ?minMag=4.5&period=day (minMag: significant|4.5|2.5|1.0|all or a number such as 5; period: hour|day|week|month; limit up to 100, default 20). The answer gives the total that matched and says when the list was cut at the limit (truncated).",
    tags: ["earthquakes", "earthquake", "feed", "usgs", "geology", "government", "real-time"],
    discovery: {
      input: { minMag: "4.5", period: "day" },
      inputSchema: {
        properties: {
          minMag: { type: "string", description: "significant, 4.5, 2.5, 1.0, all, or a number such as 5 (default 4.5)" },
          minMagnitude: { type: "number", description: "Only quakes of this magnitude or more, for example 5 (optional; reads the smallest feed that holds them)" },
          period: { type: "string", description: "hour, day, week, or month (default day)" },
          limit: { type: "number", description: "Most quakes to return, 1-100 (default 20); the answer says when more matched" },
        },
      },
      output: { example: { count: 1, total: 1, returned: 1, matched: 1, complete: true, truncated: false, quakes: [{ mag: 5.2, place: "120 km SSE of Hihifo, Tonga", time: "2026-06-12T03:14:00.000Z", depthKm: 10, lon: -173.9, lat: -16.9, url: "https://earthquake.usgs.gov/…" }] } },
    },
    validateInput: readEarthquakesInput,
    handler: async (i) => {
      const { mag, period, minMagnitude, limit } = readEarthquakesInput(i);
      const features = await quakeFeed(`${mag}_${period}`);
      return { minMag: mag, ...(minMagnitude !== null ? { minMagnitude } : {}), period, ...pickQuakes(features, { minMagnitude, limit }), source: "earthquake.usgs.gov (public domain)" };
    },
  },

  // ---- openFDA (api.fda.gov) — drug/food safety, keyless -------------------
  {
    route: "GET /api/drug-recalls", name: "FDA drug recalls", slug: "drug-recalls", category: "data", price: "$0.004",
    description:
      "Search FDA drug recall / enforcement records (openFDA): recalling firm, classification (Class I/II/III), reason, distribution, and dates. Live FDA data, no key. ?q=losartan&limit=5",
    tags: ["fda", "drug", "recall", "openfda", "health", "safety", "government"],
    discovery: {
      input: { q: "losartan", limit: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Drug name or product term to search recalls for" },
          limit: { type: "number", description: "Max results 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "losartan", count: 1,
          total: 117,
          recalls: [{ firm: "Torrent Pharmaceuticals", classification: "Class II", status: "Ongoing", reason: "Presence of an impurity", product: "Losartan Potassium Tablets", distribution: "Nationwide", recallInitiated: "2019-11-08", recallNumber: "D-123-2020", eventId: "84000", terminated: null }],
          source: "api.fda.gov (openFDA, public domain)",
        },
      },
    },
    validateInput: readDrugRecallsInput,
    handler: async (i) => {
      const { q } = readDrugRecallsInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const search = encodeURIComponent(`product_description:"${q}"`);
      const data = await getJsonAllowEmpty(`https://api.fda.gov/drug/enforcement.json?search=${search}&limit=${limit}${FDA_SORT}${openFdaKeyParam()}`);
      const results = data?.results ?? [];
      return {
        query: q,
        count: results.length,
        total: data?.meta?.results?.total ?? results.length,
        recalls: results.map((r) => recallRow(r, i.full === true)),
        source: "api.fda.gov (openFDA, public domain)",
      };
    },
  },
  {
    route: "GET /api/food-recalls", name: "FDA food recalls", slug: "food-recalls", category: "data", price: "$0.004",
    description:
      "Search FDA food recall / enforcement records (openFDA): recalling firm, classification, reason (allergen, contamination, etc.), distribution, and dates. Live FDA data, no key. ?q=peanut&limit=5",
    tags: ["fda", "food", "recall", "openfda", "allergen", "safety", "government"],
    discovery: {
      input: { q: "undeclared peanut", limit: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Product or reason term to search food recalls for" },
          limit: { type: "number", description: "Max results 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "undeclared peanut", count: 1,
          total: 12,
          recalls: [{ firm: "Example Foods Inc", classification: "Class I", status: "Ongoing", reason: "Undeclared peanut", product: "Chocolate chip cookies", distribution: "CA, NV, OR", recallInitiated: "2026-05-01", recallNumber: "F-1234-2026", eventId: "95001", terminated: null }],
          source: "api.fda.gov (openFDA, public domain)",
        },
      },
    },
    validateInput: readFoodRecallsInput,
    handler: async (i) => {
      const { q } = readFoodRecallsInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      // Search both the product description and the reason so "peanut" matches an
      // undeclared-allergen recall even when the product name doesn't say peanut.
      const search = encodeURIComponent(`product_description:"${q}"+reason_for_recall:"${q}"`);
      const data = await getJsonAllowEmpty(`https://api.fda.gov/food/enforcement.json?search=${search}&limit=${limit}${FDA_SORT}${openFdaKeyParam()}`);
      const results = data?.results ?? [];
      return {
        query: q,
        count: results.length,
        total: data?.meta?.results?.total ?? results.length,
        recalls: results.map((r) => recallRow(r, i.full === true)),
        source: "api.fda.gov (openFDA, public domain)",
      };
    },
  },
  {
    route: "GET /api/drug-adverse-events", name: "FDA drug adverse events", slug: "drug-adverse-events", category: "data", price: "$0.001",
    description:
      "Top reported adverse reactions for a drug from the FDA FAERS database (openFDA), ranked by report count: a fast read on a drug's real-world safety signal. Live FDA data, no key. ?drug=aspirin&limit=10",
    tags: ["fda", "drug", "adverse-events", "faers", "openfda", "health", "government"],
    discovery: {
      input: { drug: "aspirin", limit: 10 },
      inputSchema: {
        properties: {
          drug: { type: "string", description: "Drug/medicinal product name" },
          limit: { type: "number", description: "How many top reactions, 1-25 (default 10)" },
        },
        required: ["drug"],
      },
      output: {
        example: {
          drug: "aspirin", count: 2,
          topReactions: [{ reaction: "NAUSEA", reports: 4211 }, { reaction: "DYSPNOEA", reports: 3987 }],
          source: "api.fda.gov (openFDA FAERS, public domain)",
        },
      },
    },
    validateInput: readDrugAdverseEventsInput,
    handler: async (i) => {
      const { drug } = readDrugAdverseEventsInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 10, 1), 25);
      const search = encodeURIComponent(`patient.drug.medicinalproduct:"${drug}"`);
      const data = await getJsonAllowEmpty(
        `https://api.fda.gov/drug/event.json?search=${search}&count=patient.reaction.reactionmeddrapt.exact&limit=${limit}`,
      );
      const results = data?.results ?? [];
      return {
        drug,
        count: results.length,
        topReactions: results.map((r) => ({ reaction: r.term ?? null, reports: r.count ?? null })),
        source: "api.fda.gov (openFDA FAERS, public domain)",
      };
    },
  },

  // ---- NHTSA (vpic + api.nhtsa.gov) — vehicles, keyless --------------------
  {
    route: "GET /api/vin-decode", name: "VIN decoder (NHTSA)", slug: "vin-decode", category: "data", price: "$0.001",
    description:
      "Decode a vehicle VIN via NHTSA vPIC: make, model, year, trim, body class, engine, fuel, plant, and vehicle type. Accepts full or partial VINs (partial needs modelYear). Live gov data, no key. ?vin=1HGCM82633A004352",
    tags: ["nhtsa", "vin", "vehicle", "car", "decoder", "government"],
    discovery: {
      input: { vin: "1HGCM82633A004352" },
      inputSchema: {
        properties: {
          vin: { type: "string", maxLength: 17, description: "17-char VIN (or a partial VIN with * wildcards)" },
          modelYear: { type: "number", description: "Model year - helps decode a partial VIN" },
        },
        required: ["vin"],
      },
      output: {
        example: {
          vin: "1HGCM82633A004352",
          vehicle: { make: "HONDA", model: "Accord", year: "2003", trim: null, bodyClass: "Coupe", vehicleType: "PASSENGER CAR", engineCylinders: "6", fuelType: "Gasoline", plantCity: "MARYSVILLE", manufacturer: "AMERICAN HONDA MOTOR CO., INC." },
          source: "vpic.nhtsa.dot.gov (public domain)",
        },
      },
    },
    validateInput: readVinDecodeInput,
    handler: async (i) => {
      const { vin } = readVinDecodeInput(i);
      const my = parseInt(i.modelYear, 10);
      const yr = Number.isFinite(my) ? `&modelyear=${my}` : "";
      const data = await getJson(`https://vpic.nhtsa.dot.gov/api/vehicles/decodevin/${encodeURIComponent(vin)}?format=json${yr}`);
      const v = {};
      for (const row of data.Results ?? []) {
        if (row?.Value && row.Value !== "Not Applicable") v[row.Variable] = row.Value;
      }
      if (!v.Make && !v.Model) throw bad("NHTSA could not decode that VIN (check the VIN, or supply modelYear for a partial VIN)", 422);
      return {
        vin,
        vehicle: {
          make: v.Make ?? null, model: v.Model ?? null, year: v["Model Year"] ?? null, trim: v.Trim ?? null,
          bodyClass: v["Body Class"] ?? null, vehicleType: v["Vehicle Type"] ?? null,
          engineCylinders: v["Engine Number of Cylinders"] ?? null, fuelType: v["Fuel Type - Primary"] ?? null,
          plantCity: v["Plant City"] ?? null, manufacturer: v["Manufacturer Name"] ?? null,
        },
        source: "vpic.nhtsa.dot.gov (public domain)",
      };
    },
  },
  {
    route: "GET /api/vehicle-recalls", name: "Vehicle recalls (NHTSA)", slug: "vehicle-recalls", category: "data", price: "$0.003",
    description:
      "NHTSA safety recalls for a vehicle by make/model/year: campaign number, affected component, summary, consequence, and remedy. Live gov data, no key. ?make=honda&model=accord&year=2019",
    tags: ["nhtsa", "recall", "vehicle", "car", "safety", "government"],
    discovery: {
      input: { make: "honda", model: "accord", year: 2019 },
      inputSchema: {
        properties: {
          make: { type: "string", description: "Vehicle make, e.g. honda" },
          model: { type: "string", description: "Vehicle model, e.g. accord" },
          year: { type: "number", description: "Model year, e.g. 2019" },
        },
        required: ["make", "model", "year"],
      },
      output: {
        example: {
          make: "honda", model: "accord", year: 2019, count: 1,
          recalls: [{ campaign: "20V314000", component: "FUEL SYSTEM, GASOLINE:DELIVERY:FUEL PUMP", summary: "…", consequence: "…", remedy: "…", reportReceived: "28/05/2020", parkOutside: false }],
          source: "api.nhtsa.gov (public domain)",
        },
      },
    },
    validateInput: readVehicleRecallsInput,
    handler: async (i) => {
      const { make, model, year } = readVehicleRecallsInput(i);
      let data;
      try {
        data = await getJson(
          `https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${year}`,
        );
      } catch (e) {
        // NHTSA answers HTTP 400 with {"Count":0,"Message":"Results returned
        // successfully","results":[]} for a make/model it does not know
        // (measured 2026-09-06). That is an empty answer, not an outage: say
        // so instead of relaying a 502 the buyer cannot act on.
        if (e?.upstreamStatus === 400) data = { results: [], note: "NHTSA has no record of this make/model/year combination" };
        else throw e;
      }
      const results = sourceField(data, "results", "list", "The NHTSA recalls API");
      return {
        make, model, year,
        ...(data.note ? { note: data.note } : {}),
        count: results.length,
        recalls: results.slice(0, 25).map((r) => ({
          campaign: r.NHTSACampaignNumber ?? null,
          component: r.Component ?? null,
          summary: (r.Summary ?? "").replace(/\s+/g, " ").slice(0, 220),
          consequence: (r.Consequence ?? "").replace(/\s+/g, " ").slice(0, 200),
          remedy: (r.Remedy ?? "").replace(/\s+/g, " ").slice(0, 200),
          reportReceived: r.ReportReceivedDate ?? null,
          parkOutside: r.parkOutSide === "True",
        })),
        source: "api.nhtsa.gov (public domain)",
      };
    },
  },

  // ---- openFDA device recalls (api.fda.gov) — keyless ---------------------
  {
    route: "GET /api/device-recalls", name: "FDA medical device recalls", slug: "device-recalls", category: "data", price: "$0.004",
    description:
      "Search FDA medical-device recall / enforcement records (openFDA): recalling firm, classification (Class I/II/III), reason, distribution, and dates. Live FDA data, no key. ?q=insulin+pump&limit=5",
    tags: ["fda", "device", "recall", "openfda", "medical", "safety", "government"],
    discovery: {
      input: { q: "insulin pump", limit: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Device name or product term to search recalls for" },
          limit: { type: "number", description: "Max results 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "insulin pump", count: 1,
          total: 83,
          recalls: [{ firm: "Example Medical Inc", classification: "Class II", status: "Ongoing", reason: "Software error", product: "Insulin infusion pump", distribution: "Nationwide", recallInitiated: "2025-03-14", recallNumber: "Z-1234-2025", eventId: "96001", terminated: null }],
          source: "api.fda.gov (openFDA, public domain)",
        },
      },
    },
    validateInput: readDeviceRecallsInput,
    handler: async (i) => {
      const { q } = readDeviceRecallsInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const search = encodeURIComponent(`product_description:"${q}"`);
      const data = await getJsonAllowEmpty(`https://api.fda.gov/device/enforcement.json?search=${search}&limit=${limit}${FDA_SORT}${openFdaKeyParam()}`);
      const results = data?.results ?? [];
      return {
        query: q,
        count: results.length,
        total: data?.meta?.results?.total ?? results.length,
        recalls: results.map((r) => recallRow(r, i.full === true)),
        source: "api.fda.gov (openFDA, public domain)",
      };
    },
  },

  // ---- openFDA reference reads (api.fda.gov) - labels, NDC, 510(k), MDRs ---
  {
    route: "GET /api/drug-label", name: "FDA drug label lookup", slug: "drug-label", category: "data", price: "$0.004",
    description:
      "FDA drug labeling (openFDA SPL) by brand or generic name, or by NDC: boxed warning, indications and usage, dosage and administration, contraindications, and warnings and precautions, with manufacturer, routes, application number, NDCs and the label's effective date. Each section reports its full length and whether it was cut. Newest label first; the answer says how many labels matched. Live FDA data, no key. ?name=lipitor",
    tags: ["fda", "drug", "label", "spl", "boxed-warning", "dosage", "openfda", "health", "government"],
    discovery: {
      input: { name: "lipitor", limit: 1 },
      inputSchema: {
        properties: {
          name: { type: "string", maxLength: 100, description: "Brand or generic drug name (e.g. lipitor, atorvastatin)" },
          ndc: { type: "string", description: "Product or package NDC, hyphenated (e.g. 58151-155 or 58151-155-77); used instead of name" },
          limit: { type: "number", description: "Labels to return, 1-5 (default 1)" },
          maxChars: { type: "number", description: "Characters per section, 200-6000 (default 1500)" },
        },
        required: [],
      },
      output: {
        example: {
          query: { name: "lipitor", ndc: null }, count: 1,
          labels: [{ brandName: "Lipitor", genericName: "ATORVASTATIN CALCIUM", manufacturer: "Viatris Specialty LLC", productType: "HUMAN PRESCRIPTION DRUG", routes: ["ORAL"], applicationNumber: "NDA020702", productNdc: ["58151-155"], productNdcCount: 4, splSetId: "a60cc18b-0631-4cf0-b021-9f52224ece65", effectiveDate: "2024-04-15", version: "8",
            sections: { boxedWarning: null, indications: { text: "1 INDICATIONS AND USAGE LIPITOR is indicated: ...", chars: 2199, truncated: true }, dosage: { text: "2 DOSAGE AND ADMINISTRATION ...", chars: 2650, truncated: true }, contraindications: { text: "4 CONTRAINDICATIONS ...", chars: 300, truncated: false }, warnings: { text: "5 WARNINGS AND PRECAUTIONS ...", chars: 7166, truncated: true } },
            url: "https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=a60cc18b-0631-4cf0-b021-9f52224ece65" }],
          returned: 1, matched: 1, complete: true, truncated: false, maxChars: 1500,
          disclaimer: FDA_DISCLAIMER, source: "api.fda.gov (openFDA drug labeling, public domain)",
        },
      },
    },
    validateInput: readDrugLabelInput,
    handler: async (i) => {
      const { ndc, name } = readDrugLabelInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 1, 1), 5);
      const maxChars = Math.min(Math.max(parseInt(i.maxChars, 10) || 1500, 200), 6000);
      const clauses = ndc
        ? [`openfda.product_ndc:"${ndc}"`, `openfda.package_ndc:"${ndc}"`]
        : [`openfda.brand_name:"${name}"`, `openfda.generic_name:"${name}"`];
      const data = await getJsonAllowEmpty(`https://api.fda.gov/drug/label.json?search=${fdaSearch(clauses, "OR")}&limit=${limit}&sort=effective_time:desc${openFdaKeyParam()}`);
      const results = data?.results ?? [];
      const labels = results.map((r) => labelRow(r, maxChars));
      return {
        query: { name: name || null, ndc: ndc || null },
        count: labels.length,
        labels,
        ...partialFields(data?.meta?.results?.total ?? labels.length, labels.length),
        ...clampFields(i.limit, 5),
        maxChars,
        disclaimer: FDA_DISCLAIMER,
        source: "api.fda.gov (openFDA drug labeling, public domain)",
      };
    },
  },
  {
    route: "GET /api/drug-ndc", name: "FDA NDC directory lookup", slug: "drug-ndc", category: "data", price: "$0.004",
    description:
      "Look up the FDA National Drug Code directory (openFDA) by NDC or by brand or generic name: product NDC, labeler, dosage form, routes, active ingredients with strengths, marketing category and application number, pharmacologic class, marketing and listing dates, and the package NDCs with their descriptions. The answer says how many products matched. Live FDA data, no key. ?ndc=58151-155",
    tags: ["fda", "drug", "ndc", "national-drug-code", "pharmacy", "openfda", "health", "government"],
    discovery: {
      input: { ndc: "58151-155" },
      inputSchema: {
        properties: {
          ndc: { type: "string", description: "Product NDC (e.g. 58151-155) or package NDC (e.g. 58151-155-77), hyphenated" },
          name: { type: "string", maxLength: 100, description: "Brand or generic name, used when no ndc is given (e.g. lipitor)" },
          limit: { type: "number", description: "Products to return, 1-20 (default 5)" },
        },
        required: [],
      },
      output: {
        example: {
          query: { ndc: "58151-155", name: null }, count: 1,
          products: [{ productNdc: "58151-155", brandName: "Lipitor", genericName: "atorvastatin calcium", labeler: "Viatris Specialty LLC", dosageForm: "TABLET, FILM COATED", routes: ["ORAL"], productType: "HUMAN PRESCRIPTION DRUG", marketingCategory: "NDA", applicationNumber: "NDA020702", activeIngredients: [{ name: "ATORVASTATIN CALCIUM TRIHYDRATE", strength: "10 mg/1" }], pharmClass: ["HMG-CoA Reductase Inhibitor [EPC]"], marketingStartDate: "2024-05-01", listingExpirationDate: "2027-12-31", finished: true, packaging: [{ packageNdc: "58151-155-77", description: "90 TABLET, FILM COATED in 1 BOTTLE (58151-155-77)", marketingStartDate: "2024-05-01", sample: false }], packagingCount: 1 }],
          returned: 1, matched: 1, complete: true, truncated: false,
          disclaimer: FDA_DISCLAIMER, source: "api.fda.gov (openFDA NDC directory, public domain)",
        },
      },
    },
    validateInput: readDrugNdcInput,
    handler: async (i) => {
      const { ndc, name } = readDrugNdcInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const clauses = ndc
        ? [`product_ndc:"${ndc}"`, `packaging.package_ndc:"${ndc}"`]
        : [`brand_name:"${name}"`, `generic_name:"${name}"`];
      const data = await getJsonAllowEmpty(`https://api.fda.gov/drug/ndc.json?search=${fdaSearch(clauses, "OR")}&limit=${limit}${openFdaKeyParam()}`);
      const products = (data?.results ?? []).map(ndcRow);
      return {
        query: { ndc: ndc || null, name: name || null },
        count: products.length,
        products,
        ...partialFields(data?.meta?.results?.total ?? products.length, products.length),
        ...clampFields(i.limit, 20),
        disclaimer: FDA_DISCLAIMER,
        source: "api.fda.gov (openFDA NDC directory, public domain)",
      };
    },
  },
  {
    route: "GET /api/device-510k", name: "FDA 510(k) device clearances", slug: "device-510k", category: "data", price: "$0.004",
    description:
      "Search FDA 510(k) premarket clearances (openFDA) by applicant, three-letter product code, K number or device name: decision and date, clearance type, device class, regulation number, the FDA classification name, medical specialty, and a link to the FDA record. Newest decision first; the answer says how many clearances matched. Live FDA data, no key. ?applicant=medtronic&limit=5",
    tags: ["fda", "device", "510k", "clearance", "medical-device", "regulatory", "openfda", "government"],
    discovery: {
      input: { applicant: "medtronic", limit: 5 },
      inputSchema: {
        properties: {
          applicant: { type: "string", maxLength: 100, description: "Applicant (company) name, e.g. medtronic" },
          productCode: { type: "string", maxLength: 3, description: "Three-letter FDA product code, e.g. LZG" },
          kNumber: { type: "string", description: "510(k) number, e.g. K233210" },
          deviceName: { type: "string", maxLength: 100, description: "Device name as submitted, e.g. insulin pump" },
          limit: { type: "number", description: "Clearances to return, 1-20 (default 5)" },
        },
        required: [],
      },
      output: {
        example: {
          query: { applicant: "medtronic", productCode: null, kNumber: null, deviceName: null }, count: 1,
          clearances: [{ kNumber: "K251234", applicant: "Medtronic, Inc.", deviceName: "Example Device", productCode: "FGE", classificationName: "Stents, Drains And Dilators For The Biliary Ducts", deviceClass: "2", regulationNumber: "876.5010", medicalSpecialty: "Gastroenterology, Urology", decisionDate: "2026-09-30", decision: "Substantially Equivalent", decisionCode: "SESE", dateReceived: "2026-06-02", clearanceType: "Traditional", statementOrSummary: "Summary", thirdPartyReview: false, applicantCity: "Plymouth", applicantState: "MN", applicantCountry: "US", url: "https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=K251234" }],
          returned: 1, matched: 1587, complete: false, truncated: true,
          disclaimer: FDA_DISCLAIMER, source: "api.fda.gov (openFDA device 510(k), public domain)",
        },
      },
    },
    validateInput: readDevice510kInput,
    handler: async (i) => {
      const { applicant, deviceName, pc, kn } = readDevice510kInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const clauses = [];
      if (kn) clauses.push(`k_number:"${kn}"`);
      if (pc) clauses.push(`product_code:"${pc}"`);
      if (applicant) clauses.push(`applicant:"${applicant}"`);
      if (deviceName) clauses.push(`device_name:"${deviceName}"`);
      const data = await getJsonAllowEmpty(`https://api.fda.gov/device/510k.json?search=${fdaSearch(clauses, "AND")}&limit=${limit}&sort=decision_date:desc${openFdaKeyParam()}`);
      const clearances = (data?.results ?? []).map(k510Row);
      return {
        query: { applicant: applicant || null, productCode: pc || null, kNumber: kn || null, deviceName: deviceName || null },
        count: clearances.length,
        clearances,
        ...partialFields(data?.meta?.results?.total ?? clearances.length, clearances.length),
        ...clampFields(i.limit, 20),
        disclaimer: FDA_DISCLAIMER,
        source: "api.fda.gov (openFDA device 510(k), public domain)",
      };
    },
  },
  {
    route: "GET /api/device-adverse-events", name: "FDA device adverse events (MAUDE)", slug: "device-adverse-events", category: "data", price: "$0.004",
    description:
      "Summarize FDA medical device adverse event reports (openFDA MAUDE) for a device name, brand, product code or manufacturer: total matching reports, counts by event type (death, injury, malfunction), the most reported device problems, and the newest reports with date, event type, device, manufacturer, problems and a short excerpt of the event description. Counts cover every matching report; the report list is a capped sample and says so. Optional since date. Live FDA data, no key. ?device=insulin+pump",
    tags: ["fda", "device", "adverse-events", "maude", "mdr", "medical-device", "safety", "openfda", "government"],
    discovery: {
      input: { device: "insulin pump", limit: 3 },
      inputSchema: {
        properties: {
          device: { type: "string", maxLength: 100, description: "Generic device name as reported, e.g. insulin pump" },
          brand: { type: "string", maxLength: 100, description: "Brand name as reported" },
          productCode: { type: "string", maxLength: 3, description: "Three-letter FDA product code, e.g. LZG" },
          manufacturer: { type: "string", maxLength: 100, description: "Device manufacturer name as reported" },
          since: { type: "string", description: "Only reports received on or after this date (YYYY-MM-DD)" },
          limit: { type: "number", description: "Newest reports to list, 0-10 (default 5)" },
          problems: { type: "number", description: "Top device problems to rank, 1-25 (default 10)" },
        },
        required: [],
      },
      output: {
        example: {
          query: { device: "insulin pump", brand: null, productCode: null, manufacturer: null, since: null },
          totalReports: 171622,
          eventTypes: [{ eventType: "Malfunction", reports: 120000 }, { eventType: "Injury", reports: 50000 }, { eventType: "Death", reports: 300 }],
          topProblems: [{ problem: "Unintended Movement", reports: 41009 }],
          recentReports: [{ reportNumber: "2032227-2026-01234", mdrReportKey: "21000000", dateReceived: "2026-10-01", dateOfEvent: "2026-09-20", eventType: "Malfunction", brandName: "EXAMPLE PUMP", genericName: "INSULIN PUMP", manufacturer: "Example Medical", productCode: "LZG", deviceClass: "2", problems: ["Unintended Movement"], excerpt: "IT WAS REPORTED THAT THE PUMP ...", excerptChars: 640, excerptTruncated: true }],
          returned: 1, matched: 171622, complete: false, truncated: true, maxExcerptChars: MDR_EXCERPT_CHARS,
          disclaimer: FDA_DISCLAIMER, source: "api.fda.gov (openFDA device adverse events, public domain)",
        },
      },
    },
    validateInput: readDeviceAdverseEventsInput,
    handler: async (i) => {
      const { device, brand, manufacturer, pc, since } = readDeviceAdverseEventsInput(i);
      const limit = i.limit == null || i.limit === "" ? 5 : Math.min(Math.max(parseInt(i.limit, 10) || 0, 0), 10);
      const nProblems = Math.min(Math.max(parseInt(i.problems, 10) || 10, 1), 25);
      const clauses = [];
      if (device) clauses.push(`device.generic_name:"${device}"`);
      if (brand) clauses.push(`device.brand_name:"${brand}"`);
      if (pc) clauses.push(`device.device_report_product_code:"${pc}"`);
      if (manufacturer) clauses.push(`device.manufacturer_d_name:"${manufacturer}"`);
      if (since) clauses.push(`date_received:[${since.replace(/-/g, "")} TO ${new Date().toISOString().slice(0, 10).replace(/-/g, "")}]`);
      const base = `https://api.fda.gov/device/event.json?search=${fdaSearch(clauses, "AND")}`;
      // Three reads in parallel: the newest reports (its meta total is the
      // matched count), and two server-side counts over EVERY matching report.
      const [recent, byType, byProblem] = await Promise.all([
        getJsonAllowEmpty(`${base}&limit=${Math.max(limit, 1)}&sort=date_received:desc${openFdaKeyParam()}`),
        getJsonAllowEmpty(`${base}&count=event_type.exact${openFdaKeyParam()}`),
        getJsonAllowEmpty(`${base}&count=product_problems.exact&limit=${nProblems}${openFdaKeyParam()}`),
      ]);
      const total = recent?.meta?.results?.total ?? 0;
      const reports = limit ? (recent?.results ?? []).slice(0, limit).map(mdrRow) : [];
      return {
        query: { device: device || null, brand: brand || null, productCode: pc || null, manufacturer: manufacturer || null, since: since || null },
        totalReports: total,
        eventTypes: (byType?.results ?? []).map((r) => ({ eventType: r.term || "Not reported", reports: r.count ?? null })),
        topProblems: (byProblem?.results ?? []).map((r) => ({ problem: r.term ?? null, reports: r.count ?? null })),
        recentReports: reports,
        ...partialFields(total, reports.length),
        ...clampFields(i.limit, 10),
        maxExcerptChars: MDR_EXCERPT_CHARS,
        note: "Counts cover every matching report. recentReports is the newest few, and each excerpt is the first characters of the event description only. MDR reports are unverified submissions and do not establish that a device caused an event.",
        disclaimer: FDA_DISCLAIMER,
        source: "api.fda.gov (openFDA device adverse events, public domain)",
      };
    },
  },
  {
    route: "GET /api/drug-shortages", name: "FDA drug shortages", slug: "drug-shortages", category: "data", price: "$0.004",
    description:
      "Search the FDA drug shortage list (openFDA) by drug name (generic or brand), therapeutic category or status (current, resolved, to be discontinued): each listed product with its status, availability, company, presentation and package NDC, the stated shortage reason and related information, and the posting, update and discontinuation dates. Newest update first; the answer says how many listings matched. Live FDA data. ?name=lidocaine&status=current",
    tags: ["fda", "drug", "shortage", "drug-shortage", "supply", "pharmacy", "openfda", "health", "government"],
    discovery: {
      input: { name: "lidocaine", status: "current", limit: 5 },
      inputSchema: {
        properties: {
          name: { type: "string", maxLength: 100, description: "Generic or brand drug name, e.g. lidocaine" },
          category: { type: "string", maxLength: 100, description: "Therapeutic category as FDA lists it, e.g. Oncology or Anesthesia" },
          status: { type: "string", description: "current, resolved or to be discontinued (default: any)" },
          limit: { type: "number", description: "Listings to return, 1-20 (default 5)" },
        },
        required: [],
      },
      output: {
        example: {
          query: { name: "lidocaine", category: null, status: "Current" }, count: 1,
          shortages: [{ genericName: "Lidocaine Hydrochloride Injection", brandNames: ["XYLOCAINE"], status: "Current", availability: "Limited Availability", company: "Pfizer Inc.", presentation: "Lidocaine, Injection, 1% (NDC 0409-4276-01)", dosageForm: "Injection", packageNdc: "0409-4276-01", therapeuticCategories: ["Anesthesia"], reason: "Demand increase for the drug", relatedInfo: "Next delivery expected in December", resolvedNote: null, updateType: "Reverified", updateDate: "2026-11-19", initialPostingDate: "2020-04-10", discontinuedDate: null, applicationNumber: "NDA006488" }],
          returned: 1, matched: 87, complete: false, truncated: true,
          disclaimer: FDA_DISCLAIMER, source: "api.fda.gov (openFDA drug shortages, public domain)",
        },
      },
    },
    validateInput: readDrugShortagesInput,
    handler: async (i) => {
      const { name, category, status } = readDrugShortagesInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const clauses = [];
      if (name) clauses.push(`(generic_name:"${name}" OR openfda.brand_name:"${name}" OR openfda.generic_name:"${name}")`);
      if (category) clauses.push(`therapeutic_category:"${category}"`);
      if (status) clauses.push(`status:"${status}"`);
      const data = await getJsonAllowEmpty(`https://api.fda.gov/drug/shortages.json?search=${fdaSearch(clauses, "AND")}&limit=${limit}&sort=update_date:desc${openFdaKeyParam()}`);
      const shortages = (data?.results ?? []).map(shortageRow);
      return {
        query: { name: name || null, category: category || null, status: status || null },
        count: shortages.length,
        shortages,
        ...partialFields(data?.meta?.results?.total ?? shortages.length, shortages.length),
        ...clampFields(i.limit, 20),
        disclaimer: FDA_DISCLAIMER,
        source: "api.fda.gov (openFDA drug shortages, public domain)",
      };
    },
  },
  {
    route: "GET /api/drug-orange-book", name: "FDA Orange Book lookup", slug: "drug-orange-book", category: "data", price: "$0.004",
    description:
      "Look up the FDA Orange Book (openFDA) by brand name, active ingredient or application number: each approved product with its applicant, application type and number, dosage form, route, strengths, therapeutic equivalence codes, reference listed drug flag, approval date, listed patents (number, expiration, drug substance or product claim, use code) and exclusivity codes with their expiration dates. Newest approval first; the answer says how many products matched. Live FDA data. ?name=ozempic",
    tags: ["fda", "drug", "orange-book", "patent", "exclusivity", "generic", "therapeutic-equivalence", "openfda", "government"],
    discovery: {
      input: { name: "ozempic", limit: 3 },
      inputSchema: {
        properties: {
          name: { type: "string", maxLength: 100, description: "Brand name or active ingredient, e.g. ozempic or semaglutide" },
          applicationNumber: { type: "string", description: "NDA or ANDA number, six digits with an optional N or A prefix, e.g. N213051" },
          limit: { type: "number", description: "Products to return, 1-20 (default 5)" },
        },
        required: [],
      },
      output: {
        example: {
          query: { name: "ozempic", applicationNumber: null }, count: 1,
          products: [{ brandName: "OZEMPIC", activeIngredients: [{ name: "SEMAGLUTIDE", strength: "1.5MG" }], dosageForm: "TABLET", route: "ORAL", applicant: "NOVO NORDISK INC", applicationType: "NDA", applicationNumber: "N213051", productNumber: "004", marketingStatus: "HUMAN PRESCRIPTION DRUG", teCodes: [], referenceListedDrug: true, referenceStandard: true, approvalDate: "2024-12-09",
            patents: [{ patentNumber: "10278923", expirationDate: "2034-05-02", drugSubstance: true, drugProduct: true, useCode: "U-2628", submissionDate: "2025-02-21" }], patentCount: 9,
            exclusivities: [{ code: "I-976", expirationDate: "2028-10-17" }] }],
          returned: 1, matched: 10, complete: false, truncated: true, maxPatents: ORANGE_PATENTS_MAX,
          disclaimer: FDA_DISCLAIMER, source: "api.fda.gov (openFDA Orange Book, public domain)",
        },
      },
    },
    validateInput: readDrugOrangeBookInput,
    handler: async (i) => {
      const { rawApp, app, name } = readDrugOrangeBookInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const clauses = app ? [`products.application_number:"${app}"`] : [`products.brand_name:"${name}"`, `products.active_ingredients.name:"${name}"`];
      const data = await getJsonAllowEmpty(`https://api.fda.gov/drug/orangebook.json?search=${fdaSearch(clauses, "OR")}&limit=${limit}&sort=approval_date:desc${openFdaKeyParam()}`);
      const products = (data?.results ?? []).map(orangeBookRow);
      return {
        query: { name: name || null, applicationNumber: rawApp || null },
        count: products.length,
        products,
        ...partialFields(data?.meta?.results?.total ?? products.length, products.length),
        ...clampFields(i.limit, 20),
        maxPatents: ORANGE_PATENTS_MAX,
        disclaimer: FDA_DISCLAIMER,
        source: "api.fda.gov (openFDA Orange Book, public domain)",
      };
    },
  },

  // ---- College Scorecard (api.data.gov) — our DATA_GOV_API_KEY -------------
  {
    route: "GET /api/college-lookup", name: "US college lookup (Scorecard)", slug: "college-lookup", category: "data", price: "$0.004",
    description:
      "Look up US colleges by name via the Dept. of Education College Scorecard: state, out-of-state tuition, overall admission rate, and undergraduate size. Live gov data. ?name=Stanford&limit=5",
    tags: ["education", "college", "scorecard", "tuition", "admissions", "government"],
    discovery: {
      input: { name: "Stanford", limit: 5 },
      inputSchema: {
        properties: {
          name: { type: "string", description: "College name (or part of it) to search" },
          limit: { type: "number", description: "Max results 1-20 (default 5)" },
        },
        required: ["name"],
      },
      output: {
        example: {
          query: "Stanford", count: 1,
          colleges: [{ name: "Stanford University", state: "CA", tuitionOutOfStateUsd: 65910, admissionRate: 0.0361, undergraduateSize: 7554 }],
          source: "api.data.gov / collegescorecard (public domain)",
        },
      },
    },
    validateInput: readCollegeLookupInput,
    handler: async (i) => {
      const { name } = readCollegeLookupInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const key = process.env.DATA_GOV_API_KEY || "DEMO_KEY";
      const fields = "school.name,school.state,latest.cost.tuition.out_of_state,latest.admissions.admission_rate.overall,latest.student.size";
      const data = await getJson(
        `https://api.data.gov/ed/collegescorecard/v1/schools?api_key=${encodeURIComponent(key)}&school.name=${encodeURIComponent(name)}&fields=${encodeURIComponent(fields)}&per_page=${limit}`,
      );
      const results = sourceField(data, "results", "list", "College Scorecard");
      return {
        query: name,
        count: results.length,
        colleges: results.map((r) => ({
          name: r["school.name"] ?? null,
          state: r["school.state"] ?? null,
          tuitionOutOfStateUsd: r["latest.cost.tuition.out_of_state"] ?? null,
          admissionRate: r["latest.admissions.admission_rate.overall"] ?? null,
          undergraduateSize: r["latest.student.size"] ?? null,
        })),
        source: "api.data.gov / collegescorecard (public domain)",
      };
    },
  },

  // ---- FEC campaign finance (api.open.fec.gov) — our DATA_GOV_API_KEY ------
  {
    route: "GET /api/fec-candidates", name: "US federal candidates (FEC)", slug: "fec-candidates", category: "data", price: "$0.004",
    description:
      "Search US federal election candidates via the FEC: name, party, office (House/Senate/President), state, incumbent/challenger status, and FEC candidate ID. Live gov data. ?q=warren&limit=5",
    tags: ["fec", "elections", "candidates", "campaign-finance", "politics", "government"],
    discovery: {
      input: { q: "warren", limit: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Candidate name to search" },
          limit: { type: "number", description: "Max results 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "warren", count: 1,
          candidates: [{ name: "WARREN, ELIZABETH", party: "DEMOCRATIC PARTY", office: "Senate", state: "MA", status: "Incumbent", candidateId: "S2MA00170" }],
          source: "api.open.fec.gov (public domain)",
        },
      },
    },
    validateInput: readFecCandidatesInput,
    handler: async (i) => {
      const { q } = readFecCandidatesInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const key = process.env.DATA_GOV_API_KEY || "DEMO_KEY";
      const data = await getJson(
        `https://api.open.fec.gov/v1/candidates/search/?api_key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&per_page=${limit}&sort=name`,
      );
      const results = sourceField(data, "results", "list", "The FEC API");
      return {
        query: q,
        count: results.length,
        candidates: results.map((r) => ({
          name: r.name ?? null,
          party: r.party_full ?? null,
          office: r.office_full ?? null,
          state: r.state ?? null,
          status: r.incumbent_challenge_full ?? null,
          candidateId: r.candidate_id ?? null,
        })),
        source: "api.open.fec.gov (public domain)",
      };
    },
  },

  // ---- USAspending.gov — federal awards (keyless, POST search) -------------
  {
    route: "GET /api/federal-awards", name: "US federal awards search (USAspending)", slug: "federal-awards", category: "data", price: "$0.005",
    description:
      "Search US federal contract awards via USAspending.gov by keyword: recipient, award amount, awarding agency, and description, largest awards first. Live gov data, no key. ?q=Lockheed&limit=5",
    tags: ["usaspending", "federal-spending", "contracts", "procurement", "government", "awards"],
    discovery: {
      input: { q: "Lockheed", limit: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Keyword to search awards (recipient, program, or description text)" },
          limit: { type: "number", description: "Max results 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "Lockheed", count: 2,
          awards: [{ recipient: "LOCKHEED MARTIN CORP", amountUsd: 48063737196.35, agency: "Department of Energy", awardId: "…", description: "…" }],
          source: "api.usaspending.gov (public domain)",
        },
      },
    },
    validateInput: readFederalAwardsInput,
    handler: async (i) => {
      const { q } = readFederalAwardsInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      const body = JSON.stringify({
        filters: { award_type_codes: ["A", "B", "C", "D"], keywords: [q] }, // A-D = contract award types
        fields: ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Description"],
        limit, sort: "Award Amount", order: "desc",
      });
      const data = await getJson("https://api.usaspending.gov/api/v2/search/spending_by_award/", {
        method: "POST", body, headers: { "Content-Type": "application/json", Accept: "application/json" },
      });
      const results = sourceField(data, "results", "list", "USAspending");
      return {
        query: q,
        count: results.length,
        awards: results.map((r) => ({
          recipient: r["Recipient Name"] ?? null,
          amountUsd: r["Award Amount"] != null ? Number(r["Award Amount"]) : null,
          agency: r["Awarding Agency"] ?? null,
          awardId: r["Award ID"] ?? null,
          description: (r["Description"] ?? "").replace(/\s+/g, " ").slice(0, 160),
        })),
        source: "api.usaspending.gov (public domain)",
      };
    },
  },

  // ---- Location intelligence — reliable documented gov geo APIs -----------
  // (Deliberately NOT random ArcGIS FeatureServers: several EPA/USGS ArcGIS
  // mirrors 400/503 intermittently, which fails the "must work when an agent
  // wants it" bar. These two are stable, documented, keyless endpoints.)
  {
    route: "GET /api/geo-lookup", name: "US location lookup (lat/lon)", slug: "geo-lookup", aliases: ["us-location-lookup", "lat-lon-lookup"], category: "data", price: "$0.003",
    description:
      "Resolve a US latitude/longitude to its county, state, and census block FIPS via the US Census Bureau geocoder: the geographic context agents need for any coordinate. Live gov data, no key. ?lat=34.0522&lon=-118.2437",
    tags: ["geo", "location", "county", "census", "fips", "geocoder", "government"],
    discovery: {
      input: { lat: 34.0522, lon: -118.2437 },
      inputSchema: {
        properties: {
          lat: { type: "number", description: "Latitude (-90..90)" },
          lon: { type: "number", description: "Longitude (-180..180)" },
        },
        required: ["lat", "lon"],
      },
      output: {
        example: { lat: 34.0522, lon: -118.2437, county: "Los Angeles County", state: "CA", stateName: "California", blockFips: "060372074001024", source: "geocoding.geo.census.gov (public domain)" },
      },
    },
    validateInput: readGeoLookupInput,
    handler: async (i) => {
      const { lat, lon } = readGeoLookupInput(i);
      // The Census Bureau geocoder is the primary source: it is the official
      // origin of these geographies. The FCC Area API wraps the same data and
      // stays as the fallback; on 2026-10-03 it answered every request HTTP 400
      // with a database login failure, so it cannot be the only source.
      let census = null, censusErr = null;
      try {
        census = await getJson(`https://geocoding.geo.census.gov/geocoder/geographies/coordinates?x=${lon}&y=${lat}&benchmark=Public_AR_Current&vintage=Current_Current&layers=Counties,States,2020%20Census%20Blocks&format=json`, { headers: { Accept: "application/json" } });
      } catch (e) { censusErr = e; }
      const g = census?.result?.geographies;
      if (g && typeof g === "object") {
        const st = g.States?.[0], co = g.Counties?.[0], bl = g["2020 Census Blocks"]?.[0];
        if (!st?.STUSAB) throw bad("no US location found for those coordinates (is the point inside the United States?)", 422);
        return {
          lat, lon,
          county: co?.NAME ?? null,
          state: st.STUSAB,
          stateName: st.NAME ?? null,
          blockFips: bl?.GEOID ?? null,
          source: "geocoding.geo.census.gov (public domain)",
        };
      }
      let data;
      try {
        data = await getJson(`https://geo.fcc.gov/api/census/block/find?latitude=${lat}&longitude=${lon}&format=json`, { headers: { Accept: "application/json" } });
      } catch (e) { throw censusErr || e; }
      const state = data?.State?.code ?? null;
      if (!state) throw bad("no US location found for those coordinates (is the point inside the United States?)", 422);
      return {
        lat, lon,
        county: data?.County?.name ?? null,
        state,
        stateName: data?.State?.name ?? null,
        blockFips: data?.Block?.FIPS ?? null,
        source: "geo.fcc.gov (public domain)",
      };
    },
  },
  {
    route: "GET /api/fema-disasters", name: "FEMA disaster declarations", slug: "fema-disasters", category: "data", price: "$0.004",
    description:
      "Recent FEMA disaster declarations for a US state (openFEMA): title, incident type, declaration type, and date, the federal emergency picture by state, de-duplicated by disaster. Live gov data, no key. ?state=CA&limit=5.",
    tags: ["fema", "disaster", "emergency", "declarations", "openfema", "government"],
    discovery: {
      input: { state: "CA", limit: 5 },
      inputSchema: {
        properties: {
          state: { type: "string", description: "Two-letter US state/territory code (or full state name), e.g. CA" },
          limit: { type: "number", description: "Max distinct disasters 1-20 (default 5)" },
        },
        required: ["state"],
      },
      output: {
        example: {
          state: "CA", count: 1,
          disasters: [{ title: "WILDFIRES", incidentType: "Fire", declarationType: "Major Disaster", declared: "2026-01-08", disasterNumber: 4812 }],
          source: "OpenFEMA (fema.gov)",
          disclaimer: FEMA_NOTICE,
          endpoint: FEMA_SUMMARIES_ENDPOINT,
          accessed: "2026-11-23",
        },
      },
    },
    validateInput: readFemaDisastersInput,
    handler: async (i) => {
      const { st } = readFemaDisastersInput(i);
      const limit = Math.min(Math.max(parseInt(i.limit, 10) || 5, 1), 20);
      // openFEMA returns one row PER COUNTY per disaster, so over-fetch the recent
      // window and de-duplicate by disasterNumber to get N distinct disasters.
      const window = Math.min(limit * 25, 300);
      const accessed = new Date().toISOString().slice(0, 10);
      const url = `${FEMA_SUMMARIES_ENDPOINT}?$filter=state eq '${st}'&$top=${window}&$orderby=declarationDate desc&$select=declarationTitle,incidentType,declarationType,declarationDate,disasterNumber`;
      const data = await getJson(encodeURI(url), { headers: { Accept: "application/json" } });
      const items = Array.isArray(data?.DisasterDeclarationsSummaries) ? data.DisasterDeclarationsSummaries : [];
      // 2026-10-04: DisasterDeclarationsSummaries began answering count 0 for
      // EVERY query (no filter at all included) while FemaWebDisasterDeclarations
      // still served current rows, and this tool sold "CA: 0 disasters" as a 200.
      // So an empty summaries read falls back to the other dataset (one row per
      // disaster, so no de-duplication), and a state that has declarations on
      // record but reads empty from both is FEMA's outage: a 502, never charged.
      // A code outside the known list keeps the plain empty answer it always had.
      if (!items.length) {
        const webUrl = `${FEMA_WEB_ENDPOINT}?$filter=stateCode eq '${st}'&$top=${limit}&$orderby=declarationDate desc&$select=disasterName,incidentType,declarationType,declarationDate,disasterNumber`;
        const web = await getJson(encodeURI(webUrl), { headers: { Accept: "application/json" } });
        const rows = Array.isArray(web?.FemaWebDisasterDeclarations) ? web.FemaWebDisasterDeclarations : [];
        if (rows.length) {
          const disasters = rows.slice(0, limit).map((r) => ({
            title: r.disasterName ?? null,
            incidentType: r.incidentType ?? null,
            declarationType: r.declarationType ?? null,
            declared: (r.declarationDate || "").slice(0, 10) || null,
            disasterNumber: r.disasterNumber ?? null,
          }));
          return { state: st, count: disasters.length, disasters, source: "OpenFEMA FemaWebDisasterDeclarations (fema.gov)", ...femaCitation(FEMA_WEB_ENDPOINT, accessed) };
        }
        if (KNOWN_STATE_CODES.has(st)) throw bad(`openFEMA returned no disaster declarations for ${st} from either dataset; every state has declarations on record, so this is an outage at FEMA.${notChargedHere()}`, 502);
      }
      const seen = new Set();
      const disasters = [];
      for (const r of items) {
        const n = r.disasterNumber;
        if (n == null || seen.has(n)) continue;
        seen.add(n);
        disasters.push({
          title: r.declarationTitle ?? null,
          incidentType: r.incidentType ?? null,
          declarationType: r.declarationType ?? null,
          declared: (r.declarationDate || "").slice(0, 10) || null,
          disasterNumber: n,
        });
        if (disasters.length >= limit) break;
      }
      return { state: st, count: disasters.length, disasters, source: "OpenFEMA (fema.gov)", ...femaCitation(FEMA_SUMMARIES_ENDPOINT, accessed) };
    },
  },
];

// These handlers' every upstream wait is a safeFetch (through this kit's own
// read helper and its retry), which ends at a run's ceiling when one is set
// (src/run-ceiling.js): a caller that stops waiting at a deadline of its own
// can serve them. A handler that gains another kind of wait leaves this list.
// OpenFEMA's terms ask for their disclaimer wherever the data is used, and
// for a citation of the endpoint (with its version) and the access date: the
// description ends with the disclaimer, and every answer carries all three.
attribute(GOV_TOOLS.find((t) => t.slug === "fema-disasters"), "fema");
// Credit lines the sources ask for (src/data-attribution.js): USGS on every
// earthquakes answer, the FDA on every openFDA answer, and the Census
// Bureau's statement on a geo-lookup answer the Census geocoder served (a
// fallback answer from another agency carries its own source only).
creditAnswers(GOV_TOOLS.find((t) => t.slug === "earthquakes"), USGS_CREDIT);
for (const slug of ["drug-adverse-events", "drug-label", "drug-ndc", "drug-recalls", "drug-shortages", "drug-orange-book", "device-510k", "device-adverse-events", "device-recalls", "food-recalls"]) {
  const t = GOV_TOOLS.find((x) => x.slug === slug);
  if (t) creditAnswers(t, OPENFDA_CREDIT);
}
{
  const geo = GOV_TOOLS.find((t) => t.slug === "geo-lookup");
  const inner = geo.handler;
  const censusCredit = (a) => (a && typeof a === "object" && /census\.gov/.test(String(a.source || "")) ? withCredit(a, CENSUS_CREDIT) : a && typeof a === "object" && !("credit" in a) ? { ...a, credit: null } : a); // every answer has the field
  geo.handler = async function geoCredited(...args) { return censusCredit(await inner.apply(this, args)); };
  for (const k of Object.keys(inner)) geo.handler[k] = inner[k];
  Object.defineProperty(geo.handler, "toString", { value: () => String(inner) });
  geo.discovery.output.example = censusCredit(geo.discovery.output.example);
}

markEndsAtCeiling(GOV_TOOLS, ["device-510k", "device-adverse-events", "device-recalls", "drug-adverse-events", "drug-label", "drug-ndc", "drug-orange-book", "drug-recalls", "drug-shortages", "earthquakes", "fec-candidates", "federal-awards", "fema-disasters", "food-recalls", "geo-lookup", "vehicle-recalls", "vin-decode", "weather-alerts"]);

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(GOV_TOOLS, ["weather-alerts"], "National Weather Service");

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(GOV_TOOLS, ["drug-adverse-events", "drug-label", "drug-ndc", "drug-recalls", "device-510k", "device-adverse-events", "device-recalls", "food-recalls"], "openFDA, CC0");

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(GOV_TOOLS, ["vin-decode", "vehicle-recalls", "earthquakes", "fema-disasters", "fec-candidates", "federal-awards", "geo-lookup"], "US government public data");
