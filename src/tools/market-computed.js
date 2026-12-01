// Computed columns over market data: the shares, ratios, ranks, percentiles,
// bands and flags the market tools answer in place of a source's own figures
// (src/resale-terms.js RAW_MARKET_FIELDS names what is never answered). Pure:
// no upstream, no clock except where a caller passes one.
//
// A band is a word for the range a figure falls in; the figure itself is not
// answered. Every band's edges are stated in the METHOD sentences below,
// which the tools carry in their `method` field.

export const round = (v, dp = 4) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(dp));
export const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** `part` over `whole`, in percent; null when either is missing or the whole is not positive. */
export const sharePct = (part, whole, dp = 2) => (finite(part) == null || !(finite(whole) > 0) ? null : round((part / whole) * 100, dp));
/** `a` over `b`; null when either is missing or `b` is not positive. */
export const ratioOf = (a, b, dp = 4) => (finite(a) == null || !(finite(b) > 0) ? null : round(a / b, dp));

export function medianOf(xs) {
  const s = xs.filter((x) => finite(x) != null).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The share of values (0-100) at or below `v`; null with no value. */
export function percentileOf(xs, v) {
  const s = xs.filter((x) => finite(x) != null);
  return finite(v) == null || !s.length ? null : round((s.filter((x) => x <= v).length / s.length) * 100, 1);
}

/** Herfindahl-Hirschman index of positive sizes, 0-10000; null with none. */
export function hhiOf(sizes) {
  const s = sizes.filter((x) => finite(x) != null && x > 0);
  const total = sum(s);
  return total > 0 ? Math.round(sum(s.map((x) => ((x / total) * 100) ** 2))) : null;
}

/** Each index's place (1 = largest) among the positive values of `xs`; null elsewhere. */
export function placesOf(xs) {
  const order = [...xs.keys()].filter((k) => finite(xs[k]) != null).sort((a, b) => xs[b] - xs[a]);
  const out = xs.map(() => null);
  order.forEach((k, idx) => { out[k] = idx + 1; });
  return out;
}

// --- bands ----------------------------------------------------------------------
/** A percent move as a band. `scale` widens the edges for a longer window. */
export function moveBand(pct, scale = 1) {
  const v = finite(pct);
  if (v == null) return null;
  if (v <= -5 * scale) return "sharp-down";
  if (v < -1 * scale) return "down";
  if (v <= 1 * scale) return "flat";
  if (v < 5 * scale) return "up";
  return "sharp-up";
}
export const MOVE_SCALE = Object.freeze({ d1: 1, d7: 2, d30: 4, y1: 10 });

/** 24h volume as a percent of market cap, as a band. */
export function turnoverBand(pct) {
  const v = finite(pct);
  if (v == null) return null;
  return v < 1 ? "thin" : v < 5 ? "normal" : v < 20 ? "active" : "heavy";
}

/** A USD market cap as a size band. */
export function sizeBand(capUsd) {
  const v = finite(capUsd);
  if (v == null || v <= 0) return null;
  return v >= 100e9 ? "mega" : v >= 10e9 ? "large" : v >= 1e9 ? "mid" : v >= 100e6 ? "small" : "micro";
}

/** A market-cap place as a tier. */
export function capTier(rank) {
  const v = finite(rank);
  if (v == null || v < 1) return null;
  return v <= 10 ? "top-10" : v <= 50 ? "top-50" : v <= 100 ? "top-100" : v <= 250 ? "top-250" : v <= 1000 ? "top-1000" : "beyond-1000";
}

/** The distance below the all-time high (a percent at or below 0), as a band. */
export function athBand(pct) {
  const v = finite(pct);
  if (v == null) return null;
  return v < -80 ? "more than 80% below" : v < -50 ? "50-80% below" : v < -20 ? "20-50% below" : "within 20%";
}

/** A quoted bid-ask width in percent, as a band. */
export function spreadBand(pct) {
  const v = finite(pct);
  if (v == null) return null;
  return v <= 0.05 ? "tight" : v <= 0.3 ? "normal" : "wide";
}

/** A gap between two sources in percent, as a word. */
export function agreementOf(divergencePct) {
  const v = finite(divergencePct);
  if (v == null) return null;
  const a = Math.abs(v);
  return a <= 0.25 ? "agree" : a <= 1 ? "drift" : "diverge";
}

/** A 1-10 score as a band. */
export function scoreBand(score) {
  const v = finite(score);
  if (v == null) return null;
  return v >= 8 ? "high" : v >= 5 ? "medium" : "low";
}

// --- method sentences -------------------------------------------------------------
export const METHOD_MOVE = "A move band reads a percent move as sharp-down (at or below -5%), down (below -1%), flat (within 1%), up (below 5%) or sharp-up; the 7-day edges are twice as wide, the 30-day four times, the one-year ten times.";
export const METHOD_TURNOVER = "turnoverPct: 24h volume over market cap x 100; turnoverBand: thin (under 1%), normal (under 5%), active (under 20%), heavy.";
export const METHOD_SIZE = "sizeBand (USD only): mega ($100B or more), large ($10B), mid ($1B), small ($100M), micro.";
export const METHOD_TIER = "capTier: the market-cap place as top-10, top-50, top-100, top-250, top-1000 or beyond-1000.";
export const METHOD_ATH = "athDrawdownBand: the distance below the all-time high as within 20%, 20-50% below, 50-80% below or more than 80% below.";
export const METHOD_HHI = "hhi: the sum of squared percent shares (0-10000; higher is more concentrated).";
export const METHOD_AGREEMENT = "divergencePct: the price's gap to the second source in percent; agreement: agree (within 0.25%), drift (within 1%), diverge.";
