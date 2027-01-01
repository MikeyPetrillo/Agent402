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
import { adCard, AD_CSS } from "./search-page.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { sponsoredAddressKey } from "./sponsored-listing.js";
import { sellerAdsOrderPage, sellerAdManagePage, sellerAdEndedPage, AD_ENDED, SELLER_AD_DECLINE_REASONS, SELLER_AD_SCREEN_WAIT, SELLER_AD_CLOSED_LINES, SELLER_AD_END_EARLY, SELLER_AD_USDC_WHERE, SELLER_AD_USDC_REFUND_LINE, SELLER_AD_REFUND_LINE, sellerAdSendLine, SELLER_AD_FREE_LINE, SELLER_AD_PUBLISH_TEXT, SELLER_AD_PUBLISH_STOP, sellerAdPayWait } from "./seller-ads-copy.js";
import { adTaxNumber, AD_TAX_ABROAD, AD_TAX_JAPAN } from "./ad-countries.js";
import { SELLER_AD_COUNTRIES, SELLER_ADS_PATH, SELLER_AD_MANAGE_PATH, SPONSORED_POLICY_PATH, SELLER_AD_CENTS, SELLER_AD_DAYS, SELLER_AD_REVIEW_MAX_DAYS, ADVERTISING_TERMS_PATH, sellerAdsForSale, sellerAdsReadFirst, sellerAdTextsServed, sellerAdsMax, sellerAdsUsdc, sellerAdsFreeWeeks } from "./sponsored-switch.js";
import { saleLocationOf } from "./buyer-location.js";
import { usdcRegionOf } from "./seller-ads-usdc.js";
import { AD_ID_RE, startAnswer } from "./seller-ads.js";
import { audienceField } from "./ad-audience-copy.js";
import { INVITE_DAYS } from "./seller-ad-free.js";
import { operatorSellerAdsPage } from "./operator-seller-ads.js";
import { REFUND_CHECK_PATH, REFUND_SEND_PATH } from "./seller-ad-refund-click.js";

// The card's own rules, and those of the page around it that would undo them (as SPOT_CSS, src/market-ad.js).
const AD_CARD_CSS = `.sl-body .sp-ad p{margin:0;}.sl-body .sp-ad .sp-ad-words{font-size:var(--fs-base);margin:var(--sp-3) 0 0;}.sl-body .sp-ad .sp-ad-note{font-size:var(--fs-sm);line-height:1.55;}\n${AD_CSS}`;
/** The longest sentence of its own the operator adds to a decline. */
const NOTE_MAX = 240;

export function mountSellerAds(app, { termsUrl = "", ads, baseUrl, clientIp, htmlCache, operatorAuthed, operatorNotFound, ownTraffic, audience = () => ({}), income = async () => null, redact = (t) => t }) {
  // What costs us is bounded: an order kept, and a check that reaches outside. A field put right, or a card page opened
  // again, spends neither; `tries` only stops a flood.
  const tries = createRateLimiter("seller-ads-try", { perMin: 30, perHour: 600 });
  const orders = createRateLimiter("seller-ads-order", { perMin: 10, perHour: 60 });
  const checks = createRateLimiter("seller-ads-check", { perMin: 10, perHour: 60 });
  const reads = createRateLimiter("seller-ads-read", { perMin: 30, perHour: 600 });
  // Fresh card pages for ONE order, whoever asks and from wherever: generous for a seller whose card was declined and
  // who tries again, and a bound on what one order can open at the processor. It only asks for a wait: the order stays a draft.
  const opens = createRateLimiter("seller-ads-open", { perMin: 6, perHour: 40 });
  const private_ = (res) => res.set("Cache-Control", "private, no-store").set("X-Robots-Tag", "noindex");
  const refuse = (res, e) => {
    const status = Number(e?.statusCode) || 500;
    if (e?.retryAfter) res.set("Retry-After", String(e.retryAfter));
    return res.status(status).json({ error: status === 500 ? `the request could not be completed. ${NOT_CHARGED}` : redact(String(e.message)).slice(0, 600), ...(e?.retryAfter ? { retryAfterSeconds: e.retryAfter } : {}), ...(e?.code === "board_full" ? { reason: "board_full", opensAt: e.opensAt } : {}) });
  };
  const waitWords = (s) => (s < 100 ? `${s} seconds` : `${Math.ceil(s / 60)} minutes`);
  const tooMany = (s) => `That is more tries than we take from one address at once. Try again in ${waitWords(s)}. If you can't wait, write to ${COMPANY_MAILBOXES.operator} and a person will help you order`;
  const limited = (req, res, limiter) => { const r = limiter.check(clientIp(req)); return limitedWithRetryAfter(res, r) && (res.status(429).json({ error: tooMany(r.retryAfterSeconds), retryAfterSeconds: r.retryAfterSeconds }), true); };
  /** The same bound, spent only where the work starts. */
  const spendOf = (req, limiter) => () => { const r = limiter.check(clientIp(req)); if (r.limited) throw Object.assign(new Error(tooMany(r.retryAfterSeconds)), { statusCode: 429, retryAfter: r.retryAfterSeconds }); };
  /** The order's own bound on fresh card pages, spent where `spendOf` is: after the key was proven, and only when a new page would open. */
  const spendOpen = (id) => { const r = opens.check(id); if (r.limited) throw Object.assign(new Error(sellerAdPayWait(waitWords(r.retryAfterSeconds), COMPANY_MAILBOXES.operator)), { statusCode: 429, retryAfter: r.retryAfterSeconds }); };
  /** The seller's reading of its order, with its ad drawn as a page draws it. */
  const seen = (s) => (s.preview ? { ...s, previewHtml: adCard({ sponsored: [s.preview], sponsoredPolicy: `${baseUrl}${SPONSORED_POLICY_PATH}` }) } : s);
  const keyOf = (req) => { const m = /^(ad_[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/.exec(typeof req.body?.key === "string" ? req.body.key : ""); return m ? [m[1], m[2]] : ["", ""]; };
  const countries = () => ads.soldTo?.() ?? SELLER_AD_COUNTRIES;
  /** Where a tax number is asked for, by the country's code, and what serves for want of one. */
  const numbers = (list) => Object.fromEntries(list.map((c) => [c, adTaxNumber(c)]).filter(([, r]) => r).map(([c, r]) => [c, `${r.label}${r.example ? ` (${r.example})` : ""}${r.or ? `, or regNumber: ${r.or}` : ""}`]));
  const shown = (req, res, next) => (sellerAdTextsServed() ? next() : next("route"));
  const sold = (req, res, next) => (sellerAdsForSale() ? next() : next("route"));

  app.get(SELLER_ADS_PATH, sold, (_req, res) => htmlCache(res, 300, 900).send(sellerAdsOrderPage(baseUrl, { adShell, jsSrc, countries: countries(), max: sellerAdsMax(), audience: audience(), termsUrl })));
  app.get(SELLER_AD_MANAGE_PATH, shown, (_req, res) => private_(res).type("html").send(sellerAdManagePage(baseUrl, { adShell, jsSrc, adCss: AD_CARD_CSS })));
  app.get("/api/seller-ads", sold, (req, res) => {
    const totals = audienceField(audience());
    res.set("Cache-Control", "no-store").json({
      priceUsd: SELLER_AD_CENTS / 100, days: SELLER_AD_DAYS, paidBy: sellerAdsUsdc() ? "card, or USDC where the checkout offers it" : "card", board: ads.board(), buyers: "businesses only", countries: countries(), countriesNotOpen: SELLER_AD_CLOSED_LINES, terms: termsUrl || `${baseUrl}${ADVERTISING_TERMS_PATH}#outside-services`,
      tax: { abroad: AD_TAX_ABROAD, JP: AD_TAX_JAPAN, taxNumberAskedIn: numbers(countries()) },
      ...(sellerAdsReadFirst() ? { starts: { when: "once we have read the ad, normally within one business day of payment; its days count from then", owedBackInFullIfNotReadWithinDays: SELLER_AD_REVIEW_MAX_DAYS, exception: SELLER_AD_SCREEN_WAIT } } : {}),
      refunds: sellerAdsReadFirst() ? `${SELLER_AD_REFUND_LINE} ${sellerAdSendLine()}` : SELLER_AD_REFUND_LINE,
      endingEarly: SELLER_AD_END_EARLY,
      ...(sellerAdsUsdc() ? { usdc: { locationAllowed: usdcRegionOf(saleLocationOf(req)) !== null, where: SELLER_AD_USDC_WHERE, check: "payWith in the checkout's answer names what that checkout takes", refunds: SELLER_AD_USDC_REFUND_LINE } } : {}),
      ...(totals ? { audience: totals } : {}),
      ...(sellerAdsFreeWeeks() ? { freeWeek: { by: "invitation only", what: SELLER_AD_FREE_LINE, order: "add \"code\" and \"publishResults\": true to the order", publishResults: SELLER_AD_PUBLISH_TEXT, stop: SELLER_AD_PUBLISH_STOP } } : {}),
      order: { method: "POST", url: `${baseUrl}/api/seller-ads`, body: { url: "your paid endpoint (https)", method: "POST or GET", name: "name of the service", text: "what it does, 20 to 160 characters", page: "optional: your page for people (https, same domain)", legalName: "registered business name", country: "your business's country: its English name or two-letter code", taxNumber: "only where tax.taxNumberAskedIn names your country", otherCountryNumber: "optional: true when your business's own VAT number is another country's", email: "for the receipt, and for the report when the ad ends", agree: true } },
      next: "Publish the proof record the order answers with, then POST {\"key\"} to /api/seller-ads/checkout: it runs the checks and answers the card page's url, or what to fix. Until it is paid, /api/seller-ads/edit changes its name, text or page (once it runs, new words wait until we have read them), and /api/seller-ads/status shows the ad as an answer carries it (preview).",
    });
  });
  app.post("/api/seller-ads", sold, async (req, res) => {
    private_(res);
    if (limited(req, res, tries)) return;
    try {
      const ad = await ads.create(req.body, { spend: spendOf(req, orders) }), key = `${ad.id}.${ad.token}`;
      const s = await ads.status(ad.id, ad.token);
      res.status(201).json({ id: ad.id, key, privatePage: `${baseUrl}${SELLER_AD_MANAGE_PATH}#${key}`, proof: s.proof, board: s.board, ...(s.tax ? { tax: s.tax } : {}), ...(s.free ? { free: true } : {}), ...(s.wordNotes ? { wordNotes: s.wordNotes, ...(s.plainerText ? { plainerText: s.plainerText } : {}), wordNotesMean: "these words may be a problem. They stop nothing: change them with /api/seller-ads/edit, or go on as written. A person reads every ad and decides" } : {}), next: `publish the record, then POST {"key"} to /api/seller-ads/checkout${s.free ? ", which places your free ad and charges nothing" : ""}; keep the key private` });
    } catch (e) { refuse(res, e); }
  });
  app.post("/api/seller-ads/status", shown, async (req, res) => {
    private_(res);
    if (limited(req, res, reads)) return;
    try { res.json(seen(await ads.status(...keyOf(req)))); } catch (e) { refuse(res, e); }
  });
  app.post("/api/seller-ads/checkout", sold, async (req, res) => {
    private_(res);
    if (limited(req, res, tries)) return;
    try {
      const [id, token] = keyOf(req), perAddress = spendOf(req, checks);
      const r = await ads.checkout(id, token, sponsoredAddressKey(clientIp(req)), { location: saleLocationOf(req), spend: () => { perAddress(); spendOpen(id); } });
      if (r.free) return res.json({ free: true, status: r.status, next: `${NOT_CHARGED} We read the ad before it starts; its state is on the private page and at /api/seller-ads/status.` });
      if (r.url) return res.json({ url: r.url, ...(sellerAdsUsdc() ? { payWith: r.usdc ? ["card", "usdc"] : ["card"] } : {}) });
      res.status(r.retry ? 503 : 422).json({ error: `the ad did not pass every check. ${NOT_CHARGED}`, failures: r.failures });
    } catch (e) { refuse(res, e); }
  });
  // {"key", "name"?, "text"?, "page"?}: change an order that is not paid yet (an open card page is closed first), or send new words for an ad that runs, which wait for a person.
  app.post("/api/seller-ads/edit", sold, async (req, res) => {
    private_(res);
    if (limited(req, res, tries)) return;
    try { const [id, token] = keyOf(req); await ads.edit(id, token, req.body); res.json(seen(await ads.status(id, token))); } catch (e) { refuse(res, e); }
  });
  // {"key"}: the seller left the card page without paying: it is closed and its place is free.
  app.post("/api/seller-ads/cancel", shown, async (req, res) => {
    private_(res);
    if (limited(req, res, tries)) return;
    try { res.json(await ads.cancel(...keyOf(req))); } catch (e) { refuse(res, e); }
  });
  // The ad's link (SELLER_AD_LINK_PATH): one added to a count (by the place `from` names and
  // what the opener calls itself), then on: a browser to a page for people, anything else to the
  // address an agent calls. Each is a stored one of a running ad, never one a request names. One that ran and ended says so (410).
  app.get("/sponsored/go/:id", shown, (req, res, next) => {
    const to = AD_ID_RE.test(req.params.id) ? ads.follow(req.params.id, { count: req.method === "GET" && !ownTraffic(req), from: req.query?.from, ua: req.headers["user-agent"], who: clientIp(req) }) : null;
    if (!to && ads.over(req.params.id)) {
      private_(res).status(410);
      return req.accepts(["json", "html"]) === "html" ? res.type("html").send(sellerAdEndedPage(baseUrl, { adShell })) : res.json({ error: AD_ENDED, reason: "ad_ended" });
    }
    if (!to) return next();
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow").set("Referrer-Policy", "no-referrer").redirect(302, to);
  });

  // ---- Operator: list, approve, decline, pause, refund, end, and the VAT check ----
  app.get("/__operator/seller-ads.json", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    try { res.json(await ads.report()); } catch (e) { refuse(res, e); }
  });
  // The same for a person (src/operator-seller-ads.js), with the income line. Its buttons call approve and decline below.
  app.get("/__operator/seller-ads", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    private_(res);
    try { res.type("html").send(operatorSellerAdsPage(baseUrl, await ads.report(), await income().catch(() => null))); } catch { res.status(500).type("text/plain").send("the seller ads could not be read right now"); }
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
  // {"id", "numberChecked"?}: a paid ad that waits was read and may run (`numberChecked`: its tax or registration number was looked up and belongs to the business; some countries' ads can't start without it): it starts now, and its days count from now. `showing` false: its address failed our last check, and it is not shown until one passes.
  // The request board is its own place: an ad is shown there only after this call names it (src/seller-ads.js placeOnBoard).
  app.post("/__operator/seller-ads/board-place", body, act(async (id, b) => ads.placeOnBoard(id, b.on !== false)));
  app.post("/__operator/seller-ads/approve", body, act(async (id, b) => startAnswer(await ads.approve(id, { numberChecked: b.numberChecked === true }))));
  // {"id", "of"}: the new words of an ad that runs were read (`of`: their digest, in our mail and on the page) and are shown from now, or are not.
  app.post("/__operator/seller-ads/approve-words", body, act(async (id, b) => { const a = await ads.approveWords(id, b.of); return { status: a.status, name: a.name, text: a.text }; }));
  app.post("/__operator/seller-ads/decline-words", body, act(async (id, b) => ({ status: (await ads.declineWords(id, b.of)).status })));
  // {"id", "reason", "words"?, "note"?}: a paid ad that waits was read and will not run: the whole price is owed back, and the seller is told the reason's sentence.
  app.post("/__operator/seller-ads/decline", body, act(async (id, b) => {
    const reasons = Object.keys(SELLER_AD_DECLINE_REASONS), bad = (m) => Object.assign(new Error(m), { statusCode: 400 });
    if (typeof b.reason !== "string" || !Object.hasOwn(SELLER_AD_DECLINE_REASONS, b.reason)) throw bad(`pass {"id", "reason"}: the reason is one of ${reasons.join(", ")}`);
    const note = b.note == null ? null : typeof b.note === "string" ? b.note.replace(/\s+/g, " ").trim() : false;
    // One plain sentence for the seller's email: no control or hidden character, no markup, no web address.
    if (note === false || (note && (note.length > NOTE_MAX || /[^\x20-\x7e]|[<>]|https?:|www\./i.test(note)))) throw bad(`"note" is one plain sentence of at most ${NOTE_MAX} characters: ASCII letters, digits and punctuation, no markup and no web address`);
    // The ad's own words at fault, which the seller is told: a decline for its words names them.
    const words = b.words == null ? null : typeof b.words === "string" ? b.words.normalize("NFC").replace(/\s+/g, " ").trim() : false;
    if (words === false || (words && words.length > 160) || (b.reason === "words" && !words)) throw bad('"words" are the words at fault, copied from the ad: a decline for its words names them');
    return ended(await ads.decline(id, { why: b.reason, words: words || null, note: note || null }));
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
  // {"days"?}: an invitation to one free week (src/seller-ad-free.js); its code is in this answer and nowhere else.
  app.post("/__operator/seller-ads/invite", body, async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    try { res.json({ ok: true, ...(await ads.invite(req.body?.days ?? INVITE_DAYS)), next: "send the code and the order page to the seller now: it is not shown again" }); } catch (e) { refuse(res, e); }
  });
  // {"id": "inv_..."}: withdraw one that was not used.
  app.post("/__operator/seller-ads/invite-withdraw", body, async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    try { res.json({ ok: true, ...(await ads.withdraw(req.body?.id)) }); } catch (e) { refuse(res, e); }
  });
  // {"id"}: the seller of a free ad asked us by email to stop publishing its results. Recorded once with its time; publish nothing of it after.
  app.post("/__operator/seller-ads/publish-stop", body, act(async (id) => ({ publishStoppedAt: (await ads.stopPublishing(id)).publishStoppedAt })));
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
