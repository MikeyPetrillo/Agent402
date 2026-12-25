// The seller ads' routes (src/seller-ads.js): the order and private pages, the
// JSON API the pages and an agent use, the ad's counted link, and the operator
// view (list, approve, decline, pause, refund, end, the approval of a refund, the VAT check). Every
// route answers the ordinary not-found while SELLER_ADS is off, but
// the private page while any record is held (sellerAdTextsServed); the operator's stay, so an ad held by a switched-off server can still be ended.
import express from "express";
import { createLimiter as createRateLimiter, limitedWithRetryAfter } from "./rate-limit.js";
import { NOT_CHARGED } from "./not-charged.js";
import { jsSrc } from "./ledger-chrome.js";
import { adShell } from "./sponsored-listing-copy.js";
import { sponsoredAddressKey } from "./sponsored-listing.js";
import { sellerAdsOrderPage, sellerAdManagePage, SELLER_AD_DECLINE_REASONS, SELLER_AD_SCREEN_WAIT, SELLER_AD_USDC_WHERE, SELLER_AD_USDC_REFUND_LINE, SELLER_AD_REFUND_LINE, sellerAdSendLine } from "./seller-ads-copy.js";
import { SELLER_AD_COUNTRIES, SELLER_ADS_PATH, SELLER_AD_MANAGE_PATH, SELLER_AD_CENTS, SELLER_AD_DAYS, SELLER_AD_REVIEW_MAX_DAYS, ADVERTISING_TERMS_PATH, sellerAdsForSale, sellerAdsReadFirst, sellerAdTextsServed, sellerAdsMax, sellerAdsUsdc } from "./sponsored-switch.js";
import { saleLocationOf } from "./buyer-location.js";
import { usdcRegionOf } from "./seller-ads-usdc.js";
import { AD_ID_RE, startAnswer } from "./seller-ads.js";
import { REFUND_CHECK_PATH, REFUND_SEND_PATH } from "./seller-ad-refund-click.js";

const COUNTRIES = SELLER_AD_COUNTRIES;
/** The longest sentence of its own the operator adds to a decline. */
const NOTE_MAX = 240;

export function mountSellerAds(app, { ads, baseUrl, clientIp, htmlCache, operatorAuthed, operatorNotFound, ownTraffic, redact = (t) => t }) {
  const orders = createRateLimiter("seller-ads-order", { perMin: 3, perHour: 10 });
  const checks = createRateLimiter("seller-ads-check", { perMin: 4, perHour: 30 });
  const reads = createRateLimiter("seller-ads-read", { perMin: 30, perHour: 600 });
  const private_ = (res) => res.set("Cache-Control", "private, no-store").set("X-Robots-Tag", "noindex");
  const refuse = (res, e) => {
    const status = Number(e?.statusCode) || 500;
    if (e?.retryAfter) res.set("Retry-After", String(e.retryAfter));
    return res.status(status).json({ error: status === 500 ? `the request could not be completed. ${NOT_CHARGED}` : redact(String(e.message)).slice(0, 300), ...(e?.code === "board_full" ? { reason: "board_full", opensAt: e.opensAt } : {}) });
  };
  const limited = (req, res, limiter) => limitedWithRetryAfter(res, limiter.check(clientIp(req))) && (res.status(429).json({ error: "too many requests from this address; try again later" }), true);
  const keyOf = (req) => { const m = /^(ad_[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/.exec(typeof req.body?.key === "string" ? req.body.key : ""); return m ? [m[1], m[2]] : ["", ""]; };
  const shown = (req, res, next) => (sellerAdTextsServed() ? next() : next("route"));
  const sold = (req, res, next) => (sellerAdsForSale() ? next() : next("route"));

  app.get(SELLER_ADS_PATH, sold, (_req, res) => htmlCache(res, 300, 900).send(sellerAdsOrderPage(baseUrl, { adShell, jsSrc, countries: COUNTRIES, max: sellerAdsMax() })));
  app.get(SELLER_AD_MANAGE_PATH, shown, (_req, res) => private_(res).type("html").send(sellerAdManagePage(baseUrl, { adShell, jsSrc })));
  app.get("/api/seller-ads", sold, (req, res) => {
    res.set("Cache-Control", "no-store").json({
      priceUsd: SELLER_AD_CENTS / 100, days: SELLER_AD_DAYS, paidBy: sellerAdsUsdc() ? "card, or USDC where the checkout offers it" : "card", board: ads.board(), countries: COUNTRIES, terms: `${baseUrl}${ADVERTISING_TERMS_PATH}#outside-services`,
      ...(sellerAdsReadFirst() ? { starts: { when: "once we have read the ad, normally within one business day of payment; its days count from then", owedBackInFullIfNotReadWithinDays: SELLER_AD_REVIEW_MAX_DAYS, exception: SELLER_AD_SCREEN_WAIT } } : {}),
      refunds: sellerAdsReadFirst() ? `${SELLER_AD_REFUND_LINE} ${sellerAdSendLine()}` : SELLER_AD_REFUND_LINE,
      ...(sellerAdsUsdc() ? { usdc: { locationAllowed: usdcRegionOf(saleLocationOf(req)) !== null, where: SELLER_AD_USDC_WHERE, check: "payWith in the checkout's answer names what that checkout takes", refunds: SELLER_AD_USDC_REFUND_LINE } } : {}),
      order: { method: "POST", url: `${baseUrl}/api/seller-ads`, body: { url: "your paid endpoint (https)", method: "POST or GET", name: "name of the service", text: "what it does, 20 to 160 characters", legalName: "registered business name", country: "US", email: "for the receipt", agree: true } },
      next: "Publish the proof record the order answers with, then POST {\"key\"} to /api/seller-ads/checkout: it runs the checks and answers the card page's url, or what to fix.",
    });
  });
  app.post("/api/seller-ads", sold, async (req, res) => {
    private_(res);
    if (limited(req, res, orders)) return;
    try {
      const ad = await ads.create(req.body), key = `${ad.id}.${ad.token}`;
      const s = await ads.status(ad.id, ad.token);
      res.status(201).json({ id: ad.id, key, privatePage: `${baseUrl}${SELLER_AD_MANAGE_PATH}#${key}`, proof: s.proof, board: s.board, next: "publish the record, then POST {\"key\"} to /api/seller-ads/checkout; keep the key private" });
    } catch (e) { refuse(res, e); }
  });
  app.post("/api/seller-ads/status", shown, async (req, res) => {
    private_(res);
    if (limited(req, res, reads)) return;
    try { res.json(await ads.status(...keyOf(req))); } catch (e) { refuse(res, e); }
  });
  app.post("/api/seller-ads/checkout", sold, async (req, res) => {
    private_(res);
    if (limited(req, res, checks)) return;
    try {
      const r = await ads.checkout(...keyOf(req), sponsoredAddressKey(clientIp(req)), { location: saleLocationOf(req) });
      if (r.url) return res.json({ url: r.url, ...(sellerAdsUsdc() ? { payWith: r.usdc ? ["card", "usdc"] : ["card"] } : {}) });
      res.status(r.retry ? 503 : 422).json({ error: `the ad did not pass every check. ${NOT_CHARGED}`, failures: r.failures });
    } catch (e) { refuse(res, e); }
  });
  // The ad's link (SELLER_AD_LINK_PATH): one added to a count, then on to the seller. The address is
  // the stored one of a running ad, never one a request names.
  app.get("/sponsored/go/:id", shown, (req, res, next) => {
    const to = AD_ID_RE.test(req.params.id) ? ads.follow(req.params.id, { count: req.method === "GET" && !ownTraffic(req) }) : null;
    if (!to) return next();
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow").set("Referrer-Policy", "no-referrer").redirect(302, to);
  });

  // ---- Operator: list, approve, decline, pause, refund, end, and the VAT check ----
  app.get("/__operator/seller-ads.json", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    try { res.json(await ads.report()); } catch (e) { refuse(res, e); }
  });
  const act = (run) => async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    const id = typeof req.body?.id === "string" ? req.body.id : "";
    if (!AD_ID_RE.test(id)) return res.status(400).json({ error: 'pass {"id": "ad_..."}' });
    try { res.json({ ok: true, id, ...(await run(id, req.body)) }); } catch (e) { refuse(res, e); }
  };
  const body = express.json({ limit: "2kb" });
  const ended = ({ ad, refund, held = null }) => ({ status: ad.status, refundUsd: (refund?.cents || 0) / 100, refunds: ad.refunds.map(({ key, cents, state }) => ({ key, usd: cents / 100, state })), ...(refund?.cents > 0 && ad.refunds.some((r) => r.state === "approval") ? { next: "nothing was sent: POST /__operator/seller-ads/refund-approve approves and sends the refund" } : {}), ...(refund?.unseen ? { note: "the payment's refunds could not be read, so a part that already went back is not counted here; refund-approve reads them again before anything is sent" } : {}), ...(held ? { held: true, sanctionsEvent: held.eventRecorded ? "recorded" : "not recorded: record it by hand" } : {}) });
  // {"id"}: a paid ad that waits was read and may run: it starts now, and its days count from now. `showing` false: its address failed our last check, and it is not shown until one passes.
  app.post("/__operator/seller-ads/approve", body, act(async (id) => startAnswer(await ads.approve(id))));
  // {"id", "reason", "note"?}: a paid ad that waits was read and will not run: the whole price is owed back, and the seller is told the reason's sentence.
  app.post("/__operator/seller-ads/decline", body, act(async (id, b) => {
    const reasons = Object.keys(SELLER_AD_DECLINE_REASONS), bad = (m) => Object.assign(new Error(m), { statusCode: 400 });
    if (typeof b.reason !== "string" || !Object.hasOwn(SELLER_AD_DECLINE_REASONS, b.reason)) throw bad(`pass {"id", "reason"}: the reason is one of ${reasons.join(", ")}`);
    const note = b.note == null ? null : typeof b.note === "string" ? b.note.replace(/\s+/g, " ").trim() : false;
    // One plain sentence for the seller's email: no control or hidden character, no markup, no web address.
    if (note === false || (note && (note.length > NOTE_MAX || /[^\x20-\x7e]|[<>]|https?:|www\./i.test(note)))) throw bad(`"note" is one plain sentence of at most ${NOTE_MAX} characters: ASCII letters, digits and punctuation, no markup and no web address`);
    return ended(await ads.decline(id, { why: b.reason, note: note || null }));
  }));
  // {"id", "paused": true|false}: its time stops while it is paused.
  app.post("/__operator/seller-ads/pause", body, act(async (id, b) => { if (typeof b.paused !== "boolean") throw Object.assign(new Error('pass {"id", "paused": true|false}'), { statusCode: 400 }); return { status: (await ads.setPaused(id, b.paused)).status }; }));
  // {"id", "full": true|false}: end the ad; its unused days, or the whole price, are owed back. Nothing is sent until refund-approve.
  app.post("/__operator/seller-ads/refund", body, act(async (id, b) => ended(await ads.end(id, { full: b.full === true }))));
  // {"id", "breach": true}: the seller broke the terms: ended, nothing owed back. Any other end leaves a refund owed. A waiting ad never ran, so this
  // keeps its price only when a screen matched it: its payment is held with a blocked-payment event; any other waiting ad is declined.
  app.post("/__operator/seller-ads/end", body, act(async (id, b) => { if (b.breach !== true) throw Object.assign(new Error('pass {"id", "breach": true} to end an ad with no refund; any other end is /__operator/seller-ads/refund'), { statusCode: 400 }); return ended(await ads.end(id, { breach: true })); }));
  // {"id", "live"?: true}: the refund owed on an ad, by card or in USDC. Without `live` it answers what is owed, to whom and since when, with
  // a paying wallet and its screen, and sends nothing; with it, this request is the approval, and the refund is sent.
  app.post("/__operator/seller-ads/refund-approve", body, act(async (id, b) => { const r = await ads.approveRefund(id, { live: b.live === true }); return { ...r, ...(r.live ? {} : { sent: false, next: 'add "live": true to approve and send' }) }; }));
  // {"id", "returnedUsd", "key"?, "live"?: true}: a person read a payment and says what went back of it in all: every refund and dispute
  // together, not counting refunds approved here (0 for none, never more than is owed). What is left then waits for refund-approve. Without
  // `live` it answers what would be owed and records nothing. Said again, it replaces the record, also after a send. Sends nothing.
  app.post("/__operator/seller-ads/refund-returned", body, act(async (id, b) => {
    const cents = typeof b.returnedUsd === "number" && b.returnedUsd >= 0 && b.returnedUsd <= 1e6 ? Math.round(b.returnedUsd * 100) : NaN;
    if (!(Math.abs(cents - b.returnedUsd * 100) < 1e-6) || !(b.key == null || typeof b.key === "string")) throw Object.assign(new Error('pass {"id", "returnedUsd"}: the dollars that went back to the buyer in all, not counting refunds approved here, 0 for none; "key" names the refund when the ad has more than one'), { statusCode: 400 });
    const r = await ads.refundReturned(id, { key: b.key ?? null, cents, live: b.live === true });
    return { ...r, sent: false, next: r.live ? "recorded; to correct it, send the right total" : 'nothing was recorded: add "live": true to record it' };
  }));
  // {"code"}: the owner's click (src/seller-ad-refund-click.js), asked by a workflow whose run is public. Each answers one
  // word: whether the code still stands (sends nothing), and what became of the send. Why not is mailed to us, never answered.
  const checksOfCode = createRateLimiter("seller-ads-refund-check", { perMin: 6, perHour: 30 }), sendsByCode = createRateLimiter("seller-ads-refund-send", { perMin: 6, perHour: 30 });
  const click = (limiter, run) => async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    if (limitedWithRetryAfter(res, limiter.check("code"))) return res.status(429).json({ error: "too many tries; wait a few minutes" });
    try { res.json(await run(req.body?.code)); } catch { res.status(503).json({ error: "the refund could not be read right now; run it again with the same code" }); }
  };
  app.post(REFUND_CHECK_PATH, body, click(checksOfCode, async (code) => ({ match: await ads.checkCode(code) })));
  app.post(REFUND_SEND_PATH, body, click(sendsByCode, async (code) => ({ result: await ads.sendByCode(code) })));
  // {"id"}: a person read the order's VAT number as valid, and as this business's, in its authority's register.
  app.post("/__operator/seller-ads/vat-verified", body, act(async (id) => ({ vatVerifiedAt: (await ads.verifyVat(id)).vatVerifiedAt })));
}
