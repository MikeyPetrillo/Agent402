// policy-finder's pure half: dates, page kinds, fields and the choice of the
// current version as of a date. No network, no model: every value comes from
// fixed text patterns over the text a page shows, each with the sentence it
// came from (src/tools/policy-finder-kit.js fetches the pages).
//
// Bounded work: a page's text is capped (MAX_TEXT_CHARS) before any pattern
// runs, a sentence is capped (MAX_SENTENCE_CHARS), and every pattern below is
// a plain alternation or a bounded repeat with no nested quantifier, so a
// hostile page costs time linear in its capped length.
import { maxOf, minOf } from "../spread-safe.js";

import { statedEvidence } from "../evidence-scale.js";
export const MAX_TEXT_CHARS = 200_000;
export const MAX_SENTENCE_CHARS = 600;
export const QUOTE_CHARS = 300;
const MAX_SENTENCES = 4_000;

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const monthOf = (s) => MONTHS[String(s).toLowerCase().slice(0, 3)] || null;
const pad = (n) => String(n).padStart(2, "0");
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** An ISO day (YYYY-MM-DD) for a valid calendar date, else null. */
export function isoDay(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > lastDay(y, m)) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** A date string from metadata (ISO, RFC 2822, a PDF "D:YYYYMMDD..." date) as an ISO day, else null. */
export function dayOf(value) {
  const s = String(value ?? "").trim().slice(0, 64);
  if (!s) return null;
  let m = /^D:(\d{4})(\d{2})(\d{2})/.exec(s);
  if (m) return isoDay(+m[1], +m[2], +m[3]);
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return isoDay(+m[1], +m[2], +m[3]);
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return isoDay(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

// One date in running text. Each alternative is a fixed shape:
//   Month D[, YYYY] | D Month YYYY | YYYY-MM-DD | M/D/YYYY | Month YYYY
const DATE_RE = new RegExp(
  `\\b${MONTH_RE}\\.?\\s{1,3}(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s{1,3}(\\d{4}))?\\b` +
  `|\\b(\\d{1,2})(?:st|nd|rd|th)?\\s{1,3}${MONTH_RE}\\.?,?\\s{1,3}(\\d{4})\\b` +
  `|\\b(\\d{4})-(\\d{2})-(\\d{2})\\b` +
  `|\\b(\\d{1,2})\\/(\\d{1,2})\\/(\\d{4})\\b` +
  `|\\b${MONTH_RE}\\.?,?\\s{1,3}(\\d{4})\\b`,
  "gi");

/** Every date in a sentence: { y|null, m, d, index, end, monthOnly }. */
export function datesIn(text) {
  const out = [];
  const s = String(text ?? "");
  DATE_RE.lastIndex = 0;
  for (let m; (m = DATE_RE.exec(s)) && out.length < 40;) {
    let y = null, mo = null, d = null, monthOnly = false;
    if (m[1]) { mo = monthOf(m[1]); d = +m[2]; y = m[3] ? +m[3] : null; }
    else if (m[4]) { d = +m[4]; mo = monthOf(m[5]); y = +m[6]; }
    else if (m[7]) { y = +m[7]; mo = +m[8]; d = +m[9]; }
    else if (m[10]) { mo = +m[10]; d = +m[11]; y = +m[12]; }
    else if (m[13]) { mo = monthOf(m[13]); y = +m[14]; d = 1; monthOnly = true; }
    if (!mo || !d || d > 31 || mo > 12) continue;
    if (y !== null && !isoDay(y, mo, d)) continue;
    out.push({ y, m: mo, d, index: m.index, end: m.index + m[0].length, monthOnly });
  }
  return out;
}

const RANGE_GAP = /^\s{0,3}(?:-|\u2013|\u2014|to|through|thru|until|till|and)\s{0,3}$/i;
const SAME_MONTH_RANGE = new RegExp(`\\b${MONTH_RE}\\.?\\s{1,3}(\\d{1,2})\\s{0,2}(?:-|\\u2013|\\u2014|to|through)\\s{0,2}(\\d{1,2}),?\\s{1,3}(\\d{4})\\b`, "gi");

/** Date ranges in a sentence: [{ from, to }] as ISO days. A start with no year
 *  takes the end's (the year before when its month is later). */
export function rangesIn(text) {
  const s = String(text ?? "");
  const out = [];
  SAME_MONTH_RANGE.lastIndex = 0;
  for (let m; (m = SAME_MONTH_RANGE.exec(s)) && out.length < 10;) {
    const mo = monthOf(m[1]), y = +m[4];
    const from = isoDay(y, mo, +m[2]), to = isoDay(y, mo, +m[3]);
    if (from && to && from <= to) out.push({ from, to });
  }
  const ds = datesIn(s);
  for (let i = 0; i + 1 < ds.length; i++) {
    const a = ds[i], b = ds[i + 1];
    if (!RANGE_GAP.test(s.slice(a.end, b.index)) || b.y === null || b.monthOnly) continue;
    const ay = a.y ?? (a.m > b.m ? b.y - 1 : b.y);
    const from = isoDay(ay, a.m, a.d), to = isoDay(b.y, b.m, b.d);
    if (from && to && from <= to) out.push({ from, to });
  }
  return out;
}

const fullDay = (x) => (x && x.y !== null ? isoDay(x.y, x.m, x.d) : null);
/** The first full date within `span` characters after a keyword match. */
function dateAfter(s, re, span = 40) {
  re.lastIndex = 0;
  const k = re.exec(s);
  if (!k) return null;
  const after = k.index + k[0].length;
  const d = datesIn(s).find((x) => x.index >= after && x.index - after <= span && x.y !== null);
  return d ? fullDay(d) : null;
}
const EFFECTIVE_KW = /\b(?:effective|takes effect|in effect|valid)\b(?:\s{1,3}(?:date|as of|from|on|starting|beginning))?:?/i;
const UPDATED_KW = /\b(?:last\s{1,3}(?:updated|modified|revised|reviewed|amended)|updated|revised|date of last revision)\b(?:\s{1,3}(?:on|as of))?:?/i;
const FROM_KW = /\b(?:beginning|starting|as of|from|commencing)\b:?/i;
const UNTIL_KW = /\b(?:through|thru|until|till|ends?|ending|expires?)\b:?/i;
const MONEY_OR_RATE = /\$\s?\d|\d\s?%/;

/** A sentence's own window: { from, to } when it states one (a range, an
 *  effective or starting date, an end date), else null. */
export function clauseWindow(sentence) {
  const r = rangesIn(sentence)[0];
  if (r) return { from: r.from, to: r.to };
  const from = dateAfter(sentence, EFFECTIVE_KW) || dateAfter(sentence, FROM_KW, 25);
  const to = dateAfter(sentence, UNTIL_KW, 25);
  if (!from && !to) return null;
  return { from: from || null, to: to || null };
}

/** Page-level dates read from its text: the effective date a short line
 *  states (a line with no amount, so a clause such as "effective Jan 1 the fee
 *  rises to $25" stays a clause) and the last-updated date. */
export function textDates(lines) {
  let effective = null, updated = null;
  for (const line of lines) {
    if (effective && updated) break;
    if (line.length > 160) continue;
    if (!effective && !MONEY_OR_RATE.test(line)) effective = dateAfter(line, EFFECTIVE_KW);
    if (!updated) updated = dateAfter(line, UPDATED_KW);
  }
  return { effective, updated };
}

const SEASONS = { spring: [3, 5], summer: [6, 8], fall: [9, 11], autumn: [9, 11], winter: [12, 2] };
/** Years and seasons named in a URL or title: { years, season, from, to }
 *  (from/to: the scope they name, a whole year or one season), else null. */
export function scopeOf(url, title) {
  let path = "";
  try { path = decodeURIComponent(new URL(url).pathname); } catch { path = String(url ?? ""); }
  const hay = `${path} ${String(title ?? "").slice(0, 300)}`.toLowerCase();
  const years = [...new Set((hay.match(/(?<![\d])20\d{2}(?![\d])/g) || []).map(Number))].filter((y) => y >= 1990 && y <= 2100).sort();
  if (!years.length) return null;
  const sm = /\b(spring|summer|fall|autumn|winter)\b/.exec(hay);
  if (years.length > 1 && !(years.length === 2 && years[1] === years[0] + 1)) return { years, season: null, from: null, to: null };
  const y = years.at(-1);
  if (sm) {
    const [a, b] = SEASONS[sm[1]];
    if (a > b) { const y0 = years.length === 2 ? years[0] : y; return { years, season: sm[1], from: isoDay(y0, a, 1), to: isoDay(y0 + 1, b, lastDay(y0 + 1, b)) }; }
    return { years, season: sm[1], from: isoDay(y, a, 1), to: isoDay(y, b, lastDay(y, b)) };
  }
  // "2025-2026" names a span of two years; one year names that year.
  return { years, season: null, from: isoDay(years[0], 1, 1), to: isoDay(y, 12, 31) };
}

// ---- page kinds ---------------------------------------------------------------

export const PAGE_KINDS = Object.freeze(["policies", "terms", "privacy", "cookie", "refund", "shipping", "faq", "info", "pdf", "other"]);
const KIND_RULES = [
  ["faq", /\bfaqs?\b|frequently[- ]asked|questions/],
  ["cookie", /cookie/],
  ["privacy", /privacy/],
  ["refund", /refund|returns?\b|cancell?ation/],
  ["shipping", /shipping|delivery/],
  ["terms", /terms|conditions|\btos\b|agreement|legal/],
  ["policies", /polic(?:y|ies)|rules|fees?\b/],
  ["info", /info(?:rmation)?|guide|before[- ]you[- ]go|know[- ]before|amenities|important/],
];
/** The kind of page a URL and its title (or link text) name. */
export function kindOf(url, title = "", { pdf = false } = {}) {
  let path = "";
  try { path = new URL(url).pathname; } catch { path = String(url ?? ""); }
  const hay = `${path} ${String(title ?? "").slice(0, 200)}`.toLowerCase().replace(/[_/.-]+/g, " ");
  const family = (KIND_RULES.find(([, re]) => re.test(hay)) || ["other"])[0];
  return { kind: pdf ? "pdf" : family, family };
}

// ---- topics and fields ----------------------------------------------------------

const money = /\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g;
const TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s{0,2}(a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])|\b(noon|midnight)\b/gi;
const PCT_RE = /(\d{1,2}(?:\.\d{1,3})?)\s{0,2}(?:%|percent\b)/gi;
const DURATION_RE = /\b(\d{1,3})[\s-]{0,2}(hours?|hrs?|days?|weeks?|months?)\b/gi;

// The named penalty words and the fee-kept shape the refunds field skips.
const REFUND_PENALTY = /\bevict(?:ed|ion)?\b|\bfine[sd]?\b|\bpenalt(?:y|ies)\b|\bviolat(?:e|es|ed|ion|ions)\b/i;
const REFUND_FEE_KEPT = /\b(?:fees?|charges?|surcharges?)\b[^.;]{0,30}\b(?:will not|won't|are not|is not|cannot) be refunded\b|\b(?:fees?|charges?|surcharges?) (?:are|is) non[- ]?refundable\b/i;
// How long a refund takes to handle ("refunds are processed within 7 days"),
// which is not the time a buyer has to ask for one ("within 30 days of purchase").
const REFUND_HANDLING = /\brefunds?\b[^.;]{0,40}\b(?:reviewed|processed|credited|posted|handled|completed)\s+(?:with)?in\b/i;
const FROM_PURCHASE = /\b(?:of|from|after)\s+(?:the\s+|your\s+)?(?:date\s+of\s+)?(?:purchase|order|delivery|booking|payment|sale)\b/i;
// The handling verb's own duration is blanked, in place, and only that one: a
// window stated beside it ("requested within 30 days are processed within 5
// business days") is still read. One counted from the purchase is no handling time.
const HANDLING_TIME_G = /\b(?:reviewed|processed|credited|posted|handled|completed)\s+(?:with)?in\s+[^.;\d]{0,20}\d{1,3}(?:\s{0,2}(?:-|to)\s{0,2}\d{1,3})?[\s-]{0,2}(?:(?:business|working|calendar)\s+)?(?:hours?|hrs?|days?|weeks?|months?)\b/gi;
const withoutHandlingTime = (s) => s.replace(HANDLING_TIME_G, (m, i) => {
  const from = FROM_PURCHASE.exec(s.slice(i + m.length));
  return from && from.index <= 2 ? m : " ".repeat(m.length);
});
// What a no-refund rule leaves out, in the page's own words: "except as
// described in these terms". Served beside the value, never in it, so the rule
// compares equal with an earlier reading of the same words.
const REFUND_EXCEPT = /\b(?:except|unless)\b[^.;]{2,200}/i;
const refundException = (field, value, quote) => {
  const m = field === "refunds" && value?.rule === "no refund" ? REFUND_EXCEPT.exec(String(quote || "")) : null;
  return m ? { exceptions: m[0].trim() } : {};
};
// "for all golf packages", "for group bookings": the product a deposit is stated for.
const DEPOSIT_SCOPE = /\bfor (?:all |any |each )?((?:[a-z]+ ){0,2}(?:packages?|groups?|group bookings|events?|weddings?|monthly rentals?))\b/i;

function allOf(re, s) { re.lastIndex = 0; const out = []; for (let m; (m = re.exec(s)) && out.length < 20;) out.push(m); return out; }
/** The match of `re` nearest after `at` (within `after` chars), else the nearest before it (within `before`). */
function nearest(re, s, at, { after = 90, before = 50 } = {}) {
  const ms = allOf(re, s);
  const fwd = ms.find((m) => m.index >= at && m.index - at <= after);
  if (fwd) return fwd;
  const back = ms.filter((m) => m.index < at && at - m.index <= before);
  return back.at(-1) || null;
}
const cents = (v) => String(v).replace(/,/g, "").replace(/\.0{1,2}$/, "");
const usd = (m) => (m ? `$${cents(m[1])}` : null);
function moneyNear(s, at, opts) {
  const m = nearest(money, s, at, opts);
  if (!m) return null;
  // A range: "$15.95-$39.95" or "$15.95 to $39.95".
  const rest = s.slice(m.index + m[0].length, m.index + m[0].length + 12);
  const r = /^\s{0,2}(?:-|\u2013|\u2014|to)\s{0,2}\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/.exec(rest);
  return r ? `${usd(m)}-$${cents(r[1])}` : usd(m);
}
function timeNear(s, at) {
  // After the keyword only: "check-in 4 pm, check-out 11 am" gives each its own.
  const m = nearest(TIME_RE, s, at, { after: 60, before: 0 });
  if (!m) return null;
  // "check-in and check-out? Check-in starts after 4 pm": a time past the other keyword is not this one's.
  if (/check\s{0,2}[- ]?\s{0,2}(?:in|out)\b/i.test(s.slice(at + 5, m.index))) return null;
  if (m[4]) return m[4].toLowerCase() === "noon" ? "12:00 pm" : "12:00 am";
  const h = +m[1];
  if (h < 1 || h > 12) return null;
  return `${h}:${m[2] || "00"} ${/^p/i.test(m[3]) ? "pm" : "am"}`;
}
const pctNear = (s, at) => { const m = nearest(PCT_RE, s, at, { after: 60, before: 60 }); return m ? `${m[1]}%` : null; };
function durationNear(s, at) {
  const m = nearest(DURATION_RE, s, at, { after: 80, before: 60 });
  if (!m) return null;
  const unit = m[2].toLowerCase().replace(/^hrs?$/, "hour").replace(/s$/, "");
  return `${+m[1]} ${unit}${+m[1] === 1 ? "" : "s"}`;
}
function ageNear(s) {
  const re = /\b(?:at least|minimum(?: rental| check-?in)? age(?: of| is)?|must be|(?:check-?in|rental|renter|guest) age(?: is| of)?:?)\s{0,3}(\d{2})\b|\b(\d{2})\s{0,2}(?:years of age|years old|years or older|or older|\+)/gi;
  for (const m of allOf(re, s)) {
    // "over 16 years of age" or "under 18" names who is supervised or charged, not the minimum.
    if (m[2] && /\b(?:over|under|above|below|than)\s{1,3}$/i.test(s.slice(Math.max(0, m.index - 12), m.index))) continue;
    const n = +(m[1] || m[2]);
    if (n >= 16 && n <= 30) return n;
  }
  return null;
}
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}\b/;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;

// A field: `kw` finds the sentence, `get(sentence, at)` the value (null: the
// sentence names the field and states no value we read), `scalar` whether two
// different values from two current pages are a conflict.
const stated = () => ({ stated: true });
// The data sale field's clause reading (dataSale below).
const DATA_SALE_DATA = /\b(?:personal|your|customer|user|visitor|buyer|account)s?'? (?:information|data)\b|\bdata\b/i;
const DATA_SALE_PERSONAL = /\b(?:personal|your|customer|user|visitor|buyer|account|consumer|member|patient|subscriber)s?'? (?:information|data|details)\b|\bpersonal(?:ly identifiable)? (?:information|data)\b/i;
// The exception word alone (one pass): the main clause keeps the mark before it.
const DATA_SALE_EXCEPT = /\b(?:except|unless|other than|apart from|save for|but|however|aside from|excluding)\b/i;
const DATA_SALE_NEG = /\b(?:do not|don't|does not|doesn't|never|will not|won't|not|no)\b[^.]{0,40}?\b(?:sell|sells|rent|rents|sold)\b/i;
const DATA_SALE_YES = /\b(?:we|it|they|company|may|might|can|could|will|do|does|also|sometimes)\s+(?:also\s+)?(?:sell|sells|rent|rents)\b|\b(?:and|or)\s+(?:sell|sells|rent|rents)\b|\b(?:is|are|be|been|may be|can be)\s+sold\b|\bsells\b/i;
const DATA_SALE_TOPIC = /\b(?:sell|sells|sold|rent|share|shares|shared|disclose|discloses|disclosed|transfer|transfers|provide|provides|affiliates?|partners?|third|parties|law|required|consent)\b/i;
const F = {
  cancellation: { kw: /\bcancel(?:l?ation|l?ed|s|ing)?\b/i, get: (s, at) => {
    if (/non[- ]?refundable|no refunds?|cannot be cancell?ed|no cancell?ations/i.test(s)) return { window: null, rule: "non-refundable" };
    const w = durationNear(s, at); return w ? { window: w } : null; } },
  // A refund policy, never a penalty ("a $250 charge and eviction with no
  // refund") or a fee kept back ("paid shipping fees will not be refunded"):
  // a named penalty word, or a fee or charge as what is not refunded.
  refunds: { kw: /\brefund/i, get: (s, at) => {
    if (REFUND_PENALTY.test(s) || REFUND_FEE_KEPT.test(s)) return null;
    if (/non[- ]?refundable|no refunds?|not (?:be )?refund/i.test(s)) return { rule: "no refund" };
    const w = durationNear(REFUND_HANDLING.test(s) ? withoutHandlingTime(s) : s, at); return w ? { window: w } : null; } },
  fees: { kw: /\bfees?\b|\bcharges?\b|\bsurcharge\b/i, scalar: false, get: (s) => {
    const out = [];
    const re = /\b([a-z][a-z-]{2,20}(?:\s[a-z][a-z-]{2,20}){0,2})\s(?:fee|charge|surcharge)s?\b/gi;
    for (const m of allOf(re, s)) {
      // An FAQ question read with its answer ("What is the security deposit
      // and X fee? A refundable $100 security deposit is due"): an amount past
      // the question mark is X's only when the answer names no other priced
      // thing beside it (before it, or in the words right after it).
      const at = nearest(money, s, m.index, { after: 60, before: 40 });
      const q = at && at.index > m.index ? s.indexOf("?", m.index) : -1;
      if (at && q > -1 && q < at.index && /\b(?:deposits?|fees?|charges?|surcharges?|rates?|holds?)\b/i.test(s.slice(q + 1, at.index + at[0].length + 30))) continue;
      const amt = moneyNear(s, m.index, { after: 60, before: 40 }) || pctNear(s, m.index); if (amt) out.push({ name: m[1].toLowerCase(), amount: amt });
    }
    return out.length ? out.slice(0, 8) : null; } },
  // A deposit stated for one product ("for all golf packages") says so in
  // appliesTo; a page's deposit for every stay is preferred over it.
  deposit: { scopedBy: "appliesTo", kw: /\bdeposit/i, get: (s, at) => {
    const a = moneyNear(s, at, { after: 80, before: 40 }) || pctNear(s, at);
    if (!a) return null;
    const scope = DEPOSIT_SCOPE.exec(s);
    return { amount: a, ...(scope ? { appliesTo: scope[1].toLowerCase() } : {}) }; } },
  hold: { kw: /\bhold\b|\bauthori[sz]ation\b|\bincidental/i, get: (s, at) => { const a = moneyNear(s, at, { after: 60, before: 40 }); return a ? { amount: a } : null; } },
  minimumAge: { kw: /\bage\b|\bages\b|years (?:of age|old)|or older|\b21\+|\b18\+/i, get: (s) => { const n = ageNear(s); return n ? { age: n } : null; } },
  contact: { scalar: false, kw: /\bexceptions?\b|\bquestions?\b|\bcontact\b|\bcall us\b|\bemail us\b/i, get: (s) => {
    const e = EMAIL_RE.exec(s), p = PHONE_RE.exec(s);
    return e || p ? { ...(e ? { email: e[0] } : {}), ...(p ? { phone: p[0].trim() } : {}) } : null; } },
  taxes: { kw: /\btax(?:es)?\b/i, get: (s, at) => { const p = pctNear(s, at); return p ? { rate: p } : { mentioned: true }; } },
  checkIn: { kw: /\bcheck\s{0,2}[- ]?\s{0,2}in\b/i, get: (s, at) => { const t = timeNear(s, at); return t ? { time: t } : null; } },
  checkOut: { kw: /\bcheck\s{0,2}[- ]?\s{0,2}out\b/i, get: (s, at) => { const t = timeNear(s, at); return t ? { time: t } : null; } },
  lateCheckoutFee: { kw: /\blate check[- ]?out\b/i, get: (s, at) => { const a = moneyNear(s, at); return a ? { amount: a } : null; } },
  earlyDepartureFee: { kw: /\bearly (?:departure|check[- ]?out)\b/i, get: (s, at) => { const a = moneyNear(s, at); return a ? { amount: a } : stated(); } },
  resortFee: { kw: /\b(?:resort|amenity|facility|destination|hospitality) fees?\b/i, get: (s, at) => {
    const amount = moneyNear(s, at, { after: 80, before: 40 });
    const cov = /\b(?:includes?|including|covers?|provides?)\b(?!\s{0,2}\?)\s{0,3}(?::\s{0,2})?([^.;?]{3,200})/i.exec(s.slice(at));
    const noParking = /(?:not|doesn't|does not|excludes?)[^.;]{0,30}parking/i.test(s);
    const parking = noParking ? false : /parking/i.test(s) ? true : null;
    return { amount, amountState: amount ? "posted" : "not_posted", ...(cov ? { covers: cov[1].trim().slice(0, 200) } : {}), includesParking: parking }; } },
  parking: { kw: /\bparking\b/i, get: (s, at) => { if (/free parking|parking is free|complimentary parking|parking is included/i.test(s)) return { amount: "$0" }; const a = moneyNear(s, at); return a ? { amount: a } : null; } },
  // Pets, dogs or cats ("only cats and dogs are accepted", "we are now
  // accepting pets"); a negation is read first.
  pets: { fillFromPage: ["allowed"], kw: /\bpets?\b|\bdogs?\b|\bcats?\b|\banimals?\b/i, get: (s) => {
    const allowed = /no pets|(?:pets?|dogs?|cats?|animals) (?:are |is )?not (?:allowed|permitted|accepted)|do not (?:allow|accept|permit) (?:pets|dogs|cats)|pet[- ]free|animals are not/i.test(s) ? false
      : /(?:pets?|dogs?|cats?)(?: and (?:dogs?|cats?))? (?:are |is )?(?:welcome|allowed|permitted|accepted)|pet[- ]friendly|dog[- ]friendly|accept(?:s|ing)? (?:pets|dogs|cats)/i.test(s) ? true : null;
    const fees = allOf(money, s).slice(0, 4).map(usd);
    if (allowed === null && !fees.length) return null;
    return { allowed, ...(fees.length ? { fees } : {}) }; } },
  housekeepingFee: { kw: /\bhousekeeping\b|\bcleaning fee\b/i, get: (s, at) => { if (!/housekeeping/i.test(s) && /\bpets?\b|\bdogs?\b|smok|damage/i.test(s)) return null; const a = moneyNear(s, at, { after: 90, before: 40 }); return a ? { amount: a } : null; } },
  localResidents: { kw: /\blocal (?:residents?|guests?|rentals?|policy|id)\b|\blocals\b|\bresidents? (?:of|who)\b|\breside in\b/i, get: (s, at) => {
    const refused = /not (?:be )?(?:accepted|permitted|allowed|eligible)|will not rent|cannot rent|do not (?:rent|accept|authorize)/i.test(s);
    const a = moneyNear(s, at, { after: 120, before: 60 });
    if (!refused && !a && !/\b(?:rent|reserv|book|guests?|stay|accept|eligib)/i.test(s)) return null;
    return { ...(refused ? { accepted: false } : {}), ...(a ? { deposit: a } : {}), ...(refused || a ? {} : { stated: true }) }; } },
  smokingFee: { kw: /\bsmok/i, get: (s, at) => { const a = moneyNear(s, at, { after: 90, before: 90 }); return a ? { amount: a } : null; } },
  returnWindow: { kw: /\breturns?\b|\breturned\b/i, get: (s, at) => { const w = durationNear(s, at); return w ? { window: w } : null; } },
  restockingFee: { kw: /\brestocking\b/i, get: (s, at) => { const a = moneyNear(s, at) || pctNear(s, at); return a ? { amount: a } : stated(); } },
  returnShipping: { kw: /\breturn shipping\b|\bshipping (?:costs?|fees?|charges?) (?:for|on) returns?\b|\breturn label\b/i, get: (s) => {
    if (/(?:free|prepaid) return|we (?:pay|cover)|at our (?:cost|expense)/i.test(s)) return { paidBy: "merchant" };
    if (/customer|you (?:are|will be) responsible|buyer|at your (?:cost|expense)|deducted/i.test(s)) return { paidBy: "customer" };
    return null; } },
  finalSale: { kw: /\bfinal sale\b|\bnon[- ]returnable\b|\bcannot be returned\b|\bnot eligible for (?:a )?return/i, scalar: false, get: stated },
  priceMatch: { kw: /\bprice[- ]match|\bprice adjustment/i, get: (s) => ({ offered: !/(?:do not|don't|no|not) (?:offer )?price/i.test(s) }) },
  shippingCost: { kw: /\bshipping\b/i, get: (s, at) => {
    // "Free shipping", "free standard shipping", "free ground shipping on orders over $100".
    const free = /free(?: [a-z][a-z-]{2,15}){0,2}? shipping(?:[^.]{0,30}?\$\s?(\d+(?:\.\d{1,2})?))?/i.exec(s);
    if (free) return { free: true, ...(free[1] ? { over: `$${free[1]}` } : {}) };
    const a = moneyNear(s, at); return a ? { amount: a } : null; } },
  autoRenew: { kw: /\bauto(?:matic(?:ally)?)?[- ]?renew/i, get: () => ({ autoRenews: true }) },
  noticePeriod: { kw: /\bcancel/i, get: (s, at) => (/notice|before|prior|in advance|ahead/i.test(s) ? (durationNear(s, at) ? { notice: durationNear(s, at) } : null) : null) },
  refundOnCancel: { kw: /\brefund/i, get: (s) => {
    if (!/cancel/i.test(s)) return null;
    if (/pro[- ]?rat/i.test(s)) return { refund: "prorated" };
    if (/no refunds?|non[- ]?refundable|not (?:be )?refund/i.test(s)) return { refund: "none" };
    if (/full refund/i.test(s)) return { refund: "full" };
    return null; } },
  // A free or promotional trial, never a court proceeding (a sentence that
  // names a court or its jury).
  trial: { kw: /\btrial\b/i, get: (s, at) => { if (/\bjury\b|\bbench trial\b|\bcourt\b/i.test(s)) return null; const w = durationNear(s, at); return w ? { length: w } : stated(); } },
  ticketRefunds: { kw: /\brefund/i, get: (s, at) => {
    if (/no refunds?|non[- ]?refundable|all (?:ticket )?sales are final/i.test(s)) return { refund: "none" };
    const w = durationNear(s, at); return w ? { window: w } : null; } },
  ticketTransfer: { kw: /\btransfer/i, get: (s) => {
    if (/(?:not|non)[- ]?transferable|cannot be transferred|may not be transferred/i.test(s)) return { transferable: false };
    if (/transferable|may be transferred|can be transferred|transfer (?:your )?tickets?/i.test(s)) return { transferable: true };
    return null; } },
  weatherPolicy: { kw: /\brain\b|\bweather\b|\bpostpone/i, scalar: false, get: stated },
  mileage: { kw: /\bmile(?:age|s)?\b|\bkilomet/i, get: (s, at) => {
    if (/unlimited (?:mileage|miles|kilomet)/i.test(s)) return { unlimited: true };
    const a = moneyNear(s, at); return a ? { charge: a } : null; } },
  fuel: { kw: /\bfuel\b|\bgas tank\b|\brefuel/i, get: (s, at) => { const a = moneyNear(s, at); return a ? { charge: a } : stated(); } },
  lateReturnFee: { kw: /\blate return|\breturned late\b|\blate fee/i, get: (s, at) => { const a = moneyNear(s, at); return a ? { amount: a } : null; } },
  // The address a site names for privacy, or for a request to see or erase
  // one's data ("send access or deletion requests to ...").
  privacyContact: { kw: /\bprivacy\b|\b(?:access|erasure|deletion|delete|correction)\b[^.]{0,60}\brequests?\b|\b(?:requests?|ask(?:s|ing)?)\b[^.]{0,40}\b(?:access|eras(?:e|ure)|delet(?:e|ion))\b/i, get: (s) => { const e = EMAIL_RE.exec(s); return e ? { email: e[0] } : null; } },
  // "We do not sell personal data", "we never rent or sell customer
  // information", "Agent402 does not sell the data it keeps". Read by clause:
  // the main clause up to an exception word (except, unless, other than, apart
  // from, save, but, however), then the exception. A negation never reaches
  // past an exception word ("We do not share data, except that we sell it to
  // advertisers" is sold); a sale named in the exception of a negated share is
  // a sale; a negated sale with an exception is { sold: false, withExceptions:
  // true } ("We do not sell your data, except to our affiliates").
  dataSale: { kw: /\bsell(?:s|ing)?\b|\bsold\b|\bsale of (?:your )?personal/i, get: (s) => {
    if (!DATA_SALE_DATA.test(s)) return null;
    const cut = DATA_SALE_EXCEPT.exec(s);
    const main = cut ? s.slice(0, cut.index) : s, rest = cut ? s.slice(cut.index) : "";
    // The main clause speaks for the data only when it names it; the exception
    // of a clause that names it may say "it".
    // A sale is read only of personal data ("We sell data plans" is goods).
    const mainData = DATA_SALE_DATA.test(main), restData = mainData || DATA_SALE_DATA.test(rest);
    const mainPersonal = DATA_SALE_PERSONAL.test(main), restPersonal = mainPersonal || DATA_SALE_PERSONAL.test(rest);
    const neg = (t) => DATA_SALE_NEG.test(t), sale = (t) => DATA_SALE_YES.test(t) && !DATA_SALE_NEG.test(t);
    if (mainData && neg(main)) {
      if (rest && restPersonal && sale(rest)) return { sold: true };
      return rest && DATA_SALE_TOPIC.test(rest) ? { sold: false, withExceptions: true } : { sold: false };
    }
    if (mainPersonal && sale(main)) return { sold: true };
    if (rest && restData && neg(rest)) return { sold: false };
    if (rest && restPersonal && sale(rest)) return { sold: true };
    return null; } },
  cookieConsent: { kw: /\bcookies?\b/i, scalar: false, get: (s) => (/consent|accept|reject|manage|preferences|opt[- ]out|settings/i.test(s) ? stated() : null) },
  governingLaw: { kw: /\bgoverned by\b|\bgoverning law\b/i, get: (s) => {
    const m = /laws? of (?:the )?(?:[Ss]tate of )?([A-Z][A-Za-z]{2,20}(?:\s[A-Z][A-Za-z]{2,20}){0,2})/.exec(s); return m ? { law: m[1] } : null; } },
  arbitration: { kw: /\barbitration\b/i, scalar: false, get: stated },
};
export const FIELDS = Object.freeze(Object.keys(F));

const COMMON = ["cancellation", "refunds", "fees", "deposit", "hold", "minimumAge", "contact", "taxes"];
export const PACKS = Object.freeze({
  lodging: [...COMMON, "checkIn", "checkOut", "lateCheckoutFee", "earlyDepartureFee", "resortFee", "parking", "pets", "housekeepingFee", "localResidents", "smokingFee"],
  retail: [...COMMON, "returnWindow", "restockingFee", "returnShipping", "finalSale", "priceMatch", "shippingCost"],
  subscription: [...COMMON, "autoRenew", "noticePeriod", "refundOnCancel", "trial"],
  events: [...COMMON, "ticketRefunds", "ticketTransfer", "weatherPolicy"],
  rental: [...COMMON, "mileage", "fuel", "lateReturnFee"],
});
/** Topic words a caller may list, each the fields it asks for. */
export const TOPICS = Object.freeze({
  cancellation: ["cancellation", "noticePeriod"], refunds: ["refunds", "refundOnCancel"], refund: ["refunds", "refundOnCancel"],
  fees: ["fees"], deposits: ["deposit", "hold"], deposit: ["deposit", "hold"], age: ["minimumAge"], contact: ["contact"], taxes: ["taxes"],
  pets: ["pets"], parking: ["parking"], checkin: ["checkIn", "checkOut"], "check-in": ["checkIn", "checkOut"], housekeeping: ["housekeepingFee"],
  "resort-fee": ["resortFee"], returns: ["returnWindow", "restockingFee", "returnShipping", "finalSale"], shipping: ["shippingCost", "returnShipping"],
  "price-match": ["priceMatch"], "auto-renew": ["autoRenew"], trial: ["trial"], tickets: ["ticketRefunds", "ticketTransfer"],
  weather: ["weatherPolicy"], mileage: ["mileage"], fuel: ["fuel"], privacy: ["privacyContact", "dataSale"], cookie: ["cookieConsent"],
  cookies: ["cookieConsent"], terms: ["governingLaw", "arbitration"],
});
export const COMMON_FIELDS = Object.freeze(COMMON);

/** The fields a `topics` input asks for, and the words that steer discovery.
 *  Throws the caller's 400 on an unknown topic or pack. */
export function fieldsForTopics(topics) {
  const bad = (m) => Object.assign(new Error(m), { statusCode: 400 });
  if (topics === undefined || topics === null || topics === "") return { fields: [...COMMON], words: [], pack: null };
  const list = typeof topics === "string" ? [topics] : topics;
  if (!Array.isArray(list) || !list.length || list.length > 20) throw bad('"topics" must be a pack name (lodging, retail, subscription, events, rental) or a list of up to 20 topic words');
  const fields = new Set(), words = [];
  let pack = null;
  for (const raw of list) {
    if (typeof raw !== "string") throw bad('"topics" must hold strings');
    const t = raw.trim().toLowerCase();
    if (Object.hasOwn(PACKS, t)) { pack = pack || t; PACKS[t].forEach((f) => fields.add(f)); words.push(t); continue; }
    if (Object.hasOwn(TOPICS, t)) { TOPICS[t].forEach((f) => fields.add(f)); words.push(t); continue; }
    if (Object.hasOwn(F, t)) { fields.add(t); continue; }
    throw bad(`"topics" holds "${t.slice(0, 40)}", which is not a pack or topic this tool reads; packs: ${Object.keys(PACKS).join(", ")}; topics: ${Object.keys(TOPICS).join(", ")}`);
  }
  return { fields: [...fields], words, pack };
}

/** A page's text as capped lines and sentences. */
export function sentencesOf(text) {
  const lines = String(text ?? "").slice(0, MAX_TEXT_CHARS).split(/\n+/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const sentences = [];
  for (const line of lines) {
    for (const part of line.split(/(?<=[.!?])\s+(?=[A-Z$(])/)) {
      if (sentences.length >= MAX_SENTENCES) break;
      if (part.length >= 3) sentences.push(part.slice(0, MAX_SENTENCE_CHARS));
    }
  }
  // A question (an FAQ entry) is read with its answer: the next sentence.
  for (let i = 0; i + 1 < sentences.length; i++) {
    if (sentences[i].endsWith("?") && !sentences[i + 1].endsWith("?")) sentences[i] = `${sentences[i]} ${sentences[i + 1]}`.slice(0, MAX_SENTENCE_CHARS);
  }
  return { lines, sentences };
}

const normValue = (v) => JSON.stringify(v, Object.keys(v || {}).sort()).toLowerCase();
const quoteOf = (s) => (s.length > QUOTE_CHARS ? `${s.slice(0, QUOTE_CHARS - 1)}…` : s);
/** How much a value states: its keys holding a value, a bare "stated" or "mentioned" last. */
export function specificity(v) {
  if (Array.isArray(v)) return v.length;
  if (!v || typeof v !== "object") return 0;
  return Object.entries(v).filter(([k, x]) => x !== null && x !== undefined && k !== "stated" && k !== "mentioned" && k !== "amountState").length;
}
/** Two values disagree when a key both state holds different values. */
export function disagree(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) || Array.isArray(b)) return false;
  return Object.keys(a).some((k) => k !== "amountState" && a[k] !== null && a[k] !== undefined && b[k] !== null && b[k] !== undefined && JSON.stringify(a[k]).toLowerCase() !== JSON.stringify(b[k]).toLowerCase());
}
// Fields read from a privacy or cookie page; every other field skips those pages.
const PRIVACY_FIELDS = new Set(["privacyContact", "dataSale", "cookieConsent", "contact", "governingLaw", "arbitration"]);

// Fields whose amount may be a table of rows, one per line.
const TABLE_FIELDS = new Set(["housekeepingFee", "resortFee", "parking", "lateCheckoutFee", "smokingFee", "deposit"]);
const ROW_RE = /^([^.$]{1,60}?)\s{0,3}(?:[:\u2013\u2014-])\s{0,3}\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)(?:\s{0,3}\([^)]{0,20}\))?\s{0,3}$/;
const MAX_TABLE_ROWS = 12;
/** The rows of a rate table that starts at sentences[i] ("Label – $X" lines), when
 *  there are at least two: { amount: "$min-$max", rows: [{ label, amount }] }. */
export function tableRows(sentences, i) {
  const head = /[:]\s{0,3}([^:$]{1,60}?)\s{0,3}[\u2013\u2014-]\s{0,3}\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)\s{0,3}(?:\([^)]{0,20}\))?\s{0,3}$/.exec(sentences[i] || "");
  const rows = head ? [{ label: head[1].trim(), amount: `$${cents(head[2])}` }] : [];
  if (!rows.length) return null;
  for (let j = i + 1; j < sentences.length && rows.length < MAX_TABLE_ROWS; j++) {
    const m = sentences[j].length <= 90 ? ROW_RE.exec(sentences[j]) : null;
    if (!m) break;
    rows.push({ label: m[1].trim(), amount: `$${cents(m[2])}` });
  }
  if (rows.length < 2) return null;
  const nums = rows.map((r) => Number(r.amount.slice(1)));
  const lo = minOf(nums), hi = maxOf(nums);
  return { amount: lo === hi ? `$${cents(String(lo))}` : `$${cents(String(lo))}-$${cents(String(hi))}`, rows };
}

// Fields a sentence read by a more specific field does not speak for.
const GENERIC_FIELDS = new Set(["fees", "deposit", "hold", "taxes"]);

/** The value one field reads in one sentence, or null: each place the field
 *  is named, until one states a value. */
function valueIn(def, s) {
  const kwAll = def.kwAll || (def.kwAll = new RegExp(def.kw.source, "gi"));
  kwAll.lastIndex = 0;
  let value = null;
  for (let k, tries = 0; !value && tries < 5 && (k = kwAll.exec(s)); tries++) {
    const v = def.get(s, k.index);
    if (v && !(Array.isArray(v) && !v.length)) value = v;
  }
  return value;
}

/** Every field candidate on one page: { field, value, quote, url, window }. */
export function fieldsOnPage(sentences, url, fields, { family = "other" } = {}) {
  const out = [];
  const asked = fields.filter((f) => !((family === "privacy" || family === "cookie") && !PRIVACY_FIELDS.has(f)));
  const specific = asked.filter((f) => !GENERIC_FIELDS.has(f));
  for (const field of asked) {
    const def = F[field];
    let found = 0;
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i];
      let value = valueIn(def, s);
      if (!value) continue;
      // A sentence an asked specific field reads ("locals pay a $150 deposit")
      // is that field's, not a value of the generic one, whether or not the
      // specific field kept it among its first candidates on this page.
      if (GENERIC_FIELDS.has(field) && specific.some((f) => valueIn(F[f], s))) continue;
      let quote = s;
      // A rate table: "Housekeeping Fee: Standard Room – $15.95" then one row per line.
      const table = TABLE_FIELDS.has(field) ? tableRows(sentences, i) : null;
      if (table) { value = { ...value, amount: table.amount, rows: table.rows }; quote = sentences.slice(i, i + table.rows.length).join(" | "); }
      out.push({ field, value, quote: quoteOf(quote), url, window: clauseWindow(s) });
      if (++found >= 6) break;
    }
  }
  return out;
}

// ---- the current version as of a date --------------------------------------------

/** A page's window: its effective date (else the start of the year or season
 *  its URL or title names) to the end of that scope. */
export function pageWindow(dates) {
  const from = dates.effective || dates.scope?.from || null;
  const to = dates.scope?.to || null;
  return { from, to };
}
/** The newest date a page states anywhere, for ordering versions. */
export const dateKeyOf = (d) => [d.effective, d.updated, d.modified, d.published, d.lastmod, d.httpLastModified, d.pdfModified, d.pdfCreated, d.scope?.from].filter(Boolean).sort().at(-1) || null;
const statusOfWindow = (w, asOf) => (w.from && w.from > asOf ? "future" : w.to && w.to < asOf ? "superseded" : null);

/** Each read page's status as of `asOf`: future, superseded, current or
 *  undated. Of pages of one family that each state when they took effect, all
 *  but the newest that has taken effect are superseded. Mutates the pages. */
export function judgePages(pages, asOf) {
  for (const p of pages) {
    const w = pageWindow(p.dates);
    p.window = w;
    p.status = statusOfWindow(w, asOf) || (dateKeyOf(p.dates) ? "current" : "undated");
  }
  const byFamily = new Map();
  for (const p of pages) if (p.status === "current" && p.window.from) (byFamily.get(p.family) || byFamily.set(p.family, []).get(p.family)).push(p);
  for (const group of byFamily.values()) {
    const newest = group.map((p) => p.window.from).sort().at(-1);
    for (const p of group) if (p.window.from < newest) { p.status = "superseded"; p.supersededBy = group.find((q) => q.window.from === newest).url; }
  }
  // An old version kept online: a page that states when it took effect, with
  // no end, and whose newest date of any kind (its effective day, its PDF or
  // HTTP modified date) is older than the newest date of another current page
  // of its family (a 2024 house-rules PDF beside a policies page updated in
  // 2026), is superseded by that page. A page that states no effective day is
  // never superseded by this, and a version still being changed is not old.
  for (const p of pages) {
    if (p.status !== "current" || !p.window.from || p.window.to) continue;
    const own = dateKeyOf(p.dates);
    const newer = pages.filter((q) => q !== p && q.family === p.family && q.status === "current" && dateKeyOf(q.dates) > own)
      .sort((a, b) => (dateKeyOf(b.dates) > dateKeyOf(a.dates) ? 1 : -1))[0];
    if (newer) { p.status = "superseded"; p.supersededBy = newer.url; }
  }
  return pages;
}

// Which page speaks first for a field: the policy pages, then the FAQ, then the rest.
const FAMILY_RANK = { policies: 0, refund: 0, terms: 1, shipping: 1, faq: 2, info: 3, privacy: 4, cookie: 4, other: 5 };

/**
 * The answer's field sections from every candidate on the pages read.
 * `pages`: judged pages ({ url, status, window, family }); `fields`: the
 * fields asked; `complete`: every page the run meant to read was read;
 * `policyPageRead`: a page of a policy kind was read.
 */
export function chooseCurrent(all, pages, fields, asOf, { complete, policyPageRead }) {
  const pageBy = new Map(pages.map((p) => [p.url, p]));
  // A sentence a specific field reads ("locals pay a $150 deposit", "a $50 pet
  // cleaning fee") is that field's, not a second value of the generic one.
  const claimed = new Set(all.filter((c) => !GENERIC_FIELDS.has(c.field)).map((c) => `${c.url}\n${c.quote}`));
  const candidates = all.filter((c) => !GENERIC_FIELDS.has(c.field) || !claimed.has(`${c.url}\n${c.quote}`));
  const current = {}, upcoming = [], superseded = [], conflicts = [];
  for (const field of fields) {
    const live = [];
    for (const c of candidates.filter((x) => x.field === field)) {
      const page = pageBy.get(c.url);
      if (!page) continue;
      const w = c.window || page.window;
      const st = c.window ? statusOfWindow(c.window, asOf) : (page.status === "future" || page.status === "superseded" ? page.status : null);
      const row = { field, value: c.value, quote: c.quote, url: c.url, effectiveFrom: w.from || null, effectiveTo: w.to || null };
      if (st === "future") { upcoming.push(row); continue; }
      if (st === "superseded") { superseded.push(row); continue; }
      live.push({ ...c, w, explicit: !!(c.window || page.window.from || page.window.to), rank: FAMILY_RANK[page.family] ?? 5 });
    }
    if (!live.length) {
      current[field] = { value: null, state: complete && policyPageRead ? "not_posted" : "not_on_pages_read", evidence: statedEvidence(false), quote: null, url: null };
      continue;
    }
    // A version whose window covers the date wins over an undated statement.
    const covering = live.filter((c) => c.explicit);
    const pool = covering.length ? covering : live;
    // Each page's most specific statement; pages ranked policies first.
    const perPage = [];
    for (const c of pool) {
      const i = perPage.findIndex((x) => x.url === c.url);
      const scoped = (x) => !!(F[field].scopedBy && x.value?.[F[field].scopedBy]);
      if (i === -1) perPage.push(c);
      else if (scoped(perPage[i]) && !scoped(c)) perPage[i] = c;
      else if (scoped(perPage[i]) === scoped(c) && specificity(c.value) > specificity(perPage[i].value)) perPage[i] = c;
    }
    // A field marked fillFromPage (pets: "a $15 pet rate" and "we accept
    // pets" are two sentences of one rule) takes a NAMED key its page's chosen
    // sentence leaves empty from another sentence of that page that states it,
    // never over a value it states, and never an amount (a "$500 fine" beside
    // "no pets" is no pet fee); the other sentence is quoted in `also`.
    if (F[field].fillFromPage) {
      for (let i = 0; i < perPage.length; i++) {
        const lead = perPage[i];
        if (!lead.value || typeof lead.value !== "object" || Array.isArray(lead.value)) continue;
        const filled = { ...lead.value }, from = [];
        for (const c of pool) {
          if (c.url !== lead.url || c === lead || !c.value || typeof c.value !== "object" || disagree(filled, c.value)) continue;
          const keys = F[field].fillFromPage.filter((k) => (filled[k] === null || filled[k] === undefined) && c.value[k] !== null && c.value[k] !== undefined);
          if (!keys.length) continue;
          for (const k of keys) filled[k] = c.value[k];
          from.push({ value: c.value, quote: c.quote, url: c.url });
        }
        if (from.length) perPage[i] = { ...lead, value: filled, filledFrom: from };
      }
    }
    perPage.sort((a, b) => a.rank - b.rank || specificity(b.value) - specificity(a.value));
    const lead = perPage[0];
    const others = perPage.slice(1).filter((c) => normValue(c.value) !== normValue(lead.value));
    // A value stated for one product (scopedBy) is not a second version of the
    // value for every stay, so it never conflicts with it.
    const by = F[field].scopedBy;
    const against = F[field].scalar !== false ? others.filter((c) => disagree(lead.value, c.value) && !(by && !lead.value?.[by] !== !c.value?.[by])) : [];
    if (against.length) {
      const values = [lead, ...against].map((c) => ({ value: c.value, quote: c.quote, url: c.url }));
      conflicts.push({ field, values });
      current[field] = { value: null, state: "posted", evidence: statedEvidence(true), conflict: true, values, quote: null, url: null };
      continue;
    }
    const also = [...(lead.filledFrom || []), ...others.map((c) => ({ value: c.value, quote: c.quote, url: c.url }))].slice(0, 4);
    current[field] = { value: lead.value, ...refundException(field, lead.value, lead.quote), state: "posted", evidence: statedEvidence(true), quote: lead.quote, url: lead.url, effectiveFrom: lead.w.from || null, effectiveTo: lead.w.to || null, ...(also.length ? { also } : {}) };
  }
  return { current, upcoming, superseded, conflicts };
}

/** The year that puts a month and day nearest a reference day (a notice that names no year). */
export function nearestYear(m, d, refDay) {
  const ref = Date.parse(`${refDay}T00:00:00Z`);
  const y0 = Number(String(refDay).slice(0, 4));
  let best = null;
  for (const y of [y0 - 1, y0, y0 + 1]) {
    const iso = isoDay(y, m, Math.min(d, lastDay(y, m)));
    if (!iso) continue;
    const gap = Math.abs(Date.parse(`${iso}T00:00:00Z`) - ref);
    if (!best || gap < best.gap) best = { iso, gap };
  }
  return best?.iso || null;
}
const dayIn = (x, refDay) => (x.y !== null ? isoDay(x.y, x.m, x.d) : nearestYear(x.m, x.d, refDay));
function firstAfter(s, re, refDay, span = 30) {
  re.lastIndex = 0;
  const k = re.exec(s);
  if (!k) return null;
  const after = k.index + k[0].length;
  const d = datesIn(s).find((x) => x.index >= after && x.index - after <= span && !x.monthOnly);
  return d ? dayIn(d, refDay) : null;
}
const statusAt = (from, to, asOf) => (from > asOf ? "future" : to < asOf ? "superseded" : "current");

/** Dated notices and their status as of `asOf`: a sentence that states a
 *  range, or a start ("beginning Nov 30") with an end in the same or one of
 *  the next two sentences ("through Dec 31"). A date that names no year takes
 *  the year nearest `refDay` (the page's own newest date, else the day read). */
export function noticesOn(sentences, url, asOf, refDay = asOf, max = 6) {
  const out = [];
  for (let i = 0; i < sentences.length && out.length < max; i++) {
    const s = sentences[i];
    const r = rangesIn(s)[0];
    if (r) { out.push({ quote: quoteOf(s), url, effectiveFrom: r.from, effectiveTo: r.to, status: statusAt(r.from, r.to, asOf) }); continue; }
    const from = firstAfter(s, FROM_KW, refDay);
    if (!from) continue;
    for (let j = i; j < Math.min(sentences.length, i + 3); j++) {
      const to = firstAfter(sentences[j], UNTIL_KW, refDay);
      if (to && to >= from) {
        const quote = quoteOf(sentences.slice(i, j + 1).join(" "));
        out.push({ quote, url, effectiveFrom: from, effectiveTo: to, status: statusAt(from, to, asOf) });
        i = j;
        break;
      }
    }
  }
  return out;
}

/** What changed against an earlier answer's `current` (field -> { value }). */
export function changesSince(previous, current) {
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return [];
  const out = [];
  for (const [field, now] of Object.entries(current)) {
    if (!Object.hasOwn(previous, field)) continue;
    const before = previous[field] && typeof previous[field] === "object" && "value" in previous[field] ? previous[field].value : previous[field];
    const a = JSON.stringify(before ?? null), b = JSON.stringify(now.value ?? null);
    if (a !== b) out.push({ field, from: before ?? null, to: now.value ?? null, quote: now.quote, url: now.url, ...(now.conflict ? { conflict: true } : {}) });
  }
  return out;
}

/** A valid asOf day, or today (UTC). Throws the caller's 400. */
export function asOfInput(v, today = new Date()) {
  if (v === undefined || v === null || v === "") return isoDay(today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate());
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim()) : null;
  const d = m && isoDay(+m[1], +m[2], +m[3]);
  if (!d) throw Object.assign(new Error('"asOf" must be a date as YYYY-MM-DD'), { statusCode: 400 });
  return d;
}
