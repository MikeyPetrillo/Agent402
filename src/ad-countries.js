// Where a seller ad (src/seller-ads.js) is sold, and which business gives a tax
// number with its order. No imports, so any page module can read it.
//
// THE ONE RULE. An ad is sold to businesses only, in every country but the ones
// named here. A business abroad accounts for its own country's tax (the reverse
// charge), so no foreign tax is added and we register nowhere, as long as the
// buyer is a business and, where the law of its country looks at it, a business
// registered for tax. Those countries are the ones that ask a foreign seller to
// register from its first sale to a buyer who is not: there the order carries
// the buyer's tax number, and a person looks it up before the ad starts.
//
// HOW A COUNTRY WAS SORTED (sources read AD_COUNTRIES_READ, each named beside
// its rule):
//   - not open, tax: the duty to register starts at the first sale, whatever its
//     size, and business buyers count too;
//   - not open, tax not settled: we have not confirmed whether it is one of those;
//   - not open for another reason, each said apart (AD_OTHER_CLOSED): under a full
//     US embargo; not served by our card processor; or our own choice;
//   - tax number: a first sale to a buyer without one would start the duty;
//   - every other country: business sales are outside the duty, or it starts at
//     a yearly amount far above what ads bring in (Australia A$75,000, Canada
//     C$30,000, New Zealand NZ$60,000, Norway NOK 50,000, Singapore S$100,000
//     and S$1 million worldwide), or we found no such duty.
// Switzerland and Liechtenstein count sales WORLDWIDE: while ours are under
// CHF 100,000 a year nothing is due. Past that, ask their buyers a number too.
// Surveys: KPMG, "Taxation of the digitalized economy: developments summary"
// (2026), and the tax authorities' own pages where one is named.

/** The day the sources were last read. Read them again before moving a country. */
export const AD_COUNTRIES_READ = "2026-12-27";

// ISO 3166-1, and XK (Kosovo), which card addresses use. AQ, BV, HM, TF, UM and
// GS have no businesses of their own and are left out.
const ALL = "AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(" ");

/** Not sold to because a first sale to a business would oblige us to register for tax there. */
export const AD_TAX_CLOSED = Object.freeze({
  BB: "KPMG survey 2026: from the first sale, consumers and businesses",
  BR: "Lei Complementar 214/2025, art. 21 par. 2: a supplier abroad registers, for imports too; no amount is named",
  CG: "KPMG survey 2026: from the first sale, consumers and businesses (2024 rule)",
  CI: "KPMG survey 2026: tax authority's note of October 9, 2023, from the first sale, consumers and businesses",
  CM: "KPMG survey 2026: from the first sale, whoever buys",
  GH: "KPMG survey 2026: consumers and businesses; Act 1082 (2022) took the yearly amount away for sellers abroad",
  KE: "Kenya Revenue Authority, VAT on digital marketplace supply: no threshold, and advertising sold from abroad to a business is charged",
  KG: "KPMG survey 2026: from the first sale, consumers and businesses",
  NG: "Tax Administration Act 2025, s. 6(1), read in a published copy: a seller abroad supplying any person in Nigeria registers, no amount named; older 2021 guidelines are said to name USD 25,000 a year",
  PF: "KPMG survey 2026: from the first sale, consumers and businesses",
  PH: "Revenue Memorandum Circular 47-2025: register even when every buyer is a business",
  RW: "KPMG survey 2026: Ministerial Order 004/26/10/TC, every seller abroad, whoever buys",
  SN: "KPMG survey 2026: from the first sale, consumers and businesses (2024 rule)",
  VN: "Decree 252/2026, art. 40: register unless the buyer withheld all the tax, which we could not know",
  ZM: "KPMG survey 2026: from the first sale, consumers and businesses (2024 rule)",
});
/** Not sold to until we have confirmed what their tax rules ask of a seller abroad.
 * UG: KPMG, October 2023 and survey 2026: the digital services tax on sellers abroad names no yearly amount and its services include advertising; the VAT on sales to consumers does name one, UGX 150 million. */
export const AD_TAX_UNSETTLED = Object.freeze(["ET", "NE", "SL", "UG"]);
/** Not sold to for another reason. An order from a country the server's own list refuses (src/sanctioned-regions.js) is
 *  turned away beside these, and one from an occupied region of Ukraine where an address or a connection shows it
 *  (sanctionedRegionOfAddress there; claim and checkout, src/seller-ads.js). */
export const AD_OTHER_CLOSED = Object.freeze({ embargo: ["CU", "IR", "KP"], processor: ["SY"], choice: ["BY", "RU"] });

const closed = new Set([...Object.keys(AD_TAX_CLOSED), ...AD_TAX_UNSETTLED, ...Object.values(AD_OTHER_CLOSED).flat()]);
const names = new Intl.DisplayNames(["en"], { type: "region" });
const SHORT = { HK: "Hong Kong", MO: "Macao", CD: "Congo (Democratic Republic)", CG: "Congo (Republic)", MM: "Myanmar" };
/** A country's English name. */
export const adCountryName = (code) => { try { return SHORT[code] || (names.of(code) || code).replace(/ & /g, " and "); } catch { return String(code); } };
const byName = (a, b) => adCountryName(a).localeCompare(adCountryName(b), "en");
/** The countries whose businesses may order an ad, by name, the United States first. */
export const AD_COUNTRIES = Object.freeze(["US", ...ALL.filter((c) => c !== "US" && !closed.has(c)).sort(byName)]);
/** The ones that may not, by name. */
export const AD_COUNTRIES_CLOSED = Object.freeze([...closed].sort(byName));

/** Who may buy one, in a sentence: "for businesses in almost every country". */
export const AD_BUYERS = "businesses in almost every country";

// A card's address can name a territory under its own code or under its country's.
const FAMILY = { PR: "US", GU: "US", VI: "US", AS: "US", MP: "US", GP: "FR", MQ: "FR", RE: "FR", GF: "FR", YT: "FR", AX: "FI", IM: "GB", SJ: "NO" };
const home = (c) => FAMILY[c] || c;
/** Is a payment billed in `billed` from the country the order gave. */
export const adSameCountry = (billed, given) => Boolean(billed) && home(billed) === home(given);
/** Is a business there abroad for our taxes: not in the United States or one of its territories. */
export const adAbroad = (country) => home(country) !== "US";

const plain = (s) => String(s ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z]+/g, " ").trim();
const CODES = new Map(ALL.map((c) => [plain(adCountryName(c)), c]));
for (const [n, c] of Object.entries({ usa: "US", "united states of america": "US", uk: "GB", "great britain": "GB", england: "GB", scotland: "GB", wales: "GB", "northern ireland": "GB", turkey: "TR", "south korea": "KR", korea: "KR", "republic of korea": "KR", "czech republic": "CZ", holland: "NL", "the netherlands": "NL", uae: "AE", "hong kong": "HK", macau: "MO", "ivory coast": "CI", burma: "MM", "russian federation": "RU" })) CODES.set(n, c);
/** The code of a country given as its two letters or its English name, else null. */
export function adCountryCode(v) {
  const s = String(v ?? "").trim(), up = s.toUpperCase();
  return ALL.includes(up) ? up : CODES.get(plain(s)) ?? null;
}

// ---- The tax number --------------------------------------------------------------
// A business there without one may show another proof that it is a business. EU:
// Implementing Regulation 282/2011, art. 18 (a seller with other information may
// treat a buyer that gave no number as a business). UK: VAT Notice 741A, 5.7 and
// 6 (a business that is not registered still accounts for a service from abroad).
const EU = "AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK".split(" ");
// Places in the VAT area of France, Finland and the United Kingdom under a code of their own.
const EU_LIKE = ["MC", "AX", "GP", "MQ", "RE"], UK = ["GB", "IM"];
const ANY = /^(?=(?:[A-Z]*\d){5})[A-Z0-9]{5,20}$/;
// The VAT numbers of the EU, as HM Revenue and Customs lists them (gov.uk/guidance/vat-eu-country-codes-vat-numbers-and-vat-in-other-languages),
// and the UK's own as src/tools/vat-numbers.js reads them. Prefix -> what follows it, and that in words. Only the shape: a check digit that does not add up is for the person who looks the number up.
const VAT_SHAPES = Object.freeze({
  AT: [/^U\d{8}$/, "U and 8 digits"], BE: [/^\d{9,10}$/, "10 digits"], BG: [/^\d{9,10}$/, "9 or 10 digits"], CY: [/^\d{8}[A-Z]$/, "8 digits and a letter"],
  CZ: [/^\d{8,10}$/, "8 to 10 digits"], DE: [/^\d{9}$/, "9 digits"], DK: [/^\d{8}$/, "8 digits"], EE: [/^\d{9}$/, "9 digits"], EL: [/^\d{9}$/, "9 digits"],
  ES: [/^(?:[A-Z]\d{7}[A-Z0-9]|\d{8}[A-Z])$/, "9 letters and digits, the first or the last a letter"], FI: [/^\d{8}$/, "8 digits"], FR: [/^[A-Z0-9]{2}\d{9}$/, "2 digits or letters and the 9 digits of your SIREN"], HR: [/^\d{11}$/, "11 digits"], HU: [/^\d{8}$/, "8 digits"],
  IE: [/^(?:\d[A-Z0-9+*]\d{5}[A-Z]|\d{7}[A-Z]{2})$/, "7 digits and 1 or 2 letters"], IT: [/^\d{11}$/, "11 digits"], LT: [/^(?:\d{9}|\d{12})$/, "9 or 12 digits"], LU: [/^\d{8}$/, "8 digits"], LV: [/^\d{11}$/, "11 digits"], MT: [/^\d{8}$/, "8 digits"],
  NL: [/^[A-Z0-9+*]{9}B[A-Z0-9+*]{2}$/, "9 digits, B and 2 digits"], PL: [/^\d{10}$/, "10 digits"], PT: [/^\d{9}$/, "9 digits"], RO: [/^\d{2,10}$/, "2 to 10 digits"], SE: [/^\d{12}$/, "12 digits"], SI: [/^\d{8}$/, "8 digits"], SK: [/^\d{10}$/, "10 digits"],
  XI: [/^(?:\d{9}|\d{12}|GD\d{3}|HA\d{3})$/, "9 digits"], GB: [/^(?:\d{9}|\d{12}|GD\d{3}|HA\d{3})$/, "9 digits"],
});
// The prefix of a place whose numbers carry another's: Greece writes EL, and the places inside another's VAT area carry its own.
const VAT_PREFIX = { GR: "EL", MC: "FR", GP: "FR", MQ: "FR", RE: "FR", AX: "FI", IM: "GB" };
const vatPrefix = (country) => VAT_PREFIX[country] || country;
const vatFits = (prefix, rest) => Object.hasOwn(VAT_SHAPES, prefix) && VAT_SHAPES[prefix][0].test(rest);
const T = (label, re = ANY, example = "", processor = null) => ({ label, re, example, processor });
// ANY: at least five digits, where we have not read the shape its authority publishes.
// `processor`: the type our card processor keeps the number under, and the shape it asks (docs.stripe.com/billing/customer/tax-ids).
const NUMBERS = {
  AE: T("Tax registration number (TRN)", /^\d{15}$/, "15 digits", "ae_trn"),        // no threshold for a seller abroad; reverse charge for a registered buyer
  AL: T("Tax number (NIPT)", /^[A-Z]\d{8}[A-Z]$/, "a letter, 8 digits and a letter", "al_tin"),
  AM: T("Tax number (TIN)", /^\d{8}$/, "8 digits", "am_tin"),
  AO: T("Tax number (NIF)", ANY, "", "ao_tin"),
  AW: T("Tax number", ANY, "", "aw_tin"),
  BD: T("Business identification number (BIN)", ANY),
  BH: T("VAT number", /^\d{15}$/, "15 digits", "bh_vat"),
  BJ: T("Tax number (IFU)", /^\d{13}$/, "13 digits", "bj_ifu"),
  CL: T("Tax number (RUT)", /^\d{7,8}[\dK]$/, "7 or 8 digits and a check digit or K"),
  CO: T("Tax number (NIT)", ANY),
  GE: T("Tax number", /^(?:\d{9}|\d{11})$/, "9 digits, or 11 for a sole trader", "ge_vat"),
  IN: T("GST number (GSTIN)", /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]{3}$/, "15 letters and digits", "in_gst"), // since October 1, 2023 every buyer without one counts as a consumer
  KR: T("Business registration number", /^\d{10}$/, "10 digits"),                    // VAT Act, art. 53-2 (1): registered businesses are left out, advertising is named
  KZ: T("Business number (BIN)", /^\d{12}$/, "12 digits", "kz_bin"),
  LA: T("Tax number (TIN)", ANY),
  MA: T("Tax number", ANY, "", "ma_vat"),
  MD: T("VAT or tax number", ANY),
  ME: T("Tax number (PIB)", ANY, "", "me_pib"),
  MK: T("VAT number", /^MK\d{13}$/, "MK and 13 digits", "mk_vat"),
  MR: T("Tax number (NIF)", ANY),
  MW: T("Tax number (TPIN)", ANY),
  OM: T("VAT number", /^OM\d{10}$/, "OM and 10 digits", "om_vat"),
  PE: T("Tax number (RUC)", /^\d{11}$/, "11 digits", "pe_ruc"),
  RS: T("Tax number (PIB)", /^\d{9}$/, "9 digits", "rs_pib"),
  SA: T("VAT number", /^\d{15}$/, "15 digits", "sa_vat"),
  TJ: T("Tax number (TIN)", /^\d{9}$/, "9 digits", "tj_tin"),
  TR: T("Tax number", /^\d{10,11}$/, "10 digits, or 11 for a sole trader"),
  TZ: T("Tax number (TIN or VRN)", ANY),
  UZ: T("Tax number (TIN)", ANY),
  XK: T("Fiscal or VAT number", ANY),
};
const VAT = (country, or, processor, kind) => { const p = vatPrefix(country); return Object.freeze({ label: "VAT number", example: `${p}, then ${VAT_SHAPES[p][1]}`, processor, or, kind, prefix: p }); };
const VAT_RULES = Object.freeze(Object.fromEntries([...[...EU, ...EU_LIKE].map((c) => [c, VAT(c, "Business registration number", "eu_vat", "eu")]), ...UK.map((c) => [c, VAT(c, "Company number, or the tax reference (UTR) of a sole trader", "gb_vat", "uk")])]));
/**
 * The number a business in `country` gives with its order, or null where none is asked: `label`, `example` (its shape in
 * words), and `or`, what a business that has no such number may give instead (absent: there is none).
 */
export function adTaxNumber(country) {
  return Object.hasOwn(VAT_RULES, country) ? VAT_RULES[country] : Object.hasOwn(NUMBERS, country) ? NUMBERS[country] : null;
}
/**
 * A number a business in `country` typed (cleanTaxNumber), read by the shape its country publishes: `{ number }`, with
 * its prefix where it was left out; `{ number, of }`, a VAT number of another EU country or the UK (`of`, its code); or
 * null, the shape of none. A business may hold another country's VAT number, so `of` is a question, never a refusal.
 */
export function readTaxNumber(country, v) {
  const rule = adTaxNumber(country);
  if (!rule) return null;
  if (!rule.prefix) {
    if (rule.re.test(v)) return { number: v };
    const bare = v.startsWith(country) ? v.slice(2) : `${country}${v}`; // "KR1234567890", and a Macedonian number without its MK
    return rule.re.test(bare) ? { number: bare } : null;
  }
  const given = v.replace(/^GR(?=\d)/, "EL"), p = given.slice(0, 2), rest = given.slice(2);
  // Another country's prefix is read before a missing one: after FR, "DE136695976" has a French shape too.
  if (!vatFits(p, rest)) return vatFits(rule.prefix, v) ? { number: `${rule.prefix}${v}` } : null;
  // Northern Ireland's numbers are a UK business's own.
  return p === rule.prefix || (rule.kind === "uk" && p === "XI") ? { number: given } : { number: given, of: p === "EL" ? "GR" : p === "XI" ? "GB" : p };
}
/** A tax number as it is kept: capitals, no spaces, dots, dashes or slashes. */
export const cleanTaxNumber = (v) => String(v ?? "").normalize("NFKC").toUpperCase().replace(/[\s.\-/]+/g, "");
/** Where a person looks one up, for the countries whose authority has a page for it that we know. */
export const TAX_LOOKUP_PAGES = Object.freeze({
  eu: "https://ec.europa.eu/taxation_customs/vies/", uk: "https://www.gov.uk/check-uk-vat-number",
  AE: "https://tax.gov.ae/", IN: "https://services.gst.gov.in/services/searchtp", UK_COMPANY: "https://find-and-update.company-information.service.gov.uk/",
});
export const taxLookupPage = (country, number = "") => { const kind = adTaxNumber(country)?.kind; return TAX_LOOKUP_PAGES[!kind || !number ? kind : /^(?:GB|XI)/.test(number) ? "uk" : "eu"] ?? TAX_LOOKUP_PAGES[country] ?? null; };

// ---- What a buyer abroad reads -----------------------------------------------------
/** The tax line for a business outside the United States: the order page, the receipt and the order's answer. */
export const AD_TAX_ABROAD = "The price includes no VAT, GST or sales tax of your country. Where your law asks a business to account for tax on a service bought from abroad (the reverse charge), your business does that.";
/** Japan asks a foreign seller to say this before the sale (National Tax Agency, cross-border electronic services: notice of the reverse charge). */
export const AD_TAX_JAPAN = "For a business in Japan: this service is for business use only, and the buyer files and pays Japanese consumption tax on it under the reverse charge.";
export const adTaxLines = (country) => (!adAbroad(country) ? [] : country === "JP" ? [AD_TAX_ABROAD, AD_TAX_JAPAN] : [AD_TAX_ABROAD]);

// ---- USDC ---------------------------------------------------------------------------
/** Countries whose own rules bar paying with crypto, or were reported to when read: their businesses, and a checkout opened
 *  from there, are offered the card alone. Türkiye: Official Gazette 31456 of April 16, 2021, art. 3. China: the central
 *  bank's notice of September 24, 2021. The rest from secondary sources, kept out until read at theirs. */
export const AD_USDC_WITHHELD = Object.freeze(["AF", "BD", "CN", "DZ", "EG", "ID", "IQ", "KW", "MA", "NP", "QA", "TN", "TR"]);
