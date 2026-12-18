// North Carolina sales tax on card-funded sales of digital audio and video,
// and of edits to a buyer's own image or audio file.
//
// North Carolina taxes "certain digital property" (G.S. 105-164.4(a)(1)b),
// which includes a "digital audio work" (a fixation of musical, spoken or
// other sounds transferred electronically) and a "digital audiovisual work"
// (G.S. 105-164.3), and excludes an "information service". The catalog's data,
// chat, search, transcription and report routes are information services.
// Generated speech and video are digital audio and audiovisual works: taxed.
// A GENERATED image is not taxed: it is not a "photograph" (an image captured
// by a camera) or any other class of certain digital property. An EDIT of an
// image or audio file the buyer sends (crop, resize, convert, thumbnail,
// normalize, a model edit) may be a taxable repair or alteration of certain
// digital property when the input is a photograph or a recording; that is not
// settled, so those routes are taxed, conservatively. A pack itself is not
// taxed at sale; the tax falls on the call it is spent on.
//
// A card-funded sale has a billing location (the country and ZIP code; the
// checkout collects no street address, and a US ZIP code places the sale in
// its state, src/us-zip-state.js): a credits key keeps the one its pack was
// bought with, and a per-call card payment carries its own. Prices
// are tax-included and the same everywhere (G.S. 105-164.7(2) allows this
// when a statement says the price includes the tax; the terms, the checkout
// and each taxable tool's page say so).
//
// A wallet payment carries no address. A network region is not an address,
// so G.S. 105-164.4B(a)(5) sources such a sale to where the answer was first
// available for transmission (our hosting region, outside North Carolina).
// Conservatively, a wallet sale of a taxable route whose proven region (the
// CDN's own location header on a request proven to come through it, the
// sales ledger's buyer_region, src/buyer-location.js) is US-NC is treated as
// sourced to North Carolina and its tax is remitted from our net: the
// report's walletSalesFromNc line. A wallet sale with no proven region stays
// unsourced and is counted (walletSalesWithoutRegion), never dropped. So is
// a card-funded US sale whose payment carries no state or ZIP code
// (usCardFundedSalesWithoutState).
//
// The report is built from the sales ledger, which every server shares, so
// it holds every replica's sales and survives restarts: per calendar month
// (UTC), the gross receipts (tax included) and calls on taxable routes billed
// to a North Carolina address, in total and by billing ZIP code. The tax in
// a tax-included amount is gross x r / (1 + r) at the combined state and
// county rate r of the buyer's county, applied from the ZIP breakdown when
// filing.

import { billingStateOf } from "./us-zip-state.js";

// Routes whose answer is a digital audio or audiovisual work, or an edit of
// the buyer's own image or audio file.
export const NC_TAXABLE_SLUGS = Object.freeze({
  "tts-lite": "digital audio work",
  tts: "digital audio work",
  "tts-hd": "digital audio work",
  "v1-audio-speech": "digital audio work",
  dub: "digital audio work",
  "v1-videos": "digital audiovisual work",
  "image-animate": "digital audiovisual work",
  "v1-videos-clip": "digital audiovisual work",
  "v1-videos-clip-lite": "digital audiovisual work",
  "image-animate-clip": "digital audiovisual work",
  "v1-images-edit": "edit of a buyer's image",
  "v1-images-edit-pro": "edit of a buyer's image",
  "image-crop": "edit of a buyer's image",
  "image-resize": "edit of a buyer's image",
  "image-convert": "edit of a buyer's image",
  "image-thumbnail": "edit of a buyer's image",
  "audio-convert": "edit of a buyer's audio",
  "audio-normalize": "edit of a buyer's audio",
});

export const ncTaxableKind = (slug) => (Object.hasOwn(NC_TAXABLE_SLUGS, String(slug)) ? NC_TAXABLE_SLUGS[slug] : null);
/** A billing location in North Carolina: its state, or, with none given, its US ZIP code's (src/us-zip-state.js). */
export function isNcBilling(billing) {
  return !!billing && String(billing.country || "").toUpperCase() === "US" && billingStateOf({ ...billing, country: "US" }) === "NC";
}
/** The tax contained in a tax-included amount at the combined rate `rate`. */
export const taxIncludedPortion = (gross, rate) => (Number(gross) > 0 && rate > 0 ? Number(gross) * rate / (1 + rate) : 0);

const monthOf = (ts) => new Date(ts).toISOString().slice(0, 7);
const zip5 = (z) => (String(z || "").match(/^\d{5}/) || ["unknown"])[0];
/** UTC month bounds [start, end) for "YYYY-MM". */
export function monthBounds(month) {
  const [y, m] = String(month).split("-").map(Number);
  return [Date.UTC(y, m - 1, 1), Date.UTC(y, m, 1)];
}

// A credits sale booked before the ledger kept the key (its credits_key
// column) names no key, so it has no billing address to source it by. The
// credits store still holds each key's own record of its charges (the tool,
// the amount and the time). A keyless row is given a key only where that
// link is proven: charges of the same tool and amount, within
// KEY_MATCH_WINDOW_MS of the sale, exist on exactly ONE key. Charges on two
// keys that both fit prove neither, and the row stays without a key (the
// report lists it, never drops it). Each charge backs one row at most.
export const KEY_MATCH_WINDOW_MS = 30_000;
const microOf = (usd) => Math.round(Number(usd) * 1e6);
const keylessCredits = (r) => r?.rail === "credits" && !(typeof r.creditsKey === "string" && r.creditsKey) && !(typeof r.payer === "string" && r.payer);
/**
 * @param {Array} rows     ledger rows (as ncTaxReport reads them)
 * @param {Array<{keyId:string,t:number,slug:string,usd:number}>} charges  the keys' own charge records
 * @returns {{ rows: Array, keyed: number, unproven: number }} the rows, a proven one carrying its key and `creditsKeyFrom: "key-history"`
 */
export function keyCreditsRowsFromHistory(rows, charges, { windowMs = KEY_MATCH_WINDOW_MS } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const bySlug = new Map();
  for (const c of Array.isArray(charges) ? charges : []) {
    if (!c || typeof c.keyId !== "string" || !c.keyId || typeof c.slug !== "string" || !Number.isFinite(Number(c.t)) || !(Number(c.usd) > 0)) continue;
    const k = `${c.slug}|${microOf(c.usd)}`;
    if (!bySlug.has(k)) bySlug.set(k, []);
    bySlug.get(k).push({ keyId: c.keyId, t: Number(c.t), used: false });
  }
  let keyed = 0, unproven = 0;
  const out = list.map((r) => {
    if (!keylessCredits(r)) return r;
    const fits = (bySlug.get(`${r.slug}|${microOf(r.priceUsd)}`) || []).filter((c) => !c.used && Math.abs(c.t - Number(r.ts)) <= windowMs);
    const keysThatFit = new Set(fits.map((c) => c.keyId));
    if (keysThatFit.size !== 1) { unproven++; return r; }
    fits.sort((a, b) => Math.abs(a.t - Number(r.ts)) - Math.abs(b.t - Number(r.ts)))[0].used = true;
    keyed++;
    return { ...r, creditsKey: fits[0].keyId, creditsKeyFrom: "key-history" };
  });
  return { rows: out, keyed, unproven };
}

/**
 * Build the report from ledger rows ({ ts, slug, priceUsd, payer, tx, rail, creditsKey }).
 * A credits row (rail "credits") names its key in creditsKey (an older
 * hand-built row: a key id as payer and no tx); a row
 * whose tx is a PaymentIntent (pi_...) is a per-call card payment.
 *   billingForKey(keyId)      -> the key's billing address or null
 *   billingForPayment(piId)   -> the payment's billing address or null (may be async)
 */
export async function ncTaxReport(rows, { billingForKey, billingForPayment }) {
  const months = {};
  const add = (month, zip, gross, source) => {
    const m = (months[month] ||= { grossReceiptsUsd: 0, calls: 0, bySource: { credits: 0, card: 0 }, byZip: {} });
    m.grossReceiptsUsd += gross; m.calls += 1; m.bySource[source] += 1;
    const z = (m.byZip[zip] ||= { grossReceiptsUsd: 0, calls: 0 });
    z.grossReceiptsUsd += gross; z.calls += 1;
  };
  let unknownAddress = 0, walletWithoutRegion = 0, keyedFromHistory = 0, usWithoutState = 0;
  const walletNc = {};
  // Credits sales that name no key (booked before the ledger kept it, with
  // no proven link to one): listed by month, since no address can source them.
  const noKey = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!ncTaxableKind(r?.slug) || !(Number(r.priceUsd) > 0)) continue;
    const tx = typeof r.tx === "string" ? r.tx : "";
    let billing = null, source = null;
    // Classified by the ledger's rail when the row carries it; older rows by shape.
    const rail = typeof r.rail === "string" ? r.rail : null;
    // A credits row names its key in creditsKey (the ledger's credits_key);
    // payer holds wallet addresses only, so it is null on a credits row
    // recorded by the server and read only for older hand-built rows.
    const keyId = typeof r.creditsKey === "string" && r.creditsKey ? r.creditsKey : typeof r.payer === "string" && r.payer ? r.payer : null;
    const isCredits = rail ? rail === "credits" : !tx && !!keyId;
    const isCard = rail ? rail === "card" && /^pi_/.test(tx) : /^pi_/.test(tx);
    if (isCredits && !keyId) {
      unknownAddress++;
      const k = (noKey[monthOf(r.ts)] ||= { grossReceiptsUsd: 0, calls: 0 });
      k.grossReceiptsUsd += Number(r.priceUsd); k.calls += 1;
      continue;
    }
    if (isCredits && r.creditsKeyFrom === "key-history") keyedFromHistory++;
    if (isCredits) { source = "credits"; billing = billingForKey(keyId); }
    else if (isCard) { source = "card"; billing = await billingForPayment(tx); }
    else {
      // A wallet payment: no billing address; sourced to NC only on a proven US-NC region.
      const region = typeof r.buyerRegion === "string" ? r.buyerRegion.toUpperCase() : "";
      if (!region) { walletWithoutRegion++; continue; }
      if (region !== "US-NC") continue;
      const w = (walletNc[monthOf(r.ts)] ||= { grossReceiptsUsd: 0, calls: 0 });
      w.grossReceiptsUsd += Number(r.priceUsd); w.calls += 1;
      continue;
    }
    if (!billing) { unknownAddress++; continue; }
    // A call paid from credits whose tax was collected at sale is not taxed
    // again: the row says so (taxStatus "collected", booked per call by the
    // taxed share of its key, src/credits.js drawTaxed). A row read without a
    // tax status field falls back to the key's taxAtSale (billingByKeyId).
    if (source === "credits" && (r.taxStatus === "collected" || (!Object.hasOwn(r, "taxStatus") && billing.taxAtSale === true))) continue;
    // A US payment with no state and no ZIP code (the checkout collects the
    // least location; a payment by bank or stablecoin may carry neither)
    // cannot be sourced: counted, like a wallet sale with no region, never dropped.
    if (String(billing.country || "").toUpperCase() === "US" && !billingStateOf({ ...billing, country: "US" })) { usWithoutState++; continue; }
    if (!isNcBilling(billing)) continue;
    add(monthOf(r.ts), zip5(billing.postal), Number(r.priceUsd), source);
  }
  const round = (x) => Number(x.toFixed(6));
  for (const m of Object.values(months)) {
    m.grossReceiptsUsd = round(m.grossReceiptsUsd);
    m.byZip = Object.fromEntries(Object.entries(m.byZip).sort().map(([z, v]) => [z, { grossReceiptsUsd: round(v.grossReceiptsUsd), calls: v.calls }]));
  }
  for (const w of Object.values(walletNc)) w.grossReceiptsUsd = round(w.grossReceiptsUsd);
  for (const k of Object.values(noKey)) k.grossReceiptsUsd = round(k.grossReceiptsUsd);
  return { months, cardFundedSalesWithoutAddress: unknownAddress, creditsSalesWithoutKey: noKey, creditsSalesKeyedFromHistory: keyedFromHistory, walletSalesFromNc: walletNc, walletSalesWithoutRegion: walletWithoutRegion, usCardFundedSalesWithoutState: usWithoutState };
}
