// STARTER BALANCE: a person's first sign-in by email at the credits connector
// (src/mcp-oauth.js, the connector at /mcp/credits and /mcp, never the
// directory connector) can come with a one-time $0.25 balance of promotional
// credit, so an app connected there can make its first calls before a card is
// asked for. On by default (the runtime switch CREDITS_STARTER_BALANCE,
// src/feature-flags.js: the flag provider, then the variable, then the
// default), and only while credits are on sale and the connector sign-in is
// on (starterOffered).
//
// WHAT IT IS. Promotional credit: no money was paid for it, so it is never a
// sale and never money we owe back. A starter balance is a credits key of its
// own (src/credits.js issueStarter), marked `starter` and bound to the email:
//   - it pays for calls like any balance (hold before, debit on a final 200);
//   - a debit from it books no sale (no onDebit, so no sales-ledger row, no
//     /revenue, scorecard or /api/stats paid figure); the stats store counts
//     the call as viaStarterCredit (never viaCredits or the paid daily
//     series), and the operator's credits counts as starterCalls;
//   - it is never refunded, cashed out or remitted (its paid share is zero:
//     src/credits-paid-share.js), the wind-down skips it, and no Stripe
//     payment backs it, so no refund or dispute can reach it;
//   - it cannot be topped up and cannot fund a sponsored campaign: credits
//     bought are a new balance of their own.
//
// WHO GETS ONE. A grant is decided in ONE compare-and-swap write of one state
// document (src/json-document.js; a row of the state database, shared by every
// replica), which checks and records every bound at once:
//   - one per mailbox, ever: the email folded to the mailbox a provider
//     delivers it to (starterMailboxKey), kept only as a keyed digest;
//   - one per client address (an IPv6 /64, an IPv4 address) per
//     ADDRESS_DAYS, and one per wider network (an IPv6 /48, an IPv4 /24) per
//     UTC day, each kept as a keyed digest and dropped when its window ends;
//   - at most STARTER_DOMAIN_DAY_GRANTS per UTC day to mailboxes of one
//     registrable domain (a domain of the common free mail providers,
//     FREE_MAIL_DOMAINS, is counted per mailbox only, as above), and at most
//     STARTER_BLOCK_DAY_GRANTS per UTC day to one provider-sized block (an
//     IPv6 /32, an IPv4 /16), each a keyed digest with that day's count,
//     dropped when the day ends;
//   - at most STARTER_OWN_DOMAIN_DAY_GRANTS of the day's grants to mailboxes
//     outside the free mail providers' own domains, all such domains
//     together, and the day's last STARTER_RESERVED_GRANTS only to a mailbox
//     at a free mail provider from a block with no grant that day; so a party
//     with domains of its own takes at most STARTER_OWN_DOMAIN_DAY_GRANTS of
//     a day's grants, whatever their number. Mailboxes at free mail providers
//     are not held to that share: one party holding a free mail address for
//     each grant, each on a provider-sized block of its own, can take a whole
//     day, and the day's total is what bounds it;
//   - at most STARTER_DAY_MAX_CENTS given across the service per UTC day.
// The caller adds the rest (src/mcp-oauth.js): an email that already holds a
// credits key of any kind gets none, nor does a sign-in from a country under
// comprehensive US sanctions. A write the store refuses grants nothing. A
// grant whose key could not be written is given back (release); a give-back
// that fails leaves the bounds counted, never a second grant.
import { createHmac } from "node:crypto";
import { flagEnabled } from "./feature-flags.js";
import { creditsSalesEnabled, mcpOAuthSwitch, creditsPayPhrase, STARTER_NO_CASH_SENTENCE } from "./credits-sales.js";
import { SKIP_UPDATE } from "./json-document.js";
import { limiterKey, wideNetworkKey, providerBlockKey } from "./rate-limit.js";
import { normalizeHost, registrableDomain } from "./operator-key.js";
import { mailboxKey, stripInvisible } from "./mailbox-key.js";

/** The runtime switch's name (src/feature-flags.js RUNTIME_FLAGS). */
export const STARTER_FLAG = "CREDITS_STARTER_BALANCE";
/** What one grant gives, in cents. */
export const STARTER_CENTS = 25;
/** The most given across the service in one UTC day, in cents. */
export const STARTER_DAY_MAX_CENTS = 200;
/** The most grants in one UTC day to mailboxes of one registrable domain (free mail domains excepted). */
export const STARTER_DOMAIN_DAY_GRANTS = 2;
/** The most grants in one UTC day to one provider-sized block (an IPv6 /32, an IPv4 /16). */
export const STARTER_BLOCK_DAY_GRANTS = 2;
/** The most grants in one UTC day to mailboxes outside the free mail domains, every such domain together. */
export const STARTER_OWN_DOMAIN_DAY_GRANTS = 4;
/** The day's last grants, kept for free mail mailboxes from a block with none that day. */
export const STARTER_RESERVED_GRANTS = 2;
/** How long a client address that received a grant waits for another. */
export const ADDRESS_DAYS = 30;
const DAY_MS = 86_400_000;

/** The switch as read now (provider, variable, default on). */
export const starterSwitchOn = () => flagEnabled(STARTER_FLAG);
/** Whether a sign-in can be given a starter balance now: the switch, credits on sale and the connector sign-in. */
export const starterOffered = () => starterSwitchOn() && creditsSalesEnabled() && mcpOAuthSwitch();

const usd = (cents) => `$${(cents / 100).toFixed(2)}`;
/** "$0.25". */
export const STARTER_USD = usd(STARTER_CENTS);

// ---- copy (every sentence a surface prints about it) -------------------------
export { STARTER_NO_CASH_SENTENCE };
/** The consent page's line after a grant, with the suggested first call. */
export const STARTER_READY_TEXT = `A ${STARTER_USD} starter balance is on this email. Allow the app, then try a first call: ask it for the current weather anywhere (the weather.current tool).`;
/** The answer when a starter balance cannot pay for a call: a card is asked for. */
export function starterOutText(priceUsd, baseUrl) {
  return `Your starter balance is too low for this call ($${priceUsd}). To keep going, buy credits by ${creditsPayPhrase()} on your balance page (${baseUrl}/credits/account), then connect this app again and pick the new balance. ${STARTER_NO_CASH_SENTENCE}`;
}
/** The /terms sentences: the offer while it is made, the rule for any starter balance always. */
export function starterTermsText() {
  const offer = starterOffered() ? `Your first sign-in by email at the connector may come with a one-time ${STARTER_USD} starter balance, spent on Agent402's own services like credits. It is one per person: given once per inbox (spellings that reach one inbox count as one), within limits per client address, network and email domain, and only while that day's allowance lasts; it is not given to an email that already holds a balance. We may decline a starter balance, and close one obtained around these limits. It cannot be topped up; credits you buy are a balance of their own. ` : "";
  return `${offer}${STARTER_NO_CASH_SENTENCE} It is not part of any refund, dispute outcome or payment when the service stops.`;
}
/** The /privacy item while the offer is made. */
export function starterPrivacyText() {
  if (!starterOffered()) return "";
  return `To give a starter balance only once, we keep a keyed digest of the mailbox your email reaches (spellings that reach one inbox count as one), kept as long as the service runs; one of the client address the sign-in came from, kept for ${ADDRESS_DAYS} days; and ones of its network, of its provider's wider network and of its email domain (the last two with that day's count of starter balances), kept until the end of that day (UTC). An address at a common free mail provider's own domain gets no domain digest; one on a subdomain of such a provider is counted under the subdomain just below the provider's domain, which gets one. We never keep the address, the domain or the email in plain text. A starter balance's record is kept like any balance's (described above).`;
}

// ---- the mailbox an email reaches --------------------------------------------
// Stricter than src/mailbox-key.js (which counts mail sent): a spelling that
// a provider delivers to one inbox is one mailbox here, so a "+tag", a Gmail
// dot, a Yahoo "-keyword" or a Proton separator never makes a second grant.
// Folding two people into one only withholds a gift, never a purchase.
const PROTON = new Set(["proton.me", "protonmail.com", "protonmail.ch", "pm.me"]);
// One list for the alias fold and the free mail domains below.
//
// WHY EACH FOLD IS ONE PERSON (a rule is added only with such evidence):
//   - Proton: its domains are one account's, and it ignores ". _ -" in a name;
//   - Yahoo: "name-keyword" is the form of the disposable addresses a Yahoo
//     mailbox makes for itself (help.yahoo.com SLN28815). The same name at two
//     Yahoo domains is two mailboxes and is never folded;
//   - Apple: icloud.com, me.com and mac.com are one account's;
//   - Fastmail: anything@name.domain is delivered to name@domain, at each of
//     its domains (fastmail.com/help, "subdomain addressing"; each domain below
//     answers mail for a made-up subdomain with Fastmail's own servers, read
//     2026-12-17). The same name at two of its domains may be two people;
//   - an internationalized domain and its punycode spelling are one domain.
// Microsoft is not folded: an account's aliases are other names of the
// holder's choosing, and the same name at outlook.com, hotmail.com and live.com
// can be three people, so no spelling tells one inbox. Those grants are held
// by the address, network, block and day bounds.
//
// Yahoo's own mail domains: those whose mail Yahoo's servers (or Yahoo Japan's)
// receive, read 2026-12-17. A list, never a pattern: yahoo.<any suffix> can be
// someone else's domain, which would then escape the per-domain bound.
const YAHOO = { names: ["yahoo.com", "ymail.com", "rocketmail.com", "myyahoo.com"], regional: new Set(`
  ca fr de it es at be bg cl cz dk ee fi gr hu ie in lt lv nl no pl pt ro se si sk
  co.id co.il co.in co.jp co.kr co.nz co.th co.uk co.za
  com.ar com.au com.br com.co com.hk com.hr com.mx com.my com.pe com.ph com.sg com.tr com.tw com.ua com.ve com.vn
`.trim().split(/\s+/).map((x) => `yahoo.${x}`)), has: (d) => YAHOO.names.includes(d) || YAHOO.regional.has(d) };
const APPLE = new Set(["icloud.com", "me.com", "mac.com"]);
// The domains Fastmail offers addresses at (fastmail.com/help, "What domains can I use with Fastmail?").
const FASTMAIL = new Set(`
  123mail.org 150mail.com 150ml.com 16mail.com 2-mail.com 4email.net 50mail.com airpost.net aliencamel.com allmail.net bestmail.us cluemail.com
  elitemail.org emailcorner.net emailengine.net emailengine.org emailgroups.net emailplus.org emailuser.net eml.cc f-m.fm fast-email.com fast-mail.org
  fastem.com fastemail.us fastemailer.com fastest.cc fastimap.com fastmail.ca fastmail.cn fastmail.co.uk fastmail.com fastmail.com.au fastmail.de
  fastmail.es fastmail.fm fastmail.fr fastmail.im fastmail.in fastmail.jp fastmail.mx fastmail.net fastmail.nl fastmail.org fastmail.se fastmail.to
  fastmail.tw fastmail.uk fastmail.us fastmailbox.net fastmessaging.com fea.st fmail.co.uk fmailbox.com fmgirl.com fmguy.com foobox.com foobox.net
  ftml.net h-mail.us hailmail.net imap-mail.com imap.cc imapmail.org immerbox.com immermail.com inoutbox.com internet-e-mail.com internet-mail.org
  internetemails.net internetmailing.net jetemail.net justemail.net letterboxes.org lifetimeaddress.com mail-central.com mail-page.com mailas.com
  mailbolt.com mailc.net mailcan.com mailforce.net mailhaven.com mailingaddress.org mailite.com mailmight.com mailnew.com mailsent.net mailservice.ms
  mailup.net mailworks.org mailzone.com ml1.net mm.st myfastmail.com mymacmail.com nospammail.net onepost.net ownmail.net penguinmail.com
  permanentmail.com petml.com pobox.com postinbox.com postpro.net proinbox.com promessage.com realemail.net reallyfast.biz reallyfast.info
  rushpost.com sent.as sent.at sent.com siemprebox.com siempremail.com speedpost.net speedymail.org ssl-mail.com swift-mail.com the-fastest.net
  the-quickest.com theinternetemail.com veribox.net veryfast.biz veryspeedy.net warpmail.net xsmail.com yepmail.net your-mail.com
`.trim().split(/\s+/));
/** The mailbox a starter grant is counted under ("" for no address). */
export function starterMailboxKey(email) {
  let raw;
  try { raw = String(email ?? ""); } catch { return null; }
  const base = mailboxKey(stripInvisible(raw.normalize("NFKC")));
  const at = base.lastIndexOf("@");
  if (at <= 0 || at === base.length - 1) return null;
  let local = base.slice(0, at), domain = normalizeHost(base.slice(at + 1).replace(/(?<!\.)\.+$/, ""));
  if (PROTON.has(domain)) { domain = "proton.me"; local = local.replace(/[._-]/g, ""); }
  else if (YAHOO.has(domain)) { const dash = local.indexOf("-"); if (dash > 0) local = local.slice(0, dash); }
  else if (APPLE.has(domain)) domain = "icloud.com";
  else {
    const host = registrableDomain(domain);
    if (FASTMAIL.has(host) && host !== domain) { local = domain.slice(0, -host.length - 1).split(".").at(-1); domain = host; }
  }
  if (!local || !domain) return null;
  return `${local}@${domain}`;
}

// The common free mail providers' domains (registrable domains): a mailbox
// there is one person's, so the domain is never a bound; each mailbox is
// counted on its own as above. Any other domain is counted as one sender's.
// An address on a host below a free mail domain (a provider's subdomain
// addressing, anything@<user>.fastmail.com, delivers every such address to
// one inbox) is counted under the free mail domain with the one label below
// it (<user>.fastmail.com, however many labels sit above that), as one sender's.
export const FREE_MAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "hotmail.co.uk", "outlook.fr", "hotmail.fr", "live.co.uk",
  ...YAHOO.names, ...APPLE, ...PROTON, "aol.com", "gmx.com", "gmx.de", "gmx.net", "web.de", "mail.com", "zoho.com",
  "yandex.com", "yandex.ru", "mail.ru", "fastmail.com", "tutanota.com", "tuta.io", "qq.com", "163.com", "126.com", "naver.com", "hey.com",
]);
/** The domain a starter grant's mailbox is counted under for the day's domain bound, or null for a mailbox at a free mail domain itself. */
export function starterDomainKey(mailbox) {
  const at = String(mailbox ?? "").lastIndexOf("@");
  if (at < 0) return null;
  const host = normalizeHost(mailbox.slice(at + 1));
  const domain = registrableDomain(host);
  if (!FREE_MAIL_DOMAINS.has(domain) && !YAHOO.has(domain)) return domain;
  if (host === domain) return null;
  const above = host.slice(0, host.length - domain.length - 1);
  return `${above.slice(above.lastIndexOf(".") + 1)}.${domain}`;
}

const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const shape = (raw) => {
  const b = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  for (const k of ["mailboxes", "addresses", "networks", "days", "domains", "blocks"]) if (!b[k] || typeof b[k] !== "object" || Array.isArray(b[k])) b[k] = {};
  return b;
};
const own = (o, k) => Object.hasOwn(o, k);

/** How often the windows /privacy states are swept when no claim writes. */
export const STARTER_SWEEP_EVERY_MS = 60 * 60 * 1000;
/**
 * The grants' store. `store` is a json-document (update with compare-and-swap);
 * `secret` keys the digests, so the store never holds an email or an address.
 * The windows /privacy states (an address digest for ADDRESS_DAYS, a network
 * digest and a day's count until that UTC day ends) are held by every claim,
 * a refused one included, and by a sweep every `sweepEveryMs` (0: none), so
 * a digest never outlives its window by more than one sweep period.
 */
export function createStarterGrants({ store, secret, now = () => Date.now(), sweepEveryMs = STARTER_SWEEP_EVERY_MS, log = console.warn }) {
  if (!store || typeof store.update !== "function") throw new Error("starter grants need a document store");
  if (!secret) throw new Error("starter grants need a secret");
  const key = createHmac("sha256", String(secret)).update("credits-starter").digest();
  const tag = (kind, v) => createHmac("sha256", key).update(`${kind}|${v}`).digest("base64url").slice(0, 27);
  // Windows that ended are dropped on every claim (a refused one included)
  // and by the sweep; a mailbox is kept for good. Answers how many went.
  const prune = (b, t) => {
    let removed = 0;
    for (const [k, at] of Object.entries(b.addresses)) if (!(t - Number(at) < ADDRESS_DAYS * DAY_MS)) { delete b.addresses[k]; removed++; }
    const today = utcDay(t);
    for (const [k, at] of Object.entries(b.networks)) if (utcDay(Number(at) || 0) !== today) { delete b.networks[k]; removed++; }
    for (const d of Object.keys(b.days)) if (d !== today) { delete b.days[d]; removed++; }
    for (const o of [b.domains, b.blocks]) for (const [k, c] of Object.entries(o)) if (c?.d !== today) { delete o[k]; removed++; }
    return removed;
  };
  /**
   * Decide one grant: { ok: true, cents, claim } or { ok: false, reason }.
   * reason: "email" (no mailbox), "mailbox", "address", "network", "domain",
   * "block", "daily" or "unavailable" (the store did not answer).
   */
  async function claim({ email, ip }) {
    const mailbox = starterMailboxKey(email);
    if (!mailbox) return { ok: false, reason: "email" };
    const client = String(ip || "").trim();
    if (!client) return { ok: false, reason: "address" };
    const m = tag("mailbox", mailbox), a = tag("address", limiterKey(client)), w = tag("network", wideNetworkKey(client));
    const domain = starterDomainKey(mailbox);
    const dk = domain ? tag("domain", domain) : null, bk = tag("block", providerBlockKey(client));
    let verdict = "unavailable", day = null;
    const r = await store.update((raw) => {
      const t = now();
      day = utcDay(t);
      const b = shape(raw);
      // A refusal still writes what the prune removed, so an ended window
      // never waits for the next grant to leave the store.
      const refuse = (why) => { verdict = why; return pruned ? b : SKIP_UPDATE; };
      const pruned = prune(b, t) > 0;
      if (own(b.mailboxes, m)) return refuse("mailbox");
      if (own(b.addresses, a)) return refuse("address");
      if (own(b.networks, w)) return refuse("network");
      const count = (o, k) => (k && own(o, k) ? Math.max(0, Number(o[k].n) || 0) : 0);
      if (dk && count(b.domains, dk) >= STARTER_DOMAIN_DAY_GRANTS) return refuse("domain");
      if (count(b.blocks, bk) >= STARTER_BLOCK_DAY_GRANTS) return refuse("block");
      const given = Math.max(0, Number(b.days[day]) || 0);
      if (given + STARTER_CENTS > STARTER_DAY_MAX_CENTS) return refuse("daily");
      if (dk && Object.keys(b.domains).reduce((n, k) => n + count(b.domains, k), 0) >= STARTER_OWN_DOMAIN_DAY_GRANTS) return refuse("daily");
      if (given + STARTER_CENTS > STARTER_DAY_MAX_CENTS - STARTER_RESERVED_GRANTS * STARTER_CENTS && (dk || count(b.blocks, bk) > 0)) return refuse("daily");
      b.mailboxes[m] = day; b.addresses[a] = t; b.networks[w] = t; b.days[day] = given + STARTER_CENTS;
      if (dk) b.domains[dk] = { d: day, n: count(b.domains, dk) + 1 };
      b.blocks[bk] = { d: day, n: count(b.blocks, bk) + 1 };
      verdict = "ok";
      return b;
    }, { fallback: {} }).catch(() => null);
    if (!r?.ok) return { ok: false, reason: "unavailable" };
    return verdict === "ok" ? { ok: true, cents: STARTER_CENTS, claim: { m, a, w, dk, bk, day } } : { ok: false, reason: verdict };
  }
  /** Give back a claim whose key was never written (every bound it took). */
  async function release(c) {
    if (!c || typeof c !== "object") return false;
    const r = await store.update((raw) => {
      const b = shape(raw);
      if (b.mailboxes[c.m] !== c.day) return SKIP_UPDATE;
      delete b.mailboxes[c.m]; delete b.addresses[c.a]; delete b.networks[c.w];
      if (own(b.days, c.day)) b.days[c.day] = Math.max(0, (Number(b.days[c.day]) || 0) - STARTER_CENTS);
      for (const [o, k] of [[b.domains, c.dk], [b.blocks, c.bk]]) {
        if (!k || !own(o, k) || o[k]?.d !== c.day) continue;
        const n = Math.max(0, (Number(o[k].n) || 0) - 1);
        if (n > 0) o[k] = { d: c.day, n }; else delete o[k];
      }
      return b;
    }, { fallback: {} }).catch(() => null);
    return Boolean(r?.ok);
  }
  /** Whether the day has a grant left to give (a read; the claim decides). */
  async function open() {
    const t = await today();
    return t.givenUsd * 100 + STARTER_CENTS <= STARTER_DAY_MAX_CENTS;
  }
  /** Today's figures for the operator: grants given and cents given (counts only). */
  async function today() {
    const r = await store.read().catch(() => null);
    const b = shape(r?.ok ? r.body : null);
    const d = utcDay(now());
    const cents = Number(b.days[d]) || 0;
    return { day: d, grants: Math.round(cents / STARTER_CENTS), givenUsd: cents / 100, dayMaxUsd: STARTER_DAY_MAX_CENTS / 100, mailboxesEver: Object.keys(b.mailboxes).length };
  }
  /** Drop every ended window now (writes only when one ended); answers how many went. */
  async function sweep() {
    let removed = 0;
    await store.update((raw) => {
      if (!raw || typeof raw !== "object") return SKIP_UPDATE;
      const b = shape(raw);
      removed = prune(b, now());
      return removed ? b : SKIP_UPDATE;
    }, { fallback: {} });
    return removed;
  }
  if (sweepEveryMs > 0) {
    const t = setInterval(() => { sweep().catch((e) => log(`[credits-starter] sweep failed: ${String(e?.message || e).slice(0, 160)}`)); }, sweepEveryMs);
    t.unref?.();
  }
  return { claim, release, today, open, sweep };
}
