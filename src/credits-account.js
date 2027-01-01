// The credits balance page for people: sign in by email, then buy credits
// (every purchase is made signed in, bound to that email), see each balance
// and its history, top it up, set its spending limits, export a CSV, ask for
// the unspent balance back, issue a new key for a lost one, or revoke a key. Served
// only while credits are on sale (CREDITS_SALES); with sales off every route
// here falls through as if it did not exist.
//
// Sign-in is a six-digit code emailed to the purchase address, typed on the
// same page (src/email-code.js, the connector sign-in's design). The request
// answers with an opaque random id in an HttpOnly, SameSite=Strict cookie
// (CODE_COOKIE); the server keeps only its digest with the address, an HMAC
// of the code, the expiry SIGN_IN_TTL_MS out and the pack the buyer chose.
// A code works once, from the browser that asked for it: every attempt is
// counted before it is compared, per code (its own tries, then it is
// spent) and per client network (a lockout), from the private table's
// connector limits (src/credits-guards.js mcpOAuth). The same email also
// carries a link: a signed token (HMAC over the address, the pack, an expiry
// and a random nonce), used once (the nonce is recorded until the expiry).
// Opening the link shows a button; pressing it (a same-origin POST) spends
// the token, so a mail scanner that fetches the link signs nobody in. A
// request answers the same for every well-formed address and every address
// gets the email (a new buyer signs in before a first purchase); the send
// runs after the answer, so neither the body, the cookie nor the timing says
// whether an address holds a balance. Neither the code nor the link is ever
// logged. A pack chosen before signing in rides the sign-in into the session,
// and the page opens that pack's checkout once signed in. Requests are rate-limited per address and per
// client address, and the sends draw on hourly budgets from the private
// table (src/credits-guards.js account): one per client network (an IPv6
// /64) and one for the whole service, kept in the shared store so every
// replica meets one ceiling. Past a budget the answer is the same and no mail
// goes; the first send refused in a window is logged.
//
// The session is an opaque random id in an HttpOnly, SameSite=Strict cookie
// scoped to /credits/account (Secure on an https site); the server keeps only
// a digest of it with the address, an idle deadline (SESSION_IDLE_MS, moved by
// use) and an absolute one (SESSION_MAX_MS). Signing out removes it. Every
// write carrying the cookie must come from one of our own pages
// (Sec-Fetch-Site same-origin, or an Origin equal to the site's).
//
// No key is needed to manage a balance and no key is ever put in a URL: the
// page acts on the key id, and a new key is answered once in a POST response.
import { balanceName } from "./credits-balance-name.js";
import { CREDITS_NOT_CHARGED_SENTENCE } from "./credits-key-intake.js";
import { APPROVAL_PENDING_MS, APPROVAL_USE_MS, APPROVAL_ASKS_PER_DAY } from "./credits-approvals.js";
import { slowDownText } from "./wait-words.js";
import { mailboxKey, stripInvisible } from "./mailbox-key.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { readFileSync } from "node:fs";
import { SKIP_UPDATE } from "./json-document.js";
import { cleanSaleSource } from "./sale-source.js";
import { escapeHtml, headerText } from "./email-text.js";
import { creditsGuards } from "./credits-guards.js";
import { CREDITS_INACTIVE_SENTENCE, PROMO_REFUND_SENTENCE, personalUseOffered, personalUseNote, creditsPersonalAllOn, CREDITS_HELP_EMAIL, creditsFeedbackHref, creditsPayPhrase, REFUND_HELD_SENTENCE, STARTER_NO_CASH_SENTENCE, refundAwaitingApprovalSentence, walletFinalStays } from "./credits-sales.js";
import { saleLocationOf } from "./buyer-location.js";
import { cryptoWithheldForRequest } from "./credits-crypto-region.js";
import { CREDITS_CLOSED } from "./wind-down.js";
import { shared, createMemoryLimits } from "./shared-limits.js";
import { limiterKey, wideNetworkKey, retryAfterSecondsOf, retryAfterFromError } from "./rate-limit.js";
import { createCodeAttempts, newEmailCode, typedCode, CODE_RE } from "./email-code.js";
import { noteSignInEvent } from "./sign-in-record.js";
import { noteCreditsOps, pressedEvent } from "./credits-ops-counts.js";
import { noteDelivered } from "./mcp-loopback.js";
import { responseOnce } from "./response-events.js";
import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { CHARGED_OWED_WORDS } from "./settle-first-copy.js";
import { toolQuery } from "./credits-run.js";
import { lastAnswerOn } from "./credits-last-answer.js";

export const ACCOUNT_PATH = "/credits/account";
export const ACCOUNT_COOKIE = "a402_acct";
// While the connector sign-in is on, the session cookie is also set for this
// path, so that sign-in (src/mcp-oauth.js) can see the browser is signed in
// to the mailbox it is asked to send a code to.
export const ACCOUNT_COOKIE_CONNECTOR_PATH = "/oauth";
/** The browser's pending code sign-in (an opaque random id; its digest names the stored code). */
export const CODE_COOKIE = "a402_acct_code";
/**
 * The browser's key-reveal nonce: an opaque random value in an HttpOnly,
 * SameSite=Lax cookie scoped to /credits, set when a purchase's checkout is
 * made. The checkout carries only its SHA-256 digest; the thanks page shows
 * a key minted by someone else (the payment webhook) only to the browser
 * that presents the nonce (src/credits.js claim).
 */
export const REVEAL_COOKIE = "a402_reveal";
export const REVEAL_COOKIE_PATH = "/credits";
export const REVEAL_NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
import { SIGN_IN_TTL_MS, SESSION_IDLE_MS, SESSION_MAX_MS, REVEAL_COOKIE_MS, signInLifeWords, lowBalanceRuleWords, lowBalanceUsd, balanceText } from "./credits-figures.js";
import { heldCents } from "./held-cents.js";
const REVEAL_COOKIE_MAX_AGE_S = Math.floor(REVEAL_COOKIE_MS / 1000);
export { SIGN_IN_TTL_MS, SESSION_IDLE_MS, SESSION_MAX_MS };
const TOUCH_MS = 60_000;
const HOUR_MS = 3_600_000;
/** A new key is issued only to a session whose sign-in code or link was used this recently. */
export const NEW_KEY_FRESH_SIGN_IN_MS = 10 * 60_000;
/** How often ended sessions and expired link records are deleted from the store. */
export const ACCOUNT_SWEEP_MS = 10 * 60_000;
export const SIGN_IN_ANSWER = `A six-digit sign-in code is on its way to that address. Type it here; it works once, for ${signInLifeWords()}.`;
/** The answer to a sign-in on a server that cannot send mail: no code was made. */
export function mailOffText(who = operatorIdentity()) {
  return `This server cannot send email, so no sign-in code was sent. Ask the operator of this server${who.contactEmail ? ` at ${who.contactEmail}` : ""}.`;
}
const LINK_LIFE_NOTE = () => `Sign-in codes and links work once, for ${signInLifeWords()}.`;
const PACK_RE = /^[a-z0-9-]{1,40}$/;
const packOf = (v) => (typeof v === "string" && PACK_RE.test(v) ? v : null);
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[^\s@<>"]{2,}$/;
const SID_RE = /^[A-Za-z0-9_-]{43}$/;
const KEY_ID_RE = /^[0-9a-f]{12}$/;
// An invisible character (a soft hyphen, a zero-width space) is no part of an
// address a person typed: it is taken out here, so the address on file, the
// one mail goes to and every count read the same mailbox.
export const normEmail = (e) => stripInvisible(String(e ?? "")).trim().toLowerCase();
export const validEmail = (e) => e.length <= 254 && EMAIL_RE.test(e);
const digest = (s) => createHash("sha256").update(String(s)).digest("hex");
const b64 = (s) => Buffer.from(s).toString("base64url");
const unb64 = (s) => { try { return Buffer.from(String(s), "base64url").toString("utf8"); } catch { return ""; } };
const sameBytes = (a, b) => secretEqual(String(a), String(b));

/** The signing key the page's tokens use, derived from the card processor's secret (no extra variable to set). */
export const accountSecretFrom = (stripeSecret) => (stripeSecret ? createHmac("sha256", String(stripeSecret)).update("credits-account-signing").digest() : null);

// ---- emails (plain HTML: mail clients strip stylesheets, so the few styles
// are palette literals; sendEmail appends the company postal address) -------
// design-tokens: literal-start (email HTML)
const mailWrap = (title, inner) => `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#111315"><h2 style="font-weight:700;color:#111315">${escapeHtml(title)}</h2>${inner}</div>`;
const mailP = (t) => `<p style="color:#3A3F45;line-height:1.55">${t}</p>`;
const mailFine = (t) => `<p style="color:#626970;font-size:12px;margin-top:26px">${t}</p>`;
const mailLink = (url, label) => `<a href="${escapeHtml(url)}" style="color:#0F5E43">${escapeHtml(label)}</a>`;
// design-tokens: literal-end
const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
// Cents, and the fractions of a cent a price can hold (up to four places), as the balance page writes them: $0.003, never $0.00.
const usdFine = (n) => `$${(Math.round(Number(n || 0) * 1e4) / 1e4).toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1")}`;

export function buildSignInEmail({ code, link }) {
  const subject = "Your Agent402 credits sign-in code";
  const lead = `Type this code on the page where you asked for it to buy prepaid credits or manage your balance. It works once, for ${signInLifeWords()}.`;
  const alt = "On another device? This link signs you in instead:";
  const why = "You are getting this because someone asked to sign in with this email address at agent402.tools/credits/account. If that was not you, you can ignore this email; nothing changes.";
  // design-tokens: literal-start (email HTML)
  const big = `<p style="font-family:monospace;font-size:28px;letter-spacing:.2em;color:#111315">${escapeHtml(code)}</p>`;
  // design-tokens: literal-end
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${big}${mailP(`${escapeHtml(alt)} ${mailLink(link, "Sign in to your balance")}`)}${mailFine(escapeHtml(why))}`);
  const text = `${subject}\n\n${lead}\n\n${code}\n\n${alt}\n${link}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

export function buildReceiptEmail({ kind, amountUsd, balanceUsd, keyId, at, paymentIntent, accountUrl, termsUrl, termsVersion }) {
  const what = kind === "topup" ? "Top-up" : "Purchase";
  const subject = `Your Agent402 credits receipt: ${usd(amountUsd)} ${kind === "topup" ? "added" : "loaded"}`;
  const ref = paymentIntent ? String(paymentIntent).slice(-10) : null;
  const rows = [
    ["Item", `Agent402 prepaid credits (${what.toLowerCase()})`],
    ["Amount paid", isHostedService() ? `${usd(amountUsd)}, North Carolina sales tax included where it applies` : usd(amountUsd)],
    ["Balance now", balanceText(balanceUsd)],
    ["Key id", keyId],
    ["Date", String(at).slice(0, 10)],
    ...(ref ? [["Payment reference", `...${ref}`]] : []),
    ...(termsVersion ? [["Terms accepted", `version ${termsVersion}`]] : []),
  ];
  const terms = `Credits are spent only on Agent402's own services, at list price, and only when a call succeeds. They never expire, carry no fees, and the unspent balance is refunded on request to the payment method that paid. ${PROMO_REFUND_SENTENCE} ${CREDITS_INACTIVE_SENTENCE}`;
  // design-tokens: literal-start (email HTML)
  const table = `<table style="border-collapse:collapse;font-size:14px;color:#3A3F45">${rows.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#626970">${escapeHtml(k)}</td><td style="padding:4px 0">${escapeHtml(v)}</td></tr>`).join("")}</table>`;
  // design-tokens: literal-end
  const html = mailWrap(subject, `${table}${mailP(escapeHtml(terms))}${mailP(`${mailLink(accountUrl, "Manage your balance")} · ${mailLink(termsUrl, "Terms of Service")}`)}`);
  const text = `${subject}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${terms}\n\nManage your balance: ${accountUrl}\nTerms of Service: ${termsUrl}\n\nAgent402`;
  return { subject, html, text };
}

export function buildLowBalanceEmail({ balanceUsd, lineUsd = null, keyId, accountUrl, unsubscribeUrl }) {
  const subject = `Your Agent402 credits balance is low: ${balanceText(balanceUsd)} left`;
  const lead = `The prepaid credits balance on key ${keyId} is down to ${balanceText(balanceUsd)}. Calls it cannot cover are refused, and nothing is charged for a refused call. Add to it from your balance page: the same key keeps working.`;
  const why = `We send this once each time the balance drops under ${lowBalanceRuleWords()}${lineUsd > 0 ? `; for this balance that is ${usd(lineUsd)}` : ""}. You can turn this notice off for this balance with the link below; receipts and sign-in links still arrive.`;
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${mailP(mailLink(accountUrl, "Add to your balance"))}${mailFine(`${escapeHtml(why)} ${mailLink(unsubscribeUrl, "Stop low-balance emails")}`)}`);
  const text = `${subject}\n\n${lead}\n\nAdd to your balance: ${accountUrl}\n\n${why}\nStop low-balance emails: ${unsubscribeUrl}\n\nAgent402`;
  return { subject, html, text };
}

export function buildSpendLimitEmail({ keyId, limitUsd, accountUrl, unsubscribeUrl }) {
  const subject = "Your Agent402 credits key reached its daily limit";
  const lead = `A call on key ${keyId} was refused because it would pass the ${usd(limitUsd)} daily limit set on this balance. Nothing was charged. The limit resets at 00:00 UTC; change it from your balance page.`;
  const why = "We send this at most once a day per balance. You can turn off these notices with the link below; receipts and sign-in links still arrive.";
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${mailP(mailLink(accountUrl, "Your balance page"))}${mailFine(`${escapeHtml(why)} ${mailLink(unsubscribeUrl, "Stop these emails")}`)}`);
  const text = `${subject}\n\n${lead}\n\nYour balance page: ${accountUrl}\n\n${why}\nStop these emails: ${unsubscribeUrl}\n\nAgent402`;
  return { subject, html, text };
}

/** One call waits for the holder's yes ("Ask me above", src/credits-approvals.js).
 *  The email names the tool and the price, never the call's input: that is
 *  read on the balance page, signed in. Its link opens the page and decides nothing. */
export function buildApprovalAskEmail({ keyId, slug, priceUsd, askAboveUsd, expiresAt, accountUrl }) {
  const until = `${String(expiresAt || "").slice(11, 16)} UTC`;
  const pendingMin = Math.round(APPROVAL_PENDING_MS / 60_000), useMin = Math.round(APPROVAL_USE_MS / 60_000);
  const subject = "A call on your Agent402 credits is waiting for your approval";
  // Credits are prepaid and nothing tops a balance up by itself, so a call that runs never reaches the card.
  const lead = `A call to the tool ${slug} on key ${keyId} costs up to ${usdFine(priceUsd)}, above the ${usdFine(askAboveUsd)} "Ask me above" amount you set on this balance. It was not run. ${CREDITS_NOT_CHARGED_SENTENCE} This is not a bill: if you approve it and it runs, it is paid from credits already on this balance, and your card is not charged.`;
  const how = `To approve or decline it, sign in to your balance page and look under "Waiting for you". The link below only opens that page. Answer by ${until}, ${pendingMin} minutes after the call was made. If you approve, the same call has to be sent again within ${useMin} minutes to run.`;
  const why = `We send one email for each call that waits, at most ${APPROVAL_ASKS_PER_DAY} a day for a balance. To stop them, clear the "Ask me above" amount on your balance page. If you do not recognize this call, decline it and issue a new key on your balance page.`;
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${mailP(escapeHtml(how))}${mailP(mailLink(accountUrl, "Your balance page"))}${mailFine(escapeHtml(why))}`);
  const text = `${subject}\n\n${lead}\n\n${how}\n\nYour balance page: ${accountUrl}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

/** When the money shows, in the sentence /terms publishes. */
export const CARD_REFUND_TIMING = "Card refunds take the time your card issuer takes to post them.";
/** The one email about a refund the holder asked for (src/credits.js
 *  refundMailed). `state`: done, sent (the card processor holds it), waiting
 *  (a person approves it) or retry (it has not gone out yet). */
export function buildRefundEmail({ state, refundedUsd, refundUsd, finalUsd = 0, awaitingUsd, retryUsd, keyId, accountUrl, termsUrl }) {
  const amount = usd(state === "done" ? refundedUsd : refundUsd);
  const rest = finalUsd > 0 ? walletFinalStays(finalUsd) : "The balance is closed.";
  const [subject, lead] = {
    done: [`Your Agent402 credits refund: ${amount} sent`, `Your refund of ${amount} was sent to the payment method that paid. ${CARD_REFUND_TIMING} ${rest}`],
    sent: [`Your Agent402 credits refund: ${amount} on its way`, `Your refund of ${amount} is on its way to the payment method that paid, and there is nothing more for you to do. ${CARD_REFUND_TIMING} ${rest}`],
    waiting: [`Your Agent402 credits refund: ${amount} waiting for our approval`, refundAwaitingApprovalSentence({ refundUsd, awaitingUsd, retryUsd, finalUsd })],
    retry: [`Your Agent402 credits refund: ${amount} not sent yet`, `Your refund of ${amount} is recorded and stays owed to you, but it has not gone through yet. Ask again on your balance page to retry; if it still cannot be sent, we send it by hand. ${rest}`],
  }[state];
  const why = `You are getting this once because a refund was asked for on the balance with key id ${keyId}. If that was not you, reply to this email.`;
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${mailP(`${mailLink(accountUrl, "Your balance page")} · ${mailLink(termsUrl, "Refund terms")}`)}${mailFine(escapeHtml(why))}`);
  const text = `${subject}\n\n${lead}\n\nYour balance page: ${accountUrl}\nRefund terms: ${termsUrl}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

export function buildNewKeyEmail({ keyId, accountUrl }) {
  const subject = "A new key was issued for your Agent402 credits balance";
  const lead = `A new key was issued for the balance with key id ${keyId}, after a sign-in with a code or link sent to this address (on the balance page, or with the login command in a terminal). The previous key no longer works; the balance and its history moved to the new key, which was given once, where it was asked for.`;
  const why = "If that was not you, sign in to your balance page and issue another key, then reply to this email.";
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${mailP(mailLink(accountUrl, "Your balance page"))}${mailFine(escapeHtml(why))}`);
  const text = `${subject}\n\n${lead}\n\nYour balance page: ${accountUrl}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}
/** Two balances were combined on the page: which key stopped and which one holds the money. */
export function buildCombinedEmail({ keepId, moveId, movedUsd, balanceUsd, finalUsd = 0, accountUrl }) {
  const subject = "Two of your Agent402 credits balances were combined";
  const lead = `The balance with key id ${moveId} ($${heldCents(movedUsd)}) was combined into the balance with key id ${keepId}, which now holds $${heldCents(balanceUsd)}. The key of ${moveId} no longer works; use the key of ${keepId}. Combining costs nothing. ${Number(finalUsd) > 0 ? `$${heldCents(finalUsd)} of the balance was bought from a wallet: that part is final and is not refunded on request. A refund of the rest` : "A refund of the unspent balance"} still goes back to the payment methods that paid.`;
  const why = "If that was not you, sign in to your balance page and issue a new key, then reply to this email.";
  const html = mailWrap(subject, `${mailP(escapeHtml(lead))}${mailP(mailLink(accountUrl, "Your balance page"))}${mailFine(escapeHtml(why))}`);
  const text = `${subject}\n\n${lead}\n\nYour balance page: ${accountUrl}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

/**
 * @param {object} d
 * @param {object} d.credits      createCredits() (balancesForEmail, historyFor, ...)
 * @param {string} d.baseUrl
 * @param {Buffer|string|null} d.secret  signing key (accountSecretFrom); without it the page signs nobody in
 * @param {(m:object)=>Promise<boolean>} d.sendEmail
 * @param {object} d.store        a json-document (createJsonDocument) for sessions and spent tokens
 * @param {{check:(k:string)=>{limited:boolean}}} d.ipLimiter
 * @param {{check:(k:string)=>{limited:boolean}}} d.emailLimiter   per (mailbox, requester network): each asker's own share
 * @param {{check:(k:string)=>{limited:boolean}, peek:(k:string)=>{limited:boolean}}} [d.mailboxLimiter]  the mailbox's ceiling across askers
 * @param {{check:(k:string)=>{limited:boolean}}} [d.coldLimiter]   per mailbox: first asks admitted past that ceiling
 * @param {object} [d.limits]     the shared counters the send budgets are kept in (src/shared-limits.js)
 */
export function createCreditsAccount({ credits, baseUrl, secret, sendEmail, mailOn = () => true, store, ipLimiter, emailLimiter, mailboxLimiter = null, coldLimiter = null, limits = shared, termsVersion = () => null, now = () => Date.now(), log = console.log, sweepEveryMs = ACCOUNT_SWEEP_MS }) {
  const mac = (purpose, body) => createHmac("sha256", secret).update(`${purpose}|${body}`).digest("base64url");
  const accountUrl = `${baseUrl}${ACCOUNT_PATH}`;
  // The (mailbox, network) pairs that asked within the hour: a pair that has
  // asked is warm, one that has not is cold. Bounded, oldest first out.
  const askedPairs = new Map();
  const ASKED_MAX = 20_000;
  const askedBefore = (pair, t) => { const at = askedPairs.get(pair); return Number.isFinite(at) && t - at < HOUR_MS; };
  const noteAsked = (pair, t) => { askedPairs.delete(pair); askedPairs.set(pair, t); while (askedPairs.size > ASKED_MAX) askedPairs.delete(askedPairs.keys().next().value); };

  // `source`: the listed name the visit arrived under (src/sale-source.js),
  // carried like the pack, so a purchase made after the emailed link (which
  // opens with no campaign tag in its address) is still booked under it.
  // `tool`: the slug of the tool page the buyer came from; the link's own
  // redirect names it again, so nothing of it is kept here.
  function signInToken(email, at = now(), pack = null, source = null, tool = null) {
    const p = packOf(pack), s = cleanSaleSource(source);
    const body = b64(JSON.stringify({ e: normEmail(email), x: at + SIGN_IN_TTL_MS, n: randomBytes(12).toString("base64url"), ...(p ? { p } : {}), ...(s ? { s } : {}), ...(typeof tool === "string" && /^[a-z0-9][a-z0-9-]{0,99}$/.test(tool) ? { t: tool } : {}) }));
    return `${body}.${mac("signin", body)}`;
  }
  // The token's claims when its signature holds and it has not expired, else null.
  function readToken(token) {
    if (!secret || typeof token !== "string" || token.length > 600) return null;
    const dot = token.indexOf(".");
    if (dot < 1) return null;
    const body = token.slice(0, dot), sig = token.slice(dot + 1);
    if (!sameBytes(sig, mac("signin", body))) return null;
    let c;
    try { c = JSON.parse(unb64(body)); } catch { return null; }
    if (!c || typeof c.e !== "string" || typeof c.n !== "string" || !Number.isFinite(c.x) || c.x < now()) return null;
    return c;
  }
  const signInLink = (email, pack = null, source = null, tool = null) => `${accountUrl}/verify?t=${encodeURIComponent(signInToken(email, now(), pack, source, tool))}`;

  // ---- the sign-in email's send budgets (private table; none set: no send) ----
  const accountGuard = (k) => { const v = Number(creditsGuards()?.account?.[k]); return v > 0 ? v : null; };
  const local = createMemoryLimits({ keyCap: 20_000 });
  const counterKey = (name, key) => digest(`${name}|${key}`).slice(0, 40);
  async function add(name, key, delta, windowMs) {
    const k = counterKey(name, key);
    let r = await limits.counterAdd(`acct-${name}`, k, delta, windowMs).catch(() => ({ ok: false }));
    if (!r?.ok) r = await local.counterAdd(`acct-${name}`, k, delta, windowMs);
    return Number(r.value) || 0;
  }
  async function get(name, key) {
    const k = counterKey(name, key);
    let r = await limits.counterGet(`acct-${name}`, k).catch(() => ({ ok: false }));
    if (!r?.ok) r = await local.counterGet(`acct-${name}`, k);
    return Number(r.value) || 0;
  }
  const spend = (name, key) => add(name, key, 1, HOUR_MS);
  // The code's tries and the network's lockout: the connector sign-in's
  // bounds from the private table (src/credits-guards.js mcpOAuth). Without
  // the table no code is compared.
  const codeGuard = (k) => { const v = Number(creditsGuards()?.mcpOAuth?.[k]); return v > 0 ? v : null; };
  const codeGuardsSet = () => Boolean(codeGuard("emailCodeTries") && codeGuard("failsPerEmail") && codeGuard("lockoutMs"));
  const attempts = createCodeAttempts({ add, get, failsMax: () => codeGuard("failsPerEmail"), triesMax: () => codeGuard("emailCodeTries"), lockoutMs: () => codeGuard("lockoutMs"), codeTtlMs: () => SIGN_IN_TTL_MS });
  // The network's budget first, the service-wide one last, so a send the
  // network's budget refused does not spend the service's.
  async function sendRoom(ip) {
    const perNet = accountGuard("sendsPerNetHour"), global = accountGuard("sendsGlobalPerHour");
    if (!perNet || !global) return "unset";
    const n = await spend("send-net", limiterKey(String(ip || "?")));
    if (n > perNet) return n === perNet + 1 ? "net-first" : "net";
    // The service-wide total is a ceiling on networks that have already sent
    // this hour: a network's first send goes out whatever others spent, so
    // one requester draining it never stops everyone else's link.
    // That first send is counted per wider network too (an IPv6 /48, an IPv4
    // /24), so rotating addresses inside one allocation gets one in all.
    const g = await spend("send-global", "all");
    const w = await spend("send-wide", wideNetworkKey(String(ip || "?")));
    if (g > global && (n > 1 || w > 1)) return g === global + 1 ? "global-first" : "global";
    return "ok";
  }

  // Low-balance notice off, by link: signed over the key id, no expiry (an
  // unsubscribe link keeps working).
  const noticeSig = (keyId) => mac("low-notice-off", keyId).slice(0, 32);
  const noticeOffLink = (keyId) => `${baseUrl}/credits/low-balance/off?key=${encodeURIComponent(keyId)}&k=${noticeSig(keyId)}`;
  const noticeOffValid = (keyId, k) => Boolean(secret) && KEY_ID_RE.test(String(keyId || "")) && typeof k === "string" && sameBytes(k, noticeSig(keyId));

  // ---- the store: { sessions: { <sid digest>: { e, exp, idle, touched, at, pack?, source? } },
  //   used: { <nonce>: exp }, codes: { <code id digest>: { e, h, x, p?, n } },
  //   linksEnded: { <email digest>: when the operator ended that account's access } }
  // An ended session (idle or past its maximum), the record of a used link
  // past its expiry and a code past its expiry are deleted: by every read and
  // write of the store below and by a sweep every ACCOUNT_SWEEP_MS, as /privacy says.
  const live = (s, t) => Boolean(s) && s.exp > t && s.idle > t;
  const prune = (b, t) => {
    b.sessions = Object.fromEntries(Object.entries(b.sessions || {}).filter(([, s]) => live(s, t)));
    b.used = Object.fromEntries(Object.entries(b.used || {}).filter(([, x]) => Number(x) > t));
    b.codes = Object.fromEntries(Object.entries(b.codes || {}).filter(([, c]) => Number(c?.x) > t));
    b.linksEnded = Object.fromEntries(Object.entries(b.linksEnded || {}).filter(([, at]) => Number(at) + SIGN_IN_TTL_MS > t));
    return b;
  };
  const stale = (b, t) => Object.values(b?.sessions || {}).some((s) => !live(s, t)) || Object.values(b?.used || {}).some((x) => !(Number(x) > t)) || Object.values(b?.codes || {}).some((c) => !(Number(c?.x) > t)) || Object.values(b?.linksEnded || {}).some((at) => !(Number(at) + SIGN_IN_TTL_MS > t));
  const rows = (b) => Object.keys(b.sessions || {}).length + Object.keys(b.used || {}).length + Object.keys(b.codes || {}).length + Object.keys(b.linksEnded || {}).length;
  /** Delete every ended session, expired link record and expired code now; answers how many went. */
  async function sweep() {
    const t = now();
    let removed = 0;
    await store.update((b) => {
      if (!b || typeof b !== "object" || !stale(b, t)) return SKIP_UPDATE;
      const before = rows(b);
      prune(b, t);
      removed = before - rows(b);
      return b;
    }, { fallback: {} });
    // The sealed keys of the thanks page's one reveal expire on the same clock
    // (src/credits.js sweepReveals): an old build that never pruned them is
    // made whole by this sweep too.
    if (typeof credits?.sweepReveals === "function") removed += await credits.sweepReveals();
    return removed;
  }
  const sweepQuietly = () => sweep().catch((e) => { log(`[credits-account] sweep failed: ${String(e?.message || e).slice(0, 160)}`); return 0; });
  let sweepTimer = null;
  if (store && sweepEveryMs > 0) { sweepTimer = setInterval(sweepQuietly, sweepEveryMs); sweepTimer.unref?.(); }

  /**
   * Ask for a sign-in code (and link). Answers { status, message, pending }
   * at once (`pending`: the browser's code id, for CODE_COOKIE); the store
   * write and the send run after, in `work`. `pack`: the pack the buyer
   * chose, carried into the session; `source`: the listed name the visit
   * arrived under, carried the same way. `ownerEmail`: the email of a live
   * session this browser holds (the caller read it from the session cookie),
   * or null.
   */
  function requestSignIn(rawEmail, ip, { pack = null, source = null, tool = null, ownerEmail = null } = {}) {
    if (!secret) return { status: 503, message: "Signing in is not available on this server." };
    if (!mailOn()) { log("[credits-account] a sign-in was refused: no mail provider is set (EMAIL_FROM with RESEND_API_KEY or ZEPTOMAIL_TOKEN)"); return { status: 503, message: mailOffText() }; }
    const ipRl = ipLimiter?.check(String(ip || "?"));
    if (ipRl?.limited) return { status: 429, retryAfter: retryAfterSecondsOf(ipRl.retryAfterSeconds), message: slowDownText(retryAfterSecondsOf(ipRl.retryAfterSeconds)) };
    const email = normEmail(rawEmail);
    if (!validEmail(email)) return { status: 400, message: "Enter your email address." };
    // Counted per mailbox (src/mailbox-key.js, so "+tag" and dotted spellings
    // of one inbox count as one) together with the asker's network (an IPv6
    // /64): a stranger's asks spend only its own share for an address it
    // names, never the owner's. The mailbox's ceiling across askers holds
    // back an asker that has asked for it this hour; a first ask from a
    // network is admitted past it from a fixed per-mailbox allowance
    // (coldLimiter), which does not grow with the networks asking. The link
    // goes to the address typed.
    const mb = digest(mailboxKey(email)).slice(0, 32);
    const net = limiterKey(String(ip || "?"));
    const pair = `${mb}|${net}`;
    // A first ask past the ceiling is taken once per wide network (an IPv4
    // /24, an IPv6 /48), so rotating addresses inside one cannot spend the
    // allowance an owner's fresh network needs.
    const widePair = `${mb}|w:${wideNetworkKey(String(ip || "?"))}`;
    const t = Date.now();
    const emailRl = emailLimiter?.check(`e:${pair}`);
    if (emailRl?.limited) return { status: 429, retryAfter: retryAfterSecondsOf(emailRl.retryAfterSeconds), message: slowDownText(retryAfterSecondsOf(emailRl.retryAfterSeconds)) };
    if (mailboxLimiter) {
      // The mailbox's own window decides when it has room again.
      const fullRl = mailboxLimiter.peek ? mailboxLimiter.peek(`m:${mb}`) : null;
      // A browser already signed in to this mailbox has shown it is the
      // owner's: strangers' asks cannot fill the ceiling against it. It is
      // held to its own share above, and to one more share for the mailbox
      // across every network a signed-in browser asks from.
      const owner = typeof ownerEmail === "string" && validEmail(normEmail(ownerEmail)) && mailboxKey(normEmail(ownerEmail)) === mailboxKey(email);
      if (fullRl?.limited) {
        const ownerPass = owner && !emailLimiter?.check(`o:${mb}`).limited;
        if (!ownerPass && (askedBefore(pair, t) || askedBefore(widePair, t) || !coldLimiter || coldLimiter.check(`c:${mb}`).limited)) { noteAsked(pair, t); return { status: 429, retryAfter: retryAfterSecondsOf(fullRl?.retryAfterSeconds), message: "Too many requests. Please try again in a few minutes." }; }
      } else mailboxLimiter.check(`m:${mb}`);
    }
    noteAsked(pair, t);
    noteAsked(widePair, t);
    const pending = randomBytes(32).toString("base64url");
    const chosen = packOf(pack), from = cleanSaleSource(source);
    const work = (async () => {
      await sweepQuietly();
      const room = await sendRoom(ip);
      if (room !== "ok") {
        if (room === "unset") log("[credits-account] a sign-in email was not sent: the send budgets are not set");
        else if (room.endsWith("-first")) log(`[credits-account] sign-in emails are being held: the ${room === "global-first" ? "service-wide" : "per-network"} hourly send budget is spent`);
        return false;
      }
      // The code is kept as an HMAC under the browser's code id, written
      // before the mail goes, so a mailed code always has its record.
      const code = newEmailCode();
      const id = digest(pending);
      const at = now();
      const w = await store.update((b) => {
        b = prune(b && typeof b === "object" ? b : {}, at);
        b.codes[id] = { e: email, h: mac("code", `${id}|${email}|${code}`), x: at + SIGN_IN_TTL_MS, n: 0, ...(chosen ? { p: chosen } : {}), ...(from ? { s: from } : {}) };
        return b;
      }, { fallback: {} });
      if (!w?.ok) { log("[credits-account] a sign-in email was not sent: the code could not be stored"); return false; }
      const sent = await sendEmail({ to: email, ...buildSignInEmail({ code, link: signInLink(email, chosen, from, tool) }) });
      if (!sent) log("[credits-account] a sign-in email was not sent");
      return sent;
    })().catch((e) => { log(`[credits-account] sign-in request failed: ${String(e?.message || e).slice(0, 160)}`); return false; });
    return { status: 200, message: SIGN_IN_ANSWER, pending, work };
  }

  /**
   * Type the emailed code, from the browser holding the code id it was
   * mailed for. Resolves { status: "ok", sid, email } (a new session),
   * "expired" (no live code for this browser), "bad" (wrong; tries left),
   * "spent" (no tries left; the code is gone), "locked" (the network is past
   * its bound) or "unavailable". Each attempt is counted before it is compared.
   */
  async function verifyCode(pending, raw, ip) {
    if (!secret || !codeGuardsSet()) return { status: "unavailable" };
    if (typeof pending !== "string" || !SID_RE.test(pending)) return { status: "expired" };
    const id = digest(pending);
    const net = limiterKey(String(ip || "?"));
    const r = await store.read().catch(() => null);
    if (!r?.ok) return { status: "unavailable" };
    const rec = r.body?.codes && Object.hasOwn(r.body.codes, id) ? r.body.codes[id] : null;
    if (!rec || !(Number(rec.x) > now())) return { status: "expired" };
    const turn = await attempts.take(net, id, rec.h);
    if (turn === "locked") return { status: "locked", retryAfter: Math.ceil(codeGuard("lockoutMs") / 1000) };
    const code = typedCode(raw);
    const sid = randomBytes(32).toString("base64url");
    let verdict = "bad", email = null;
    const t = now();
    const w = await store.update((b) => {
      b = prune(b && typeof b === "object" ? b : {}, t);
      const c = Object.hasOwn(b.codes, id) ? b.codes[id] : null;
      if (!c || c.h !== rec.h) { verdict = "expired"; return SKIP_UPDATE; }
      if (turn === "spent") { delete b.codes[id]; verdict = "spent"; return b; }
      c.n = (Number(c.n) || 0) + 1;
      const good = CODE_RE.test(code) && sameBytes(c.h, mac("code", `${id}|${c.e}|${code}`));
      if (good) {
        delete b.codes[id];
        b.sessions[digest(sid)] = { e: c.e, exp: t + SESSION_MAX_MS, idle: t + SESSION_IDLE_MS, touched: t, at: t, ...(packOf(c.p) ? { pack: c.p } : {}), ...(cleanSaleSource(c.s) ? { source: c.s } : {}) };
        verdict = "ok"; email = c.e;
        return b;
      }
      if (c.n >= codeGuard("emailCodeTries")) { delete b.codes[id]; verdict = "spent"; } else verdict = "bad";
      return b;
    }, { fallback: {} }).catch(() => null);
    if (!w?.ok && verdict !== "expired") { await attempts.giveBack(net, id, rec.h); return { status: "unavailable" }; }
    if (verdict === "ok") { await attempts.giveBack(net, id, rec.h); return { status: "ok", sid, email }; }
    return { status: verdict };
  }

  /** Spend a sign-in token: a new session id, or null (bad, expired or already used). */
  async function redeem(token) {
    const c = readToken(token);
    if (!c) return null;
    const sid = randomBytes(32).toString("base64url");
    const t = now();
    let fresh = false;
    const r = await store.update((b) => {
      b = prune(b && typeof b === "object" ? b : {}, t);
      if (Object.hasOwn(b.used, c.n)) { fresh = false; return SKIP_UPDATE; }
      // A link issued before the operator ended this account's access.
      const cut = Number(b.linksEnded[digest(normEmail(c.e))]);
      if (cut && c.x - SIGN_IN_TTL_MS <= cut) { fresh = false; return SKIP_UPDATE; }
      fresh = true;
      b.used[c.n] = c.x;
      b.sessions[digest(sid)] = { e: c.e, exp: t + SESSION_MAX_MS, idle: t + SESSION_IDLE_MS, touched: t, at: t, ...(packOf(c.p) ? { pack: c.p } : {}), ...(cleanSaleSource(c.s) ? { source: c.s } : {}) };
      return b;
    }, { fallback: {} });
    if (!r.ok || !fresh) return null;
    return { sid, email: c.e, ...(typeof c.t === "string" ? { tool: c.t } : {}) };
  }

  /** The signed-in address for a session id (its idle deadline moves), or null. */
  async function sessionEmail(sid) {
    if (typeof sid !== "string" || !SID_RE.test(sid)) return null;
    const id = digest(sid);
    const t = now();
    let email = null;
    const r = await store.update((b) => {
      b = b && typeof b === "object" ? b : {};
      const s = b.sessions && Object.hasOwn(b.sessions, id) ? b.sessions[id] : null;
      const old = stale(b, t);
      if (old) prune(b, t);
      if (!live(s, t)) { email = null; return old ? b : SKIP_UPDATE; }
      email = s.e;
      if (t - (Number(s.touched) || 0) < TOUCH_MS) return old ? b : SKIP_UPDATE;
      b.sessions[id] = { ...s, idle: Math.min(s.exp, t + SESSION_IDLE_MS), touched: t };
      return b;
    }, { fallback: {} });
    return r.ok ? email : null;
  }

  /** The pack chosen before signing in that this session still waits to buy, or null (read only). */
  async function sessionPack(sid) {
    if (typeof sid !== "string" || !SID_RE.test(sid)) return null;
    const id = digest(sid);
    const r = await store.read().catch(() => null);
    const s = r?.ok && r.body?.sessions && Object.hasOwn(r.body.sessions, id) ? r.body.sessions[id] : null;
    return live(s, now()) ? packOf(s.pack) : null;
  }
  /** The listed source this session's sign-in carried, or null (read only). */
  async function sessionSource(sid) {
    if (typeof sid !== "string" || !SID_RE.test(sid)) return null;
    const id = digest(sid);
    const r = await store.read().catch(() => null);
    const s = r?.ok && r.body?.sessions && Object.hasOwn(r.body.sessions, id) ? r.body.sessions[id] : null;
    return live(s, now()) ? cleanSaleSource(s.source) : null;
  }
  /** The chosen pack is spent: its checkout was asked for once. */
  async function clearPack(sid) {
    if (typeof sid !== "string" || !SID_RE.test(sid)) return;
    const id = digest(sid);
    await store.update((b) => {
      const s = b?.sessions && Object.hasOwn(b.sessions, id) ? b.sessions[id] : null;
      if (!s || !Object.hasOwn(s, "pack")) return SKIP_UPDATE;
      delete s.pack;
      return b;
    }, { fallback: {} });
  }

  /** Whether this live session's sign-in (code or link) was used within `ms` (read only;
   *  a session stored before the sign-in time was recorded is not fresh). */
  async function signedInWithin(sid, ms) {
    if (typeof sid !== "string" || !SID_RE.test(sid)) return false;
    const id = digest(sid);
    const t = now();
    const r = await store.read().catch(() => null);
    const b = r?.ok ? r.body : null;
    const s = b?.sessions && Object.hasOwn(b.sessions, id) ? b.sessions[id] : null;
    const at = Number(s?.at);
    return live(s, t) && Number.isFinite(at) && at <= t && t - at <= ms;
  }

  async function signOut(sid) {
    if (typeof sid !== "string" || !SID_RE.test(sid)) return;
    const id = digest(sid);
    const t = now();
    await store.update((b) => {
      const mine = Boolean(b?.sessions) && Object.hasOwn(b.sessions, id);
      if (!mine && !stale(b, t)) return SKIP_UPDATE;
      if (mine) delete b.sessions[id];
      return prune(b, t);
    }, { fallback: {} });
  }

  /** End every session of one account, by the operator: its sessions, its
   *  codes not yet typed, and the sign-in links already mailed to it (a link
   *  issued before this moment opens nothing). Resolves the sessions ended;
   *  throws when the store does not answer. */
  async function endSessionsFor(rawEmail) {
    const e = normEmail(rawEmail);
    if (!e) return 0;
    const t = now();
    let ended = 0;
    const r = await store.update((b) => {
      b = prune(b && typeof b === "object" ? b : {}, t);
      ended = 0;
      for (const [id, s] of Object.entries(b.sessions)) if (s.e === e) { delete b.sessions[id]; ended++; }
      for (const [id, c] of Object.entries(b.codes)) if (c.e === e) delete b.codes[id];
      b.linksEnded[digest(e)] = t;
      return b;
    }, { fallback: {} });
    if (!r?.ok) throw Object.assign(new Error("the credits account store did not answer"), { statusCode: 503 });
    return ended;
  }

  // ---- the notices credits.js raises (wired in server.js) -----------------
  function sendLowBalance({ keyId, email, balanceUsd, lineUsd = null }) {
    if (!email || !secret) return Promise.resolve(false);
    const unsub = noticeOffLink(keyId);
    const m = buildLowBalanceEmail({ balanceUsd, lineUsd, keyId, accountUrl, unsubscribeUrl: unsub });
    return sendEmail({ to: email, subject: headerText(m.subject), html: m.html, text: m.text, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }).catch(() => false);
  }
  function sendSpendLimit({ keyId, email, limitUsd }) {
    if (!email || !secret) return Promise.resolve(false);
    const unsub = noticeOffLink(keyId);
    const m = buildSpendLimitEmail({ keyId, limitUsd, accountUrl, unsubscribeUrl: unsub });
    return sendEmail({ to: email, subject: headerText(m.subject), html: m.html, text: m.text, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }).catch(() => false);
  }
  function sendApprovalAsk({ keyId, email, slug, priceUsd, askAboveUsd, expiresAt }) {
    if (!email || !secret) return Promise.resolve(false);
    const m = buildApprovalAskEmail({ keyId, slug, priceUsd, askAboveUsd, expiresAt, accountUrl });
    return sendEmail({ to: email, subject: headerText(m.subject), html: m.html, text: m.text }).catch(() => false);
  }
  function sendReceipt(r) {
    if (!r?.email) return Promise.resolve(false);
    const m = buildReceiptEmail({ ...r, accountUrl, termsUrl: `${baseUrl}/terms`, termsVersion: termsVersion() });
    return sendEmail({ to: r.email, subject: headerText(m.subject), html: m.html, text: m.text }).catch(() => false);
  }
  async function sendRefundNotice(n) {
    if (!n?.email) return false;
    try {
      const m = buildRefundEmail({ ...n, accountUrl, termsUrl: `${baseUrl}/terms#refunds` });
      return await sendEmail({ to: n.email, subject: headerText(m.subject), html: m.html, text: m.text });
    } catch (e) { log(`[credits-account] a refund email was not sent: ${String(e?.message || e).slice(0, 120)}`); return false; }
  }
  function sendNewKeyNotice({ keyId, email }) {
    if (!email) return Promise.resolve(false);
    const m = buildNewKeyEmail({ keyId, accountUrl });
    return sendEmail({ to: email, subject: headerText(m.subject), html: m.html, text: m.text }).catch(() => false);
  }
  function sendCombinedNotice({ email, ...n }) {
    if (!email) return Promise.resolve(false);
    const m = buildCombinedEmail({ ...n, accountUrl });
    return sendEmail({ to: email, subject: headerText(m.subject), html: m.html, text: m.text }).catch(() => false);
  }

  return { requestSignIn, verifyCode, redeem, sessionEmail, sessionPack, sessionSource, clearPack, signedInWithin, signOut, endSessionsFor, sweep, stopSweep: () => { if (sweepTimer) clearInterval(sweepTimer); sweepTimer = null; }, signInToken, readToken, sendApprovalAsk, signInLink, noticeOffLink, noticeOffValid, sendLowBalance, sendSpendLimit, sendReceipt, sendRefundNotice, sendNewKeyNotice, sendCombinedNotice, enabled: () => Boolean(secret) };
}

// ---- HTTP ---------------------------------------------------------------------
export const readCookie = (req, name) => {
  const raw = req.headers?.cookie;
  if (typeof raw !== "string") return "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
};
// A write must come from one of our own pages.
export function sameOriginWrite(req, siteOrigin) {
  if (String(req.headers?.["sec-fetch-site"] || "").toLowerCase() === "same-origin") return true;
  const origin = req.headers?.origin;
  return Boolean(siteOrigin) && typeof origin === "string" && origin === siteOrigin;
}
// History as CSV: one row per entry, newest first; a cell that a spreadsheet
// would read as a formula is quoted with a leading apostrophe.
export function historyCsv(h) {
  const cell = (v) => { let s = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [["date", "type", "tool", "amount_usd"].join(",")];
  for (const r of [...(h.holds || []), ...(h.rows || [])]) lines.push([r.at, r.type, r.tool ?? "", Number(r.amountUsd || 0).toFixed(6)].map(cell).join(","));
  return `${lines.join("\n")}\n`;
}

/**
 * Mount the page's routes. Every route answers only while `salesOn()`; with
 * sales off each one calls next() and the site answers as if it were absent.
 * A purchase (buy, top-up) also needs `buyOn()`: while the service winds
 * down the page keeps serving the balances it holds and sells nothing.
 */
export function mountCreditsAccount(app, { express, account, credits, baseUrl, salesOn, buyOn = salesOn, clientIp, page, writeLimiter, packs, capUsd, callsLeftOf = () => null, start = null, startLimiter = null, connectorOn = () => false, toolOf = () => null, categories = () => [], log = console.log }) {
  const siteOrigin = (() => { try { return new URL(baseUrl).origin; } catch { return ""; } })();
  const secure = /^https:/i.test(baseUrl);
  const cookieAt = (path, v, maxAgeS) => `${ACCOUNT_COOKIE}=${v}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
  const cookie = (v, maxAgeS) => cookieAt(ACCOUNT_PATH, v, maxAgeS);
  // The session cookie as set at a sign-in: for the balance page, and for the
  // connector sign-in's path while that sign-in is on. A sign-out clears both
  // whatever the switch says now.
  const sessionCookies = (v, maxAgeS) => [cookie(v, maxAgeS), ...(maxAgeS === 0 || connectorOn() ? [cookieAt(ACCOUNT_COOKIE_CONNECTOR_PATH, v, maxAgeS)] : [])];
  const codeCookie = (v, maxAgeS) => `${CODE_COOKIE}=${v}; Path=${ACCOUNT_PATH}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
  // Lax: the thanks page is reached by Stripe's redirect, a cross-site navigation.
  const revealCookie = (v) => `${REVEAL_COOKIE}=${v}; Path=${REVEAL_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${REVEAL_COOKIE_MAX_AGE_S}${secure ? "; Secure" : ""}`;
  const noStore = (res) => res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow");
  const form = express.urlencoded({ extended: false, limit: "4kb" });
  const refuseCross = (req, res) => {
    if (sameOriginWrite(req, siteOrigin)) return false;
    res.status(403).json({ error: "This request must come from the balance page." });
    return true;
  };
  // A signed-in request: the address, or a 401 answer.
  const who = async (req, res) => {
    const email = await account.sessionEmail(readCookie(req, ACCOUNT_COOKIE)).catch(() => null);
    if (!email) { noStore(res); res.status(401).json({ error: "Sign in to manage your balance.", signIn: `${ACCOUNT_PATH}` }); return null; }
    return email;
  };
  const keyIdOf = (v) => (KEY_ID_RE.test(String(v || "")) ? String(v) : null);
  // A balance as calls left; a reading that fails leaves the line out.
  const safeCallsLeft = (usd, used) => { try { return callsLeftOf(usd, used || []); } catch { return null; } };
  const limited = (req, res) => {
    const rl = writeLimiter?.check(clientIp(req));
    if (!rl?.limited) return false;
    res.set("Retry-After", String(Math.max(1, Math.ceil(Number(rl.retryAfterSeconds) || 60))));
    res.status(429).json({ error: `${slowDownText(res)} Nothing moved.` });
    return true;
  };

  // "What do you want to get done?" (src/credits-start.js). The count reads no
  // session: which button, and nothing about who pressed it.
  app.post(`${ACCOUNT_PATH}/start/pressed`, (req, res, next) => {
    if (!salesOn() || !start) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const id = String(req.body?.choice || "");
    if (!startLimiter?.check(`press:${limiterKey(clientIp(req))}`)?.limited && start.choices().some((c) => c.id === id)) noteCreditsOps(pressedEvent(id));
    res.status(204).end();
  });
  // One run on a balance of the signed-in account: `run({ keyId, ip, signal })`.
  const runOnBalance = async (req, res, run) => {
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    const rl = startLimiter?.check(`run:${limiterKey(clientIp(req))}`);
    if (rl?.limited) { res.set("Retry-After", String(retryAfterSecondsOf(rl.retryAfterSeconds))); return res.status(429).json({ error: "Too many runs at once. Nothing was taken from your balance. Try again in a minute." }); }
    const id = keyIdOf(req.body?.key);
    const mine = id ? (await credits.balancesForEmail(email)).some((b) => b.keyId === id) : false;
    if (!mine) return res.status(404).json({ error: "No balance with that id is on this account. Nothing was taken from your balance." });
    const left = new AbortController();
    responseOnce(res, "close", () => { if (res.writableFinished) noteDelivered(left.signal); left.abort(); }); // an answer cut off half way did not arrive
    try {
      const r = await run({ keyId: id, shownUsd: req.body?.priceUsd, pressId: req.body?.press, ip: clientIp(req), signal: left.signal });
      if (!res.writableEnded && !res.destroyed) res.status(r.status).json(r.body);
    } catch (e) {
      log(`[credits-account] start run failed: ${String(e?.message || e).slice(0, 160)}`);
      if (!res.headersSent) res.status(500).json({ error: `It could not be run right now. If it was charged, ${CHARGED_OWED_WORDS}` });
    }
  };
  app.post(`${ACCOUNT_PATH}/start/run`, (req, res, next) => (!salesOn() || !start ? next() : runOnBalance(req, res, (o) => start.run({ choice: String(req.body?.choice || ""), value: req.body?.value, ...o }))));
  // "Run with my credits" (src/credits-run.js): any tool a page may run, with
  // the input its form shows, through the same checks and the same limiter.
  app.post(`${ACCOUNT_PATH}/run`, (req, res, next) => (!salesOn() || !start ? next() : runOnBalance(req, res, (o) => start.runTool({ slug: String(req.body?.slug || ""), input: req.body?.input, ...o }))));
  // What became of a press this browser remembers (src/credits-last-answer.js):
  // read again for its own account, never run or charged.
  app.post(`${ACCOUNT_PATH}/run/again`, async (req, res, next) => {
    if (!salesOn() || !start?.again || !lastAnswerOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    const rl = startLimiter?.check(`again:${limiterKey(clientIp(req))}`);
    if (rl?.limited) { res.set("Retry-After", String(retryAfterSecondsOf(rl.retryAfterSeconds))); return res.status(429).json({ error: slowDownText(res) }); }
    const left = new AbortController();
    responseOnce(res, "close", () => { if (res.writableFinished) noteDelivered(left.signal); left.abort(); });
    try {
      const keyIds = (await credits.balancesForEmail(email)).map((b) => b.keyId);
      // Several at once: only which of them are this account's (the page names no other).
      if (Array.isArray(req.body?.presses)) return res.json({ mine: await start.mine({ keyIds, presses: req.body.presses }) });
      const r = await start.again({ keyIds, pressId: req.body?.press, slug: String(req.body?.slug || ""), signal: left.signal });
      if (!res.writableEnded && !res.destroyed) res.status(r.status).json(r.body);
    } catch (e) {
      log(`[credits-account] last answer failed: ${String(e?.message || e).slice(0, 160)}`);
      if (!res.headersSent) res.status(503).json({ error: "Your last answer could not be read right now. Try again in a moment." });
    }
  });
  // The open balances a tool page may run on. 200 signed out too: a tool page
  // asks only once someone uses its form, and the answer says to sign in.
  app.get(`${ACCOUNT_PATH}/run/balances.json`, async (req, res, next) => {
    if (!salesOn() || !start) return next();
    noStore(res);
    const email = await account.sessionEmail(readCookie(req, ACCOUNT_COOKIE)).catch(() => null);
    if (!email) return res.json({ signedIn: false, balances: [] });
    try {
      const all = await credits.balancesForEmail(email);
      res.json({ signedIn: true, balances: all.filter((b) => !b.disabled && !b.refund && b.balanceUsd > 0).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map((b) => ({ keyId: b.keyId, name: balanceName(b, all), balanceUsd: b.balanceUsd })) });
    } catch (e) {
      log(`[credits-account] run balances failed: ${String(e?.message || e).slice(0, 160)}`);
      res.status(503).json({ error: "Your balance could not be read right now. Try again in a moment." });
    }
  });
  // How the tools a search found run from the page: public catalog facts, no session read.
  app.get(`${ACCOUNT_PATH}/run/tools.json`, (req, res, next) => {
    if (!salesOn() || !start) return next();
    noStore(res);
    const slugs = String(req.query.slugs || "").slice(0, 600).split(",").filter((s) => /^[a-z0-9][a-z0-9-]{0,99}$/.test(s));
    res.json({ tools: start.tools(slugs) });
  });

  app.get(`${ACCOUNT_PATH}/app.js`, (req, res, next) => {
    if (!salesOn()) return next();
    let buf;
    try { buf = readFileSync(new URL("../assets/credits/account.js", import.meta.url)); } catch { return next(); }
    res.set("Cache-Control", "public, max-age=300").type("application/javascript").send(buf);
  });
  app.get(ACCOUNT_PATH, (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res).type("html").send(page.account(toolOf(req.query.tool)));
  });
  app.post(`${ACCOUNT_PATH}/sign-in`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    // A browser that holds a live session is the owner of that session's mailbox.
    const sid = readCookie(req, ACCOUNT_COOKIE);
    const ownerEmail = sid ? await account.sessionEmail(sid).catch(() => null) : null;
    const r = account.requestSignIn(req.body?.email, clientIp(req), { pack: req.body?.pack, source: req.body?.source, tool: toolOf(req.body?.tool)?.slug, ownerEmail });
    if (r.status === 200 || r.status === 429) noteSignInEvent("balance-code", { outcome: r.status === 200 ? "ok" : "limited", ip: clientIp(req), subject: typeof req.body?.email === "string" ? `email:${req.body.email.trim().slice(0, 320)}` : null });
    if (r.status === 429) res.set("Retry-After", String(retryAfterSecondsOf(r.retryAfter)));
    if (r.status === 200 && r.pending) res.setHeader("Set-Cookie", codeCookie(r.pending, Math.floor(SIGN_IN_TTL_MS / 1000)));
    res.status(r.status).json(r.status === 200 ? { ok: true, message: r.message } : { error: r.message });
  });
  // The emailed code, typed on the page that asked for it.
  const CODE_SAID = {
    bad: [400, "That code did not match. Check the email and try again."],
    spent: [400, "That code no longer works. Ask for a new one.", true],
    expired: [400, "That code has expired or was already used. Ask for a new one.", true],
    locked: [429, "Too many tries. Wait a while, then ask for a new code.", true],
    unavailable: [503, "Signing in is not available right now. Try again in a moment."],
  };
  app.post(`${ACCOUNT_PATH}/sign-in/code`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const v = await account.verifyCode(readCookie(req, CODE_COOKIE), req.body?.code, clientIp(req)).catch(() => ({ status: "unavailable" }));
    if (v.status !== "unavailable") noteSignInEvent("balance-sign-in", { outcome: v.status === "ok" ? "ok" : v.status === "locked" ? "limited" : "fail", ip: clientIp(req), subject: v.email ? `email:${v.email}` : null, reason: v.status === "ok" ? "code" : v.status });
    if (v.status === "ok") {
      res.setHeader("Set-Cookie", [...sessionCookies(v.sid, Math.floor(SESSION_MAX_MS / 1000)), codeCookie("", 0)]);
      return res.json({ ok: true });
    }
    const [status, error, restart] = CODE_SAID[v.status] || CODE_SAID.unavailable;
    if (status === 429) res.set("Retry-After", String(retryAfterSecondsOf(v.retryAfter)));
    if (restart) res.setHeader("Set-Cookie", codeCookie("", 0));
    res.status(status).json({ error, ...(restart ? { restart: true } : {}) });
  });
  app.get(`${ACCOUNT_PATH}/verify`, (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res).set("Referrer-Policy", "no-referrer");
    const t = String(req.query.t || "");
    if (!account.readToken(t)) return res.status(400).type("html").send(page.notice("This sign-in link has expired", `<p>${LINK_LIFE_NOTE()} <a href="${ACCOUNT_PATH}">Ask for a new one</a>.</p>`));
    res.type("html").send(page.verify(t));
  });
  app.post(`${ACCOUNT_PATH}/verify`, form, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res).set("Referrer-Policy", "no-referrer");
    if (!sameOriginWrite(req, siteOrigin)) return res.status(403).type("html").send(page.notice("Open the link again", `<p>Sign in from the link in your email. <a href="${ACCOUNT_PATH}">Back to your balance</a>.</p>`));
    const s = await account.redeem(String(req.body?.t || "")).catch(() => null);
    noteSignInEvent("balance-sign-in", { outcome: s ? "ok" : "fail", ip: clientIp(req), subject: s?.email ? `email:${s.email}` : null, reason: "link" });
    if (!s) return res.status(400).type("html").send(page.notice("This sign-in link has expired", `<p>${LINK_LIFE_NOTE()} <a href="${ACCOUNT_PATH}">Ask for a new one</a>.</p>`));
    res.setHeader("Set-Cookie", sessionCookies(s.sid, Math.floor(SESSION_MAX_MS / 1000)));
    res.redirect(303, `${ACCOUNT_PATH}${toolQuery(toolOf(s.tool), "?")}`);
  });
  app.post(`${ACCOUNT_PATH}/sign-out`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    await account.signOut(readCookie(req, ACCOUNT_COOKIE)).catch(() => {});
    if (readCookie(req, ACCOUNT_COOKIE)) noteSignInEvent("balance-sign-out", { ip: clientIp(req) });
    res.setHeader("Set-Cookie", sessionCookies("", 0));
    res.json({ ok: true });
  });
  app.get(`${ACCOUNT_PATH}/session.json`, async (req, res, next) => {
    if (!salesOn()) return next();
    const email = await who(req, res);
    if (!email) return;
    // A pack chosen before signing in: the page opens its checkout at once.
    const chosen = await account.sessionPack(readCookie(req, ACCOUNT_COOKIE)).catch(() => null);
    const list = packs();
    const continuePack = chosen && list.some((p) => p.id === chosen) ? chosen : null;
    const balances = await credits.balancesForEmail(email);
    noStore(res).json({ email, ...(balances.some((b) => b.use === "personal") ? { use: "personal" } : {}), ...(personalUseOffered(saleLocationOf(req).buyerCountry) ? { useNote: `At checkout, pick business or builder use, or personal use${creditsPersonalAllOn() ? "" : " (US only)"}. ${personalUseNote()}` } : {}), balances: balances.map(({ usedMost, ...b }) => ({ ...b, ...((c) => (c ? { callsLeft: c } : {}))(b.disabled || b.refund ? null : safeCallsLeft(b.balanceUsd, usedMost)), feedback: { email: CREDITS_HELP_EMAIL, href: creditsFeedbackHref(b.keyId) } })), balancePage: `${baseUrl}${ACCOUNT_PATH}`, packs: list, payPhrase: creditsPayPhrase(), capUsd: capUsd(), lowNoticeUsd: lowBalanceUsd(), approvalWaitMinutes: Math.round(APPROVAL_PENDING_MS / 60_000), approvalUseMinutes: Math.round(APPROVAL_USE_MS / 60_000), inactiveNote: CREDITS_INACTIVE_SENTENCE, ...(continuePack ? { continuePack } : {}) });
  });
  app.get(`${ACCOUNT_PATH}/history.json`, async (req, res, next) => {
    if (!salesOn()) return next();
    const email = await who(req, res);
    if (!email) return;
    const h = keyIdOf(req.query.key) ? await credits.historyFor(keyIdOf(req.query.key), email) : null;
    if (!h) return noStore(res).status(404).json({ error: "No balance with that id is on this account." });
    // The tools' own names, for the page; the CSV and the API keep the slugs.
    const names = Object.fromEntries([...new Set([...h.byTool, ...h.rows, ...(h.holds || [])].map((r) => r.tool).filter(Boolean))].flatMap((slug) => { const t = toolOf(slug); return t ? [[slug, t.name]] : []; }));
    noStore(res).json({ ...h, names });
  });
  app.get(`${ACCOUNT_PATH}/history.csv`, async (req, res, next) => {
    if (!salesOn()) return next();
    const email = await who(req, res);
    if (!email) return;
    const id = keyIdOf(req.query.key);
    const h = id ? await credits.historyFor(id, email) : null;
    if (!h) return noStore(res).status(404).json({ error: "No balance with that id is on this account." });
    noStore(res).set("Content-Disposition", `attachment; filename="agent402-credits-${id}.csv"`).type("text/csv").send(historyCsv(h));
  });
  app.post(`${ACCOUNT_PATH}/top-up`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (!buyOn()) return res.status(503).json({ error: CREDITS_CLOSED });
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    // A pack chosen before signing in is asked for once, here as on /buy.
    await account.clearPack(readCookie(req, ACCOUNT_COOKIE)).catch(() => {});
    if (limited(req, res)) return;
    const tool = toolOf(req.body?.tool);
    try { res.json({ url: (await credits.createTopupCheckout(keyIdOf(req.body?.key), email, req.body?.pack, { ip: clientIp(req), country: saleLocationOf(req).buyerCountry, noCrypto: cryptoWithheldForRequest(req), ...(tool ? { returnTo: { success: `${baseUrl}${ACCOUNT_PATH}?topup={CHECKOUT_SESSION_ID}${toolQuery(tool)}`, cancel: `${baseUrl}${ACCOUNT_PATH}?canceled=1${toolQuery(tool)}` } } : {}) })).url }); }
    catch (e) {
      if (e?.buyerSafe) return retryAfterFromError(res, e).status(e.statusCode || 400).json({ error: String(e.message).slice(0, 300), ...(e.roomUsd != null ? { roomUsd: e.roomUsd, capUsd: e.capUsd } : {}) });
      log(`[credits-account] top-up checkout failed: ${String(e?.message || e).slice(0, 160)}`);
      res.status(500).json({ error: "Could not start checkout. Please try again in a moment." });
    }
  });
  // A new purchase, made signed in: the checkout is bound to this email, and
  // its key's reveal to this browser (REVEAL_COOKIE: one nonce per browser,
  // kept across purchases; the checkout carries only its digest).
  app.post(`${ACCOUNT_PATH}/buy`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (!buyOn()) return res.status(503).json({ error: CREDITS_CLOSED });
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    // The pack chosen before signing in is asked for once, whatever comes of it.
    await account.clearPack(readCookie(req, ACCOUNT_COOKIE)).catch(() => {});
    if (limited(req, res)) return;
    const had = readCookie(req, REVEAL_COOKIE);
    const nonce = REVEAL_NONCE_RE.test(had) ? had : randomBytes(32).toString("base64url");
    try {
      // The source in the request (the page's own address), else the one the
      // sign-in carried: the emailed link opens the page with no tag.
      const source = cleanSaleSource(req.body?.source) || await account.sessionSource(readCookie(req, ACCOUNT_COOKIE)).catch(() => null);
      const tool = toolOf(req.body?.tool);
      const co = await credits.createCheckout(req.body?.pack, { email, ip: clientIp(req), revealDigest: digest(nonce), source, country: saleLocationOf(req).buyerCountry, door: "account", ...(tool ? { returnTo: { success: `${baseUrl}/credits/thanks?session={CHECKOUT_SESSION_ID}${toolQuery(tool)}`, cancel: `${baseUrl}/credits?canceled=1${toolQuery(tool)}` } } : {}), noCrypto: cryptoWithheldForRequest(req) });
      res.setHeader("Set-Cookie", revealCookie(nonce));
      res.json({ url: co.url });
    }
    catch (e) {
      if (e?.buyerSafe) return retryAfterFromError(res, e).status(e.statusCode || 400).json({ error: String(e.message).slice(0, 300), ...(e.validPacks ? { validPacks: e.validPacks } : {}) });
      log(`[credits-account] checkout failed: ${String(e?.message || e).slice(0, 160)}`);
      res.status(500).json({ error: "Could not start checkout. Please try again in a moment." });
    }
  });
  // The holder's spending limits on one balance.
  app.post(`${ACCOUNT_PATH}/limits`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    if (limited(req, res)) return;
    const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
    const dailyUsd = num(req.body?.dailyUsd), perCallUsd = num(req.body?.perCallUsd);
    // "Ask me above": left out of the request, the amount stays as it is.
    const asked = req.body?.askAboveUsd !== undefined, askAboveUsd = num(req.body?.askAboveUsd);
    if ([dailyUsd, perCallUsd, askAboveUsd].some((v) => v !== null && !(Number.isFinite(v) && v >= 0))) return res.status(400).json({ error: "A limit is a number of dollars, zero or more; leave it empty for no limit." });
    // The "May not buy" rule: a list of the catalog's own category keys
    // (`categories`, src/credits-categories.js). Left out, the rule stays as it is.
    const blocked = req.body?.blockedCategories;
    if (blocked !== undefined && blocked !== null) {
      const known = new Set(categories().map((c) => c.id));
      if (!Array.isArray(blocked) || blocked.length > 200 || blocked.some((c) => typeof c !== "string" || !known.has(c))) return res.status(400).json({ error: "A topic in the May not buy list is not one this page offers. Nothing was saved; reload the page and choose again." });
    }
    const id = keyIdOf(req.body?.key);
    const r = id ? await credits.setLimits(id, email, { dailyUsd, perCallUsd, ...(Array.isArray(blocked) ? { blockedCategories: blocked } : {}), ...(asked ? { askAboveUsd } : {}) }) : { status: "unknown" };
    if (r.status !== "set") return res.status(404).json({ error: "No balance with that id is on this account." });
    res.json(r);
  });
  // "Ask me above": the holder approves or declines one call that waits. A
  // signed-in POST from the balance page only: no GET decides anything.
  app.post(`${ACCOUNT_PATH}/approvals`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    if (limited(req, res)) return;
    const decision = req.body?.decision;
    if (decision !== "approve" && decision !== "decline") return res.status(400).json({ error: "Choose Approve or Decline on the balance page. Nothing changed." });
    const id = keyIdOf(req.body?.key);
    const r = id ? await credits.decideApproval(id, email, String(req.body?.id || ""), decision === "approve") : { status: "unknown" };
    if (r.status === "unknown") return res.status(404).json({ error: "No balance with that id is on this account." });
    if (r.status === "gone") return res.status(409).json({ status: "gone", error: "This request is no longer waiting: it ended, or it was answered already. Nothing changed." });
    res.json({ ...r, message: r.status === "approved" ? `Approved. Send the same call again within ${Math.round(APPROVAL_USE_MS / 60_000)} minutes to run it.` : "Declined. This call was not run and the key was not charged for it. If it is sent again later, you may be asked again." });
  });
  // Revoke a balance's key: it stops working at once; nothing is spent.
  app.post(`${ACCOUNT_PATH}/revoke`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    if (limited(req, res)) return;
    const id = keyIdOf(req.body?.key);
    const r = id ? await credits.revokeFor(id, email) : { status: "unknown" };
    if (r.status === "in_flight") return res.status(409).set("Retry-After", "60").json({ error: "A top-up of this key is being confirmed. Nothing changed; revoke it again in a minute.", reason: "in_flight" });
    if (r.status === "combined") return res.status(409).json({ status: "combined", combinedInto: r.combinedInto, error: `This key already stopped: its balance was combined into the balance with key id ${r.combinedInto}. Nothing changed. To stop that one, revoke its key.` });
    if (r.status !== "revoked") return res.status(404).json({ error: "No balance with that id is on this account." });
    res.json({ ...r, message: "The key is revoked and no longer works. The unspent balance stays refundable to the payment method that paid, from this page." });
  });
  const REFUND_SAID = {
    // A balance that also holds credit bought from a wallet (finalUsd): that share is final and stays (src/credits.js requestRefundOf).
    refunded: (r) => (r.finalUsd > 0 ? `$${Number(r.refundedUsd || 0).toFixed(2)} was refunded to the payment method that paid. ${walletFinalStays(r.finalUsd)}` : `The unspent balance was refunded to the payment method that paid ($${Number(r.refundedUsd || 0).toFixed(2)}); the balance is closed.`),
    wallet_final: (r) => `${walletFinalStays(r.finalUsd)} Nothing was refunded.`,
    nothing_to_refund: () => "This balance holds nothing unspent; nothing was refunded.",
    promotional: () => `${STARTER_NO_CASH_SENTENCE} Nothing was refunded, and the balance keeps working.`,
    pending: (r) => (r.awaitingApproval === true ? refundAwaitingApprovalSentence(r) : `The refund of $${Number(r.refundUsd || 0).toFixed(2)} is recorded${r.finalUsd > 0 ? "" : " and the balance is closed"}, but the refund has not gone through yet. Ask again to retry; if it still cannot be sent, we refund it by hand.${r.finalUsd > 0 ? ` ${walletFinalStays(r.finalUsd)}` : ""}`),
    in_flight: () => "A call or a top-up on this balance is still being completed; ask again when it ends. Nothing moved.",
    combined: (r) => `This balance was combined into the balance with key id ${r.combinedInto}; ask for the refund there. Nothing moved.`,
    disputed: () => "The payment for this balance is under a dispute, so the dispute settles what goes back to the card.",
    blocked: () => REFUND_HELD_SENTENCE,
    unknown: () => "No balance with that id is on this account.",
  };
  const REFUND_HTTP = { refunded: 200, nothing_to_refund: 200, promotional: 200, wallet_final: 200, pending: 202, in_flight: 409, combined: 409, disputed: 409, blocked: 403, unknown: 404 };
  app.post(`${ACCOUNT_PATH}/refund`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    if (limited(req, res)) return;
    const id = keyIdOf(req.body?.key);
    let r;
    try { r = id ? await credits.requestRefundFor(id, email) : { status: "unknown" }; }
    catch (e) { log(`[credits-account] refund request failed: ${String(e?.message || e).slice(0, 160)}`); return res.status(503).json({ status: "error", error: "Could not take the refund request right now; nothing moved. Retry shortly." }); }
    res.status(REFUND_HTTP[r.status] || 500).json({ ...r, message: (REFUND_SAID[r.status] || (() => ""))(r) });
  });
  app.post(`${ACCOUNT_PATH}/new-key`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    if (limited(req, res)) return;
    // A new key is a credential: it is issued only on a fresh sign-in (a code
    // or link used in the last NEW_KEY_FRESH_SIGN_IN_MS), not on a long-lived session.
    const fresh = await account.signedInWithin(readCookie(req, ACCOUNT_COOKIE), NEW_KEY_FRESH_SIGN_IN_MS).catch(() => false);
    if (!fresh) return res.status(403).json({ status: "sign_in_again", error: `Issuing a new key needs a fresh sign-in: sign in again with a new code, then issue the key within ${NEW_KEY_FRESH_SIGN_IN_MS / 60_000} minutes. The current key still works.`, signIn: `${ACCOUNT_PATH}` });
    const id = keyIdOf(req.body?.key);
    let r;
    try { r = id ? await credits.issueNewKey(id, email) : { status: "unknown" }; }
    catch (e) { log(`[credits-account] new key failed: ${String(e?.message || e).slice(0, 160)}`); return res.status(503).json({ status: "error", error: "Could not issue a new key right now; the current key still works. Retry shortly." }); }
    if (r.status === "issued") return res.json(r);
    if (r.status === "combined") return res.status(409).json({ status: r.status, error: `This balance was combined into the balance with key id ${r.into}. Issue the new key there.` });
    res.status(r.status === "in_flight" ? 409 : 404).json({ status: r.status, error: r.status === "in_flight" ? "A call on this balance is still running; try again when it ends. The current key still works." : "No balance with that id is on this account." });
  });
  // COMBINE TWO BALANCES (src/credits.js combineBalances): `keep` is the key
  // id that stays, `move` the one whose money moves into it. Without
  // `confirm: true` it answers what would change and moves nothing. It stops
  // a key, so it needs the fresh sign-in a new key does.
  const COMBINE_KEPT = "Nothing changed and both keys still work.";
  const COMBINE_SAID = {
    same: () => "Pick two different balances.",
    unknown: () => "No balance with that id is on this account.",
    closed: () => "One of these balances is closed or on hold, so they cannot be combined. Nothing changed.",
    starter: () => `A starter balance is a free trial, not credits you bought, so it cannot be combined. ${COMBINE_KEPT}`,
    in_flight: () => `A call or a top-up on one of these balances is still being completed. ${COMBINE_KEPT} Try again in a minute.`,
    refund: () => `A refund is recorded on one of these balances, so they cannot be combined this way. ${COMBINE_KEPT} If the refund is finished, try keeping the other balance.`,
    disputed: () => `A payment on one of these balances is under review or in a dispute. ${COMBINE_KEPT} Try again once it is settled.`,
    campaign: () => `One of these balances is paying for a sponsored listing that is still running. ${COMBINE_KEPT} Try again when it ends.`,
    listed: () => `One of these balances has not been used for years and is listed for a state unclaimed-property report. ${COMBINE_KEPT} Write to us and we will sort it out.`,
    use: () => `One of these balances was bought for personal use and the other for business use, so they stay separate. ${COMBINE_KEPT}`,
    tax: (r) => (r.why === "tax_pending" ? `The tax number on these balances is not confirmed by the tax authority yet, so they stay separate for now. ${COMBINE_KEPT} Try again once it is confirmed.`
      : r.why === "tax_id" ? `These balances have different tax numbers on record, so they stay separate for tax. ${COMBINE_KEPT}`
        : `These balances were billed in different places, so they stay separate for tax. ${COMBINE_KEPT}`),
    over_cap: (r) => `Together these balances hold $${r.sumUsd.toFixed(2)}, and one balance can hold at most $${r.capUsd.toFixed(2)}. ${COMBINE_KEPT}`,
    ready: (r) => `$${heldCents(r.movedUsd)} will move, and the balance you keep will hold $${heldCents(r.balanceUsd)}.`,
    combined: (r) => `$${heldCents(r.movedUsd)} moved. The balance you kept holds $${heldCents(r.balanceUsd)}, and the other key no longer works.`,
  };
  const COMBINE_HTTP = { ready: 200, combined: 200, same: 400, unknown: 404 };
  app.post(`${ACCOUNT_PATH}/combine`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    if (limited(req, res)) return;
    const fresh = await account.signedInWithin(readCookie(req, ACCOUNT_COOKIE), NEW_KEY_FRESH_SIGN_IN_MS).catch(() => false);
    if (!fresh) return res.status(403).json({ status: "sign_in_again", error: `Combining balances needs a fresh sign-in: sign in again with a new code, then combine them within ${NEW_KEY_FRESH_SIGN_IN_MS / 60_000} minutes. ${COMBINE_KEPT}`, signIn: `${ACCOUNT_PATH}` });
    const keep = keyIdOf(req.body?.keep), move = keyIdOf(req.body?.move);
    let r;
    try { r = keep && move ? await credits.combineBalances(keep, move, email, { plan: req.body?.confirm !== true }) : { status: "unknown" }; }
    catch (e) { log(`[credits-account] combine failed: ${String(e?.message || e).slice(0, 160)}`); return res.status(503).set("Retry-After", "10").json({ status: "error", error: "We could not confirm that the balances were combined. Your money is safe. Reload this page to see your balances, and send this again if both are still open: it is only ever done once." }); }
    const said = (COMBINE_SAID[r.status] || COMBINE_SAID.closed)(r);
    const http = COMBINE_HTTP[r.status] || 409;
    if (r.status === "in_flight") res.set("Retry-After", "60");
    res.status(http).json({ ...r, ...(http === 200 ? { message: said } : { error: said }) });
  });
  app.post(`${ACCOUNT_PATH}/low-notice`, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    if (refuseCross(req, res)) return;
    const email = await who(req, res);
    if (!email) return;
    const id = keyIdOf(req.body?.key);
    const held = id ? (await credits.balancesForEmail(email)).some((b) => b.keyId === id) : false;
    if (!held) return res.status(404).json({ error: "No balance with that id is on this account." });
    await credits.setLowNotice(id, req.body?.on === true);
    res.json({ ok: true, lowNotice: req.body?.on === true });
  });
  // The low-balance email's own link: GET shows a button, POST (the button,
  // or a mail client's one-click unsubscribe) turns the notice off.
  app.get("/credits/low-balance/off", (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    const id = String(req.query.key || ""), k = String(req.query.k || "");
    if (!account.noticeOffValid(id, k)) return res.status(400).type("html").send(page.notice("That link did not work", `<p>The link is invalid. Turn the notice off from <a href="${ACCOUNT_PATH}">your balance page</a>.</p>`));
    res.type("html").send(page.noticeOff(id, k));
  });
  app.post("/credits/low-balance/off", form, async (req, res, next) => {
    if (!salesOn()) return next();
    noStore(res);
    const id = String(req.query.key || req.body?.key || ""), k = String(req.query.k || req.body?.k || "");
    const ok = account.noticeOffValid(id, k) && await credits.setLowNotice(id, false).catch(() => false);
    if (/application\/json/.test(String(req.get("accept") || "")) || !req.is("application/x-www-form-urlencoded") || !req.body?.confirm) return res.status(ok ? 200 : 400).json({ ok: !!ok });
    res.status(ok ? 200 : 400).type("html").send(ok ? page.notice("Low-balance emails are off", `<p>We will not email you when this balance runs low. Receipts and sign-in links still arrive. <a href="${ACCOUNT_PATH}">Your balance page</a></p>`) : page.notice("That link did not work", `<p>Turn the notice off from <a href="${ACCOUNT_PATH}">your balance page</a>.</p>`));
  });
}
