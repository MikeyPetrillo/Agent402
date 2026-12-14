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
import { limiterKey, wideNetworkKey } from "./rate-limit.js";
import { mailboxKey } from "./mailbox-key.js";

/** The runtime switch's name (src/feature-flags.js RUNTIME_FLAGS). */
export const STARTER_FLAG = "CREDITS_STARTER_BALANCE";
/** What one grant gives, in cents. */
export const STARTER_CENTS = 25;
/** The most given across the service in one UTC day, in cents. */
export const STARTER_DAY_MAX_CENTS = 200;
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
  const offer = starterOffered() ? `Your first sign-in by email at the connector may come with a one-time ${STARTER_USD} starter balance, spent on Agent402's own services like credits. It is one per person: given once per inbox (spellings that reach one inbox count as one), within limits per client address and network, and only while that day's allowance lasts; it is not given to an email that already holds a balance. We may decline a starter balance, and close one obtained around these limits. It cannot be topped up; credits you buy are a balance of their own. ` : "";
  return `${offer}${STARTER_NO_CASH_SENTENCE} It is not part of any refund, dispute outcome or payment when the service stops.`;
}
/** The /privacy item while the offer is made. */
export function starterPrivacyText() {
  if (!starterOffered()) return "";
  return `To give a starter balance only once, we keep a keyed digest of the mailbox your email reaches (spellings that reach one inbox count as one), kept as long as the service runs; one of the client address the sign-in came from, kept for ${ADDRESS_DAYS} days; and one of its network, kept until the end of that day (UTC); never the address or the email in plain text. A starter balance's record is kept like any balance's (described above).`;
}

// ---- the mailbox an email reaches --------------------------------------------
// Stricter than src/mailbox-key.js (which counts mail sent): a spelling that
// a provider delivers to one inbox is one mailbox here, so a "+tag", a Gmail
// dot, a Yahoo "-keyword" or a Proton separator never makes a second grant.
// Folding two people into one only withholds a gift, never a purchase.
const PROTON = new Set(["proton.me", "protonmail.com", "protonmail.ch", "pm.me"]);
const YAHOO = new Set(["yahoo.com", "ymail.com", "rocketmail.com"]);
const APPLE = new Set(["icloud.com", "me.com", "mac.com"]);
/** The mailbox a starter grant is counted under ("" for no address). */
export function starterMailboxKey(email) {
  let raw;
  try { raw = String(email ?? ""); } catch { return null; }
  const base = mailboxKey(raw.normalize("NFKC"));
  const at = base.lastIndexOf("@");
  if (at <= 0 || at === base.length - 1) return null;
  let local = base.slice(0, at), domain = base.slice(at + 1).replace(/(?<!\.)\.+$/, "");
  if (PROTON.has(domain)) { domain = "proton.me"; local = local.replace(/[._-]/g, ""); }
  else if (YAHOO.has(domain)) { const dash = local.indexOf("-"); if (dash > 0) local = local.slice(0, dash); }
  else if (APPLE.has(domain)) domain = "icloud.com";
  if (!local || !domain) return null;
  return `${local}@${domain}`;
}

const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const shape = (raw) => {
  const b = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  for (const k of ["mailboxes", "addresses", "networks", "days"]) if (!b[k] || typeof b[k] !== "object" || Array.isArray(b[k])) b[k] = {};
  return b;
};
const own = (o, k) => Object.hasOwn(o, k);

/**
 * The grants' store. `store` is a json-document (update with compare-and-swap);
 * `secret` keys the digests, so the store never holds an email or an address.
 */
export function createStarterGrants({ store, secret, now = () => Date.now() }) {
  if (!store || typeof store.update !== "function") throw new Error("starter grants need a document store");
  if (!secret) throw new Error("starter grants need a secret");
  const key = createHmac("sha256", String(secret)).update("credits-starter").digest();
  const tag = (kind, v) => createHmac("sha256", key).update(`${kind}|${v}`).digest("base64url").slice(0, 27);
  // Windows that ended are dropped on every write; a mailbox is kept for good.
  const prune = (b, t) => {
    for (const [k, at] of Object.entries(b.addresses)) if (!(t - Number(at) < ADDRESS_DAYS * DAY_MS)) delete b.addresses[k];
    const today = utcDay(t);
    for (const [k, at] of Object.entries(b.networks)) if (utcDay(Number(at) || 0) !== today) delete b.networks[k];
    for (const d of Object.keys(b.days)) if (d !== today) delete b.days[d];
  };
  /**
   * Decide one grant: { ok: true, cents, claim } or { ok: false, reason }.
   * reason: "email" (no mailbox), "mailbox", "address", "network", "daily"
   * or "unavailable" (the store did not answer).
   */
  async function claim({ email, ip }) {
    const mailbox = starterMailboxKey(email);
    if (!mailbox) return { ok: false, reason: "email" };
    const client = String(ip || "").trim();
    if (!client) return { ok: false, reason: "address" };
    const m = tag("mailbox", mailbox), a = tag("address", limiterKey(client)), w = tag("network", wideNetworkKey(client));
    let verdict = "unavailable", day = null;
    const r = await store.update((raw) => {
      const t = now();
      day = utcDay(t);
      const b = shape(raw);
      prune(b, t);
      if (own(b.mailboxes, m)) { verdict = "mailbox"; return SKIP_UPDATE; }
      if (own(b.addresses, a)) { verdict = "address"; return SKIP_UPDATE; }
      if (own(b.networks, w)) { verdict = "network"; return SKIP_UPDATE; }
      const given = Math.max(0, Number(b.days[day]) || 0);
      if (given + STARTER_CENTS > STARTER_DAY_MAX_CENTS) { verdict = "daily"; return SKIP_UPDATE; }
      b.mailboxes[m] = day; b.addresses[a] = t; b.networks[w] = t; b.days[day] = given + STARTER_CENTS;
      verdict = "ok";
      return b;
    }, { fallback: {} }).catch(() => null);
    if (!r?.ok) return { ok: false, reason: "unavailable" };
    return verdict === "ok" ? { ok: true, cents: STARTER_CENTS, claim: { m, a, w, day } } : { ok: false, reason: verdict };
  }
  /** Give back a claim whose key was never written (every bound it took). */
  async function release(c) {
    if (!c || typeof c !== "object") return false;
    const r = await store.update((raw) => {
      const b = shape(raw);
      if (b.mailboxes[c.m] !== c.day) return SKIP_UPDATE;
      delete b.mailboxes[c.m]; delete b.addresses[c.a]; delete b.networks[c.w];
      if (own(b.days, c.day)) b.days[c.day] = Math.max(0, (Number(b.days[c.day]) || 0) - STARTER_CENTS);
      return b;
    }, { fallback: {} }).catch(() => null);
    return Boolean(r?.ok);
  }
  /** Today's figures for the operator: grants given and cents given (counts only). */
  async function today() {
    const r = await store.read().catch(() => null);
    const b = shape(r?.ok ? r.body : null);
    const d = utcDay(now());
    const cents = Number(b.days[d]) || 0;
    return { day: d, grants: Math.round(cents / STARTER_CENTS), givenUsd: cents / 100, dayMaxUsd: STARTER_DAY_MAX_CENTS / 100, mailboxesEver: Object.keys(b.mailboxes).length };
  }
  return { claim, release, today };
}
