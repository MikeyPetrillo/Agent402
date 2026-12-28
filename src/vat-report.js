// The operator's EU and UK VAT report (/__operator/vat.json): consumer sales
// by country and calendar quarter, built from the sales ledger's
// buyer_country column (src/buyer-location.js), so each sale can be declared
// once the registrations are in place.
//
// What counts as a consumer sale here:
//   - card: a card report or monitor sale (rail "card"), sourced to its
//     billing country. A business that gave a verified VAT number is reverse
//     charged; that is adjusted by hand from the checkout's tax ID.
//   - wallet: a wallet sale (rail "usdc"), sourced to the country the network
//     reports for the request. A wallet buyer gives no VAT number, so it
//     reads as a consumer.
//   - credits: a credits debit (rail "credits", the call the credits were
//     spent on) by the key's billing country, unless the key's VAT number is
//     verified (tax_status reverse-charge: a business, reverse charged).
// Not counted: a seller ad (src/seller-ads.js), sold to businesses only, whose
// buyer accounts for the tax; the credits pack itself (VAT falls on the calls it is spent
// on), marketplace sales and our own traffic.
//
// Gross is tax-included (prices are the same everywhere); the tax inside it
// is gross x r / (1 + r) at the country's standard rate below. The table was
// checked on VAT_RATES_CHECKED against the published tables named in
// VAT_RATE_SOURCES (the European Commission's "VAT rules and rates" page for
// the member states, which lists Greece as EL; HM Revenue and Customs' "VAT
// rates" page for the United Kingdom). A rate changes by national law, so
// check them against those pages again before filing, and move the date.

/** The day the table below was last read against its sources. */
export const VAT_RATES_CHECKED = "2026-12-01";
/** The published tables the standard rates are read from. */
export const VAT_RATE_SOURCES = Object.freeze({
  eu: "https://europa.eu/youreurope/business/taxation/vat/vat-rules-rates/index_en.htm",
  uk: "https://www.gov.uk/vat-rates",
});

export const VAT_STANDARD_RATES = Object.freeze({
  AT: 0.20, BE: 0.21, BG: 0.20, HR: 0.25, CY: 0.19, CZ: 0.21, DK: 0.25, EE: 0.24, FI: 0.255,
  FR: 0.20, DE: 0.19, GR: 0.24, HU: 0.27, IE: 0.23, IT: 0.22, LV: 0.21, LT: 0.21, LU: 0.17,
  MT: 0.18, NL: 0.21, PL: 0.23, PT: 0.23, RO: 0.21, SK: 0.23, SI: 0.22, ES: 0.21, SE: 0.25,
  GB: 0.20,
});
export const VAT_COUNTRIES = Object.freeze(Object.keys(VAT_STANDARD_RATES));

/** "YYYY-Qn" for a time (UTC). */
export const quarterOf = (ts) => { const d = new Date(ts); return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
/** UTC bounds [start, end) of "YYYY-Qn", or null. */
export function quarterBounds(q) {
  const m = /^(\d{4})-Q([1-4])$/.exec(String(q || ""));
  if (!m) return null;
  const y = Number(m[1]), first = (Number(m[2]) - 1) * 3;
  return [Date.UTC(y, first, 1), Date.UTC(y, first + 3, 1)];
}

/** Sold to businesses only, reverse charged (SELLER_AD_SLUG, src/seller-ads.js; held equal by scripts/test-vat-report.js). */
const BUSINESS_ONLY = new Set(["seller-ad"]);
const round = (x) => Number(x.toFixed(6));

/**
 * Build the report from ledger rows ({ ts, slug, priceUsd, rail, buyerCountry, taxStatus }).
 * Answers { quarters: { "YYYY-Qn": { eu: { CC: line }, uk: line|null } } },
 * a line being { grossUsd, taxUsd, calls, rate, card: { grossUsd, calls }, wallet: { grossUsd, calls } }.
 */
export function vatReport(rows) {
  const quarters = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const cc = typeof r?.buyerCountry === "string" ? r.buyerCountry.toUpperCase() : "";
    const rate = Object.hasOwn(VAT_STANDARD_RATES, cc) ? VAT_STANDARD_RATES[cc] : null;
    const gross = Number(r?.priceUsd);
    const kind = r?.rail === "card" ? "card" : r?.rail === "usdc" ? "wallet" : r?.rail === "credits" && r?.taxStatus !== "reverse-charge" && r?.taxStatus !== "collected" ? "credits" : null;
    if (BUSINESS_ONLY.has(r?.slug) || rate === null || !kind || !(gross > 0)) continue;
    const q = (quarters[quarterOf(r.ts)] ||= { eu: {}, uk: null });
    const blank = () => ({ grossUsd: 0, taxUsd: 0, calls: 0, rate, card: { grossUsd: 0, calls: 0 }, wallet: { grossUsd: 0, calls: 0 }, credits: { grossUsd: 0, calls: 0 } });
    const line = cc === "GB" ? (q.uk ||= blank()) : (q.eu[cc] ||= blank());
    line.grossUsd += gross; line.calls += 1;
    line[kind].grossUsd += gross; line[kind].calls += 1;
  }
  for (const q of Object.values(quarters)) {
    for (const line of [...Object.values(q.eu), ...(q.uk ? [q.uk] : [])]) {
      line.grossUsd = round(line.grossUsd);
      line.taxUsd = round(line.grossUsd * line.rate / (1 + line.rate));
      for (const k of ["card", "wallet", "credits"]) line[k].grossUsd = round(line[k].grossUsd);
    }
    q.eu = Object.fromEntries(Object.entries(q.eu).sort());
  }
  return { quarters };
}
