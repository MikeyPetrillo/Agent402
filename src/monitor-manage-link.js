// "Already subscribed? Manage or cancel" on /monitors: a card subscriber who no
// longer has their monitor emails enters the checkout email, and if it has a
// subscription that can still be managed, we email a fresh signed manage link
// per subscription (the same keyed bearer as the link in monitor emails, over
// the subscription id with an expiry). Every well-formed request gets the same
// answer, and the lookup and the send run after the answer is written, so
// neither the body nor the timing says whether an address has a subscription.
// Nothing here charges anything or calls Stripe; the portal is minted only
// when the link is opened (/monitors/manage).
//
// Every manage link carries its expiry, MANAGE_LINK_DAYS after it was issued
// (the link in a monitor email is issued when that email is sent). A link
// that is still valid opens the portal in one click. An expired one, whose
// signature still verifies, opens a page with one action: email a fresh link
// to the address on file for the subscription (createFreshLinkHandler). That
// answer is fixed too, and never names the address.
import { createHash } from "node:crypto";

export const MANAGE_LINK_DAYS = 30;
export const MANAGE_LINK_TTL_MS = MANAGE_LINK_DAYS * 86_400_000;
// Monitor emails sent before links carried an expiry hold a link signed over
// the bare report id. Those are honored until this instant, 30 days past the
// release that added the expiry, and read as expired from then on.
export const NO_EXPIRY_LINKS_END_MS = Date.parse("2027-01-02T00:00:00Z");
export const MANAGE_LINK_ANSWER = `If that email has an active monitor subscription, we are emailing it a link to manage or cancel. The link works for ${MANAGE_LINK_DAYS} days.`;
export const FRESH_LINK_ANSWER = `If this link belongs to an active monitor subscription, we are emailing a fresh link to the address on file. The new link works for ${MANAGE_LINK_DAYS} days.`;
/** What every surface says while no mail can be sent. */
export const mailOffAnswer = (supportEmail) => `We cannot send email right now. To manage or cancel, write to ${supportEmail} from your checkout email address.`;
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[^\s@<>"]{2,}$/;
const MAX_LINKS = 10;

/** The message a sub-keyed manage token signs. A colon never appears in a
 *  report id, so a report-keyed token can never verify as one of these. */
export const subManageMessage = (subId, exp) => `sub:${subId}:${exp}`;
/** The message a report-keyed manage token signs: the report id and the
 *  expiry. The prefix keeps it apart from a sub-keyed message and from the
 *  bare report id the earlier links signed. */
export const reportManageMessage = (reportId, exp) => `report:${reportId}:${exp}`;
/** The expiry (unix seconds) of a link issued at `nowMs`. */
export const manageExpiryAt = (nowMs) => Math.floor((nowMs + MANAGE_LINK_TTL_MS) / 1000);

const one = (v) => (typeof v === "string" ? v : "");
const REPORT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SUB_ID = /^[A-Za-z0-9_-]{1,100}$/;
const EXP = /^\d{1,12}$/;
const TOKEN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Read a manage link's query (or the same fields posted back from the expired
 * page). Returns { kind, id, state, fields }:
 *   kind   "report" | "sub" | null (neither bearer present, or malformed)
 *   state  "valid"    signature verifies and the link has not expired
 *          "expired"  signature verifies, the expiry (or, for a link with no
 *                     expiry, NO_EXPIRY_LINKS_END_MS) has passed
 *          "unsigned" anything else
 *   fields the bearer as sent, for the expired page's form
 * @param {object} q
 * @param {{tokenOk:(message:string,k:string)=>boolean, now:number}} d
 */
export function readManageLink(q, { tokenOk, now }) {
  const report = one(q?.report), sub = one(q?.sub), expRaw = one(q?.exp), k = one(q?.k);
  const none = (kind = null) => ({ kind, id: null, state: "unsigned", fields: null });
  if (!TOKEN.test(k)) return none(report ? "report" : sub ? "sub" : null);
  if (report) {
    if (!REPORT_ID.test(report)) return none("report");
    if (!expRaw) {
      // A link from before the expiry existed: the token is over the bare id.
      if (!tokenOk(report, k)) return none("report");
      return { kind: "report", id: report, state: now < NO_EXPIRY_LINKS_END_MS ? "valid" : "expired", fields: { report, k } };
    }
    if (!EXP.test(expRaw) || !tokenOk(reportManageMessage(report, Number(expRaw)), k)) return none("report");
    return { kind: "report", id: report, state: Number(expRaw) * 1000 > now ? "valid" : "expired", fields: { report, exp: expRaw, k } };
  }
  if (sub) {
    if (!SUB_ID.test(sub) || !EXP.test(expRaw) || !tokenOk(subManageMessage(sub, Number(expRaw)), k)) return none("sub");
    return { kind: "sub", id: sub, state: Number(expRaw) * 1000 > now ? "valid" : "expired", fields: { sub, exp: expRaw, k } };
  }
  return none();
}

const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The body of the page an expired link opens: one action, or, while no mail
 *  can be sent, where to write. The same for every expired link. */
export function expiredLinkBody({ fields, mailOn, supportEmail }) {
  if (!mailOn) return `<p>This manage link has expired. ${escHtml(mailOffAnswer(supportEmail)).replace(escHtml(supportEmail), `<a href="mailto:${escHtml(supportEmail)}">${escHtml(supportEmail)}</a>`)}</p>`;
  const hidden = Object.entries(fields).map(([n, v]) => `<input type="hidden" name="${escHtml(n)}" value="${escHtml(v)}">`).join("");
  return `<p>This manage link has expired: a link works for ${MANAGE_LINK_DAYS} days. We can email a fresh one to the address on file for this subscription.</p>
<form method="post" action="/monitors/manage/fresh">${hidden}<button class="btn btn-secondary" type="submit">Send me a fresh link</button></form>`;
}

/**
 * GET /monitors/manage: a valid link redirects to the portal (one click to
 * cancel), an expired one renders the fresh-link page, anything else goes
 * back to /monitors.
 * @param {object} d
 * @param {(message:string,k:string)=>boolean} d.tokenOk
 * @param {(reportId:string)=>Promise<string|null>} d.subIdOfReport
 * @param {(subId:string)=>Promise<string|null>} d.customerOfSub   the Stripe customer of a stored subscription
 * @param {(sessionId:string)=>Promise<string|null>} d.customerOfSession  the thanks page's bearer
 * @param {(customer:string)=>Promise<{url:string}>} d.portal
 * @param {(req, res)=>boolean} d.limited  true when the request was refused (and answered)
 * @param {(title:string, bodyHtml:string)=>string} d.page
 * @param {()=>boolean} d.mailOn
 * @param {string} d.supportEmail
 */
export function createManageOpenHandler({ tokenOk, subIdOfReport, customerOfSub, customerOfSession, portal, limited, page, mailOn, supportEmail, now = () => Date.now() }) {
  return async function manageOpenHandler(req, res) {
    if (limited(req, res)) return;
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow");
    try {
      const link = readManageLink(req.query, { tokenOk, now: now() });
      let customer = null;
      if (link.kind) {
        if (link.state === "unsigned") return res.redirect(link.kind === "sub" ? "/monitors#manage" : "/monitors");
        if (link.state === "expired") {
          return res.status(410).type("html").send(page("This link has expired", expiredLinkBody({ fields: link.fields, mailOn: mailOn(), supportEmail })));
        }
        const subId = link.kind === "sub" ? link.id : await subIdOfReport(link.id);
        customer = subId ? await customerOfSub(subId) : null;
      } else {
        customer = await customerOfSession(one(req.query?.session));
      }
      if (!customer) return res.redirect("/monitors");
      const { url } = await portal(customer);
      res.redirect(url);
    } catch (e) {
      // Named in the log: a failure here sends every subscriber back to /monitors.
      console.warn("[monitors] manage link failed:", String(e?.message || e).slice(0, 160));
      res.redirect("/monitors");
    }
  };
}

/**
 * POST /monitors/manage/fresh: the expired page's one action. The posted
 * fields are the expired link's own bearer. Every well-formed request gets
 * FRESH_LINK_ANSWER, written before anything is looked up; then, when the
 * signature verifies and the subscription can still be managed, one link goes
 * to the address on file. The per-subscription limit is applied after the
 * answer, so a limited request reads the same as any other.
 * @param {object} d
 * @param {(message:string,k:string)=>boolean} d.tokenOk
 * @param {(reportId:string)=>Promise<string|null>} d.subIdOfReport
 * @param {(subId:string)=>Promise<object|null>} d.manageableSub  the stored record ({email, product, target}) when it can still be managed
 * @param {(msg:{to,subject,html,text})=>Promise<boolean>} d.send
 * @param {(subId:string, exp:number)=>string} d.linkFor
 * @param {{check:(k:string)=>{limited:boolean}}} d.ipLimiter
 * @param {{check:(k:string)=>{limited:boolean}}} d.subLimiter
 * @param {{check:(k:string)=>{limited:boolean}}} [d.emailLimiter]  the address limit the email form shares
 */
export function createFreshLinkHandler({ tokenOk, subIdOfReport, manageableSub, send, linkFor, labelOf = (p) => p || "monitor", ipLimiter, subLimiter, emailLimiter = null, clientIp, page, mailOn, supportEmail, now = () => Date.now() }) {
  const short = (v) => createHash("sha256").update(String(v)).digest("hex").slice(0, 32);
  return function freshLinkHandler(req, res) {
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow");
    const wantsJson = req.is("application/json") || /application\/json/.test(String(req.get("accept") || ""));
    const answer = (status, title, msg) => {
      res.status(status);
      if (wantsJson) return res.json(status === 200 ? { ok: true, message: msg } : { error: msg });
      return res.type("html").send(page(title, `<p>${escHtml(msg)}</p><p><a href="/monitors">Back to monitors</a></p>`));
    };
    if (ipLimiter.check(clientIp(req)).limited) return answer(429, "Please try again later", "Too many requests. Please try again in a few minutes.");
    if (!mailOn()) return answer(503, "Contact support", mailOffAnswer(supportEmail));
    const b = req.body || {};
    const wellFormed = TOKEN.test(one(b.k)) && (one(b.report) ? REPORT_ID.test(one(b.report)) && (!one(b.exp) || EXP.test(one(b.exp))) : SUB_ID.test(one(b.sub)) && EXP.test(one(b.exp)));
    if (!wellFormed) return answer(400, "Check the link", "This link is not complete. Request a new one under Already subscribed on the monitors page.");
    answer(200, "Check your email", FRESH_LINK_ANSWER);
    // After the answer: the same work-free response for every link.
    void (async () => {
      // An expired link is the expected bearer here; a still-valid one may ask too.
      const link = readManageLink(b, { tokenOk, now: now() });
      if (!link.kind || link.state === "unsigned") return;
      const subId = link.kind === "sub" ? link.id : await subIdOfReport(link.id);
      const rec = subId ? await manageableSub(subId) : null;
      const to = String(rec?.email ?? "").trim().toLowerCase();
      if (!rec || !EMAIL_RE.test(to)) return;
      if (subLimiter.check(`s:${short(subId)}`).limited) return;
      if (emailLimiter && emailLimiter.check(`e:${short(to)}`).limited) return;
      const links = [{ label: labelOf(rec.product), target: rec.target || "your subject", url: linkFor(subId, manageExpiryAt(now())) }];
      const sent = await send({ to, ...buildManageLinkEmail({ links, via: "expired-link" }) });
      if (!sent) console.warn("[monitors] fresh manage link email was not sent");
    })().catch((e) => console.warn("[monitors] fresh manage link failed:", String(e?.message || e).slice(0, 160)));
  };
}

/** One email listing a manage link per subscription. Plain HTML: mail clients
 *  strip stylesheets, so the few styles are palette literals. */
export function buildManageLinkEmail({ links, via = "email-form" }) {
  const subject = "Your Agent402 monitor: manage or cancel";
  const lead = `Here is a new link to manage your Agent402 monitor subscription. It opens the Stripe Customer Portal, where you can change your card or cancel. Each link works for ${MANAGE_LINK_DAYS} days.`;
  const why = via === "expired-link"
    ? "You are getting this because someone opened an expired manage link for this subscription and asked for a fresh one. If that was not you, you can ignore this email; nothing changes."
    : "You are getting this because someone asked for a manage link for this email address on agent402.tools/monitors. If that was not you, you can ignore this email; nothing changes.";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // design-tokens: literal-start (email HTML: mail clients strip stylesheets)
  const items = links.map((l) => `<li style="margin:0 0 10px"><b>${esc(l.label)}</b> for ${esc(l.target)}<br><a href="${esc(l.url)}" style="color:#0F5E43">Manage or cancel</a></li>`).join("");
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;color:#111315">
    <h2 style="font-weight:700;color:#111315">${esc(subject)}</h2>
    <p style="color:#3A3F45">${esc(lead)}</p>
    <ul style="color:#3A3F45;padding-left:18px">${items}</ul>
    <p style="color:#626970;font-size:12px;margin-top:26px">${esc(why)}</p>
  </div>`;
  // design-tokens: literal-end
  const text = `${subject}\n\n${lead}\n\n${links.map((l) => `${l.label} for ${l.target}:\n${l.url}`).join("\n\n")}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

/**
 * The POST /monitors/manage-link handler.
 * @param {object} d
 * @param {(email:string)=>Promise<object[]>} d.findSubs  manageable records for an email ({subId, product, target})
 * @param {(msg:{to,subject,html,text})=>Promise<boolean>} d.send  the email sender
 * @param {(subId:string, exp:number)=>string} d.linkFor  the signed manage URL
 * @param {(product:string)=>string} d.labelOf
 * @param {{check:(k:string)=>{limited:boolean}}} d.ipLimiter
 * @param {{check:(k:string)=>{limited:boolean}}} d.emailLimiter
 * @param {(req)=>string} d.clientIp
 * @param {(title:string, bodyHtml:string)=>string} d.page  HTML answer for a plain form post
 */
export function createManageLinkHandler({ findSubs, send, linkFor, labelOf = (p) => p || "monitor", ipLimiter, emailLimiter, clientIp, page, now = () => Date.now() }) {
  return function manageLinkHandler(req, res) {
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow");
    const wantsJson = req.is("application/json") || /application\/json/.test(String(req.get("accept") || ""));
    const answer = (status, msg) => {
      res.status(status);
      if (wantsJson) return res.json(status === 200 ? { ok: true, message: msg } : { error: msg });
      return res.type("html").send(page(status === 200 ? "Check your email" : status === 429 ? "Please try again later" : "Check the address", `<p>${msg}</p><p><a href="/monitors">Back to monitors</a></p>`));
    };
    if (ipLimiter.check(clientIp(req)).limited) return answer(429, "Too many requests. Please try again in a few minutes.");
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) return answer(400, "Enter the email address you used at checkout.");
    const emailKey = createHash("sha256").update(email).digest("hex").slice(0, 32);
    if (emailLimiter.check(`e:${emailKey}`).limited) return answer(429, "Too many requests. Please try again in a few minutes.");
    answer(200, MANAGE_LINK_ANSWER);
    // After the answer: the same work-free response for every address.
    void (async () => {
      const subs = (await findSubs(email)).slice(0, MAX_LINKS);
      if (!subs.length) return;
      const exp = manageExpiryAt(now());
      const links = subs.map((r) => ({ label: labelOf(r.product), target: r.target || "your subject", url: linkFor(r.subId, exp) }));
      const sent = await send({ to: email, ...buildManageLinkEmail({ links }) });
      if (!sent) console.warn("[monitors] manage-link email was not sent");
    })().catch((e) => console.warn("[monitors] manage-link failed:", String(e?.message || e).slice(0, 160)));
  };
}
