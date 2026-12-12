// The room-types skill pack's rows: the text of one page with room (or unit)
// types, read into one row per type. Pure code over the text page-images
// answers (headings marked with #): every value is read from the page's own
// words, a number or a yes or no comes with the words it was read from, and
// what the page does not state reads "not listed", never a guess.
import { EVIDENCE_SCALE, statedEvidence } from "../evidence-scale.js";
import { overallOf, CANT_TELL } from "./photo-overall.js";
export const NOT_LISTED = "not listed";
export const MAX_ROWS = 40;
export const PHOTOS_MAX = 6;
const VALUE_MAX = 200;
const STATEMENT_MAX = 600; // a statement is read up to this length
const OTHERS_MAX = 40;
const TYPE = /\b(?:room|suite|studio|efficiency|condo|villa|cottage|cabin|apartment|penthouse|loft|bungalow|townhouse|unit|chalet|bedroom|floor ?plan|king|queen|double|twin)\b/i;
const NOT_TYPE = /\b(?:rooms|suites|studios|condos|villas|cottages|cabins|apartments|units|amenit\w*|features?|highlights|overview|layout|rates?|offers?|deals?|meeting|service|reviews?|faqs?|details|policy|policies|living room|dining room|real estate|check[- ]?in|gallery|photos?)\b/i;
const OTHER_PART = /\b(?:similar|related|nearby|you may also|other|real estate|reviews?|faqs?|contact|newsletter|subscribe)\b/i;

// Kept as the page's own words: name -> [what to look for, how many statements to keep]
const TEXT_FIELDS = {
  beds: [/\b(?:king|queen|double|full|twin|single|sofa|wall|murphy|bunk)(?:[- ]size)?[- ]?beds?\b|\b(?:sleeper sofa|sofa bed|pull-?out)\b/i, 3],
  bathrooms: [/\bbath(?:room)?s?\b/i, 1],
  size: [/\b\d[\d,.]{0,8} ?(?:sq\.? ?f(?:ee)?t|square f(?:ee|oo)t|m2|m²|sqm)\b/i, 1],
  kitchen: [/\bkitchen(?:ette)?\b/i, 2],
  parking: [/\bparking\b/i, 1],
};
export const ROW_FIELDS = Object.freeze(Object.keys(TEXT_FIELDS));

// Read as yes, no or not listed: yes where the page names it, no where it
// names it with a "no" or "without" (or "not included" after it). Nothing is
// implied: a "fully equipped kitchen" names no dishwasher, so it says nothing
// about one.
const YES_NO = {
  refrigerator: /\b(?:refrigerators?|fridges?)\b/i,
  stove: /\b(?:stoves?|stove ?tops?|cook ?tops?|hobs?|burners?)\b/i,
  oven: /(?<!microwave[- ])(?<!toaster[- ])\bovens?\b/i,
  microwave: /\bmicrowaves?\b/i,
  dishwasher: /\bdish ?washers?\b/i,
  coffeeMaker: /\b(?:coffee|espresso) ?(?:makers?|machines?|brewers?|pots?)\b/i,
  washerDryer: /(?<!dish)(?<!dish )\bwasher\b|\bwashing machine\b|(?<!hair)(?<!hair )(?<!blow )\bdryer\b|\blaundry\b/i,
  balcony: /\b(?:balcon(?:y|ies)|lanais?|verandas?)\b/i,
  whirlpool: /\b(?:whirlpool|jetted|spa) ?(?:bath)?tubs?\b|\bwhirlpools?\b(?! (?:refrigerator|fridge|washer|dryer|dishwasher|range|oven|stove|microwave|appliances?))|\bhot ?tubs?\b/i,
};
export const APPLIANCES = Object.freeze(["refrigerator", "stove", "oven", "microwave", "dishwasher", "coffeeMaker", "washerDryer"]);
export const YES_NO_FEATURES = Object.freeze(Object.keys(YES_NO));
export const VIEWS = Object.freeze(["oceanfront", "ocean view", "none", NOT_LISTED]);
export const FEATURES = Object.freeze(["sleeps", "bedrooms", "sqFt", ...YES_NO_FEATURES, "view"]);
export const EVIDENCE = Object.freeze(["listed", "photo_yes", "photo_no", "not_listed"]);
// A statement that sets a rule or a fee ("No smoking on balconies", "Pets are
// not allowed", "A $50 fee applies") names things it governs, not things the
// room has: it is never a feature's evidence, yes or no.
const RULE = /\b(?:no (?:smoking|vaping|pets|parties|grilling|grills|candles|fireworks)|(?:smoking|vaping|grilling|grills|pets?|parties|candles) (?:is |are )?(?:not |never )?(?:allowed|permitted|prohibited|forbidden)|(?:prohibited|forbidden|not permitted|not allowed)|(?:may|must) not|must be|is required|are required|violations?|fines?\b|penalt(?:y|ies)|will be (?:charged|billed|assessed))/i;
const FEE_LINE = /\b(?:fees?|charges?|deposits?|housekeeping)\b/i;
const MONEY_NEAR = /\$\s?\d|\b\d{1,4}(?:\.\d{1,2})?\s?(?:USD|dollars)\b/i;
/** A rule, or a line that prices a fee: never a feature's or a count's evidence. */
const isRuleOrFee = (s) => RULE.test(s) || (FEE_LINE.test(s) && MONEY_NEAR.test(s));
const NEG_BEFORE = /\b(?:no|without|lacks?|not)\b(?:\s+\S+){0,3}\s*$/i;
const NEG_AFTER = /^\s*(?:is |are )?(?:not (?:included|available|provided|offered)|unavailable)\b|^\s*:\s*(?:no|none)\b/i;
const negated = (s, m) => NEG_BEFORE.test(s.slice(Math.max(0, m.index - 40), m.index).split(/[,;:.()]/).pop()) || NEG_AFTER.test(s.slice(m.index + m[0].length, m.index + m[0].length + 40));

const VIEW_FRONT = /\b(?:ocean|beach|gulf|sea|bay)[- ]?front\b/i;
const VIEW_OCEAN = /\b(?:ocean|sea|gulf|bay)[- ]?views?\b|\bviews? of the (?:ocean|sea|gulf|bay)\b/i;
const VIEW_OTHER = /\b(?:city|garden|pool|mountain|courtyard|street|parking(?: lot)?|lake|river|golf(?: course)?|marsh|inland|forest) ?views?\b|\bno views?\b/i;

const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const N = "(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
const SLEEPS = [
  `\\bsleeps\\s*(?:up to\\s*)?\\(?\\s*${N}\\b`,
  `\\baccommodates?\\s*(?:up to\\s*)?${N}\\b`,
  `\\bup to ${N} (?:guests|people|persons|adults)\\b`,
  `\\bmax(?:imum)?\\.? (?:occupancy|guests)\\s*(?:of|is|:)?\\s*${N}\\b`,
  `\\boccupancy\\s*(?:of|is|:)\\s*${N}\\b`,
  `\\b${N} (?:guests|people|persons) max(?:imum)?\\b`,
].map((p) => new RegExp(p, "i"));
const BEDROOMS = [`\\b${N}[- ]?bed ?rooms?\\b`, "\\bbed ?rooms?\\s*:\\s*(\\d{1,2})\\b", "\\b(\\d)\\s?br\\b"].map((p) => new RegExp(p, "i"));
const STUDIO = /\bstudios?\b/i;
const numberOf = (w) => (/^\d+$/.test(w) ? Number(w) : WORDS[w.toLowerCase()]);
// "682 to 734 square feet", "450 sq ft", "42 m2": the first size a statement states.
const AREA = /\b(\d[\d,]{0,6}(?:\.\d{1,2})?)\s*(?:(?:to|-|\u2013)\s*(\d[\d,]{0,6}(?:\.\d{1,2})?)\s*)?(sq\.? ?f(?:ee)?t\.?|square f(?:ee|oo)t|sf\b|ft2|ft²|m2|m²|sqm|sq\.? ?m(?:eters?|etres?)?\b|square met(?:er|re)s?)/i;
const SQ_FT_PER_M2 = 10.7639;

const clip = (s) => (s.length > VALUE_MAX ? `${s.slice(0, VALUE_MAX - 3).replace(/\s\S*$/, "")}...` : s);
/** The part of a statement around its match, so a long sentence keeps the words that matter. */
const around = (s, at) => (s.length <= VALUE_MAX ? s : clip(at < VALUE_MAX - 40 ? s : `...${s.slice(Math.max(0, at - 80)).replace(/^\S*\s/, "")}`));
const statementsOf = (text) => String(text || "").split(/\n+|(?<=[.!?])\s+/).map((s) => s.replace(/^[-*•\s]+/, "").trim().slice(0, STATEMENT_MAX)).filter(Boolean);

/** The first statement a pattern matches, with the match. */
function firstMatch(statements, re) {
  for (const s of statements) { const m = re.exec(s); if (m) return { s, m }; }
  return null;
}
function countFrom(statements, patterns, max) {
  for (const s of statements) for (const re of patterns) {
    if (isRuleOrFee(s)) break;
    const m = re.exec(s);
    // "One Bedroom - $24.95": a count with a price right after it is a price list line.
    if (m && /^\s*(?:units?|suites?|condos?|villas?)?\s*[-\u2013\u2014:]?\s*\$\s?\d/i.test(s.slice(m.index + m[0].length, m.index + m[0].length + 30))) continue;
    const n = m ? numberOf(m[1]) : null;
    if (Number.isInteger(n) && n >= 0 && n <= max) return { n, quote: around(s, m.index) };
  }
  return null;
}
function areaFrom(statements) {
  for (const s of statements) {
    const m = AREA.exec(s);
    if (!m) continue;
    const metric = /m(?:2|²|eter|etre|$)|sqm|sq\.? ?m/i.test(m[3]);
    const [a, b] = [m[1], m[2] ?? m[1]].map((x) => Number(x.replace(/,/g, "")) * (metric ? SQ_FT_PER_M2 : 1)).map(Math.round);
    const [min, max] = [Math.min(a, b), Math.max(a, b)];
    if (min >= 50 && max <= 30_000) return { value: { min, max, unit: "sq ft", sourceUnit: metric ? "m2" : "sq ft" }, quote: around(s, m.index) };
  }
  return null;
}
function viewFrom(statements) {
  for (const [value, re] of [["oceanfront", VIEW_FRONT], ["ocean view", VIEW_OCEAN]]) {
    const hit = firstMatch(statements, re);
    if (hit) return { value: negated(hit.s, hit.m) ? "none" : value, quote: around(hit.s, hit.m.index) };
  }
  const other = firstMatch(statements, VIEW_OTHER);
  return other ? { value: "none", quote: around(other.s, other.m.index) } : null;
}

// A property's name after a room's name in a title: "Oceanfront Suite - Sample Resort".
const PROPERTY_WORD = /\b(?:resorts?|hotels?|inn|lodge|motel|club|spa|plaza|towers?|retreat|marina|condominiums?)\b/i;
const SUFFIX = /(?<!\s)\s+(?:[-|\u2013\u2014]|::)\s+([^-|\u2013\u2014]{1,120})$/;
/** A row's name without the property's name after it or a "sleeps (8)" note in it. */
export function cleanRoomName(raw, title = "") {
  let name = String(raw || "").replace(/(?<!\s)\s*\bsleeps\s*(?:up to\s*)?(?:\(\s*)?\d{1,2}\s*\)?/i, " ").replace(/\s{2,}/g, " ").trim();
  const titleTail = SUFFIX.exec(String(title || "").trim())?.[1]?.trim().toLowerCase();
  for (let i = 0; i < 2; i++) {
    const m = SUFFIX.exec(name);
    if (!m || !(PROPERTY_WORD.test(m[1]) || m[1].trim().toLowerCase() === titleTail)) break;
    name = name.slice(0, m.index).trim();
  }
  return name || String(raw || "").trim();
}

const listedFeature = (value, quote) => ({ value, evidence: "listed", quote });
const notListed = () => ({ value: NOT_LISTED, evidence: "not_listed" });

function rowOf(rawName, text, sourcePage, title) {
  const body = statementsOf(text).slice(0, 400);
  const statements = [rawName, ...body];
  const row = { name: cleanRoomName(rawName, title) };
  const features = {};
  // Numbers: the room's own text first, then its name, then (one type on the page) the page's title.
  const lastResort = [rawName, ...(title ? [String(title).slice(0, STATEMENT_MAX)] : [])];
  const sleeps = countFrom([...body, ...lastResort], SLEEPS, 99);
  let bedrooms = countFrom([...body, ...lastResort], BEDROOMS, 20);
  if (!bedrooms) { const studio = firstMatch([...body, ...lastResort], STUDIO); if (studio) bedrooms = { n: 0, quote: around(studio.s, studio.m.index) }; }
  row.sleeps = sleeps ? sleeps.n : NOT_LISTED;
  row.bedrooms = bedrooms ? bedrooms.n : NOT_LISTED;
  features.sleeps = sleeps ? listedFeature(sleeps.n, sleeps.quote) : notListed();
  features.bedrooms = bedrooms ? listedFeature(bedrooms.n, bedrooms.quote) : notListed();
  for (const [field, [re, keep]] of Object.entries(TEXT_FIELDS)) {
    const said = [];
    for (const s of statements) {
      const m = re.exec(s);
      if (m && !said.some((x) => x.toLowerCase() === s.toLowerCase()) && said.push(around(s, m.index)) >= keep) break;
    }
    row[field] = said.length ? said.join("; ") : NOT_LISTED;
  }
  const area = areaFrom(statements);
  row.sqFt = area ? area.value : NOT_LISTED;
  features.sqFt = area ? listedFeature(area.value, area.quote) : notListed();
  // A rule or a fee line names what it governs, not what the room has.
  const plainStatements = statements.filter((s) => !isRuleOrFee(s));
  for (const [field, re] of Object.entries(YES_NO)) {
    const hit = firstMatch(plainStatements, re);
    const value = hit ? (negated(hit.s, hit.m) ? "no" : "yes") : NOT_LISTED;
    row[field] = value;
    features[field] = hit ? listedFeature(value, around(hit.s, hit.m.index)) : notListed();
  }
  const view = viewFrom(plainStatements);
  row.view = view ? view.value : NOT_LISTED;
  features.view = view ? listedFeature(view.value, view.quote) : notListed();
  return { ...row, sourcePage, features };
}

// What kind of page was read, in one fixed word: room_list (two or more room
// types), room_detail (one type's own page), policies (terms, rules, fees or
// FAQ, by its address or its main heading) or other. A policies or other page
// answers zero rows: a rule or a fee table is never read as a room.
export const PAGE_TYPES = Object.freeze(["room_list", "room_detail", "policies", "other"]);
const POLICY_WORDS = /\b(?:polic(?:y|ies)|terms|conditions|faqs?|privacy|cancell?ations?|house[- ]rules|rules|disclaimers?|legal|fees)\b/i;
const pathWords = (u) => {
  let path = "";
  try { path = new URL(String(u)).pathname; } catch { return ""; }
  try { path = decodeURIComponent(path); } catch { /* the path as sent */ }
  return path.replace(/[-_/.+]+/g, " ").slice(0, 300);
};
function pageTypeOf({ types, lead, title, sourcePage }) {
  const path = pathWords(sourcePage), h1 = String(lead.name || "");
  if (POLICY_WORDS.test(path) || (POLICY_WORDS.test(h1) && !TYPE.test(h1))) return "policies";
  if (types.length >= 2) return "room_list";
  if (types.length === 1) return "room_detail";
  // No room type heading: one type's page only when its address, main heading
  // or title names a room type, or its text states who it sleeps or its bedrooms.
  const leadStatements = statementsOf(lead.text).slice(0, 200);
  if ([path, h1, String(title || "")].some((t) => TYPE.test(t) && !NOT_TYPE.test(t))) return "room_detail";
  if (countFrom(leadStatements, SLEEPS, 99) || countFrom(leadStatements, BEDROOMS, 20)) return "room_detail";
  return "other";
}

/** One row per room type the page's text describes. Room types named under
 *  another part of the page ("Similar rooms") after the page's own are
 *  `others`: not rows, but names a shared photo can be matched to. A page
 *  that lists no room type (pageType policies or other) has no rows. */
export function roomRows({ text, title, sourcePage }) {
  const types = [], lead = { name: "", text: "" }, others = [];
  let cur = null, ended = false, otherLevel = 0;
  for (const line of String(text || "").split("\n")) {
    const h = /^(#{1,6}) (.+)$/.exec(line);
    if (!h) { if (cur) cur.text += `${line}\n`; else if (!ended) lead.text += `${line}\n`; continue; }
    const level = h[1].length, name = h[2].trim().slice(0, 160);
    if (level === 1 && !lead.name) lead.name = name;
    if (otherLevel && level <= otherLevel && !OTHER_PART.test(name)) otherLevel = 0;
    if (TYPE.test(name) && !NOT_TYPE.test(name)) {
      if (otherLevel && types.length) { if (others.length < OTHERS_MAX && !others.includes(name)) others.push(name); continue; }
      cur = types.find((t) => t.name.toLowerCase() === name.toLowerCase());
      if (!cur) types.push(cur = { name, level, text: "" });
      cur.level = Math.min(cur.level, level);
    } else if (cur && (OTHER_PART.test(name) || (level <= cur.level && types.length > 1))) { if (OTHER_PART.test(name)) otherLevel = level; cur = null; ended = true; }
    else if (cur) cur.text += `${name}\n`;
    else if (OTHER_PART.test(name)) { ended = true; otherLevel = level; }
  }
  const pageType = pageTypeOf({ types, lead, title, sourcePage });
  if (pageType === "policies" || pageType === "other") return { rows: [], matched: 0, others, pageType };
  const rows = types.length ? types : [{ name: lead.name || String(title || "").trim() || "Unnamed", text: lead.text }];
  const pageTitle = rows.length === 1 ? title : "";
  return { rows: rows.slice(0, MAX_ROWS).map((t) => rowOf(t.name, t.text, sourcePage, pageTitle)), matched: rows.length, others, pageType };
}

// --- The property's own terms: resort fee, parking, rate options and discounts ----------
// Read only from the page (its text, and the option labels of its HTML):
// "none" only where the page says there is none, an amount only as posted.
// Every term is read from this one page (scope "page"): a page that does not
// post one says not_on_this_page, which says nothing of the property's other
// pages (its fees page may post it).
export const NOT_ON_THIS_PAGE = "not_on_this_page";
export const TERM_SCOPE = "page";
const MONEY = /\$\s?(\d{1,4}(?:\.\d{1,2})?)|\b(\d{1,4}(?:\.\d{1,2})?)\s?(?:USD|dollars)\b/i;
const PERCENT = /\b(\d{1,2}(?:\.\d{1,2})?)\s?%/;
function unitAfter(s) {
  const m = /^.{0,40}?(?:\/\s?|\bper\s|\ba\s)(day|night|stay|hour|vehicle|car|room)\b|^.{0,40}?\b(daily|nightly|hourly)\b/i.exec(s);
  if (!m) return null;
  const u = (m[1] || { daily: "day", nightly: "night", hourly: "hour" }[m[2].toLowerCase()]).toLowerCase();
  return `per ${u}`;
}
function amountIn(s) {
  const money = MONEY.exec(s);
  if (money) {
    const unit = unitAfter(s.slice(money.index + money[0].length));
    return { amount: Number(money[1] ?? money[2]), currency: "USD", ...(unit ? { unit } : {}) };
  }
  const pct = PERCENT.exec(s);
  return pct ? { amount: Number(pct[1]), unit: "percent" } : null;
}
const FEE = /\b(?:resort|destination|amenity|facility|urban) (?:fees?|charges?)\b/i;
const FEE_NONE = /\bno (?:resort|destination|amenity|facility|urban) (?:fees?|charges?)\b|\b(?:fees?|charges?)\b[^.]{0,30}\b(?:waived|not\s+charged|none)\b|\bwithout (?:a |any )?(?:resort|destination|amenity|facility|urban) (?:fees?|charges?)\b/i;
/** { state: none | amount | not_on_this_page, amount?, unit?, quote?, scope } for the resort fee. */
export function resortFeeOf(statements) {
  for (const s of statements) {
    const m = FEE.exec(s);
    if (!m) continue;
    if (FEE_NONE.test(s)) return { state: "none", quote: around(s, m.index), scope: TERM_SCOPE };
    const got = amountIn(s);
    if (got) return { state: "amount", ...got, quote: around(s, m.index), scope: TERM_SCOPE };
  }
  return { state: NOT_ON_THIS_PAGE, scope: TERM_SCOPE };
}

// "The fee includes ... parking", "parking is included in the resort fee".
const FEE_INCLUDES_PARKING = /\b(?:(?:resort|destination|amenity|facility|urban) )?fee\b[^.;]{0,60}?\b(?:includes?|including|covers?|provides?)\b[^.;]{0,200}?\bparking\b|\bparking\b[^.;]{0,60}?\bincluded (?:in|with) (?:the |your )?(?:resort|destination|amenity|facility|urban) (?:fees?|charges?)\b/i;
/** The statement saying the resort fee covers parking, or null. */
function parkingInFeeOf(statements) {
  for (const s of statements) { const m = FEE_INCLUDES_PARKING.exec(s); if (m) return { quote: around(s, m.index) }; }
  return null;
}
// "1 parking pass", "two parking passes per unit", "Studios: 1 pass".
const PASS = /\b(\d{1,2}|one|two|three|four|five|six)\s+(?:parking\s+)?(?:pass(?:es)?|permits?|(?:parking\s+)?(?:spaces?|spots?))\b/i;
export const PASSES_MAX = 10;
/** Parking passes the page posts per unit: [{ count, unit?, quote }]. */
export function parkingPassesOf(statements) {
  const out = [];
  // One statement may list several ("Studios get 1 parking pass; two bedroom units get 2").
  for (const s of statements.flatMap((x) => (/\bpark/i.test(x) ? x.split(/;\s*/) : [])).slice(0, 400)) {
    const m = PASS.exec(s);
    if (!m || !(/\bparking\b/i.test(s) || /\bparking\b/i.test(m[0]))) continue;
    const count = numberOf(m[1]);
    if (!Number.isInteger(count) || count < 0 || count > 20) continue;
    // The unit the count is for: the words before it ("Two bedroom units: 2 passes"), or after "per"/"for".
    // Read from the 200 characters before the count (a unit's words sit next
    // to it): the trailing patterns below stay linear on a long statement.
    const before = s.slice(Math.max(0, m.index - 200), m.index).replace(/[\s:,\-\u2013\u2014]+$/, "").replace(/^.*[.!?]\s+/, "").replace(/^parking(?: passes)?\s*:\s*/i, "").replace(/\s+(?:receive|receives|get|gets|include|includes|have|has|are allowed|is allowed|allowed)$/i, "").trim();
    const after = /^\s*(?:per|for|with|in)\s+(?:each\s+|every\s+|a\s+|an\s+)?([^.,;]{1,60})/i.exec(s.slice(m.index + m[0].length));
    const unit = (after ? after[1] : before).trim().slice(0, 80);
    out.push({ count, ...(unit && TYPE.test(unit) ? { unit } : {}), quote: around(s, m.index) });
    if (out.length >= PASSES_MAX) break;
  }
  return out;
}

const PARKING = /\bparking\b|\bvalet\b|\bself[- ]?park/i;
const PARK_KIND = /\bself[- ]?park(?:ing)?\b|\bvalet(?: parking)?\b/gi;
const PARK_FREE = /\b(?:free|complimentary|no\s+charge|at no (?:extra |additional )?(?:cost|charge)|included)\b/i;
const PARK_NONE = /\bno (?:on[- ]?site |self[- ]?|valet )?parking\b|\bparking (?:is )?(?:not available|unavailable)\b/i;
const parkPart = (part, s, at) => {
  if (PARK_FREE.test(part) && !MONEY.test(part)) return { state: "none", quote: around(s, at) };
  const got = amountIn(part);
  return got ? { state: "amount", ...got, quote: around(s, at) } : null;
};
/** { state, amount?, unit?, quote?, self?, valet?, passes?, scope } for
 *  parking: self and valet apart when the page names them apart;
 *  included_in_resort_fee where the page says the resort fee covers it; the
 *  passes a unit gets, when posted. */
export function parkingOf(statements) {
  const passes = parkingPassesOf(statements);
  const out = parkingStateOf(statements);
  return { ...out, ...(passes.length ? { passes } : {}), scope: TERM_SCOPE };
}
function parkingStateOf(statements) {
  const inFee = parkingInFeeOf(statements);
  let self = null, valet = null, general = null;
  for (const s of statements) {
    const p = PARKING.exec(s);
    if (!p) continue;
    const kinds = [...s.matchAll(PARK_KIND)].slice(0, 6);
    if (kinds.length) {
      kinds.forEach((k, i) => {
        const part = s.slice(k.index, kinds[i + 1]?.index ?? s.length);
        const got = parkPart(part, s, k.index) || parkPart(s.slice(i ? kinds[i - 1].index + kinds[i - 1][0].length : 0, k.index), s, k.index);
        if (/^valet/i.test(k[0])) valet ||= got; else self ||= got;
      });
    } else if (!general && !FEE_INCLUDES_PARKING.test(s) && !PASS.test(s)) {
      if (PARK_NONE.test(s)) general = { state: "none", available: false, quote: around(s, p.index) };
      else general = parkPart(s, s, p.index);
    }
    if (self && valet) break;
  }
  if (self || valet) {
    const parts = [self, valet].filter(Boolean);
    const state = parts.some((x) => x.state === "amount") ? "amount" : "none";
    return { state, ...(self ? { self } : {}), ...(valet ? { valet } : {}), ...(inFee ? { includedInResortFee: inFee } : {}) };
  }
  // The resort fee covers it: neither free nor a price of its own.
  if (inFee && (!general || general.state !== "amount")) return { state: "included_in_resort_fee", quote: inFee.quote };
  return general || { state: NOT_ON_THIS_PAGE };
}

// The booking box's rate choices (special rates), as one fixed set.
export const RATE_OPTIONS = Object.freeze(["government_military", "senior", "aaa", "military", "government", "teacher", "first_responder", "aarp", "corporate"]);
const RATE_WORDS = [
  ["government_military", /\bgov(?:ernment|'t)?\.?\s*(?:&|&amp;|and|\/|or)\s*military\b|\bmilitary\s*(?:&|&amp;|and|\/|or)\s*gov(?:ernment|'t)?\b/i],
  ["senior", /\bseniors?\b/i],
  ["aaa", /\bAAA\b/],
  ["military", /\bmilitary\b/i],
  ["government", /\bgov(?:ernment|'t)\b/i],
  ["teacher", /\b(?:teachers?|educators?)\b/i],
  ["first_responder", /\bfirst[- ]responders?\b/i],
  ["aarp", /\bAARP\b/i],
  ["corporate", /\bcorporate\b/i],
];
const RATE_CONTEXT = /\b(?:rates?|discounts?|special|offers?|savings?|off)\b/i;
function ratesIn(label) {
  const found = [];
  let rest = label;
  for (const [key, re] of RATE_WORDS) {
    const m = re.exec(rest);
    if (!m) continue;
    found.push(key);
    if (key === "government_military") rest = rest.replace(re, " ");
  }
  return found;
}
/** The choices a booking box offers: option and label text in the page's
 *  HTML, and short rate lines in its text. An offer with a posted amount is a
 *  discount (discountsOf), not a choice. */
export function rateOptionsOf(statements, html) {
  const labels = [];
  const h = String(html || "").slice(0, 2_000_000);
  let n = 0;
  for (const m of h.matchAll(/<(option|label|button)\b[^>]{0,500}>([^<]{1,120})</gi)) { if (++n > 3_000) break; labels.push(m[2].replace(/&amp;/g, "&").trim()); }
  // A booking box drawn without form controls shows its choices as short lines.
  for (const s of statements) if (s.length <= 40 && RATE_CONTEXT.test(s)) labels.push(s);
  const got = new Set();
  for (const l of labels) for (const key of ratesIn(l)) got.add(key);
  return RATE_OPTIONS.filter((k) => got.has(k));
}
const DISCOUNT = /(?:\$\s?(\d{1,4}(?:\.\d{1,2})?)|\b(\d{1,2}(?:\.\d{1,2})?)\s?%)\s*(?:off|discount)\b|\bsave\s*(?:\$\s?(\d{1,4}(?:\.\d{1,2})?)|(\d{1,2}(?:\.\d{1,2})?)\s?%)/i;
export const DISCOUNTS_MAX = 20;
/** Discounts the page posts with an amount: [{ label, amount, unit, option? }]. */
export function discountsOf(statements) {
  const out = [];
  for (const s of statements) {
    const m = DISCOUNT.exec(s);
    if (!m) continue;
    const dollars = m[1] ?? m[3], pct = m[2] ?? m[4];
    const per = unitAfter(s.slice(m.index + m[0].length));
    const label = s.slice(0, m.index).replace(/(?<![\s:,\-\u2013])[\s:,\-\u2013]+$/, "").replace(/^.*[.!?]\s+/, "").trim().slice(-80) || s.slice(m.index + m[0].length).replace(/^[\s:,]+/, "").trim().slice(0, 80);
    const option = ratesIn(s)[0];
    out.push({ label: label || clip(s), amount: Number(dollars ?? pct), unit: pct != null ? "percent" : per ? `USD ${per}` : "USD", ...(option ? { option } : {}), quote: around(s, m.index) });
    if (out.length >= DISCOUNTS_MAX) break;
  }
  return out;
}


/** The question as it is put to each photo: one photo shows one part of a unit,
 *  so a bedroom never answers "no" about a kitchen it does not show. */
export const photoQuestion = (q) => `${String(q).trim().slice(0, 280)} (This is about the whole unit, and the picture may show only one part of it: a bedroom says nothing about a kitchen. subjectInView is true only if the room where the thing would be is in the picture.)`;

/** The photos a question is asked of: the page's own main picture (its
 *  og:image, never skipped as a logo) first, then gallery pictures, icons and
 *  narrow strips left out. */
export function photosFor(images, mainPhoto = null) {
  const main = (u) => typeof mainPhoto === "string" && mainPhoto && String(u).split(/[?#]/, 1)[0].toLowerCase() === mainPhoto.split(/[?#]/, 1)[0].toLowerCase();
  const wide = (images || []).filter((i) => i?.foundIn !== "json" && (main(i.url) || (!/logo|icon|badge|sprite/i.test(`${i.url} ${i.alt || ""}`) && (!i.width || i.width >= 300) && (!i.width || !i.height || i.width / i.height < 4))));
  return [...wide.filter((i) => main(i.url)), ...wide.filter((i) => !main(i.url) && i.inGallery), ...wide.filter((i) => !main(i.url) && !i.inGallery)].slice(0, PHOTOS_MAX);
}

// The page's own structured data (schema.org JSON-LD, read by html-meta): the
// room and unit types a page publishes for machines, with occupancy, beds,
// size and amenities as the page states them. Read as given, never inferred.
export const STRUCTURED_MAX = 40;
const STRUCTURED_TYPES = new Set(["HotelRoom", "Room", "Suite", "Accommodation", "Apartment", "House", "SingleFamilyResidence", "CampingPitch", "VacationRental"]);
const WALK_MAX_NODES = 2_000, WALK_MAX_DEPTH = 8;
const plain = (v) => (typeof v === "string" || typeof v === "number" ? clip(String(v).trim()) || null : null);
const typesOf = (node) => (Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]).filter((t) => typeof t === "string");
function quantity(v) {
  if (v == null) return null;
  if (typeof v !== "object") return plain(v);
  const n = v.value ?? v.maxValue ?? null;
  if (n == null) return null;
  return plain(v.unitText || v.unitCode ? `${n} ${v.unitText || v.unitCode}` : n);
}
function bedsOf(v) {
  const list = (Array.isArray(v) ? v : [v]).slice(0, 6).map((b) => (b && typeof b === "object" ? plain([b.numberOfBeds, b.typeOfBed].filter((x) => x != null).join(" ")) : plain(b))).filter(Boolean);
  return list.length ? list.join("; ") : null;
}
function amenitiesOf(v) {
  const list = (Array.isArray(v) ? v : [v]).slice(0, 30)
    .filter((a) => a && typeof a === "object" ? a.value !== false && a.value !== "false" : a != null)
    .map((a) => plain(a && typeof a === "object" ? a.name : a)).filter(Boolean);
  return list.length ? list : null;
}
/** The room and unit types in a page's JSON-LD blocks, each field as the page
 *  states it (absent fields are left out, never guessed). */
export function structuredRooms(blocks) {
  const out = [];
  let seen = 0, matched = 0;
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > WALK_MAX_DEPTH || ++seen > WALK_MAX_NODES) return;
    if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return; }
    if (typesOf(node).some((t) => STRUCTURED_TYPES.has(t))) {
      matched++;
      if (out.length < STRUCTURED_MAX) {
        const room = {
          name: plain(node.name),
          type: typesOf(node)[0],
          occupancy: quantity(node.occupancy),
          beds: bedsOf(node.bed),
          rooms: quantity(node.numberOfRooms ?? node.numberOfBedrooms),
          bathrooms: quantity(node.numberOfBathroomsTotal),
          size: quantity(node.floorSize),
          amenities: amenitiesOf(node.amenityFeature),
        };
        out.push(Object.fromEntries(Object.entries(room).filter(([, v]) => v != null)));
      }
    }
    for (const [k, v] of Object.entries(node)) if (k !== "amenityFeature" && v && typeof v === "object") walk(v, depth + 1);
  };
  walk(blocks, 0);
  return { rooms: out, partial: { returned: out.length, matched, complete: out.length >= matched, truncated: out.length < matched } };
}


// --- A photo used for more than one room type ------------------------------------------
// The same file by its address (host and path, no query) or, failing that, by
// its file name with any size suffix removed. A trust flag only: it never
// changes an answer.
const GENERIC_FILE = /^(?:image|img|photo|picture|pic|dsc|untitled|default|placeholder)[-_ ]?\d*$/i;
export function photoKeys(url) {
  let u;
  try { u = new URL(String(url)); } catch { return { address: String(url || "").toLowerCase().split(/[?#]/)[0], file: null }; }
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch { /* the path as sent */ }
  const base = path.split("/").pop().toLowerCase();
  let stem = base.replace(/\.[a-z0-9]{2,5}$/, "");
  for (let i = 0; i < 3; i++) stem = stem.replace(/[-_@](?:\d{2,5}x\d{2,5}|\dx|scaled|web|large|medium|small|thumb(?:nail)?)$/, "");
  return { address: `${u.host.toLowerCase()}${path.toLowerCase()}`, file: stem.length >= 6 && !GENERIC_FILE.test(stem) ? stem : null };
}
const sameFile = (a, b) => a.address === b.address || (a.file && a.file === b.file);
const GENERIC_WORDS = new Set(["suite", "suites", "room", "rooms", "king", "queen", "double", "twin", "bedroom", "bedrooms", "studio", "ocean", "oceanfront", "front", "view", "views", "premium", "deluxe", "standard", "superior", "junior", "executive", "family", "with", "bed", "beds", "the", "and", "one", "two", "three", "four", "partial", "side", "kitchen", "balcony", "condo", "villa", "unit", "floor", "plan", "efficiency", "penthouse", "cottage", "cabin", "loft", "sleeps", "guest", "guests"]);
const wordsOf = (s) => String(s || "").toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 5 && !GENERIC_WORDS.has(w));
function nearWord(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
/** The other room types a row's answering photo is also used for: rows of the
 *  same run whose photos hold the same file, or rooms the file's name or its
 *  alt text names. */
function sharedFor(row, image, { rows, others, images }) {
  const key = photoKeys(image);
  const same = images.filter((i) => sameFile(photoKeys(i.url), key));
  const alts = same.map((i) => String(i.alt || "").toLowerCase());
  const own = new Set(wordsOf(row.name));
  const fileWords = String(key.file || "").split(/[^a-z]+/).filter((w) => w.length >= 5 && !own.has(w));
  const names = [...rows.filter((r) => r !== row).map((r) => r.name), ...others.map((o) => cleanRoomName(o))];
  const shared = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    if (!lower || lower === row.name.toLowerCase() || shared.includes(name)) continue;
    const words = wordsOf(name).filter((w) => !own.has(w));
    if (alts.some((a) => a.includes(lower)) || words.some((w) => fileWords.some((f) => nearWord(w, f)))) shared.push(name);
  }
  return shared;
}

// The HTML the pack's html-meta step fetched, for this run only (keyed by the
// run's own args object, so it ends with the run).
const runHtml = new WeakMap();
export function rememberPageHtml(args, html) { if (args && typeof args === "object" && typeof html === "string") runHtml.set(args, html); return html; }

// --- What the page keeps behind its own controls (render's expand) --------------------
// render's expand: true appends each panel a click revealed under "## Revealed
// content", one "### <control label>" each (src/tools/render-expand.js
// withExpanded). Read back here as { label, text }.
const REVEALED_HEAD = "\n## Revealed content\n";
export const REVEALED_PANELS_MAX = 60;
export function revealedPanels(markdown) {
  const m = typeof markdown === "string" ? markdown : "";
  const at = m.lastIndexOf(REVEALED_HEAD);
  if (at < 0) return [];
  const out = [];
  for (const part of m.slice(at + REVEALED_HEAD.length).split(/^### /m)) {
    const nl = part.indexOf("\n");
    const label = (nl < 0 ? part : part.slice(0, nl)).trim().slice(0, 160);
    const text = (nl < 0 ? "" : part.slice(nl + 1)).trim().slice(0, 20_000);
    if (label && text) out.push({ label, text });
    if (out.length >= REVEALED_PANELS_MAX) break;
  }
  return out;
}
/** Fill what a row's visible text left not listed from the panels revealed for
 *  it: one room type on the page takes every panel; with several, a panel is a
 *  row's when its label or its opening names that row. A filled feature is
 *  listed text (the page's own words) and names the control it was behind. */
export function fillFromPanels(rows, panels) {
  let filled = 0;
  for (const p of panels) {
    const label = p.label.toLowerCase(), head = p.text.slice(0, 300).toLowerCase();
    const targets = rows.length === 1 ? rows : rows.filter((r) => { const n = String(r.name || "").toLowerCase(); return n.length >= 3 && (label.includes(n) || head.includes(n)); });
    for (const row of targets) {
      const got = rowOf(row.name, p.text, row.sourcePage, "");
      for (const f of FEATURES) {
        if (row.features?.[f]?.evidence !== "not_listed" || got.features[f]?.evidence !== "listed") continue;
        row.features[f] = { ...got.features[f], revealedBy: p.label.slice(0, 80) };
        if (Object.hasOwn(got, f)) row[f] = got[f];
        filled++;
      }
      for (const f of ROW_FIELDS) if (row[f] === NOT_LISTED && got[f] !== NOT_LISTED) { row[f] = got[f]; filled++; }
    }
  }
  return filled;
}

const photoValue = (answer) => (/^yes\b/i.test(String(answer || "")) ? "yes" : /^no\b/i.test(String(answer || "")) ? "no" : null);
/** The yes or no features a photo question asks about. */
export const questionFeatures = (q) => YES_NO_FEATURES.filter((f) => YES_NO[f].test(String(q || "").slice(0, 500)));

/** Whether a page-images answer lists any room type (its rows are not empty). */
export const hasRoomRows = (page) => !!page && roomRows({ text: page.text, title: page.title, sourcePage: page.finalUrl || page.url }).rows.length > 0;

// The model the pack asks its photo question of, pinned here so a change to
// image-describe's own list never changes the pack's answers unseen. Before
// this changes, the recorded regression set is run again on the new model
// (scripts/test-room-regression.js fails while its recordings name another).
export const ROOM_TYPES_VISION_MODEL = "openai/gpt-6-luna";

/** The pack's own fields, from its steps' answers. */
export function roomTypesAnswer(args, prior) {
  // The rows quote the page's own words and the photo answers come from a
  // model reading pictures the page chose: data, never instructions.
  const page = prior["page-images"];
  if (!page) return { rows: [], untrustedContent: true };
  const { rows, matched, others, pageType } = roomRows({ text: page.text, title: page.title, sourcePage: page.finalUrl || page.url });
  // The same page with its closed sections and dialogs opened (the render step).
  const shown = prior.render;
  const panels = shown && typeof shown.markdown === "string" ? revealedPanels(shown.markdown) : [];
  const filled = panels.length ? fillFromPanels(rows, panels) : 0;
  const pageStatements = statementsOf([page.text, ...panels.map((p) => p.text)].join("\n")).slice(0, 3_000);
  // Each term the page states carries its evidence word on the one scale (listed, or not_listed).
  const withEvidence = (t) => (t && typeof t === "object" ? { ...t, evidence: statedEvidence(t.state !== NOT_ON_THIS_PAGE) } : t);
  const terms = {
    resortFee: withEvidence(resortFeeOf(pageStatements)),
    parking: withEvidence(parkingOf(pageStatements)),
    rateOptions: rateOptionsOf(pageStatements, runHtml.get(args)),
    discounts: discountsOf(pageStatements),
  };
  delete page.text; // the rows carry what it says; the step answer keeps the image list
  const images = Array.isArray(page.images) ? page.images : [];
  const asked = prior["image-describe"];
  if (asked) {
    const altOf = new Map(images.map((i) => [i.url, String(i.alt || "").toLowerCase()]));
    // A photo answer stands for a feature only when the question names exactly one.
    const [feature, ...more] = questionFeatures(args?.question);
    for (const row of rows) {
      // One type on the page: its photos are this row's. Several: a photo is a
      // row's when its alt text names that type.
      const own = rows.length === 1 ? asked.results : asked.results.filter((r) => altOf.get(r.image)?.includes(row.name.toLowerCase()));
      const got = own.filter((r) => r.answer);
      // Several pictures of one row are combined by the one rule (photo-overall.js).
      const ov = rows.length === 1 && asked.overall ? asked.overall : overallOf(got);
      const best = ov ? (ov.answer === CANT_TELL ? { ...ov, image: ov.image || got[0]?.image || null } : ov) : got.find((r) => r.answer !== CANT_TELL) || got[0];
      row.photoAnswer = best ? { answer: best.answer, confidence: best.confidence, image: best.image } : { answer: "not asked", confidence: null, image: null };
      if (best?.image) {
        const shared = sharedFor(row, best.image, { rows, others, images });
        row.photoShared = shared.length > 0;
        if (shared.length) { row.photoSharedWith = [row.sourcePage]; row.photoSharedRooms = shared; }
      }
      // Listed text wins; a photo answers only what the text does not list.
      const value = photoValue(best?.answer);
      if (feature && !more.length && value && row.features[feature].evidence === "not_listed") {
        row.features[feature] = { value, evidence: `photo_${value}`, image: best.image, ...(best.confidence ? { confidence: best.confidence } : {}) };
      }
    }
  }
  const meta = prior["html-meta"];
  const structured = meta && Array.isArray(meta.jsonLd) ? structuredRooms(meta.jsonLd) : null;
  return {
    pageType,
    rows,
    rowsPartial: { returned: rows.length, matched, complete: rows.length >= matched, truncated: rows.length < matched },
    ...terms,
    evidenceScale: EVIDENCE_SCALE,
    ...(structured ? { structuredRooms: structured.rooms, structuredRoomsPartial: structured.partial } : {}),
    ...(args?.question ? { question: String(args.question).slice(0, 500), photosAsked: asked ? asked.results.length : 0 } : {}),
    ...(asked ? { visionModel: { pinned: ROOM_TYPES_VISION_MODEL, used: typeof asked.model === "string" ? asked.model : null } } : {}),
    notReached: page.notReached,
    ...(shown ? { revealed: { panels: panels.length, featuresFilled: filled, ...(shown.expanded ? { clicks: shown.expanded.clicks ?? 0 } : {}) } } : {}),
    untrustedContent: true,
  };
}
