// Holiday source: the per-(country, year) holiday lists behind public-holidays
// and the holidays kit, read from the Nager.Date v4 community API
// (https://nagerholidays.com/api/v4, spec /openapi/community-v4.json; v3 at
// date.nager.at reaches end of life 2027-01-31). Terms
// (https://nagerholidays.com/legal/termsofservice): commercial use of the web API
// requires an active sponsorship, which this service holds; the terms forbid
// operating a holiday portal or republishing the dataset, so nothing here
// stores a list beyond a short in-memory cache or serves browsable pages: each
// answer is one per-call computation over the lists it needed.
//
// Cache: one entry per (country, year) and one per (country, UTC day) for the
// upcoming-holidays read, each served without a refetch for FRESH_MS and, when
// the source fails, for at most MAX_AGE_MS (24 h) as a `stale` copy; an older
// entry is never served and is dropped. At most MAX_ENTRIES of each, oldest
// evicted. Errors are never cached. No in-flight sharing: each run's reads are
// its own, so every wait is a safeFetch that ends at the run's ceiling.
//
// Observance: the v4 lists carry each holiday on its calendar date (v3 moved
// some to the observed weekday). A business-day answer applies a published
// observance rule where one is in OBSERVANCE below, each cited by URL; any other
// country is answered from the listed dates alone and says so.
import { noteSourceRead } from "../read-time.js";
import { safeFetch } from "./fetch-guard.js";
import { ceilingPassed } from "../run-ceiling.js";

// The source's address lives here alone: a move edits HOLIDAY_API (and V3_API
// below until v3's end of life) and the host list beside them, which every
// tool that reads the source declares as its upstreamHosts
// (scripts/test-holidays-kit.js holds the list to the two addresses).
export const HOLIDAY_API = "https://nagerholidays.com/api/v4";
export const HOLIDAY_HOSTS = Object.freeze(["nagerholidays.com", "date.nager.at"]);
export const HOLIDAY_TYPES = Object.freeze(["Public", "Bank", "School", "Authorities", "Optional", "Observance"]);
// Accepted input years (the published public-holidays contract); the source
// itself serves a rolling window inside it and its refusal is passed on as a 400.
export const YEAR_MIN = 1975, YEAR_MAX = 2099;
export const FRESH_MS = 12 * 60 * 60 * 1000;
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_ENTRIES = 500;
const MAX_ROWS = 200;
const DAY_MS = 86400000;

export function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// ── upstream read ────────────────────────────────────────────────────────────
async function defaultRead(url) {
  let html;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      ({ html } = await safeFetch(url, { maxBytes: 1024 * 1024, ownUpstream: true }));
      break;
    } catch (e) {
      // One retry on a 5xx or a timeout; none once a run's ceiling has passed.
      if (attempt === 0 && !ceilingPassed() && (e.statusCode === 502 || e.statusCode === 504)) continue;
      throw e;
    }
  }
  if (!html || !String(html).trim()) return null; // 204: a known country with no rows
  try { return JSON.parse(html); } catch { throw bad("The holiday source returned non-JSON", 502); }
}
let read = defaultRead;
/** Tests only: replace the upstream read (url -> parsed JSON | null, or throw) and clear the caches. */
export function __setHolidayReadForTests(fn) { read = fn || defaultRead; YEAR_CACHE.clear(); NEXT_CACHE.clear(); V3_CACHE.clear(); }

// ── cache ────────────────────────────────────────────────────────────────────
const YEAR_CACHE = new Map(); // "CC:YYYY" -> { rows, fetchedAt }
const NEXT_CACHE = new Map(); // "CC:YYYY-MM-DD" -> { rows, fetchedAt }
const V3_CACHE = new Map(); // "CC:YYYY" -> { rows, fetchedAt } (v3 rows, until its end of life)
export const __caches = { YEAR_CACHE, NEXT_CACHE, V3_CACHE };
let now = () => Date.now();
/** Tests only: a clock for cache ageing. */
export function __setNowForTests(fn) { now = fn || (() => Date.now()); }

function cacheGet(cache, key) {
  const e = cache.get(key);
  if (!e) return null;
  if (now() - e.fetchedAt >= MAX_AGE_MS) { cache.delete(key); return null; }
  noteSourceRead(e.fetchedAt); // the answer's read time (src/read-time.js)
  return e;
}
function cachePut(cache, key, rows) {
  if (!cache.has(key) && cache.size >= MAX_ENTRIES) {
    let oldestKey = null, oldestAt = Infinity;
    for (const [k, v] of cache) if (v.fetchedAt < oldestAt) { oldestAt = v.fetchedAt; oldestKey = k; }
    if (oldestKey !== null) cache.delete(oldestKey);
  }
  const fetchedAt = now();
  noteSourceRead(fetchedAt);
  cache.set(key, { rows, fetchedAt });
}

// ── input checks ─────────────────────────────────────────────────────────────
export function parseCountry(v, field = "country") {
  const c = String(v ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) throw bad(`${field} must be a 2-letter ISO 3166-1 code (e.g. US, DE, JP)`);
  return c;
}
export function parseYear(v, field = "year") {
  const y = Number(v);
  if (!Number.isInteger(y) || y < YEAR_MIN || y > YEAR_MAX) throw bad(`${field} must be an integer between ${YEAR_MIN} and ${YEAR_MAX}`);
  return y;
}
/** An ISO 3166-2 subdivision of `country` ("DE-BY"), or null when absent. */
export function parseSubdivision(v, country, field = "subdivision") {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim().toUpperCase();
  if (!/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(s)) throw bad(`${field} must be an ISO 3166-2 code such as DE-BY or US-CA`);
  if (s.slice(0, 2) !== country) throw bad(`${field} ${s} is not in country ${country}`);
  return s;
}
/** A list of holiday types (comma text or array), canonical case; null when absent. */
export function parseTypes(v, field = "types") {
  if (v === undefined || v === null || v === "") return null;
  const parts = (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x ?? "").trim()).filter(Boolean);
  if (parts.length > HOLIDAY_TYPES.length) throw bad(`${field} lists at most ${HOLIDAY_TYPES.length} types`);
  const out = [];
  for (const p of parts) {
    const t = HOLIDAY_TYPES.find((x) => x.toLowerCase() === p.toLowerCase());
    if (!t) throw bad(`${field} must be among ${HOLIDAY_TYPES.join(", ")}`);
    if (!out.includes(t)) out.push(t);
  }
  return out.length ? out : null;
}
export function parseIsoDate(v, field = "date") {
  const s = String(v ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw bad(`${field} must be a date as YYYY-MM-DD`);
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  if (new Date(t).toISOString().slice(0, 10) !== s) throw bad(`${field} is not a calendar date: ${s}`);
  if (+m[1] < YEAR_MIN || +m[1] > YEAR_MAX) throw bad(`${field} must fall between ${YEAR_MIN} and ${YEAR_MAX}`);
  return s;
}

// ── rows ─────────────────────────────────────────────────────────────────────
// Names the source gives that a country itself does not use, per country and
// date (MM-DD), with the name that country's own calendars use. Canada keeps
// December 26 as Boxing Day (Canada Labour Code s. 166, "Boxing Day"); the
// source lists it as St. Stephen's Day, Ireland's name for the same date.
export const HOLIDAY_NAME_FIXES = Object.freeze({
  CA: Object.freeze({ "12-26": Object.freeze({ from: "St. Stephen's Day", to: "Boxing Day" }) }),
});
/** The name a country uses for a source row's holiday. Pure; exported for tests. */
export function holidayNameFor(country, date, name) {
  const fix = HOLIDAY_NAME_FIXES[String(country || "").toUpperCase()]?.[String(date || "").slice(5)];
  return fix && name === fix.from ? fix.to : name;
}
function normalize(h, country = null) {
  if (!h || typeof h !== "object" || typeof h.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(h.date)) return null;
  const subs = Array.isArray(h.subdivisionCodes) ? h.subdivisionCodes.filter((s) => typeof s === "string").slice(0, 100) : null;
  return {
    date: h.date,
    name: typeof h.name === "string" ? holidayNameFor(country, h.date, h.name) : null,
    nationalHoliday: h.nationalHoliday === true,
    subdivisionCodes: subs && subs.length ? subs : null,
    holidayTypes: Array.isArray(h.holidayTypes) ? h.holidayTypes.filter((t) => HOLIDAY_TYPES.includes(t)) : [],
  };
}
function rowsOf(j, country = null) {
  if (j === null) return [];
  if (!Array.isArray(j)) throw bad("The holiday source returned an unexpected shape", 502);
  return j.slice(0, MAX_ROWS).map((h) => normalize(h, country)).filter(Boolean);
}
function mapSourceError(e, country, what) {
  if (e?.upstreamStatus === 404) return bad(`no holiday data for country "${country}" - the source covers about 120 countries by ISO 3166-1 alpha-2 code`);
  if (e?.upstreamStatus === 400) return Object.assign(bad(`${what} is outside the years the holiday source publishes (a rolling window around the current year)`), { outsideWindow: true });
  return e;
}

/** The holiday rows of (country, year): { rows, fetchedAt, stale }. */
export async function holidaysForYear(country, year) {
  const key = `${country}:${year}`;
  const hit = cacheGet(YEAR_CACHE, key);
  if (hit && now() - hit.fetchedAt < FRESH_MS) return { rows: hit.rows, fetchedAt: hit.fetchedAt, stale: false };
  let rows;
  try {
    rows = rowsOf(await read(`${HOLIDAY_API}/Holidays/${country}/${year}`), country);
  } catch (e) {
    const mapped = mapSourceError(e, country, `year ${year}`);
    if (mapped.statusCode === 400 || !hit) throw mapped;
    console.warn(`[holidays] source failed - serving ${key} cached at ${new Date(hit.fetchedAt).toISOString()}`);
    return { rows: hit.rows, fetchedAt: hit.fetchedAt, stale: true };
  }
  cachePut(YEAR_CACHE, key, rows);
  return { rows, fetchedAt: now(), stale: false };
}

/** Upcoming holidays (next 365 days) of `country`: { rows, fetchedAt, stale }. */
export async function nextHolidays(country) {
  const key = `${country}:${new Date(now()).toISOString().slice(0, 10)}`;
  const hit = cacheGet(NEXT_CACHE, key);
  if (hit && now() - hit.fetchedAt < FRESH_MS) return { rows: hit.rows, fetchedAt: hit.fetchedAt, stale: false };
  let rows;
  try {
    rows = rowsOf(await read(`${HOLIDAY_API}/Holidays/${country}/Next`), country);
  } catch (e) {
    const mapped = mapSourceError(e, country, "the request");
    if (mapped.statusCode === 400 || !hit) throw mapped;
    return { rows: hit.rows, fetchedAt: hit.fetchedAt, stale: true };
  }
  cachePut(NEXT_CACHE, key, rows);
  return { rows, fetchedAt: now(), stale: false };
}

// ── v3 compatibility (public-holidays only, until v3's end of life) ──────────
// The v3 API (same publisher, same terms and sponsorship) answers until
// 2027-01-31. Every other read is v4. This one stays on v3 because v4 has no
// equivalent: its Holidays rows carry no localName, list each holiday on its
// calendar date (v3 gave the observed weekday in countries with no rule in
// OBSERVANCE), and its years are a rolling window narrower than the years v3 serves.
// v4 has no long-weekend endpoint either; long-weekends is computed here from
// the v4 year lists, so it never read v3. The self-hosted v4 container serves
// the same v4 shape, so it would not restore the v3 fields. Until then public-holidays keeps v3's meaning from it: `date` is
// the date v3 lists (the observed weekday where v3 moved a holiday), `localName`
// is v3's local name, and a year outside v4's window is answered from v3. From
// 2027-02-01 `date` is computed with the observance rules below where a country
// has one (else the calendar date), `localName` is null, and such a year is a 400.
export const V3_API = "https://date.nager.at/api/v3";
export const V3_END_OF_LIFE = "2027-01-31";
const V3_LAST_MS = Date.parse("2027-02-01T00:00:00Z");
export const v3Alive = () => now() < V3_LAST_MS;

function normalizeV3(h, country = null) {
  if (!h || typeof h !== "object" || typeof h.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(h.date)) return null;
  const counties = Array.isArray(h.counties) ? h.counties.filter((x) => typeof x === "string").slice(0, 100) : null;
  return {
    date: h.date, localName: typeof h.localName === "string" ? h.localName : null, name: typeof h.name === "string" ? holidayNameFor(country, h.date, h.name) : null,
    nationalHoliday: h.global === true, subdivisionCodes: counties && counties.length ? counties : null,
    holidayTypes: Array.isArray(h.types) ? h.types.filter((t) => HOLIDAY_TYPES.includes(t)) : [],
  };
}
async function v3Year(country, year) {
  const key = `${country}:${year}`;
  const hit = cacheGet(V3_CACHE, key);
  if (hit && now() - hit.fetchedAt < FRESH_MS) return { rows: hit.rows, stale: false };
  let rows;
  try {
    const j = await read(`${V3_API}/PublicHolidays/${year}/${country}`);
    if (j !== null && !Array.isArray(j)) throw bad("The holiday source returned an unexpected shape", 502);
    rows = (j || []).slice(0, MAX_ROWS).map((h) => normalizeV3(h, country)).filter(Boolean);
  } catch (e) {
    const mapped = e?.upstreamStatus >= 400 && e?.upstreamStatus < 500 ? bad(`no holiday data for country "${country}" in ${year}`) : e;
    if (mapped.statusCode === 400 || !hit) throw mapped;
    return { rows: hit.rows, stale: true };
  }
  cachePut(V3_CACHE, key, rows);
  return { rows, stale: false };
}

/** The observed date of each listed row under the country's published rule
 *  (index -> YYYY-MM-DD): the US federal rule for nationwide public holidays,
 *  GOV.UK substitute days for any UK row, Japan's substitute holiday for a
 *  nationwide Sunday holiday. Rows with no rule keep their calendar date. */
export function observedDates(country, rows) {
  const rule = observanceFor(country, "public");
  const out = rows.map((r) => r.date);
  if (!rule) return out;
  const listed = new Set(rows.map((r) => toDay(r.date)));
  const taken = new Set();
  const order = rows.map((r, i) => i).sort((a, b) => rows[a].date.localeCompare(rows[b].date));
  for (const i of order) {
    const r = rows[i], d = toDay(r.date), wd = weekdayOf(d);
    if (rule === "us-federal" && r.nationalHoliday && r.holidayTypes.includes("Public") && r.holidayTypes.includes("Bank") && (wd === 6 || wd === 0)) {
      out[i] = fromDay(wd === 6 ? d - 1 : d + 1);
    } else if (rule === "gb-substitute" && (wd === 6 || wd === 0)) {
      let x = d + 1;
      while (weekdayOf(x) === 6 || weekdayOf(x) === 0 || listed.has(x) || taken.has(x)) x++;
      taken.add(x); out[i] = fromDay(x);
    } else if (rule === "jp-substitute" && r.nationalHoliday && wd === 0) {
      let x = d + 1;
      while (listed.has(x) || taken.has(x)) x++;
      taken.add(x); out[i] = fromDay(x);
    }
  }
  return out;
}

/** public-holidays rows with v3's meaning kept: { rows, stale, source }. Each
 *  row: date (observed), calendarDate (v4's date; null when only v3 answered),
 *  localName, name, nationalHoliday, subdivisionCodes, holidayTypes. */
export async function publicHolidaysCompat(country, year) {
  let v4;
  try {
    v4 = await holidaysForYear(country, year);
  } catch (e) {
    if (!e.outsideWindow) throw e;
    if (!v3Alive()) throw bad(`year ${year} is outside the years the holiday source publishes (a rolling window around the current year); other years were answered from the earlier source until it closed on ${V3_END_OF_LIFE}`);
    const v3 = await v3Year(country, year);
    return { rows: v3.rows.map((r) => ({ ...r, calendarDate: null })), stale: v3.stale, source: "v3" };
  }
  let v3rows = null, v3stale = false;
  if (v3Alive()) {
    try { const v3 = await v3Year(country, year); v3rows = v3.rows; v3stale = v3.stale; } catch { v3rows = null; }
  }
  const observed = observedDates(country, v4.rows);
  const used = new Set();
  const key = (r) => (r.subdivisionCodes || []).slice().sort().join(",");
  const find = (r, sameRegions) => (v3rows || []).findIndex((x, k) => !used.has(k) && x.name === r.name && Math.abs(toDay(x.date) - toDay(r.date)) <= 7 && (!sameRegions || key(x) === key(r)));
  const rows = v4.rows.map((r, i) => {
    let k = find(r, true);
    if (k < 0) k = find(r, false);
    const m = k >= 0 ? v3rows[k] : null;
    if (m) used.add(k);
    return { date: m ? m.date : observed[i], calendarDate: r.date, localName: m ? m.localName : null, name: r.name, nationalHoliday: r.nationalHoliday, subdivisionCodes: r.subdivisionCodes, holidayTypes: r.holidayTypes };
  });
  return { rows, stale: v4.stale || v3stale, source: v3rows ? "v4+v3" : "v4" };
}

/** True when `row` applies in the region: nationwide, or listed for `subdivision`. */
export function appliesIn(row, subdivision) {
  if (row.nationalHoliday) return true;
  return !!subdivision && Array.isArray(row.subdivisionCodes) && row.subdivisionCodes.includes(subdivision);
}
export const hasAnyType = (row, types) => !types || row.holidayTypes.some((t) => types.includes(t));

// ── dates ────────────────────────────────────────────────────────────────────
export const toDay = (iso) => Math.round(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / DAY_MS);
export const fromDay = (d) => new Date(d * DAY_MS).toISOString().slice(0, 10);
export const weekdayOf = (d) => new Date(d * DAY_MS).getUTCDay(); // 0 Sun .. 6 Sat
export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A weekend as weekday numbers from "Sat,Sun"-style text; default Saturday and Sunday. */
export function parseWeekend(v, field = "weekend") {
  if (v === undefined || v === null || v === "") return [6, 0];
  const parts = (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x ?? "").trim().slice(0, 3).toLowerCase()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    const i = DAY_NAMES.findIndex((n) => n.toLowerCase() === p);
    if (i < 0) throw bad(`${field} lists weekday names such as Fri,Sat or Sat,Sun`);
    if (!out.includes(i)) out.push(i);
  }
  if (out.length > 3) throw bad(`${field} names at most three days`);
  return out;
}

// ── observance rules (each a published rule, cited) ──────────────────────────
export const OBSERVANCE = Object.freeze({
  // U.S. Office of Personnel Management, federal holidays: a Saturday holiday is
  // observed the preceding Friday, a Sunday holiday the following Monday
  // (5 U.S.C. 6103(b); Executive Order 11582).
  "us-federal": { source: "https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/", rule: "Saturday holiday observed the preceding Friday; Sunday holiday observed the following Monday" },
  // Federal Reserve holidays (Board of Governors, a U.S. government work):
  // for a holiday on a Saturday the Reserve Banks are open the preceding
  // Friday; for one on a Sunday they are closed the following Monday.
  "us-fed": { source: "https://www.federalreserve.gov/aboutthefed/k8.htm", rule: "Saturday holiday: open the preceding Friday; Sunday holiday: closed the following Monday", credit: "Source: Board of Governors of the Federal Reserve System." },
  // GOV.UK bank holidays (Open Government Licence v3.0): a bank holiday on a
  // weekend is replaced by a substitute weekday, normally the next Monday.
  "gb-substitute": { source: "https://www.gov.uk/bank-holidays", rule: "a weekend bank holiday is replaced by the next weekday that is not already a holiday", credit: "Contains public sector information licensed under the Open Government Licence v3.0." },
  // Japan, Act on National Holidays (国民の祝日に関する法律), Article 3, as the
  // Cabinet Office publishes it (Public Data License 1.0): a national holiday
  // on a Sunday moves to the closest following day that is not a national
  // holiday, and a day between two national holidays is a holiday.
  "jp-substitute": { source: "https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html", rule: "a Sunday national holiday moves to the next day that is not a national holiday; a weekday between two national holidays is a holiday", credit: "出典：内閣府「国民の祝日について」（https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html）、PDL1.0" },
});
/** The observance rule a country's business days use under `basis`, or null. */
export function observanceFor(country, basis) {
  if (country === "US") return basis === "bank" ? "us-fed" : "us-federal";
  if (country === "GB") return "gb-substitute";
  if (country === "JP") return "jp-substitute";
  return null;
}

/** Map of day number -> { name, observedFrom|null } for the listed holidays
 *  `list` ({date,name}) after `rule`. Weekend days for the substitute rules are
 *  Saturday and Sunday, as those rules are written. */
export function applyObservance(list, rule) {
  const out = new Map();
  const listed = new Set(list.map((h) => toDay(h.date)));
  const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
  for (const h of sorted) {
    const d = toDay(h.date), wd = weekdayOf(d);
    if (rule === "us-federal" && (wd === 6 || wd === 0)) {
      out.set(d, { name: h.name, observedFrom: null });
      out.set(wd === 6 ? d - 1 : d + 1, { name: h.name, observedFrom: h.date });
    } else if (rule === "us-fed" && wd === 0) {
      out.set(d, { name: h.name, observedFrom: null });
      out.set(d + 1, { name: h.name, observedFrom: h.date });
    } else if (rule === "gb-substitute" && (wd === 6 || wd === 0)) {
      out.set(d, { name: h.name, observedFrom: null });
      let s = d + 1;
      while (weekdayOf(s) === 6 || weekdayOf(s) === 0 || listed.has(s) || out.has(s)) s++;
      out.set(s, { name: h.name, observedFrom: h.date });
    } else if (rule === "jp-substitute" && wd === 0) {
      out.set(d, { name: h.name, observedFrom: null });
      let s = d + 1;
      while (listed.has(s) || out.has(s)) s++;
      out.set(s, { name: h.name, observedFrom: h.date });
    } else if (!out.has(d)) {
      out.set(d, { name: h.name, observedFrom: null });
    }
  }
  if (rule === "jp-substitute") {
    for (const d of listed) {
      const mid = d + 1;
      if (listed.has(mid + 1) && !listed.has(mid) && !out.has(mid) && weekdayOf(mid) !== 0) {
        out.set(mid, { name: "National holiday (between two national holidays)", observedFrom: null });
      }
    }
  }
  return out;
}

/** A business-day calendar for a region over `years`: { closed, rule, rows, stale }.
 *  `basis` "public" uses Public holidays; "bank" uses Bank holidays and falls back
 *  to Public when the country tags none (`basisUsed` says which). */
export async function regionCalendar(country, subdivision, basis, years, { optional = [] } = {}) {
  const want = [...years, ...optional.filter((y) => !years.includes(y))];
  const reads = await Promise.all(want.map((y) => holidaysForYear(country, y).catch((e) => {
    // An optional year is read only so an observed date can move into range;
    // the source's window refusal there is not an error.
    if (optional.includes(y) && !years.includes(y) && e.statusCode === 400) return { rows: [], stale: false };
    throw e;
  })));
  const all = reads.flatMap((r) => r.rows).filter((r) => appliesIn(r, subdivision));
  let basisUsed = basis;
  let list = all.filter((r) => r.holidayTypes.includes(basis === "bank" ? "Bank" : "Public"));
  if (basis === "bank" && !all.some((r) => r.holidayTypes.includes("Bank"))) {
    basisUsed = "public";
    list = all.filter((r) => r.holidayTypes.includes("Public"));
  }
  const rule = observanceFor(country, basisUsed);
  // A rule written for nationwide holidays applies to nationwide rows; a
  // regional row stands on its own date, except the GOV.UK rule, which is
  // written for every UK nation's bank holidays.
  const ruled = rule && rule !== "gb-substitute" ? list.filter((r) => r.nationalHoliday) : list;
  const plain = rule && rule !== "gb-substitute" ? list.filter((r) => !r.nationalHoliday) : [];
  const closed = applyObservance(ruled, rule);
  for (const r of plain) { const d = toDay(r.date); if (!closed.has(d)) closed.set(d, { name: r.name, observedFrom: null }); }
  const regional = reads.some((r) => r.rows.some((x) => !x.nationalHoliday && x.holidayTypes.includes(basisUsed === "bank" ? "Bank" : "Public")));
  return { closed, rule, basisUsed, regional, stale: reads.some((r) => r.stale) };
}

/** The calendar years a span of day numbers touches ({ years }), and the next
 *  one as `optional` (a holiday there can be observed back inside the span). */
export function yearsFor(dLo, dHi) {
  const y0 = +fromDay(dLo).slice(0, 4), y1 = +fromDay(dHi).slice(0, 4);
  const years = [];
  for (let y = y0; y <= y1; y++) years.push(y);
  return { years, optional: y1 + 1 <= YEAR_MAX ? [y1 + 1] : [] };
}
