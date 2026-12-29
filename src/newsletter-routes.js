// The newsletter's routes (src/newsletter.js), mounted by src/server.js:
//   GET  /newsletter                      the signup page           (404 while off)
//   POST /newsletter                      the form without its script (answers a page)
//   POST /api/newsletter                  the form's script         { email, source, agree, website }
//   GET  /newsletter/confirm              a button; a mail scanner that opens the link confirms nothing
//   POST /newsletter/confirm
//   GET  /newsletter/unsubscribe          a button
//   POST /newsletter/unsubscribe          with page=1 the button; without, a mail app's one click (RFC 8058)
//   GET, POST /newsletter/stop            "Don't email me again", from a confirm email; the same button and one click
//   GET  /__operator/newsletter.json      counts and issues, never an address
//   GET  /__operator/newsletter/issue?id=&html=1    the preview and its code
//   POST /__operator/newsletter/{draft,draft-from-changelog,delete,test,send,pause}
//   POST /__operator/newsletter/lift-stop  { email }: lifts one "Don't email me again"
// The confirm, unsubscribe and stop links work whether or not the newsletter is on.
import { NEWSLETTER_PATH, NEWSLETTER_SENT_TEXT, NEWSLETTER_QUEUED_TEXT, NEWSLETTER_LATER_TEXT, newsletterFormHtml, newsletterScript, newsletterSender } from "./newsletter-form.js";
import { meantEmail } from "./email-typo.js";
import { limiterKey, wideNetworkKey } from "./rate-limit.js";

const DAY_MS = 86_400_000;

/** Signups one network may start in a day (an IPv4 address, or an IPv6 /48) at
 *  the front of the line. An office shares one address, so the next ones are
 *  taken too, behind everyone else's (`late`, src/newsletter.js), up to
 *  SIGNUPS_PER_NETWORK_MAX. All of them share the one confirm cap, and a
 *  mailbox gets no more links than before. The words about the network are said
 *  only while its links do wait, and to a repeat as to a new address: a
 *  different answer would tell a colleague that the address was signed up. */
export const SIGNUPS_PER_NETWORK = 5;
export const SIGNUPS_PER_NETWORK_MAX = 25;
/** Counts the signups one network sent in the last 24 hours, in memory only. A
 *  repeat counts as one more: a counter that knew an address again would answer
 *  it otherwise past the day's most, and so tell that it was signed up here. */
export function createNetworkDay({ perDay = SIGNUPS_PER_NETWORK, maxDay = SIGNUPS_PER_NETWORK_MAX, now = () => Date.now(), maxNetworks = 20_000 } = {}) {
  const nets = new Map(); // network -> the times of its signups, oldest first
  const keyOf = (ip) => { const k = limiterKey(ip); return k.includes("::/64") ? wideNetworkKey(ip) : k; };
  const live = (k, t) => { const m = nets.get(k); if (m) { while (m.length && t - m[0] >= DAY_MS) m.shift(); if (!m.length) nets.delete(k); } return nets.get(k); };
  setInterval(() => { const t = now(); for (const k of [...nets.keys()]) live(k, t); }, 3_600_000).unref();
  return {
    /** The same for every address: only the network is asked about. */
    check(ip) {
      const t = now(), m = live(keyOf(ip), t), n = m ? m.length : 0;
      if (n >= maxDay) return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil((m[0] + DAY_MS - t) / 1000)) };
      return { limited: false, late: n >= perDay };
    },
    note(ip) {
      const k = keyOf(ip), t = now(); let m = live(k, t);
      if (!m) { if (nets.size >= maxNetworks) nets.delete(nets.keys().next().value); nets.set(k, (m = [])); }
      if (m.length < maxDay) m.push(t);
    },
    size: () => nets.size,
  };
}

export function mountNewsletterRoutes(app, { newsletter, express, clientIp, sameOrigin, limitedWithRetryAfter, ipLimiter, mailboxLimiter, linkLimiter, mailboxDigest, networkDay = createNetworkDay(), page, esc, changelogEntries, operatorAuthed, operatorNotFound, log = console.warn }) {
  const json = express.json({ limit: "4kb" }), form = express.urlencoded({ extended: false, limit: "4kb", parameterLimit: 20 }), opJson = express.json({ limit: "64kb" });
  const quiet = (res) => res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow");
  const str = (v) => (typeof v === "string" ? v : "");

  /** { status, error?, message? }: the same answer for every address that reads as one. */
  async function take(req, res) {
    if (!newsletter.enabled()) return { status: 404, error: "The newsletter is not available on this server." };
    if (!sameOrigin(req)) return { status: 403, error: "Please sign up from the form on our site." };
    if (limitedWithRetryAfter(res, ipLimiter.check(clientIp(req)))) return { status: 429, error: "Too many signups from this network. Please try again in a few minutes." };
    const b = req.body || {};
    if (str(b.website)) return { status: 200, message: NEWSLETTER_SENT_TEXT }; // the hidden field: a bot sees success and nothing is stored
    if (["thanks", "balance"].includes(str(b.source)) && b.agree !== "yes") return { status: 400, error: "Tick the box first if you want the news." };
    const email = str(b.email), meant = str(b.typed) === email ? "" : meantEmail(email);
    if (meant) return { status: 400, typed: email, error: `Did you mean ${meant}? Correct the address, or press Sign up again if it is right as you typed it.` };
    const box = mailboxDigest(email);
    const net = networkDay.check(clientIp(req));
    if (limitedWithRetryAfter(res, net)) return { status: 429, error: "Too many signups from this network today. Please try again tomorrow." };
    // An address entered again and again gets no more links and reads the answer any other would.
    const heldBack = mailboxLimiter.check(`m:${box}`).limited;
    try {
      const { queued, waits } = await newsletter.signup({ email, source: str(b.source), late: net.late, heldBack });
      networkDay.note(clientIp(req));
      return { status: 200, message: net.late && waits ? NEWSLETTER_LATER_TEXT : queued ? NEWSLETTER_QUEUED_TEXT : NEWSLETTER_SENT_TEXT };
    }
    catch (e) {
      if (e?.buyerSafe) return { status: e.statusCode, error: e.message };
      log("[newsletter] signup failed");
      return { status: 500, error: "That did not work. Please try again." };
    }
  }
  app.post("/api/newsletter", json, async (req, res) => {
    const r = await take(req, quiet(res));
    res.status(r.status).json(r.error ? { ok: false, error: r.error, ...(r.typed ? { typed: r.typed } : {}) } : { ok: true, message: r.message });
  });
  app.post(NEWSLETTER_PATH, form, async (req, res) => {
    const r = await take(req, quiet(res).type("html"));
    res.status(r.status).send(r.error ? page("That did not work", `<p>${esc(r.error)}</p>${newsletterFormHtml({ typed: r.typed })}${newsletterScript()}`) : page("Check your inbox", `<p>${esc(r.message)}</p>`));
  });
  app.get(NEWSLETTER_PATH, (_req, res, next) => {
    if (!newsletter.enabled()) return next();
    quiet(res).type("html").send(page("Agent402 news", newsletterFormHtml() + newsletterScript()));
  });

  const contact = newsletterSender().contact;
  const write = contact ? `<a href="mailto:${esc(contact)}">${esc(contact)}</a>` : `us on <a href="/company#contact">the contact page</a>`;
  // Said to everyone whose link does not work: the page cannot tell, and does not hint, which case this is.
  const badLink = (res) => res.status(400).send(page("That link did not work", `<p>The link is not complete, has expired or was canceled. ${newsletter.enabled() ? `You can <a href="${NEWSLETTER_PATH}">sign up again</a>. If you once pressed "Don't email me again", a new signup sends nothing: write to ${write} first.` : `Write to ${write} and we will sort it out by hand.`}</p>`));
  const button = (action, req, words) => `<form method="post" action="${esc(`${NEWSLETTER_PATH}/${action}?id=${encodeURIComponent(str(req.query.id))}&k=${encodeURIComponent(str(req.query.k))}&page=1`)}"><button class="btn btn-primary" type="submit">${words}</button></form>`;
  const LINKS = {
    confirm: { ask: ["Confirm your signup", `<p>Press the button to get Agent402 news, with offers from us, about once a week.</p>`, "Confirm my signup"], done: ["You are signed up", `<p>Thank you. The next issue comes to your inbox. Every email has a link to unsubscribe.</p><p><a href="/changelog">See what is new</a></p>`] },
    unsubscribe: { ask: ["Unsubscribe?", `<p>Press the button to stop Agent402 news. Receipts and other emails about things you bought still arrive.</p>`, "Unsubscribe"], done: ["You are unsubscribed", `<p>Your address is not on the list. We will not send you Agent402 news again unless you sign up again.</p>`] },
    stop: { run: "stopMail", ask: ["Stop these emails?", `<p>Press the button and we will not email this address about Agent402 news again, even if someone enters it in our form. Receipts and other emails about things you bought still arrive.</p>`, "Don't email me again"], done: ["No more newsletter emails", `<p>This address is not on the newsletter's list, and we will not email it Agent402 news again.</p><p>Changed your mind? Write to ${write}.</p>`] },
  };
  for (const [action, words] of Object.entries(LINKS)) {
    const path = `${NEWSLETTER_PATH}/${action}`;
    const slow = (req, res) => limitedWithRetryAfter(res, linkLimiter.check(clientIp(req)));
    app.get(path, async (req, res) => {
      quiet(res).type("html");
      if (slow(req, res)) return res.status(429).send(page("Please try again", `<p>Too many requests. Please open the link again in a minute.</p>`));
      if (!newsletter.linkOk(str(req.query.id), str(req.query.k), action)) return badLink(res);
      if (action === "confirm") {
        const state = await newsletter.confirmState(str(req.query.id), str(req.query.k));
        if (state === "gone") return badLink(res);
        if (state === "done") return res.send(page("You are already signed up", `<p>This address is confirmed, so there is nothing more to do. Every email has a link to unsubscribe.</p>`));
      }
      res.send(page(words.ask[0], words.ask[1] + button(action, req, words.ask[2])));
    });
    app.post(path, async (req, res) => {
      const asPage = req.query.page === "1" || action === "confirm";
      quiet(res); if (asPage) res.type("html");
      if (slow(req, res)) return asPage ? res.status(429).send(page("Please try again", `<p>Too many requests. Please try again in a minute.</p>`)) : res.status(429).json({ ok: false, error: "rate_limited" });
      const r = await newsletter[words.run || action](str(req.query.id), str(req.query.k));
      if (r.reason === "unavailable") { res.status(503).set("Retry-After", "30"); return asPage ? res.send(page("Please try again", `<p>We could not save that just now. Please open the link again in a minute.</p>`)) : res.json({ ok: false, error: "unavailable" }); }
      if (!asPage) return res.status(r.ok ? 200 : 400).json({ ok: r.ok });
      return r.ok ? res.send(page(...words.done)) : badLink(res);
    });
  }

  // ---- operator -------------------------------------------------------------------
  const op = (fn) => async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    try { const out = await fn(req, res); if (!res.headersSent) res.json(out); }
    catch (e) { if (!e?.statusCode) log("[newsletter] an operator call failed"); res.status(e?.statusCode || 500).json({ error: e?.statusCode ? e.message : "failed" }); }
  };
  const O = "/__operator/newsletter";
  app.get(`${O}.json`, op(() => newsletter.stats()));
  app.get(`${O}/issue`, op(async (req, res) => { const p = await newsletter.preview(str(req.query.id)); if (req.query.html === "1") res.type("html").send(p.html); else return p; }));
  app.post(`${O}/draft`, opJson, op((req) => newsletter.saveDraft({ id: str(req.body?.id) || null, subject: req.body?.subject, body: req.body?.body })));
  app.post(`${O}/draft-from-changelog`, opJson, op(() => newsletter.draftFrom(changelogEntries())));
  app.post(`${O}/delete`, opJson, op((req) => newsletter.deleteDraft(str(req.body?.id))));
  app.post(`${O}/test`, opJson, op((req) => newsletter.sendTest(str(req.body?.id), req.body?.to)));
  app.post(`${O}/send`, opJson, op((req) => newsletter.approve(str(req.body?.id), req.body?.confirm)));
  app.post(`${O}/lift-stop`, opJson, op((req) => newsletter.liftStop(req.body?.email)));
  app.post(`${O}/pause`, opJson, op((req) => newsletter.pause(str(req.body?.id))));
}
