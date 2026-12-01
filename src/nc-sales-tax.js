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
// A card-funded sale has a billing address: a credits key keeps the one its
// pack was bought with, and a per-call card payment carries its own. Prices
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
// unsourced and is counted (walletSalesWithoutRegion), never dropped.
//
// The report is built from the sales ledger, which every server shares, so
// it holds every replica's sales and survives restarts: per calendar month
// (UTC), the gross receipts (tax included) and calls on taxable routes billed
// to a North Carolina address, in total and by billing ZIP code. The tax in
// a tax-included amount is gross x r / (1 + r) at the combined state and
// county rate r of the buyer's county, applied from the ZIP breakdown when
// filing.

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
  "v1-images-edit": "edit of a buyer's image",
  "image-crop": "edit of a buyer's image",
  "image-resize": "edit of a buyer's image",
  "image-convert": "edit of a buyer's image",
  "image-thumbnail": "edit of a buyer's image",
  "audio-convert": "edit of a buyer's audio",
  "audio-normalize": "edit of a buyer's audio",
});

export const ncTaxableKind = (slug) => (Object.hasOwn(NC_TAXABLE_SLUGS, String(slug)) ? NC_TAXABLE_SLUGS[slug] : null);
/** A billing address in North Carolina. */
export function isNcBilling(billing) {
  return !!billing && String(billing.country || "").toUpperCase() === "US" && String(billing.state || "").toUpperCase() === "NC";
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
  let unknownAddress = 0, walletWithoutRegion = 0;
  const walletNc = {};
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
    if (isCredits && !keyId) { unknownAddress++; continue; }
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
    if (!isNcBilling(billing)) continue;
    add(monthOf(r.ts), zip5(billing.postal), Number(r.priceUsd), source);
  }
  const round = (x) => Number(x.toFixed(6));
  for (const m of Object.values(months)) {
    m.grossReceiptsUsd = round(m.grossReceiptsUsd);
    m.byZip = Object.fromEntries(Object.entries(m.byZip).sort().map(([z, v]) => [z, { grossReceiptsUsd: round(v.grossReceiptsUsd), calls: v.calls }]));
  }
  for (const w of Object.values(walletNc)) w.grossReceiptsUsd = round(w.grossReceiptsUsd);
  return { months, cardFundedSalesWithoutAddress: unknownAddress, walletSalesFromNc: walletNc, walletSalesWithoutRegion: walletWithoutRegion };
}
