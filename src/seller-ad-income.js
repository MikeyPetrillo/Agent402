// What seller ads bring in, for the operator alone (/__operator/revenue-by-source
// and /__operator/seller-ads): orders and gross from the sales ledger's "Seller
// ads" line (src/revenue-sources.js), what went back from the ads' own records.
//
// Only the payment an ad was sold for counts here. A payment we never kept (a
// second one, a wrong country) was never a sale, so its refund lowers no net. An
// ad of our own (AGENT402_OWN_CARD_EMAILS) is in neither side. A free week is a
// count: it has no payment and is never a sale. Pure: no clock, no network.
import { openBook } from "./seller-ad-owed.js";

const cents = (list) => list.reduce((n, x) => n + x.cents, 0);
const usd = (c) => Math.round(c) / 100;
const ms = (v) => Date.parse(v || "") || 0;

/** What went back of one ad's own payment: [{ cents, at, by: "us" | "bank" }]. A refund the processor has not finished is not sent yet. */
export function returnedOf(ad) {
  if (!ad.pi || !ad.paidAt) return [];
  const a = structuredClone({ refunds: ad.refunds || [], books: ad.books }), b = openBook(a, ad.pi), rows = a.refunds.filter((r) => r.pi === ad.pi);
  const last = rows.map((r) => r.doneAt || r.at).filter(Boolean).sort().at(-1) || ad.endedAt || ad.paidAt;
  const at = (x) => rows.find((r) => r.key === x.key || r.refundId === x.id || r.handIds?.includes(x.id))?.doneAt || last;
  const sent = b.refunds.filter((x) => x.ok && !x.gone && x.cents > 0).map((x) => ({ cents: x.cents, at: at(x), by: "us" }));
  // What a closed dispute took, and what a person recorded that no refund or dispute shows.
  const bank = Object.values(b.disputes).reduce((n, d) => n + (d.took || 0), 0) + (b.rec?.extra || 0);
  return bank > 0 ? [...sent, { cents: bank, at: last, by: "bank" }] : sent;
}

/** The ads' side of the line, all time and since `since`: { allTime, recent, now: { paid, waiting, running, refundsOwedUsd } }. */
export function sellerAdReturns(ads, { since = 0, own = () => false } = {}) {
  const list = Object.values(ads || {}), mine = list.filter((a) => !own(a.email));
  const back = mine.flatMap(returnedOf), free = mine.filter((a) => a.free && !a.free.givenBackAt);
  const side = (from) => {
    const r = back.filter((x) => ms(x.at) >= from), us = r.filter((x) => x.by === "us"), bank = r.filter((x) => x.by === "bank");
    return { refunds: us.length, refundsCents: cents(us), bankCents: cents(bank), freeAds: free.filter((a) => ms(a.free.at) >= from).length };
  };
  return {
    allTime: side(0), recent: side(since),
    now: {
      paid: list.filter((a) => a.paidAt).length, waiting: list.filter((a) => a.status === "waiting").length, running: list.filter((a) => a.status === "active").length,
      refundsOwedUsd: usd(cents(list.flatMap((a) => (a.refunds || []).filter((r) => r.state === "approval" || r.state === "pending")))),
    },
  };
}

const LINE = "seller-ads";
export const SELLER_AD_INCOME_NOTE = "Seller ads: orders and gross are in the total above, at what the buyer paid, by card or in USDC. Refunds sent, money a bank took back and the net are shown beside them and change no total. A refund counts on the day it went back, so a window can hold one whose order is older. Free ads are a count, never a sale.";
/** The breakdown with the ads' side on its line. `returns` null (the store could not be read): the line says so, and no net is given. */
export function withSellerAdReturns(bySource, returns) {
  const put = (w, side) => {
    if (!w || !Array.isArray(w.sources) || !w.sources.some((s) => s.source === LINE)) return w;
    return { ...w, sellerAdsNote: SELLER_AD_INCOME_NOTE, sources: w.sources.map((s) => (s.source !== LINE ? s : {
      ...s, orders: s.sales, grossUsd: s.usd,
      ...(side ? { refundsSent: { count: side.refunds, usd: usd(side.refundsCents) }, takenByBanksUsd: usd(side.bankCents), netUsd: Math.round(s.usd * 1e4 - (side.refundsCents + side.bankCents) * 100) / 1e4, freeAds: { count: side.freeAds, usd: 0 } } : { refundsSent: null, netUsd: null }),
    })) };
  };
  return { ...bySource, allTime: put(bySource?.allTime, returns?.allTime), recent: put(bySource?.recent, returns?.recent) };
}
/** The ads' line of one window, or null. */
export const sellerAdLine = (w) => w?.sources?.find((s) => s.source === LINE) || null;
