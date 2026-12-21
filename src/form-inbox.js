// Form inboxes: a place a static site's form posts to, with no server of the
// site's own. An owner makes one (src/tools/form-inbox-kit.js, paid from a
// prepaid credits key only) and gets a public POST address for the form and a
// private read key. Off unless FORM_INBOX=on with FORM_INBOX_KEY
// (src/form-inbox-switch.js).
//
// ROLES. For what a form's visitors submit, the inbox's owner is the
// controller and we are its processor (/privacy, /terms, /dpa through
// src/form-inbox-copy.js). So we keep the least that serves the owner:
//   - a submission is the allowed fields only, as text, the time it arrived
//     and a 16-bit network tag (networkTag: a keyed hash of the inbox id and
//     the visitor's network, cut to 4 hex digits, so it cannot name an
//     address), kept only to count one network's share of the inbox's places
//     (MAX_POSTS_PER_NETWORK). No address, no user agent, no cookie, nothing else.
//   - a visitor's address is read only to bound how often one network posts:
//     a keyed hash of it (HMAC under a key derived from FORM_INBOX_KEY, the
//     address folded to its network first: an IPv6 address to its /48, one
//     provider allocation, an IPv4 address to its /24) lives in this process's
//     rate windows for at most a day and is never written to a store.
//   - the owner is the credits key that paid (its id); its email is read from
//     the credits record when a digest is sent, never copied here.
//   - an owner's bot-check secret is kept encrypted (AES-256-GCM under a key
//     derived from FORM_INBOX_KEY), sent only to the bot-check service, and
//     never logged or returned.
//
// RETENTION, enforced by the sweep (leased, every SWEEP_MS):
//   - a submission is deleted retentionDays after it arrives (default
//     DEFAULT_RETENTION_DAYS, at most MAX_RETENTION_DAYS, the owner may choose
//     fewer);
//   - an inbox takes posts for FORM_INBOX_DAYS after it is made; its record
//     is deleted once that period and the retention after it have passed;
//   - an owner deletes one submission or the whole inbox at once
//     (deleteSubmission, deleteInbox);
//   - a records hold (operator, a legal request) suspends every deletion of
//     that inbox until it is released; an owner's delete is then done at release.
//
// REFUSED WHEN THE INBOX IS MADE (a narrow named list, with controls in
// scripts/test-form-inbox.js): CREDENTIAL_FIELD_RULES, a field whose name
// asks for a password, a card number or code, a government id number, a bank
// account or a secret key (and a field of type "password").
// MASKED, NEVER REFUSED (owner decision 2026-12-13: no visitor post is
// refused for what it holds): a posted card number (13 to 19 digits that
// pass the Luhn check), a US social security number, a private key block, a
// wallet key (64 hex digits, a 64-byte base58 key or byte list) or a
// recovery phrase (twelve or more BIP-39 words), in one field or split
// across fields, is replaced by the marker naming its kind (MASKS) and the
// post is stored; nothing masked is stored, logged or emailed. The visitor's
// confirmation names what was removed (removedNote), a redirect carries the
// kinds in REMOVED_PARAM, and the owner's digest counts them by kind.
//
// VALUES ARE TEXT. Nothing a visitor sends is run, rendered or fetched: the
// read answers mark it untrustedContent, the CSV export prefixes a cell that
// a spreadsheet would read as a formula, and the post answer is fixed text.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, createPrivateKey, createPublicKey } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { join } from "node:path";
import { readdirSync, unlinkSync } from "node:fs";
import { ensurePrivateDir, privateReadFile, privateWriteAtomic } from "./private-file.js";
import { dataRoot } from "./data-root.js";
import { stateDbEnabled, stateDbSchema, stateQuery, records, leased, withStateTx } from "./state-db.js";
import { limiterKey, wideNetworkKey } from "./rate-limit.js";
import { contained } from "./contained-turn.js";
import { formInboxKeyOf, formInboxEnabled, FORM_INBOX_SLUG } from "./form-inbox-switch.js";
import { BIP39_ENGLISH, BIP39_ENGLISH_SET } from "./bip39-english.js";
import { pushAll } from "./spread-safe.js";
import { assertPublicUrl } from "./tools/fetch-guard.js";
import { parseWebhookUrl, webhookShown, buildDelivery, sendDelivery, createInflight, RETRY_DELAYS_MS as HOOK_RETRY_DELAYS_MS, QUEUE_MAX as HOOK_QUEUE_MAX, ATTEMPT_LEASE_MS as HOOK_LEASE_MS, PER_PASS_MAX as HOOK_PER_PASS, SWEEP_OWNERS as HOOK_SWEEP_OWNERS } from "./form-inbox-webhook.js";

export { FORM_INBOX_SLUG };
/** Days an inbox takes posts: its price covers this period. */
export const FORM_INBOX_DAYS = 30;
export const DEFAULT_RETENTION_DAYS = 30;
export const MAX_RETENTION_DAYS = 90;
/** Posts one inbox holds at once (an owner's delete and the retention sweep
 *  give a place back), and the bytes it holds at once. */
export const MAX_POSTS_PER_INBOX = 1000;
/** Places one visitor network (an IPv4 /24, an IPv6 /48, by its tag) holds in
 *  one inbox at once: a tenth, so addresses of one network never fill it. */
export const MAX_POSTS_PER_NETWORK = MAX_POSTS_PER_INBOX / 10;
export const MAX_INBOX_BYTES = 2 * 1024 * 1024;
export const MAX_FIELDS = 20;
export const DEFAULT_FIELD_CHARS = 1000;
export const MAX_FIELD_CHARS = 5000;
export const MAX_ORIGINS = 5;
export const MAX_CHOICES = 30;
export const NAME_MAX_CHARS = 80;
/** One post's body, as the routes read it. */
export const MAX_POST_BYTES = 64 * 1024;
/** Per address (its keyed hash) per inbox, and per inbox. */
export const PER_ADDRESS_PER_MINUTE = 5;
export const PER_ADDRESS_PER_DAY = 50;
export const PER_INBOX_PER_MINUTE = 60;
/** Owner reads per inbox per minute. */
export const READS_PER_MINUTE = 60;
export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 500;
export const DEFAULT_HONEYPOT = "_hp";
export const TURNSTILE_TOKEN_FIELD = "cf-turnstile-response";
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_TIMEOUT_MS = 5000;
/** An inbox made but not yet paid is removed after this. */
export const PENDING_MS = 10 * 60_000;
export const SWEEP_MS = 10 * 60_000;
/** Past this with inboxes stored and no finished sweep, formInboxSweepWord reads stale. */
export const SWEEP_STALE_MS = 3 * SWEEP_MS;
/** How long a well-formed id with no inbox is answered "no inbox" from memory. */
export const MISS_CACHE_MS = 30_000;
/** Ids held in that memory at most (the oldest go first). */
export const MISS_CACHE_MAX = 10_000;
export const DIGEST_EVERY_MS = 24 * 60 * 60_000;
export const POST_PATH_PREFIX = "/forms/";
export const READ_KEY_PREFIX = "fir_";
const DAY_MS = 86_400_000;
const ID_RE = /^fi_[0-9a-f]{24}$/;
const SUB_ID_RE = /^[0-9a-z]{10}[0-9a-f]{12}$/;
const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const READ_KEY_RE = /^fir_[A-Za-z0-9_-]{43}$/;
export const FIELD_TYPES = Object.freeze(["text", "email", "number", "url", "tel", "choice", "checkbox"]);

const envInt = (name, dflt, env) => { const n = Number(env[name]); return Number.isInteger(n) && n > 0 ? n : dflt; };
/** The most inboxes this server keeps, and the most one credits key holds. */
export const formInboxesMax = (env = process.env) => envInt("FORM_INBOX_MAX", 500, env);
export const formInboxesPerOwner = (env = process.env) => envInt("FORM_INBOX_MAX_PER_OWNER", 20, env);
const bad = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

// ---- refusal rules ---------------------------------------------------------

/** The words of a field name: camelCase and every separator split, lowercased. */
export function nameWords(name) {
  return String(name ?? "").slice(0, 200).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
/** Field names that ask for a credential, a payment card or a government id.
 *  Each rule is a list of word sets: a name matches when its words hold every
 *  word of one set, or one word equals a single joined form. */
export const CREDENTIAL_FIELD_RULES = Object.freeze([
  { what: "a password", any: ["password", "passwd", "pwd", "passcode", "passphrase"] },
  { what: "a PIN", any: ["pin"] },
  { what: "a card security code", any: ["cvv", "cvv2", "cvc", "cvc2", "csc"], all: [["security", "code"]] },
  { what: "a card number", any: ["cardnumber", "ccnumber", "ccnum", "creditcard", "debitcard", "pan"], all: [["card", "number"], ["card", "no"], ["card", "num"], ["credit", "card"], ["debit", "card"], ["cc", "number"], ["cc", "num"]] },
  { what: "a card expiry", any: ["ccexp"], all: [["card", "expiry"], ["card", "exp"], ["card", "expiration"]] },
  { what: "a social security number", any: ["ssn"], all: [["social", "security"]] },
  { what: "a tax or national id number", any: ["itin", "tin", "nino", "sin"], all: [["tax", "id"], ["national", "id"], ["passport", "number"], ["driver", "license"], ["drivers", "license"]] },
  { what: "a bank account", any: ["iban"], all: [["routing", "number"], ["bank", "account"], ["sort", "code"]] },
  { what: "a secret key", any: ["apikey", "secretkey", "privatekey", "mnemonic", "otp", "totp", "2fa", "mfa"], all: [["api", "key"], ["secret", "key"], ["private", "key"], ["client", "secret"], ["seed", "phrase"], ["recovery", "phrase"], ["access", "token"], ["auth", "token"], ["one", "time", "code"], ["verification", "code"]] },
]);
/** The rule a field name breaks, or null. */
export function credentialFieldRule(name) {
  const words = nameWords(name);
  const set = new Set(words);
  for (const r of CREDENTIAL_FIELD_RULES) {
    if ((r.any || []).some((w) => set.has(w))) return r.what;
    if ((r.all || []).some((ws) => ws.every((w) => set.has(w)))) return r.what;
  }
  return null;
}

const luhnSum = (digits) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum;
};
const luhn = (digits) => luhnSum(digits) % 10 === 0;
// A decimal digit of any script (Unicode Nd) as its ASCII digit. Every Nd
// block is a run of ten from zero, and runs that touch (the mathematical
// digits, which NFKC already folds) are tens from zero too, so a digit's value
// is its distance from the start of its run, mod ten. Looked up once per code
// point, at most 60 steps back.
const ND = /^\p{Nd}$/u;
const ndValues = new Map();
function asciiDigit(ch) {
  let v = ndValues.get(ch);
  if (v === undefined) {
    const cp = ch.codePointAt(0);
    let back = 0;
    while (back < 60 && ND.test(String.fromCodePoint(cp - back - 1))) back++;
    v = String(back % 10);
    if (ndValues.size < 4096) ndValues.set(ch, v);
  }
  return v;
}
/** A value as the value rules read it: NFKC (full-width digits and letters to
 *  their plain forms, a no-break space to a space), every format character
 *  (Cf: zero-width spaces and joiners, bidi marks, the soft hyphen) and every
 *  combining mark left on its own (M) removed,
 *  every space form to one space, every dash form to "-", every decimal
 *  digit of any script to its ASCII digit and every Cyrillic or Greek letter
 *  that reads as a Latin one to that letter (CONFUSABLE). Linear; the stored value is never changed. */
export function valueForRules(value) {
  return foldText(String(value ?? ""));
}
function foldText(s) {
  return unconfuse(s.normalize("NFKC").replace(/[\p{Cf}\p{M}]/gu, "").replace(/[\p{Zs}\t]/gu, " ").replace(/[\p{Pd}−]/gu, "-")
    .replace(/(?![0-9])\p{Nd}/gu, asciiDigit));
}
// Words in a value or a field name that say a bare nine-digit number is a social security number.
const SSN_CONTEXT_RE = /(?<![a-z])s\.?s\.?n(?![a-z])|social\s?security/i;
const SSN_BARE_RE = /(?<![0-9])(?!000|666|9[0-9]{2})[0-9]{3}(?!00)[0-9]{2}(?!0000)[0-9]{4}(?![0-9])/;
// DIGIT GROUPS. A value's runs of digits, and the text between neighbors. A
// gap is a separator when it is one to four characters with at most one
// letter in it ("4111 // 1111", "4111x1111", one digit per line); a chain is
// groups joined by separators, and a run is groups joined by one and the same
// separator, the way a card or an SSN is written. Linear: one pass over the
// value, each run read at most 19 groups from either end.
const GAP_MAX = 4;
const isSeparator = (gap) => gap.length >= 1 && gap.length <= GAP_MAX && (gap.match(/\p{L}/gu) || []).length <= 1;
function digitGroups(v) {
  const groups = [];
  for (const m of v.matchAll(/[0-9]+/g)) {
    const g = { start: m.index, end: m.index + m[0].length, digits: m[0], gap: null };
    const prev = groups[groups.length - 1];
    if (prev) { const gap = v.slice(prev.end, g.start); g.gap = isSeparator(gap) ? gap : null; }
    groups.push(g);
    if (groups.length > 20_000) break;
  }
  return groups;
}
// The groups from `first` to `last` stand alone: no letter or digit touches
// them on either side, so digits inside a word, a hash or an id are not read.
const alnumAt = (v, i) => i >= 0 && i < v.length && /[\p{L}\p{N}]/u.test(v[i]);
const standsAlone = (v, first, last) => !alnumAt(v, first.start - 1) && !alnumAt(v, last.end);
// A separator holding a letter that can be a hex digit (a to f) is a hash's or
// an id's own text more often than a separator someone typed: a card is not
// read across it, and an SSN only beside a word that names one.
const hexLetterGap = (gap) => /[a-f]/i.test(gap);
// 13 to 19 digits that pass the Luhn check, not one digit repeated, starting
// 2 to 6, or 8 when an issuer publishes the range (RuPay and UnionPay 81, 82).
const cardDigits = (d) => d.length >= 13 && d.length <= 19 && (/^[2-6]/.test(d) || (d[0] === "8" && issuerNumber(d))) && luhn(d) && !/^(\d)\1+$/.test(d);
// CARDS IN ONE VALUE. Every reader below starts at EVERY digit group that
// stands alone (no letter or digit before it) and tries every window of whole
// groups after it up to 19 digits that ends standing alone, so a card is found
// wherever it starts in a longer run (a decoy before it, or digits a mask left
// on each side of it). Linear: each start reads at most 19 groups.
// Four shapes, each then held to the card check (cardDigits):
//   - one group of 13 to 19 digits, standing alone or against a letter
//     ("x4111111111111111");
//   - loose: groups joined by any run of spaces, dots or dashes;
//   - printed: the printed groups 4-4-4-4 (a last group of one to three for 17
//     to 19 digits) or 4-6-4/5, any separator of one to three characters that
//     are neither letters nor digits between them;
//   - runs: groups with one separator repeated (any separator of up to four
//     characters, a letter at most, no hex letter), three or more groups of
//     one printed size (one, two or four digits), the last no longer, the way
//     a card is written: a list of numbers ("218,96,189,78") is not read as one.
// Each card's span [start, end) is pushed to `out`.
const LOOSE_GAP_RE = /^[ .-]+$/;
const LINE_BREAK = "\\r\\n\\v\\f\\u0085\\u2028\\u2029";
// A card over two or more lines is read only under its own label: numbers
// alone on their lines are as often a tracking number and a time, or two
// order numbers, and masking those loses the visitor's message. Under a
// label ("card:" then "4111 1111" then "11111111") it is read when all of
// these hold, so an address, a phone list, dates or order numbers are not:
//   - a card word labels the numbers, on the line above them or before them
//     on their first line, and the label names nothing else a number can be
//     (an order, a phone, a date, a zip, a gift or business card);
//   - the numbers fill whole lines, with no other line of numbers just
//     before or after them;
//   - groups of four digits or more (a last one shorter on a 17 to 19 digit
//     card), and the digits are an issued card's number (prefix and length);
//   - after the card, only its expiry or code: "12/29", "12-29", "1229 123",
//     "exp 12/29", "cvv 123", on its last line or the next.
const MIXED_GAP_RE = new RegExp(`^[ \\t.,\\-${LINE_BREAK}]+$`);
const BREAK_RE = new RegExp(`[${LINE_BREAK}]`);
// The label ends at the card word, a number word and a colon at most
// ("Card number:", "card #", "visa:"), and without a number word it is three
// words at most ("My CC"), so a sentence that only mentions a card ("my card
// was charged twice:", "I paid by Visa.") is no label.
const CARD_LABEL_RE = /(?<![a-z])(?:(?:card|cc)(?: account)?(?:\s*(?:number|num|no\.?|#|details|info))?|(?:visa|mastercard|amex|jcb|unionpay|union pay|diners(?: club)?|rupay)(?: account)?(?:\s*(?:number|num|no\.?|#))?|(?:maestro|mir)(?:\s*(?:card|account|(?:account\s*)?(?:number|num|no\.?|#))|\s*[:#=\-])|(?:debit|discover)\s*(?:card\s*)?(?:account\s*)?(?:number|num|no\.?|#)|(?:debit|discover)\s+card)\s*(?:is)?\s*[:#=\-]?\s*$/i;
// "PAN" only in capitals: "Frying pan", "Peter Pan"
const PAN_LABEL_RE = /(?<![A-Za-z])PAN(?: ?(?:[Nn]umber|NUMBER|[Nn]um|NUM|[Nn]o\.?|NO\.?|#))?(?: ?[:#=\-])?$/; // read on the trimmed label
const CARD_NUMBER_WORD_RE = /(?<![a-z])(?:number|num|no)(?![a-z])|#|(?<![a-z])(?:card|cc)\s*(?:details|info)/i;
const NOT_CARD_LABEL_RE = /(?<![a-z])(?:orders?|invoices?|ref|reference|ids?|phones?|tel|telephone|fax|mobile|cell|dates?|statements?|zip|postcode|postal|pin|loyalty|tracking|serial|sim|library|insurance|report|key|memory|sd|transactions?|receipts?|bookings?|application|case)(?![a-z])/i;
// cards that are no payment cards ("Student card:", "Oyster card number:"),
// unless the label also names a payment card ("Diners Club:", "Visa
// rewards card:", "Student credit card:")
const NON_PAYMENT_CARD_RE = /(?<![a-z])(?:(?<!(?:card|cc) )accounts?|gift|business|member|membership|health|transit|student|oyster|club|rewards?|employee|staff|badge|access|parking|metro|bus|travel|hotel|room|discount|points|ration|voter|aadhaar)(?![a-z])/i;
const PAYMENT_WORD_RE = /(?<![a-z])(?:cc|credit|debit|visa|mastercard|amex|diners|discover|jcb|unionpay|union pay|maestro|mir|rupay)(?![a-z])/i;
const ONLY_NUMBERS_RE = /^[\s.,\-]*[0-9][0-9\s.,\-]*$/;
// An expiry ("12/29", "12 2029", "1229") with or without its word, a code
// of three digits, or of four after its word ("cvv 1234"). No two runs of
// spaces stand side by side (the pattern stays linear on a long run).
const CARD_DATE = String.raw`(?:0[1-9]|1[0-2])(?:\s*[-./]\s*|\s+)(?:20\d{2}|\d{2})|(?:0[1-9]|1[0-2])\d{2}`;
const CARD_WORD = String.raw`(?:exp\w*|valid(?:\s+thru)?|cvv2?|cvc2?|csc|code)(?:\s*[:.#])?\s*`;
const CARD_EXTRA = String.raw`(?:(?:${CARD_WORD})?(?:${CARD_DATE})|${CARD_WORD}\d{3,4}|\d{3})`;
// what may follow a card under its label: its expiry and code, one or both
// read on a trimmed line
const CARD_EXTRA_RE = new RegExp(`^[,;]?\\s*${CARD_EXTRA}(?:(?:\\s*[,;]\\s*|\\s+)${CARD_EXTRA})?[.,]?$`, "i");
// The module's own issuer list (CARD_ISSUERS: every brand and its lengths).
const issuedCardPrefix = (d) => issuerNumber(d);
const lineStartAt = (v, i) => { let k = i; while (k > 0 && !BREAK_RE.test(v[k - 1])) k--; return k; };
const lineEndAt = (v, i) => { let k = i; while (k < v.length && !BREAK_RE.test(v[k])) k++; return k; };
function labeledCardLines(v, start, end) {
  const ls = lineStartAt(v, start), le = lineEndAt(v, end);
  const tail = v.slice(end, le);
  // the card's last line may go on with anything that is no other long
  // number (its expiry, code or holder: "11111111, valid thru 12/29"); the
  // label, the issuer and the checksum already say it is a card
  if (tail && (/^[\p{L}\p{N}]/u.test(tail) || /\d{6}/.test(tail))) return false;
  let label = v.slice(ls, start);
  if (/^\s*$/.test(label)) {
    // the label is the nearest line above with text
    let k = ls;
    for (;;) {
      if (k === 0) return false;
      const pe = k - 1, ps = lineStartAt(v, pe);
      const text = v.slice(ps, pe);
      if (/\S/.test(text)) { label = text; break; }
      k = ps;
    }
  } else if (/[0-9]/.test(label)) return false;
  if (label.length > 40 || !(CARD_LABEL_RE.test(label.trimEnd()) || PAN_LABEL_RE.test(label.trimEnd())) || NOT_CARD_LABEL_RE.test(label) || (NON_PAYMENT_CARD_RE.test(label) && !PAYMENT_WORD_RE.test(label))) return false;
  if (!CARD_NUMBER_WORD_RE.test(label) && label.trim().split(/\s+/).length > 3) return false;
  // no other line of numbers just after (the label stands just before),
  // past blank lines; a line of the card's own code or expiry (3 digits, or
  // 4 that read as a month and year) is no other number
  for (let ns = le + 1; ns <= v.length && le < v.length;) {
    const ne = lineEndAt(v, ns), next = v.slice(ns, ne);
    if (/\S/.test(next)) {
      const t = next.trim();
      if (ONLY_NUMBERS_RE.test(next) && !CARD_EXTRA_RE.test(t)) return false;
      break;
    }
    ns = ne + 1;
  }
  return true;
}
const PRINTED_GAP_RE = /^[^\p{L}\p{N}]{1,3}$/u;
const PRINTED_GROUP = new Set([1, 2, 4]);
const cardLead = (g) => g.digits[0] === "8" || (g.digits[0] >= "2" && g.digits[0] <= "6");
function cardWindowSpans(v, groups, out) {
  const n = groups.length;
  const loose = new Uint8Array(n), printed = new Uint8Array(n), mixed = new Uint8Array(n), brk = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    const raw = v.slice(groups[i - 1].end, groups[i].start);
    loose[i] = LOOSE_GAP_RE.test(raw) ? 1 : 0;
    mixed[i] = MIXED_GAP_RE.test(raw) ? 1 : 0;
    brk[i] = mixed[i] && BREAK_RE.test(raw) ? 1 : 0;
    printed[i] = PRINTED_GAP_RE.test(raw) ? 1 : 0;
  }
  const len = (i) => groups[i].digits.length;
  // A window ends standing alone: no letter or digit after it, or (one group
  // of 13 to 19 digits on its own) no digit after it, so "x4111..." is read.
  const push = (s, e, d, endOk) => { if ((endOk || !alnumAt(v, groups[e].end)) && cardDigits(d)) out.push([groups[s].start, groups[e].end]); };
  for (let s = 0; s < n; s++) {
    const g = groups[s];
    if (!cardLead(g)) continue;
    const alone = !alnumAt(v, g.start - 1);
    // one group of 13 to 19 digits, whatever letter stands beside it
    if (len(s) >= 13 && len(s) <= 19) push(s, s, g.digits, true);
    // loose
    if (alone) {
      let d = "";
      for (let e = s; e < n && (e === s || loose[e]); e++) {
        d += groups[e].digits;
        if (d.length > 19) break;
        if (d.length >= 13 && e > s) push(s, e, d, false);
      }
    }
    // over lines, under a card label
    if (alone && s + 1 < n && mixed[s + 1] && len(s) >= 4) {
      let d = g.digits, broke = false;
      // a last group of one to three digits ends a card of 13 digits or more
      for (let e = s + 1; e < n && mixed[e] && (len(e) >= 4 || d.length >= 12); e++) {
        d += groups[e].digits;
        if (d.length > 19) break;
        if (brk[e]) broke = true;
        if (broke && d.length >= 13 && issuedCardPrefix(d) && labeledCardLines(v, g.start, groups[e].end)) push(s, e, d, false);
      }
    }
    // printed
    if (alone && len(s) === 4 && s + 2 < n && printed[s + 1] && printed[s + 2]) {
      const d3 = g.digits + groups[s + 1].digits + groups[s + 2].digits;
      if (len(s + 1) === 6 && (len(s + 2) === 4 || len(s + 2) === 5)) push(s, s + 2, d3, false);
      if (len(s + 1) === 4 && len(s + 2) === 4 && s + 3 < n && printed[s + 3] && len(s + 3) === 4) {
        const d4 = d3 + groups[s + 3].digits;
        push(s, s + 3, d4, false);
        if (s + 4 < n && printed[s + 4] && len(s + 4) <= 3) push(s, s + 4, d4 + groups[s + 4].digits, false);
      }
    }
    // runs: one separator repeated. Inside a run the separator stands for
    // the boundary (a letter separator touches every group), so a window may
    // start or end at any group of the run.
    const size = len(s);
    if (!PRINTED_GROUP.has(size) || s + 2 >= n) continue;
    const sep = groups[s + 1].gap;
    if (sep === null || hexLetterGap(sep) || !(alone || g.gap === sep)) continue;
    let d = g.digits;
    for (let e = s + 1; e < n && groups[e].gap === sep && d.length + len(e) <= 19; e++) {
      if (len(e) > size || (e > s + 1 && len(e - 1) !== size)) break;
      d += groups[e].digits;
      if (e - s >= 2 && d.length >= 13) push(s, e, d, e + 1 < n && groups[e + 1].gap === sep);
    }
  }
  return out;
}
/** Every card in one value already read through the rules' fold, as spans
 *  [start, end) in `v`, possibly overlapping. Linear. */
function cardSpans(v, groups = digitGroups(v)) {
  return cardWindowSpans(v, groups, []);
}
const ssnDigits = (area, group, serial) => area.length === 3 && group.length === 2 && serial.length === 4 && !/^(?:000|666|9)/.test(area) && group !== "00" && serial !== "0000";
/** SSNs in a value's digit groups: the separated 3-2-4 shape, one separator
 *  both times (any of up to four characters, a letter at most), no letter or
 *  digit touching it. A whole one is read whatever numbers stand beside it;
 *  only a group joined by that same separator makes it part of a longer
 *  number ("123-45-6789-12", a list), and not where a word names an SSN.
 *  Beside such a word (or in a field named for one), any chain of separated
 *  groups holding nine digits too. Each one's span is pushed to `out`. */
function ssnGroupSpans(v, groups, cued, out) {
  for (let i = 0; i + 2 < groups.length; i++) {
    const a = groups[i], b = groups[i + 2], sep = groups[i + 1].gap;
    if (sep === null || b.gap !== sep || !ssnDigits(a.digits, groups[i + 1].digits, b.digits)) continue;
    if (!standsAlone(v, a, b) || (!cued && (hexLetterGap(sep) || a.gap === sep || groups[i + 3]?.gap === sep))) continue;
    out.push([a.start, b.end, "ssn", "a social security number"]);
  }
  if (!cued) return;
  let start = 0;
  for (let i = 1; i <= groups.length; i++) {
    if (groups[i] && groups[i].gap !== null) continue;
    let d = "";
    for (let k = start; k < i && d.length <= 9; k++) d += groups[k].digits;
    if (i - start > 1 && d.length === 9 && standsAlone(v, groups[start], groups[i - 1]) && ssnDigits(d.slice(0, 3), d.slice(3, 5), d.slice(5))) out.push([groups[start].start, groups[i - 1].end, "ssn", "a social security number"]);
    start = i;
  }
}
// ---- what a value is read for ---------------------------------------------
// FINDERS. Each reads a value already through the rules' fold and pushes the
// spans [start, end, kind, what] of what it finds; every one is linear in the
// value's length. `kind` names the mask that replaces it (MASKS); `what` is
// the reader's own word for it (credentialValueRule).
// A wallet's secret key in hex: 64 hex digits standing alone, with or without
// 0x. A transaction hash or digest has the same shape and is masked too: the
// inbox's owner names its fields and the visitor writes the words beside a
// value, so neither a field's name nor a word can tell a hash from a key.
// Shorter hex (a 40-digit commit, a 32-digit digest, a 40-digit address) is
// no key and is kept.
const HEX_KEY_G = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])/gi;
// A 64-byte secret key in base58 (a Solana keypair, 86 to 88 characters):
// any token of the base58 alphabet of that length that decodes to 64 bytes. A
// transaction signature is 64 bytes too and is masked the same way.
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_TOKEN_RE = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![1-9A-HJ-NP-Za-km-z])/g;
function base58Bytes(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) return -1; n = n * 58n + BigInt(i); }
  let lead = 0;
  while (lead < s.length && s[lead] === "1") lead++;
  return lead + (n === 0n ? 0 : Math.ceil(n.toString(16).length / 2));
}
// The same key as a list of 64 byte values ("[12,34,...]", the keypair file form).
const BYTE_ARRAY_KEY_G = /\[\s*(?:[0-9]{1,3}\s*,\s*){63}[0-9]{1,3}\s*\]/g;
// A key's parts: the shortest long part, read whatever text or field stands between, and how many make one.
const HEX_PART_MIN = 16, B58_PART_MIN = 20, KEY_PARTS_MAX = 4;
const HEX_RUN_G = new RegExp(`[0-9a-f]{${HEX_PART_MIN},}`, "gi");
const B58_RUN_G = new RegExp(`[1-9A-HJ-NP-Za-km-z]{${B58_PART_MIN},}`, "g");
// The same 64 hex digits written in pieces (a line break, spaces, dashes,
// colons, dots or underscores between): pieces of one size, the last one no longer, that make 64 in all;
// or two to four pieces of eight or more digits. A UUID (8-4-4-4-12) is
// neither, nor is a longer list of short hashes. At least one letter, so a
// list of numbers is not a key.
const HEX_PIECE_G = /(?<![0-9a-z])(?:0x)?([0-9a-f]{2,62})(?![0-9a-z])/gi;
const PIECE_GAP_RE = /^[\s\-:._]{1,4}$/;
/** Two to four neighboring hex runs of HEX_PART_MIN or more in one field that
 *  make 64 digits together, whatever text stands between them (", ", "/",
 *  "and"), as the same parts are read across fields. Each run is masked, the
 *  text between is kept. */
function hexRunSpans(v, out) {
  let last = [];
  for (const m of v.matchAll(HEX_RUN_G)) {
    const p = { start: m.index, end: m.index + m[0].length, t: m[0] };
    for (let i = last.length - 1, n = p.t.length; i >= 0 && (n += last[i].t.length) <= 64; i--) {
      const key = [...last.slice(i), p];
      if (n === 64 && key.some((x) => /[a-f]/i.test(x.t))) for (const x of key) out.push([x.start, x.end, "private_key", "a wallet secret key"]);
    }
    last = [...last.slice(-(KEY_PARTS_MAX - 2)), p];
  }
}
function hexPieceSpans(v, out) {
  const found = (ps) => { if (ps.some((p) => /[a-f]/i.test(p.t))) out.push([ps[0].start, ps[ps.length - 1].end, "private_key", "a wallet secret key"]); };
  let same = []; // pieces of one size in a row
  let long = []; // the last pieces of eight or more, at most three
  const endSame = () => { if (same.length > 1 && same.reduce((n, p) => n + p.t.length, 0) === 64) found(same); same = []; };
  let prev = null;
  for (const m of v.matchAll(HEX_PIECE_G)) {
    const p = { start: m.index, end: m.index + m[0].length, t: m[1] }, size = p.t.length;
    if (!prev || !PIECE_GAP_RE.test(v.slice(prev.end, p.start))) { endSame(); long = []; }
    const first = same[0]?.t.length;
    if (same.length && (size > first || same[same.length - 1].t.length !== first)) endSame();
    same.push(p);
    if (size < 8) long = []; else {
      for (let i = long.length - 1, n = size; i >= 0 && (n += long[i].t.length) <= 64; i--) if (n === 64) found([...long.slice(i), p]);
      long = [...long.slice(-2), p];
    }
    prev = p;
  }
  endSame();
}
// A base58 key in two to four pieces of B58_PART_MIN characters or more. Two
// 32-byte addresses can decode to 64 bytes together as well: they are a key's
// halves only when they make a real keypair (b58KeyParts), one rule for pieces
// side by side, runs with text between and fields of their own.
function b58PieceSpans(v, out) {
  let pieces = [];
  for (const m of v.matchAll(B58_RUN_G)) {
    const p = { start: m.index, end: m.index + m[0].length, t: m[0] }, prev = pieces[pieces.length - 1];
    pieces = prev && PIECE_GAP_RE.test(v.slice(prev.end, p.start)) ? [...pieces.slice(-3), p] : [p];
    for (let i = pieces.length - 2, n = p.t.length; i >= 0 && (n += pieces[i].t.length) <= 90; i--) {
      const key = pieces.slice(i);
      if (n >= 80 && b58KeyParts(key.map((x) => x.t))) out.push([key[0].start, p.end, "private_key", "a wallet secret key"]);
    }
  }
}
/** Whether 64 bytes in base58 are a Solana keypair: its second half is the
 *  public key of the first. */
const ED25519_SEED_DER = Buffer.from("302e020100300506032b657004220420", "hex");
function isKeypair(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const b = Buffer.from(n.toString(16).padStart(128, "0"), "hex");
  if (b.length !== 64) return false;
  try { return createPublicKey(createPrivateKey({ key: Buffer.concat([ED25519_SEED_DER, b.subarray(0, 32)]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32).equals(b.subarray(32)); } catch { return false; }
}
const B58_POW = Array.from({ length: 91 }, (_, i) => 58n ** BigInt(i));
const isAddress = (t) => t.length >= 32 && t.length <= 44 && base58Bytes(t) === 32;
/** Whether base58 pieces, in order, are the parts of a 64-byte key. */
function b58KeyParts(parts) {
  const whole = parts.join("");
  return base58Bytes(whole) === 64 && (!(parts.length === 2 && parts.every(isAddress)) || isKeypair(whole));
}
/** The same key in two to four runs of B58_PART_MIN or more in one field,
 *  whatever text stands between them (", ", " / ", "and"), as hexRunSpans reads
 *  hex. Runs that make a real keypair are its parts. Two runs that make 64
 *  bytes are masked too unless each is an address by itself (32 bytes), and so
 *  with any other runs between them (a long word is one); three or four that
 *  make no keypair are ids. Each run is masked, the text kept. Pairs are tried
 *  nearest first; past KEYPAIR_CHECKS_MAX key derivations in one field, two
 *  addresses further apart are not derived. */
const KEYPAIR_CHECKS_MAX = 400;
function b58RunSpans(v, out) {
  let last = [];
  const halves = [];
  for (const m of v.matchAll(B58_RUN_G)) {
    const p = { start: m.index, end: m.index + m[0].length, t: m[0] };
    if (p.t.length <= 90 - B58_PART_MIN) halves.push(p);
    const tryKey = (key) => {
      const whole = key.map((x) => x.t).join("");
      if (whole.length < 80 || whole.length > 90 || base58Bytes(whole) !== 64) return;
      if (isKeypair(whole)) for (const x of key) out.push([x.start, x.end, "private_key", "a wallet secret key"]);
    };
    for (let i = last.length - 1; i >= 0; i--) {
      const run = last.slice(i);
      if (run.length > 1 && run.length < KEY_PARTS_MAX) tryKey([...run, p]);
      for (let k = 1; run.length > 2 && k < run.length; k++) tryKey([...run.slice(0, k), ...run.slice(k + 1), p]); // one run passed over
    }
    last = [...last.slice(-(KEY_PARTS_MAX - 1)), p];
  }
  // Every pair. Each run's number is worked out once, so a pair costs one
  // multiplication to tell whether it makes 64 bytes.
  const num = halves.map((p) => { let n = 0n; for (const c of p.t) n = n * 58n + BigInt(B58.indexOf(c)); return n; });
  const address = halves.map((p) => isAddress(p.t));
  let checks = 0;
  for (let gap = 1; gap < halves.length; gap++) for (let i = 0; i + gap < halves.length; i++) {
    const a = halves[i], b = halves[i + gap], size = a.t.length + b.t.length;
    if (size < 80 || size > 90) continue;
    if (a.t[0] !== "1" && (num[i] * B58_POW[b.t.length] + num[i + gap]) >> 504n === 0n) continue;
    if (a.t[0] !== "1" && (num[i] * B58_POW[b.t.length] + num[i + gap]) >> 512n !== 0n) continue;
    if (address[i] && address[i + gap] && ++checks > KEYPAIR_CHECKS_MAX) continue;
    if (b58KeyParts([a.t, b.t])) for (const x of [a, b]) out.push([x.start, x.end, "private_key", "a wallet secret key"]);
  }
}
function walletKeySpans(v, out) {
  for (const m of v.matchAll(HEX_KEY_G)) out.push([m.index, m.index + m[0].length, "private_key", "a wallet secret key"]);
  for (const m of v.matchAll(B58_TOKEN_RE)) if (base58Bytes(m[0]) === 64) out.push([m.index, m.index + m[0].length, "private_key", "a wallet secret key"]);
  for (const m of v.matchAll(BYTE_ARRAY_KEY_G)) out.push([m.index, m.index + m[0].length, "private_key", "a wallet secret key"]);
}
// An armor line of four or five dashes, any case, with or without a type word
// or PGP's "block"; or the same words with no dashes, then key text. Masked
// from the header to the end of its END line, or to the end of the text when
// there is none.
const ARMOR_BEGIN = [/-{4,5} ?begin [a-z0-9 ]{0,24}private key(?: block)? ?-{4,5}/gi, /(?<![a-z])begin [a-z0-9 ]{0,24}private key(?: block)?[\s-]{0,8}(?:[a-z0-9+/=]{16}|$)/gi];
const ARMOR_END = /-{4,5} ?end [a-z0-9 ]{0,24}private key(?: block)? ?-{4,5}/gi;
function armorSpans(v, out) {
  for (const re of ARMOR_BEGIN) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(v))) {
      ARMOR_END.lastIndex = m.index + m[0].length;
      const e = ARMOR_END.exec(v);
      const end = e ? e.index + e[0].length : v.length;
      out.push([m.index, end, "private_key", "a private key"]);
      re.lastIndex = Math.max(end, m.index + 1);
    }
  }
}
// A recovery phrase: twelve or more words in a row, each on the BIP-39
// English list, whatever stands between them (spaces, commas, numbering); or
// the same with one or two other words between every two, the same or new ones
// each time ("legal foo winner bar ..."). When some of those other words are on the list as
// well ("one legal two winner"), only where twelve in a row carry a phrase's
// own checksum, or PHRASE_SURE or more: ordinary prose makes the shape by chance.
const PHRASE_SURE = 20;
// Two runs of PHRASE_RUN_MIN or more with at most this many other words
// between them ("six words and then six words") are read as one.
const PHRASE_BREAK_MAX = 2;
const LABEL_AFTER_RE = /^ ?:/;
const PHRASE_CONTEXT = new Set(["seed", "phrase", "recovery", "mnemonic", "word", "wallet", "secret", "backup", "first", "second", "last", "half", "part", "rest", "two", "one", "please", "help", "thank", "here", "my", "words",
  // greetings and closings around a message
  "hello", "hi", "hey", "dear", "team", "you", "best", "kind", "regards", "cheers", "thanks", "sir", "all", "good", "morning", "evening", "sincerely", "love", "again", "much", "very", "so", "what", "that", "this", "it", "is", "are", "was", "these", "below", "above"]);
const BIP39_INDEX = new Map(BIP39_ENGLISH.map((w, i) => [w, i]));
function phraseChecksumOk(words) { // twelve words: 128 bits and their 4-bit checksum
  let n = 0n;
  for (const w of words) n = (n << 11n) | BigInt(BIP39_INDEX.get(w));
  return createHash("sha256").update(Buffer.from((n >> 4n).toString(16).padStart(32, "0"), "hex")).digest()[0] >> 4 === Number(n & 15n);
}
// Any length's checksum: n words carry 11n bits, the last n/3 of them the
// first bits of the SHA-256 of the rest (12 words: 4 bits; 24: 8).
function phraseChecksumOkN(words) {
  const n = words.length, cs = n / 3, entBits = 11 * n - cs;
  let x = 0n;
  for (const w of words) x = (x << 11n) | BigInt(BIP39_INDEX.get(w));
  const ent = Buffer.from((x >> BigInt(cs)).toString(16).padStart(entBits / 4, "0"), "hex");
  const h = BigInt("0x" + createHash("sha256").update(ent).digest("hex").slice(0, 2)) >> BigInt(8 - cs);
  return h === (x & ((1n << BigInt(cs)) - 1n));
}
/** `fields`: `v` is a post's fields joined. The words between two listed ones
 *  can then be another field's own, so only one and the same word each time
 *  ("part 1: legal", "part 2: winner") is read past. */
function phraseSpans(v, out, { fields = false, offs = null } = {}) {
  const words = [];
  for (const m of v.matchAll(/[A-Za-z]+/g)) { const w = m[0].toLowerCase(); words.push({ w, start: m.index, end: m.index + m[0].length, on: BIP39_ENGLISH_SET.has(w) }); }
  const put = (a, b) => out.push([words[a].start, words[b].end, "recovery_phrase", "a wallet recovery phrase"]);
  const runs = [];
  words.forEach((x, i) => { if (x.on) { if (i && words[i - 1].on) runs[runs.length - 1][1] = i; else runs.push([i, i]); } });
  const size = (r) => r[1] - r[0] + 1;
  for (let k = 1; !fields && k < runs.length; k++) {
    const a = runs[k - 1], b = runs[k];
    if (b[0] - a[1] - 1 <= PHRASE_BREAK_MAX && Math.min(size(a), size(b)) >= PHRASE_RUN_MIN && size(a) + size(b) >= 12) { put(...a); put(...b); }
  }
  // Two halves when one or both carry a filler word, the same one between
  // every two of its listed words ("abandon um ability um ..."), with no
  // more than PHRASE_BREAK_MAX other words between the halves (none in a
  // post read whole, where they can be another field's own): the two evasions
  // the readings above take one at a time, together.
  const segs = runs.filter((r) => size(r) >= PHRASE_RUN_MIN).map(([a, b]) => ({ a, b, step: 1, n: b - a + 1 }));
  for (let i = 0; i < words.length;) {
    if (!words[i].on) { i++; continue; }
    let last = i, filler = null, n = 1;
    while (last + 2 < words.length && words[last + 2].on && !words[last + 1].on && (filler === null || words[last + 1].w === filler)) { filler = words[last + 1].w; last += 2; n++; }
    if (n >= PHRASE_RUN_MIN) segs.push({ a: i, b: last, step: 2, n });
    i = n > 1 ? last : i + 1;
  }
  segs.sort((x, y) => x.a - y.a || y.b - x.b);
  const gapMax = fields ? 0 : PHRASE_BREAK_MAX;
  for (let k = 1; k < segs.length; k++) {
    const x = segs[k - 1], y = segs[k];
    if (x.step === 1 && y.step === 1) continue; // read above
    if (y.a - x.b - 1 > gapMax || y.b <= x.b) continue;
    // listed words of the two, counted once where they overlap
    const shared = y.a > x.b ? 0 : (y.step === 1 ? (x.step === 1 ? x.b - y.a + 1 : Math.floor((x.b - Math.max(y.a, x.a)) / 2) + 1) : Math.floor((x.b - y.a) / 2) + 1);
    if (x.n + y.n - shared >= 12) { put(x.a, x.b); put(y.a, y.b); }
  }
  // Twelve (or 24) listed words that carry a phrase's own checksum, at most
  // PHRASE_BREAK_MAX other words between any two, in at most four even
  // pieces: a run (nothing between), padding (one or two words between every
  // two) or a pattern of two that repeats ("w1 w2 um w3 w4 um"), a padded
  // piece's fillers one or two words used again and again ("um", "uh"), as
  // a phrase is split or padded. Prose rarely takes this shape and almost
  // never carries the checksum, and only a stretch of listed words no longer
  // than a phrase is read (a sentence's end ends a stretch; the words people
  // write around a phrase, "my first seed phrase is", are trimmed from its
  // ends), so a long list is never searched for a checksum by chance. The
  // words of a label (up to three between a line or field start and a colon
  // or a spaced dash: "second half:") are not phrase words. Read whole, a
  // post's fields each give two or more of the words.
  {
    const PIECES = 4, FIELD_MIN = 2, LABEL_WORDS = 3, FEW = 2;
    const label = new Uint8Array(words.length);
    const starts = new Set([0]);
    if (offs) for (const o of offs) starts.add(o);
    for (const m of v.matchAll(/[\r\n\u2028\u2029\u0085]/g)) starts.add(m.index + 1);
    const sortedStarts = [...starts].sort((a, b) => a - b);
    const startBefore = new Uint8Array(words.length);
    { let si = 0; for (let j = 0; j < words.length; j++) { const lo = j ? words[j - 1].end : -1; while (si < sortedStarts.length && sortedStarts[si] <= lo) si++; if (si < sortedStarts.length && sortedStarts[si] <= words[j].start) startBefore[j] = 1; } }
    let wp = -1;
    for (const m of v.matchAll(/ ?[:\uFF1A]| [-\u2013\u2014] /g)) {
      while (wp + 1 < words.length && words[wp + 1].end <= m.index) wp++;
      let j = wp;
      const lastEnd = j >= 0 ? words[j].end : -1;
      if (j < 0 || /\S/.test(v.slice(lastEnd, m.index).replace(/^ ?/, ""))) continue;
      const take = [];
      while (j >= 0 && take.length < LABEL_WORDS) { take.push(j); const ws = words[j].start; const back = v.slice(j ? words[j - 1].end : 0, ws); if (startBefore[j] || /[.!?]/.test(back)) { take.push(-1); break; } j--; }
      if (take.includes(-1) || j < 0) for (const t of take) if (t >= 0) label[t] = 1;
    }
    const listed = [];
    words.forEach((x, i) => { if (x.on && !label[i]) listed.push(i); });
    const chains = [];
    // a sentence's end ends a stretch ("... yellow. Please help")
    listed.forEach((i, k) => { if (k && i - listed[k - 1] - 1 <= PHRASE_BREAK_MAX && !/(?:^|\p{L})[.!?](?:\s|$)/u.test(v.slice(words[listed[k - 1]].end, words[i].start))) chains[chains.length - 1][1] = k; else chains.push([k, k]); });
    // the words people write around a phrase ("my first seed phrase is",
    // "please help") are trimmed from a stretch's ends, four at most each
    for (const c of chains) {
      c.o = [c[0], c[1]];
      for (let t = 0; t < 4 && c[1] - c[0] >= 12 && PHRASE_CONTEXT.has(words[listed[c[0]]].w); t++) c[0]++;
      for (let t = 0; t < 4 && c[1] - c[0] >= 12 && PHRASE_CONTEXT.has(words[listed[c[1]]].w); t++) c[1]--;
    }
    // and the same stretches read past sentence marks ("sausage. worth"),
    // for a window of exactly a phrase's length only
    const loose = [];
    listed.forEach((i, k) => { if (k && i - listed[k - 1] - 1 <= PHRASE_BREAK_MAX) loose[loose.length - 1][1] = k; else loose.push([k, k]); });
    for (const c of loose) {
      c.o = [c[0], c[1]];
      for (let t = 0; t < 4 && c[1] - c[0] >= 12 && PHRASE_CONTEXT.has(words[listed[c[0]]].w); t++) c[0]++;
      for (let t = 0; t < 4 && c[1] - c[0] >= 12 && PHRASE_CONTEXT.has(words[listed[c[1]]].w); t++) c[1]--;
    }
    const exactOnly = new Set(), seen = new Set(chains.map((x) => `${x[0]},${x[1]}`));
    for (const c of loose) if (!seen.has(`${c[0]},${c[1]}`) && (c[1] - c[0] + 1 === 12 || c[1] - c[0] + 1 === 24)) { chains.push(c); exactOnly.add(c); }
    const fieldOf = (i) => { let f = 0; while (offs && f + 1 < offs.length && offs[f + 1] <= words[i].start) f++; return f; };
    for (const chain of chains) for (const W of [12, 24]) {
      const [c0, c1] = chain, [o0, o1] = chain.o;
      // a stretch of exactly W words once the words around it are trimmed,
      // or a window of W anywhere in the stretch as written (trimming can
      // take a phrase's own last word: "... pyramid kind") when the window
      // carries a padded piece or one repeated separator (the evasion's own
      // sign, which the prose around it does not take); a stretch more than
      // twenty words past a phrase's length is not searched
      const exact = c1 - c0 + 1 === W;
      if (o1 - o0 + 1 < W || o1 - o0 + 1 > W + 20) continue;
      if (exactOnly.has(chain) && !exact) continue;
      for (let k = exactOnly.has(chain) ? c0 : o0; k + W - 1 <= (exactOnly.has(chain) ? c1 : o1); k++) {
        const inside = !(exact && k === c0);
        const L = listed.slice(k, k + W);
        let fits = true, pieces = 1, size = 1, seq = [], padded = false;
        const breakWords = new Set(); let breaksOne = true, minPiece = W;
        // a piece's gaps: all none (a run), all one or two (padding), or a
        // pattern of two that repeats ("w1 w2 um w3 w4 um ...")
        const fillersFew = (j0, j1) => { const f = new Set(); for (let j = j0; j <= j1; j++) for (let x = L[j] + 1; x < L[j + 1]; x++) f.add(words[x].w); return f.size <= FEW; };
        const even = (g) => g.every((x) => x === 0) || g.every((x) => x >= 1) || g.every((x, i) => i < 2 || x === g[i - 2]);
        for (let j = 0; j < W - 1 && fits; j++) {
          const gap = L[j + 1] - L[j] - 1;
          if (gap > PHRASE_BREAK_MAX) { fits = false; break; }
          if (even([...seq, gap]) && fillersFew(j - seq.length, j)) { seq.push(gap); size++; continue; }
          if (size < 2) { fits = false; break; }
          if (size >= 5 && seq.every((x) => x >= 1)) padded = true;
          if (gap === 1) breakWords.add(words[L[j] + 1].w); else breaksOne = false;
          minPiece = Math.min(minPiece, size);
          pieces++; size = 1; seq = [];
        }
        if (fits && offs) {
          const per = new Map();
          for (const i of L) { const f = fieldOf(i); per.set(f, (per.get(f) || 0) + 1); }
          if ([...per.values()].some((c) => c < FIELD_MIN)) fits = false;
        }
        if (size >= 5 && seq.every((x) => x >= 1)) padded = true;
        // inside a longer stretch: a padded piece, or pieces split by one and
        // the same word each time ("w1 w2 w3 w4 and w5 ... and ..."): the
        // evasion's own sign, which the prose around it does not take
        // or by single unlisted words of any kind ("... year um. wave ... uh.
        // legal ...") when the pieces are few and each three words or more
        minPiece = Math.min(minPiece, size);
        // Over a post's fields joined, one break alone is a separator only
        // when the words come from two fields, when it is a whole field of
        // its own ("Jane"), or when it falls between two fields that give
        // three words or more each: one word of an ordinary field between
        // the parts ("hello there, see you") is none.
        const oneBreak = () => {
          const per = new Map();
          for (const i of L) { const f = fieldOf(i); per.set(f, (per.get(f) || 0) + 1); }
          if (per.size === 2) return true;
          const b = L.findIndex((x, n) => n && x - L[n - 1] > 1);
          const f = fieldOf(L[b] - 1);
          if (f !== fieldOf(L[b - 1]) && f !== fieldOf(L[b])) return true;
          const x = fieldOf(L[b - 1]), y = fieldOf(L[b]);
          return x !== y && per.get(x) >= 3 && per.get(y) >= 3;
        };
        const sameSeparator = pieces > 1 && (pieces > 2 || !offs || oneBreak()) && breaksOne && (breakWords.size === 1 || (pieces <= PIECES && minPiece >= 3));
        if (fits && (inside || exactOnly.has(chain)) && !padded && !sameSeparator) fits = false;
        if (fits && size >= 2 && pieces <= PIECES && (W === 12 ? phraseChecksumOk : phraseChecksumOkN)(L.map((i) => words[i].w))) {
          // over a post's fields, each field's own words are masked, so an
          // ordinary field between the parts ("Jane Roe") stays as sent
          if (!offs) put(L[0], L[W - 1]);
          else {
            const own = new Map();
            for (const i of L) { const f = fieldOf(i); if (own.has(f)) own.get(f)[1] = i; else own.set(f, [i, i]); }
            for (const [a, b] of own.values()) put(a, b);
          }
        }
      }
    }
  }
  // One run: nothing stands between any two.
  for (let step = 1; step <= (runs.length === 1 ? 1 : fields ? 2 : 3); step++) for (let from = 0; from < step; from++) {
    let first = -1; // the run's first word
    let clear = 0; // the first word after the last pair with a listed word between
    const end = (last) => {
      const n = first < 0 ? 0 : (last - first) / step + 1;
      if (n >= 12) {
        if ((last - clear) / step + 1 >= 12) put(clear, last);
        const at = (k) => words[first + k * step].w;
        if (clear > first && (n >= PHRASE_SURE || Array.from({ length: n - 11 }, (_, k) => k).some((k) => phraseChecksumOk(Array.from({ length: 12 }, (_, x) => at(k + x)))))) put(first, last);
      }
      first = -1;
    };
    let i = from;
    for (; i < words.length; i += step) {
      if (!words[i].on) { end(i - step); continue; }
      if (first < 0) { first = clear = i; continue; }
      if (fields && step === 2 && i - first > 2 && words[i - 1].w !== words[i - 3].w) { end(i - 2); first = clear = i - 2; }
      let listed = false;
      for (let k = i - step + 1; k < i; k++) listed ||= words[k].on;
      if (!listed) continue;
      if ((i - step - clear) / step + 1 >= 12) put(clear, i - step);
      clear = i;
    }
    end(i - step);
  }
}
// A US social security number: 123-45-6789 or 123 45 6789 (one separator
// throughout, any separator of up to four characters); a bare 123456789, or
// nine digits in separated groups, only beside words that name it or in a
// field named for it (`cued`), so an ordinary nine-digit order or account
// number is kept.
const SSN_BARE_G = new RegExp(SSN_BARE_RE.source, "g");
function ssnSpans(v, groups, cued, out) {
  if (cued) for (const m of v.matchAll(SSN_BARE_G)) out.push([m.index, m.index + m[0].length, "ssn", "a social security number"]);
  ssnGroupSpans(v, groups, cued, out);
}
/** Everything a value holds that is masked, as spans [start, end, kind,
 *  what] over `v` (already read through the rules' fold). `cued`: the value
 *  or its field's name names an SSN. */
function findInValue(v, { cued = false } = {}) {
  const groups = digitGroups(v), out = [];
  for (const [a, b] of cardSpans(v, groups)) out.push([a, b, "card_number", "a payment card number"]);
  ssnSpans(v, groups, cued || SSN_CONTEXT_RE.test(v), out);
  armorSpans(v, out);
  walletKeySpans(v, out);
  hexPieceSpans(v, out);
  hexRunSpans(v, out);
  b58PieceSpans(v, out);
  b58RunSpans(v, out);
  phraseSpans(v, out);
  return out;
}
/** What a posted value holds that is masked other than a card, in the
 *  reader's words ("a social security number", "a private key", "a wallet
 *  secret key", "a wallet recovery phrase"), or null. Nothing is refused for
 *  it: screenPost masks it. `fieldName` is the field it was posted in. */
export function credentialValueRule(value, { fieldName = "" } = {}) {
  const v = foldedWithPlaces(value).text;
  const hit = findInValue(v, { cued: SSN_CONTEXT_RE.test(nameWords(fieldName).join(" ")) }).find((s) => s[2] !== "card_number");
  return hit ? hit[3] : null;
}
// Between two fields' values when the rules read a post whole: one space, a
// boundary for words and keys, and a separator the card and SSN rules read, so
// a card in four fields of four digits reads as "4111 1111 1111 1111".
export const POST_JOIN = " ";
// THE WHOLE POST, ONE METHOD. The inbox's owner lays out the fields and the
// visitor writes words beside the parts, so a split value is read the same way
// for every kind: each field's text (already folded) gives its PARTS, the runs
// of one material in it with their places (digits; hex; base58; listed words),
// whatever text stands around them; acrossFields picks parts in field order,
// one per field; the kind's own check reads the picked parts glued together;
// and only the parts' own places are masked. A BOX (a field that is all of the
// material) is never passed over between two picked parts; a part with text
// beside it may be, so a decoy field does not hide the value.
// - phrase: every word of a field that holds listed (BIP-39) words only, and
//   the longest run of PHRASE_RUN_MIN or more listed words of any other
//   field, counted together wherever the fields stand; twelve or more is a
//   phrase. Prose often holds three or four listed words in a row and rarely
//   five, so a shorter run beside other words is not counted.
// - card: parts that join to 13 to 19 digits passing the card check, laid out
//   the way card boxes are (cardWindow): a card's printed groups (fours, the
//   last one to four digits, or 4-6-5 and 4-6-4); boxes of one size of one to
//   four digits (3-3-3-3-4); or any sizes side by side (8+8, 2-6-4-4), except
//   a PAIR holding a contact's own field (a phone written as one, a date, a
//   zip) whose digits are no issuer's number (CARD_ISSUERS, ISSUER_RANGES).
//   Parts apart from each other, or the last one first, are held to more
//   (cardApart), so a street number and a phone are not read as a card.
// - SSN: parts whose groups are 3, 2 and 4 and pass the SSN checks. A box
//   may hold one letter, as a separator may; more text, a field
//   between and any order only in a post that names an SSN, so "Apt 123" beside "45" and "1234 Main St" is kept.
// - key: parts that glue into 64 hex digits, or into a base58 token that
//   decodes to 64 bytes: whole boxes side by side, and parts of at least
//   HEX_PART_MIN or B58_PART_MIN characters with any field between them.
// Bounded: at most MAX_FIELDS fields, a few parts from each, and a pick holds
// at most 19 digits, or four long key parts.
const WORD_RE = /\p{L}+/gu;
// All digits: no letter and at least one digit. Two linear scans (one
// pattern with a digit between two open runs backtracks on a long field).
const LETTER_RE = /\p{L}/u;
const digitField = (v) => !LETTER_RE.test(v) && /[0-9]/.test(v);
const HEX_FIELD_RE = /^(?:0x)?[0-9a-f]+$/i;
const B58_FIELD_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;
const PHRASE_RUN_MIN = 5;
/** Every pick of two or more parts in field order, at most one per field,
 *  whose sizes add up to `min` to `cap`, the first one passing `first`, handed to `visit` (the array is
 *  reused). `parts` are in field order, each { index, size, box, mid }: a pick
 *  never passes over a `box`, and only a part with `mid` has parts on both sides. */
function acrossFields(parts, { cap, min = 0, most = Infinity, first = () => true }, visit) {
  const fields = [];
  for (const p of parts) { if (fields.length && fields[fields.length - 1][0].index === p.index) fields[fields.length - 1].push(p); else fields.push([p]); }
  const w = [];
  const from = (f, size) => {
    for (let g = f; g < fields.length; g++) {
      for (const p of fields[g]) {
        if (size + p.size > cap || (!w.length && !first(p))) continue;
        w.push(p);
        const total = size + p.size;
        if (w.length > 1 && total >= min) visit(w);
        if (w.length < most && total < cap && (w.length === 1 || p.mid)) from(g + 1, total);
        w.pop();
      }
      if (w.length && fields[g][0].box) break;
    }
  };
  from(0, 0);
}
// A card's printed groups: fours with a last group of one to four, or 4-6-5 and 4-6-4.
const cardPrintGroups = (g) => g.slice(0, -1).every((x) => x.length === 4) && g[g.length - 1].length <= 4
  || (g.length === 3 && g[0].length === 4 && g[1].length === 6 && (g[2].length === 5 || g[2].length === 4));
// Card boxes of one size: every field but the last one size of one to four digits, the last one to four (3-3-3-3-4).
const sameSizeBoxes = (sizes) => sizes[0] <= 4 && sizes.slice(0, -1).every((n) => n === sizes[0]) && sizes[sizes.length - 1] <= 4;
// A field whose own value is a phone written as one (10 digits, or 11 after a
// 1, with an area code that does not start with 0 or 1, its groups set off)
// or a date with separators ("marked"), or a zip (5 or 9 digits, "bare"):
// read beside another field, it is that, not a card's part.
const DATE_SHAPE_RE = /^\s*(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.](?:\d{2}|\d{4}))\s*$/;
const contactShaped = (v, d) => ((d.length === 10 && /^[2-9]/.test(d)) || (d.length === 11 && /^1[2-9]/.test(d))) && PHONE_MARKED_RE.test(v.trim()) || DATE_SHAPE_RE.test(v) ? "marked"
  : (d.length === 5 || d.length === 9) && !/^000/.test(d) ? "bare" : null;
// A phone written as one: its groups set off (parentheses, a dash, a dot, a
// space, a leading +). Ten or eleven bare digits are as much a card box.
const PHONE_MARKED_RE = /[()\-.\s+]/;
// An issuer's number: the prefix ranges and lengths card networks publish
// (Visa, Mastercard, American Express, Discover, JCB, Diners Club, UnionPay,
// Maestro, Mir, RuPay, Elo, Verve). A pair of boxes is never excused when its
// digits are one of these (pairExcused). RuPay: 60, 65, 81, 82, 508 and the
// JCB co-branded 353 and 356, 16 digits. Elo and Verve: their published
// six-digit ranges (ISSUER_RANGES), 16 digits (Verve also 18 and 19).
const CARD_ISSUERS = [
  [/^4/, [13, 16, 19]],
  [/^(?:5[1-5]|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/, [16]],
  [/^3[47]/, [15]],
  [/^(?:6011|64[4-9]|65)/, [16, 17, 18, 19]],
  [/^35(?:2[89]|[3-8]\d)/, [16, 17, 18, 19]],
  [/^3(?:0[0-5]|09|[689])/, [14, 15, 16, 17, 18, 19]],
  [/^62/, [16, 17, 18, 19]],
  [/^(?:5018|5020|5038|5893|6304|6759|676[1-3])/, [13, 14, 15, 16, 17, 18, 19]],
  [/^220[0-4]/, [16, 17, 18, 19]],
  [/^(?:60|65|81|82|508|353|356)/, [16]],
];
// Six-digit ranges, as [first, last] (one number when first is last).
const ISSUER_RANGES = [
  // Elo
  [[401178, 401179, 438935, 457631, 457632, 431274, 451416, 457393, 504175, [506699, 506778], [509000, 509999], 627780, 636297, 636368,
    [650031, 650033], [650035, 650051], [650057, 650081], [650405, 650439], [650485, 650538], [650541, 650598], [650700, 650718],
    [650720, 650727], [650901, 650978], [651652, 651679], [651680, 651704], [655000, 655019], [655021, 655058]], [16]],
  // Verve
  [[[506099, 506198], [507865, 507964], [650002, 650027]], [16, 18, 19]],
];
const inRanges = (head, ranges) => ranges.some((r) => (Array.isArray(r) ? head >= r[0] && head <= r[1] : head === r));
export const issuerNumber = (d) => CARD_ISSUERS.some(([re, lengths]) => lengths.includes(d.length) && re.test(d))
  || ISSUER_RANGES.some(([ranges, lengths]) => lengths.includes(d.length) && inRanges(Number(d.slice(0, 6)), ranges));
// Whether a PAIR of adjacent boxes whose digits pass the card check is a
// contact's fields, the one excuse the card read admits (a window of three
// or more adjacent boxes that passes the check is a card, whatever its boxes'
// shapes): one of the two boxes is a contact's own field (contactShaped: a
// phone written as one, a date with separators, a zip of 5 or 9 digits; ten
// bare digits are as much a card box as a phone). An issuer's number
// (CARD_ISSUERS, ISSUER_RANGES) is never excused, whatever its boxes: such a
// pair is masked, the cost of a zip or phone beside a number that makes one.
function pairExcused(w, d) {
  if (w.length !== 2 || issuerNumber(d)) return false;
  return w.some((p) => p.contact !== null);
}
// The digit parts of a post. An all-digit field (any separators, no letter) is
// a box. A field with letters and digits gives its chains, the digit groups no
// letter and no long gap parts ("card 4111 1111 please"), of `min` to 19
// digits: its first two and its last, so a long text adds a bounded few.
// `head` and `tail`: no letter stands before, or after, the chain in its field.
// "v1", "Plan 2" and "12 Elm St" hold fewer than END_DIGITS_MIN digits and add
// no card part, so they never separate two boxes.
const END_DIGITS_MIN = 4;
function digitChains(v, index, min) {
  const chains = [];
  for (const g of digitGroups(v)) {
    const last = chains[chains.length - 1];
    if (last && g.gap !== null && !LETTER_RE.test(g.gap)) last.push(g); else chains.push([g]);
  }
  const firstLetter = v.search(LETTER_RE);
  const parts = chains.map((gs, i) => {
    const groups = gs.map((g) => g.digits), d = groups.join(""), span = [gs[0].start, gs[gs.length - 1].end];
    return { index, groups, size: d.length, span, box: false, mid: chains.length === 1, head: i === 0 && firstLetter > span[0], tail: i === chains.length - 1 && !LETTER_RE.test(v.slice(span[1])) };
  }).filter((p) => p.size >= min && p.size <= 19);
  const few = parts.length > 3 ? [parts[0], parts[1], parts[parts.length - 1]] : parts;
  for (const p of few) { p.contact = contactShaped(v.slice(p.span[0], p.span[1]), p.groups.join("")); p.phone = phoneLike(v, p); }
  return few;
}
// A phone in a field that also holds text, or beside one: ten digits in one
// run that are a US number, or a number written with its country code.
const phoneLike = (v, p) => (p.groups.length === 1 && /^1?[2-9]\d{2}[2-9]\d{6}$/.test(p.groups[0])) || v[p.span[0] - 1] === "+";
/** A post's digit parts in field order; `mixed(v)`: whether a field with a letter adds its chains. */
function digitPartsOf(values, { min = END_DIGITS_MIN, mixed = () => true } = {}) {
  const parts = [];
  values.forEach((v, index) => {
    if (!/[0-9]/.test(v)) return;
    if (!digitField(v)) { if (mixed(v)) pushAll(parts, digitChains(v, index, min)); return; }
    const groups = v.match(/[0-9]+/g), d = groups.join(""), p = { index, groups, size: d.length, contact: contactShaped(v, d), span: digitExtent(v), box: true, mid: true };
    p.phone = phoneLike(v, p);
    parts.push(p);
  });
  return parts;
}
// Whether a window of parts whose digits pass the card check is a card: its
// groups are a card's printed groups, its boxes are of one size, or it is
// not a pair a contact's field excuses (pairExcused). A box shaped like an
// amount excuses nothing.
function cardWindow(w) {
  const g = w.flatMap((p) => p.groups), d = g.join(""), n = w.length - 1;
  // Text stands only before the first part and after the last.
  if (!w.every((p, i) => p.box || (i === 0 && p.tail) || (i === n && p.head)) || !cardDigits(d)) return false;
  return cardPrintGroups(g) || sameSizeBoxes(w.map((p) => p.size)) || !pairExcused(w, d);
}
// Parts that are not side by side: text where the card would go on ("4111
// 1111 is my card", then "1111 1111"), a field with a number of its own
// between, or the last part first. They are read as one card only when the
// digits are an issuer's number and they are laid out as a card's groups or as two halves of eight.
// A contact's own number (a phone, a date, a zip) is never such a part.
// With no other number between them (`next`), two parts in order, one with
// text beside it, may be of any sizes; the halves are read last one first
// only then, so a form with several order numbers is not read in every pairing.
function cardApart(w, inOrder) {
  let sum = 0, after = 0; // the Luhn sum from the last part back, before any text is built
  for (let i = w.length - 1; i >= 0; i--) { sum += w[i].luhn[after % 2]; after += w[i].size; }
  if (sum % 10) return false;
  const g = w.flatMap((p) => p.groups), d = g.join("");
  const next = w.length === 2 && Math.abs(w[0].field - w[1].field) === 1;
  const halves = w.length === 2 && w[0].size === 8 && w[1].size === 8;
  const laidOut = cardPrintGroups(g) || (inOrder ? halves || (next && w.some((p) => p.text)) : halves && next);
  return laidOut && issuerNumber(d) && cardDigits(d);
}
/** The card parts of a post split across fields, as a map of field index to
 *  spans [start, end, "card_number"]. `values` are already read through the
 *  rules' fold, in the inbox's field order. */
function cardPartSpans(values) {
  const hits = new Map();
  const hit = (w) => { for (const p of w) { if (!hits.has(p.index)) hits.set(p.index, []); hits.get(p.index).push([p.span[0], p.span[1], "card_number"]); } };
  const parts = digitPartsOf(values);
  const card = { cap: 19, min: 13, first: (p) => cardLead({ digits: p.groups[0] }) };
  acrossFields(parts, card, (w) => { if (cardWindow(w)) hit(w); });
  const fields = [...new Set(parts.map((p) => p.index))]; // those that hold digits
  const apart = parts.filter((p) => p.size >= END_DIGITS_MIN && p.contact === null && !p.phone).map((p) => ({ ...p, box: false, text: !p.box, field: fields.indexOf(p.index), luhn: [luhnSum(p.groups.join("")), luhnSum(p.groups.join("") + "0")] }));
  acrossFields(apart, { ...card, most: 4 }, (w) => { if (cardApart(w, true)) hit(w); });
  acrossFields(apart.toReversed(), { ...card, most: 4 }, (w) => { if (cardApart(w, false)) hit(w); });
  return hits;
}
/** The indexes of the fields that hold part of a card split across fields (cardPartSpans). */
export const cardPartFields = (values) => new Set(cardPartSpans(values).keys());
// The extent of a field's text without its surrounding spaces.
const trimmedExtent = (v) => { const a = v.search(/\S/); if (a < 0) return null; let b = v.length; while (b > a && /\s/.test(v[b - 1])) b--; return [a, b]; };
// The longest of a field's runs, as { n, spans }: every run of that length is
// a place, since nothing tells two runs of one length apart.
function longest(runs) {
  const n = runs.reduce((m, r) => Math.max(m, r.n), 0);
  return { n, spans: runs.filter((r) => r.n === n).map((r) => r.span) };
}
// A field's listed words: all of them when every word is on the BIP-39 list,
// else its longest run of at least PHRASE_RUN_MIN.
function phrasePart(v) {
  const runs = [];
  let all = true, run = null;
  for (const m of v.toLowerCase().matchAll(WORD_RE)) {
    if (!BIP39_ENGLISH_SET.has(m[0])) { all = false; run = null; continue; }
    const end = m.index + m[0].length;
    if (run) { run.n++; run.span[1] = end; } else runs.push(run = { n: 1, span: [m.index, end] });
  }
  const best = longest(runs);
  return all || best.n >= PHRASE_RUN_MIN ? best : { n: 0, spans: [] };
}
// The longest run of a key's alphabet in each field (`re`: at least so many
// characters), whatever text stands around it.
function longestRuns(values, re) {
  const parts = [];
  values.forEach((v, index) => {
    const { n, spans } = longest([...v.matchAll(re)].map((m) => ({ n: m[0].length, span: [m.index, m.index + m[0].length] })));
    if (n) parts.push({ index, t: v.slice(...spans[0]), size: n, spans, box: false, mid: true });
  });
  return parts;
}
/** The other parts of a post (see THE WHOLE POST), handed to `put` as (index, span). */
function otherPartSpans(values, put) {
  const words = values.map(phrasePart);
  if (words.reduce((n, w) => n + w.n, 0) >= 12) words.forEach((w, i) => { for (const [a, b] of w.spans) put(i, [a, b, "recovery_phrase", "a wallet recovery phrase"]); });
  const cued = values.some((v) => SSN_CONTEXT_RE.test(v));
  const letters = (v) => (v.match(/\p{L}/gu) || []).length;
  const digits = digitPartsOf(values, { min: 2, mixed: (v) => cued || letters(v) <= 1 }).map((p) => (cued ? { ...p, box: false } : p));
  acrossFields(digits, { cap: 9, min: 9, most: 3 }, (w) => {
    const g = w.flatMap((p) => p.groups);
    // Last part first, when the four digits are no year; any order in a post that names an SSN.
    const t = cued ? [3, 2, 4].map((n) => g.find((x) => x.length === n) || "") : g[0].length === 4 && !/^(?:19|20)/.test(g[0]) ? [...g].reverse() : g;
    if (g.length === 3 && ssnDigits(t[0], t[1], t[2])) for (const p of w) put(p.index, [p.span[0], p.span[1], "ssn", "a social security number"]);
  });
  // Whole boxes side by side, read twice: every field of the alphabet, and
  // only those holding a digit, so a word of the alphabet the owner or the
  // visitor puts between the parts ("Jo", "Dee", "face") does not hide them.
  // Then the long parts of any field, with any field between them.
  const boxes = (test, strip) => {
    const all = values.map((v, index) => ({ index, t: v.trim(), spans: [trimmedExtent(v)], box: true, mid: true })).filter((p) => test(p.t)).map((p) => { const t = strip(p.t); return { ...p, t, size: t.length }; });
    return [all, all.filter((p) => /[0-9]/.test(p.t))];
  };
  const keyOf = (w) => { for (const p of w) if (!p.put) { p.put = true; for (const [a, b] of p.spans) put(p.index, [a, b, "private_key", "a wallet secret key"]); } };
  const glued = (w) => w.map((p) => p.t).join("");
  const sizeOf = (w) => w.reduce((n, p) => n + p.size, 0);
  for (const parts of boxes((t) => HEX_FIELD_RE.test(t), (t) => t.replace(/^0x/i, ""))) acrossFields(parts, { cap: 64, min: 64 }, (w) => { if (sizeOf(w) === 64) keyOf(w); });
  acrossFields(longestRuns(values, HEX_RUN_G), { cap: 64, min: 64, most: KEY_PARTS_MAX }, (w) => { if (sizeOf(w) === 64 && /[a-f]/i.test(glued(w))) keyOf(w); });
  const b58Key = (w) => { if (sizeOf(w) >= 80 && !w.every((p) => p.put) && b58KeyParts(w.map((p) => p.t))) keyOf(w); };
  for (const parts of boxes((t) => B58_FIELD_RE.test(t), (t) => t)) acrossFields(parts, { cap: 90, min: 80 }, b58Key);
  acrossFields(longestRuns(values, B58_RUN_G), { cap: 90, min: 80, most: KEY_PARTS_MAX }, b58Key);
}
/** The parts of a post's fields that are masked when read together, as a
 *  map of field index to spans [start, end, kind, what]: every value in the
 *  inbox's field order joined with POST_JOIN and read by the key, armor and
 *  phrase readers (a value split across neighboring fields), and joined with
 *  nothing by the key reader (a hex or base58 key cut into fields); then the
 *  parts read by shape (cardPartSpans, otherPartSpans), so an ordinary field
 *  placed between the parts does not hide them. `values` are already read
 *  through the rules' fold. Bounded: at most MAX_FIELDS values of at most
 *  MAX_FIELD_CHARS each, and every reader is linear in the text. */
function postSpans(values) {
  const add = new Map();
  const put = (i, span) => { if (!add.has(i)) add.set(i, []); add.get(i).push(span); };
  for (const sep of [POST_JOIN, ""]) {
    const offs = [];
    let o = 0;
    for (const v of values) { offs.push(o); o += v.length + sep.length; }
    const joined = values.join(sep), found = [];
    if (sep) { armorSpans(joined, found); phraseSpans(joined, found, { fields: true, offs }); }
    walletKeySpans(joined, found);
    for (const [a, b, kind, what] of found) {
      const cut = [];
      values.forEach((v, i) => { const s = Math.max(a, offs[i]), e = Math.min(b, offs[i] + v.length); if (s < e) cut.push([i, s - offs[i], e - offs[i]]); });
      // An address at the end of one field and one at the start of the next are no key.
      const pieces = cut.map(([i, s, e]) => values[i].slice(s, e));
      if (pieces.length === 2 && pieces.every(isAddress) && !b58KeyParts(pieces)) continue;
      for (const [i, s, e] of cut) put(i, [s, e, kind, what]);
    }
  }
  for (const [i, spans] of cardPartSpans(values)) for (const s of spans) put(i, [...s, "a payment card number"]);
  otherPartSpans(values, put);
  return add;
}
/** What the parts of a post hold that is masked other than a card, in the
 *  reader's words, or null (see postSpans). `values` are already read
 *  through the rules' fold. */
export function credentialPartsRule(values) {
  let what = null;
  otherPartSpans(values, (_, s) => { what ||= s[3]; });
  return what;
}

// ---- masked, never refused -------------------------------------------------
// A post is never refused for what it holds (the owner's rule): a card
// number, a US social security number, a private or wallet key, or a
// recovery phrase, in one field or split across fields, is replaced by the
// mask that names its kind (MASKS) before the post is stored, and the post
// is delivered; its confirmation names what was removed (removedNote). The
// rest of the text is kept as the visitor wrote it.
//   - one field: findInValue on the value read through the rules' fold, each
//     span mapped back to the characters the visitor sent (every character of
//     the value knows its place: foldedWithPlaces);
//   - across fields: postSpans.
// Each read repeats on what the masks leave (a mask reads as one space, a
// separator, so two halves around a masked decoy are read as one), until
// nothing more is found: in a field at most FIELD_PASSES times, then the
// whole field is masked; across fields at most once per field and twice
// more, then every field still read is masked whole. A mask typed by a
// visitor reads as a mask too, and is kept as typed.
export const MASKS = Object.freeze({
  card_number: "[removed: looked like a card number]",
  ssn: "[removed: looked like a Social Security number]",
  private_key: "[removed: looked like a private key]",
  recovery_phrase: "[removed: looked like a recovery phrase]",
});
const KIND_WORDS = { card_number: "a card number", ssn: "a Social Security number", private_key: "a private key", recovery_phrase: "a recovery phrase" };
const KINDS = Object.keys(MASKS);
// Where two masks of different kinds overlap, the one listed first here names it.
const KIND_RANK = { private_key: 4, recovery_phrase: 3, ssn: 2, card_number: 1 };
export const CARD_MASK = MASKS.card_number;
/** The line a confirmation carries naming what a post had removed (kinds of MASKS, in any order). */
export function removedNote(kinds) {
  const words = KINDS.filter((k) => kinds.includes(k)).map((k) => KIND_WORDS[k]);
  if (!words.length) return "";
  const list = words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  return `Text that looked like ${list} was removed before your message was stored.`;
}
export const CARD_MASK_NOTE = removedNote(["card_number"]);
const FIELD_PASSES = 8;
// Letters of other scripts that read as Latin ones (Cyrillic, Greek): a key,
// a phrase or a hex digit written with them is read as written in Latin.
const CONFUSABLE = new Map(Object.entries({
  "а": "a", "в": "b", "е": "e", "ё": "e", "і": "i", "ї": "i", "ј": "j", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w", "ɡ": "g",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "І": "I", "Ј": "J", "Ѕ": "S", "У": "Y",
  "α": "a", "ο": "o", "ν": "v", "ι": "i", "κ": "k", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ε": "e",
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X", "օ": "o",
}));
const CONFUSABLE_RE = new RegExp(`[${[...CONFUSABLE.keys()].join("")}]`, "gu");
const unconfuse = (s) => s.replace(CONFUSABLE_RE, (c) => CONFUSABLE.get(c));
// One code point as the rules read it, the same steps as valueForRules.
const foldCache = new Map();
function foldChar(ch) {
  const c = ch.charCodeAt(0);
  if (ch.length === 1 && c < 0x80) return c === 9 ? " " : ch;
  let f = foldCache.get(ch);
  if (f === undefined) {
    f = foldText(ch);
    if (foldCache.size < 4096) foldCache.set(ch, f);
  }
  return f;
}
const MASK_ENTRIES = Object.entries(MASKS);
/** A value read through the rules' fold, each folded character with the
 *  range [st, en) of the characters it came from, and the kind of the mask
 *  it is (null when it is none). `kinds`: the masks this read made. */
function foldedWithPlaces(value) {
  const src = String(value ?? "");
  const t = [], st = [], en = [], mk = [];
  let i = 0;
  while (i < src.length) {
    if (src.charCodeAt(i) === 91) {
      const typed = MASK_ENTRIES.find(([, m]) => src.startsWith(m, i));
      if (typed) { t.push(" "); st.push(i); en.push(i + typed[1].length); mk.push(typed[0]); i += typed[1].length; continue; }
    }
    const cp = src.codePointAt(i), ch = String.fromCodePoint(cp), n = ch.length;
    // One cell per UTF-16 unit of the folded text, the unit every finder's
    // place is counted in (a character past U+FFFF is two).
    const folded = foldChar(ch);
    for (let k = 0; k < folded.length; k++) { t.push(folded[k]); st.push(i); en.push(i + n); mk.push(null); }
    i += n;
  }
  return { src, text: t.join(""), t, st, en, mk, kinds: new Set() };
}
// The folded value with `spans` [start, end, kind] (folded places, widened to
// whole source characters and to a mask of the same kind beside them,
// overlapping ones merged under the kind KIND_RANK lists first) each made one mask.
function maskFolded(f, spans) {
  const wide = spans.map(([a0, b0, kind]) => {
    let a = a0, b = b0;
    while (a > 0 && (f.st[a - 1] === f.st[a] || f.mk[a - 1] === kind)) a--;
    while (b < f.t.length && (f.st[b] === f.st[b - 1] || f.mk[b] === kind)) b++;
    return [a, b, kind];
  }).sort((x, y) => x[0] - y[0]);
  const keep = [];
  for (const s of wide) {
    const last = keep[keep.length - 1];
    if (last && s[0] < last[1]) { last[1] = Math.max(last[1], s[1]); if (KIND_RANK[s[2]] > KIND_RANK[last[2]]) last[2] = s[2]; } else keep.push([...s]);
  }
  const t = [], st = [], en = [], mk = [], kinds = new Set(f.kinds);
  let k = 0;
  for (let i = 0; i < f.t.length;) {
    if (k < keep.length && i === keep[k][0]) {
      const [a, b, kind] = keep[k++];
      t.push(" "); st.push(f.st[a]); en.push(f.en[b - 1]); mk.push(kind); kinds.add(kind);
      i = b;
      continue;
    }
    t.push(f.t[i]); st.push(f.st[i]); en.push(f.en[i]); mk.push(f.mk[i]); i++;
  }
  return { src: f.src, text: t.join(""), t, st, en, mk, kinds };
}
// The source text with every mask written as its kind's mask; every
// character the fold dropped outside a mask (a zero-width space) is kept as
// it was sent.
function unfold(f) {
  let out = "", pos = 0;
  for (let i = 0; i < f.t.length; i++) {
    if (f.mk[i]) { if (f.st[i] > pos) out += f.src.slice(pos, f.st[i]); out += MASKS[f.mk[i]]; pos = Math.max(pos, f.en[i]); continue; }
    if (f.st[i] < pos) continue;
    out += f.src.slice(pos, f.en[i]);
    pos = f.en[i];
  }
  return out + f.src.slice(pos);
}
// A field this read masked (a mask the visitor typed is kept as typed and is not one).
const anyMask = (f) => f.kinds.size > 0;
// The digit groups a card or SSN mask touches: from each such mask, every
// group joined to it (by a separator of up to four characters with a letter
// at most, the space a mask reads as included) and every group joined to
// those, either way. A card's digits left on each side of a decoy card, or
// an expiry or code written on to a card, go with it; a word of two letters
// or more stops it.
const DIGIT_KINDS = new Set(["card_number", "ssn"]);
function maskReach(f) {
  const text = f.text, groups = digitGroups(text), spans = [];
  if (!groups.length) return spans;
  // A number set off from an SSN by a space is its own (", 2 dependents").
  const joined = (a, b, kind) => a === b || (isSeparator(text.slice(a, b)) && !(kind === "ssn" && /\s/.test(text.slice(a, b))));
  let gi = 0;
  for (let m = 0; m < f.mk.length; m++) {
    if (!DIGIT_KINDS.has(f.mk[m])) continue;
    while (gi < groups.length && groups[gi].end <= m) gi++;
    const l = gi - 1;
    if (l >= 0 && joined(groups[l].end, m, f.mk[m])) {
      let a = l;
      while (a > 0 && groups[a].gap !== null) a--;
      spans.push([groups[a].start, m + 1, f.mk[m]]);
    }
    const r = gi;
    if (r < groups.length && joined(m + 1, groups[r].start, f.mk[m])) {
      let b = r;
      while (b + 1 < groups.length && groups[b + 1].gap !== null) b++;
      spans.push([m, groups[b].end, f.mk[m]]);
    }
  }
  return spans;
}
const topKind = (spans) => spans.reduce((k, s) => (KIND_RANK[s[2]] > KIND_RANK[k] ? s[2] : k), spans[0][2]);
// One field's masks, read again on what the masks leave.
function maskField(f, cued) {
  for (let pass = 0; pass < FIELD_PASSES; pass++) {
    const spans = findInValue(f.text, { cued });
    if (anyMask(f)) pushAll(spans, maskReach(f));
    if (!spans.length) return f;
    f = maskFolded(f, spans);
  }
  const rest = findInValue(f.text, { cued });
  return rest.length ? maskFolded(f, [[0, f.t.length, topKind(rest)]]) : f;
}
// [first digit, last digit + 1] of a folded text (the whole text when it has none).
function digitExtent(text) {
  let a = text.search(/[0-9]/), b = text.length;
  if (a < 0) return [0, text.length];
  while (b > a && !/[0-9]/.test(text[b - 1])) b--;
  return [a, b];
}
/** One value with everything masked that it holds on its own. `fieldName`
 *  is the field it was posted in. */
export function maskValue(value, { fieldName = "" } = {}) {
  const f = maskField(foldedWithPlaces(value), SSN_CONTEXT_RE.test(nameWords(fieldName).join(" ")));
  return anyMask(f) ? unfold(f) : String(value ?? "");
}
/** One value with every card in it masked (maskValue reads every kind). */
export const maskCardValue = (value) => maskValue(value);
/** True when a value holds a card number on its own. */
export const cardInValue = (value) => cardSpans(foldedWithPlaces(value).text).length > 0;
/** A post's values (in the inbox's field order; `names` its fields' names)
 *  with everything masked, in each field and across fields. `masked` is
 *  true when anything was; `kinds` lists the kinds, in MASKS order. */
export function maskPost(values, { names = [] } = {}) {
  const cuedName = values.map((_, i) => SSN_CONTEXT_RE.test(nameWords(names[i] || "").join(" ")));
  let fs = values.map((v) => foldedWithPlaces(v));
  // A key's parts are read across fields before any field is read alone: the
  // digits inside one hex half can pass the card check, and once they are
  // masked the half is no part of a key and the other half would be kept.
  for (const [i, spans] of postSpans(fs.map((f) => f.text))) {
    const keys = spans.filter((s) => s[2] === "private_key");
    if (keys.length) fs[i] = maskFolded(fs[i], keys);
  }
  let dirty = fs.map(() => true);
  const bound = values.length + 2;
  for (let pass = 0; ; pass++) {
    fs = fs.map((f, i) => (dirty[i] ? maskField(f, cuedName[i]) : f));
    const add = postSpans(fs.map((f) => f.text));
    if (!add.size) break;
    dirty = fs.map(() => false);
    let changed = false;
    for (const [i, spans] of add) {
      const before = fs[i].text;
      fs[i] = pass < bound ? maskFolded(fs[i], spans) : maskFolded(fs[i], [[0, fs[i].t.length, topKind(spans)]]);
      dirty[i] = true;
      if (fs[i].text !== before) changed = true;
    }
    if (!changed) break;
  }
  const kinds = KINDS.filter((k) => fs.some((f) => f.kinds.has(k)));
  return { values: fs.map((f, i) => (anyMask(f) ? unfold(f) : String(values[i] ?? ""))), masked: kinds.length > 0, kinds };
}
/** A post's values with every card masked (maskPost reads every kind). */
export const maskCardPost = (values, opts) => maskPost(values, opts);
/** What a whole post holds that is masked other than a card, in the words a
 *  confirmation uses ("a Social Security number" ...), or null. */
export function credentialPostRule(values, opts) {
  const k = maskPost(values, opts).kinds.find((x) => x !== "card_number");
  return k ? KIND_WORDS[k] : null;
}

// ---- keys ------------------------------------------------------------------

const derived = (label, env = process.env) => {
  const k = formInboxKeyOf(env);
  if (!k) throw bad("form inboxes are not configured on this server", 503, { notOffered: true });
  return createHmac("sha256", k).update(`agent402 form-inbox ${label} v1`).digest();
};
/** The owner's bot-check secret, encrypted for storage. */
export function sealSecret(secret, env = process.env) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", derived("turnstile", env), iv);
  const ct = Buffer.concat([c.update(String(secret), "utf8"), c.final()]);
  return { v: 1, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
export function openSecret(sealed, env = process.env) {
  const d = createDecipheriv("aes-256-gcm", derived("turnstile", env), Buffer.from(sealed.iv, "base64"));
  d.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(sealed.ct, "base64")), d.final()]).toString("utf8");
}
/** The network a visitor's address is counted under: an IPv6 address by its
 *  /48 (one tunnel or provider allocation holds 65,536 /64s, so a /64 key lets
 *  one poster multiply the per-address limits) and an IPv4 address by its /24
 *  (one host's or provider's block), the key the rate limiter's wide windows use. */
export function addressNetwork(ip) {
  return wideNetworkKey(limiterKey(String(ip || "")));
}
/** The network tag kept with a submission: 16 bits of a keyed hash of this
 *  inbox's id and the visitor's network. It counts one network's share of an
 *  inbox's places (MAX_POSTS_PER_NETWORK) and cannot name an address: keyed
 *  per inbox, and each of its 65,536 values stands for hundreds of networks. */
export function networkTag(id, ip, env = process.env) {
  return createHmac("sha256", derived("network-tag", env)).update(`${id}|${addressNetwork(ip)}`).digest("hex").slice(0, 4);
}
// A submission's tag given back to its inbox's count when it is deleted.
function releaseTags(rec, gone) {
  const nets = rec.nets;
  if (!nets || typeof nets !== "object") return;
  for (const s of gone) {
    const t = s && typeof s.nt === "string" ? s.nt : null;
    if (t && Object.hasOwn(nets, t)) { nets[t] -= 1; if (nets[t] <= 0) delete nets[t]; }
  }
}
/** A visitor's address as the rate windows key it: a keyed hash of its network, never the address. */
export function addressHash(ip, env = process.env) {
  return createHmac("sha256", derived("address", env)).update(addressNetwork(ip)).digest("hex").slice(0, 32);
}
const digestOf = (s) => createHash("sha256").update(String(s)).digest();
export const newReadKey = () => `${READ_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
// An inbox id is 16 random hex digits and an 8-digit tag keyed on
// FORM_INBOX_KEY, so a post to an id this server never made is refused
// before any store read (a flood of made-up ids costs no database turn).
const idTag = (head, env) => createHmac("sha256", derived("inbox-id", env)).update(head).digest("hex").slice(0, 8);
const newInboxId = (env = process.env) => { const head = randomBytes(8).toString("hex"); return `fi_${head}${idTag(head, env)}`; };
/** A tagged id no inbox holds yet (tests and the create path). */
export const newFormInboxId = (env = process.env) => newInboxId(env);
/** Whether `id` carries the tag this server's key gives the ids it makes. */
export function genuineInboxId(id, env = process.env) {
  const s = String(id);
  if (!ID_RE.test(s)) return false;
  return secretEqual(idTag(s.slice(3, 19), env), s.slice(19));
}
// A submission id starts with its time in ms, base 36; this process never
// gives two the same ms, so ids sort in arrival order and a cursor is stable.
let lastSubMs = 0;
const newSubId = (t) => { const ms = Math.max(Math.floor(t), lastSubMs + 1); lastSubMs = ms; return `${ms.toString(36).padStart(10, "0")}${randomBytes(6).toString("hex")}`; };
/** True when `key` is this inbox's read key (compared as digests, in constant time). */
export function readKeyMatches(inbox, key) {
  if (!inbox || typeof key !== "string" || !READ_KEY_RE.test(key) || typeof inbox.readKeyDigest !== "string") return false;
  return secretEqual(Buffer.from(inbox.readKeyDigest, "hex"), digestOf(key));
}
/** m***@example.com: enough for the owner to know which address, nothing more. */
export const maskEmail = (email) => { const [u, d] = String(email || "").split("@"); return u && d ? `${u.slice(0, 1)}***@${d}` : null; };

// ---- the inbox spec --------------------------------------------------------

const DOC_ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)*example\.(?:com|org|net)$/;
/** An origin from a caller: https only (http only for localhost), no path. */
export function cleanOrigin(raw) {
  let u;
  try { u = new URL(String(raw ?? "").trim()); } catch { return null; }
  if (u.username || u.password) return null;
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
  return u.origin;
}

/** The inbox an input asks for, checked; throws a 400 naming the field. */
export function parseInboxSpec(input) {
  const b = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const name = typeof b.name === "string" ? b.name.trim().slice(0, NAME_MAX_CHARS + 1) : "";
  if (name.length > NAME_MAX_CHARS) throw bad(`"name" is longer than ${NAME_MAX_CHARS} characters`);
  if (!Array.isArray(b.fields) || !b.fields.length) throw bad('"fields" is required: the form fields to keep, each { name, type }');
  if (b.fields.length > MAX_FIELDS) throw bad(`"fields" holds at most ${MAX_FIELDS} fields`);
  const fields = [];
  const seen = new Set();
  for (const [i, f] of b.fields.entries()) {
    const at = `fields[${i}]`;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad(`"${at}" must be an object { name, type }`);
    const fname = typeof f.name === "string" ? f.name.trim() : "";
    if (!FIELD_NAME_RE.test(fname)) throw bad(`"${at}.name" must start with a letter and hold letters, digits, _ . or - (64 at most)`);
    if (seen.has(fname.toLowerCase())) throw bad(`"${at}.name" repeats "${fname}"`);
    seen.add(fname.toLowerCase());
    if (fname === TURNSTILE_TOKEN_FIELD) throw bad(`"${at}.name" is the bot check's own field`);
    const type = f.type === undefined ? "text" : f.type;
    if (type === "password") throw bad(`"${at}": a password field is refused: a form inbox never stores credentials`, 400, { refusedField: fname });
    if (!FIELD_TYPES.includes(type)) throw bad(`"${at}.type" must be one of ${FIELD_TYPES.join(", ")}`);
    const rule = credentialFieldRule(fname);
    if (rule) throw bad(`"${at}.name" ("${fname}") asks for ${rule}: a form inbox never stores credentials, card data or government id numbers`, 400, { refusedField: fname });
    let maxLength = DEFAULT_FIELD_CHARS;
    if (f.maxLength !== undefined) {
      if (!Number.isInteger(f.maxLength) || f.maxLength < 1 || f.maxLength > MAX_FIELD_CHARS) throw bad(`"${at}.maxLength" must be a whole number from 1 to ${MAX_FIELD_CHARS}`);
      maxLength = f.maxLength;
    }
    const out = { name: fname, type, maxLength, required: f.required === true };
    if (type === "choice") {
      if (!Array.isArray(f.options) || !f.options.length || f.options.length > MAX_CHOICES || !f.options.every((o) => typeof o === "string" && o.length > 0 && o.length <= 200)) throw bad(`"${at}.options" must list 1 to ${MAX_CHOICES} choices (text, 200 characters at most)`);
      out.options = [...new Set(f.options)];
    }
    fields.push(out);
  }
  if (!Array.isArray(b.allowedOrigins) || !b.allowedOrigins.length) throw bad('"allowedOrigins" is required: the site origins whose pages post to the inbox, such as "https://example.com"');
  if (b.allowedOrigins.length > MAX_ORIGINS) throw bad(`"allowedOrigins" holds at most ${MAX_ORIGINS} origins`);
  const origins = [];
  for (const [i, o] of b.allowedOrigins.entries()) {
    const c = cleanOrigin(o);
    if (!c) throw bad(`"allowedOrigins[${i}]" must be an https origin with no path (http only for localhost)`);
    if (!origins.includes(c)) origins.push(c);
  }
  let retentionDays = DEFAULT_RETENTION_DAYS;
  if (b.retentionDays !== undefined) {
    if (!Number.isInteger(b.retentionDays) || b.retentionDays < 1 || b.retentionDays > MAX_RETENTION_DAYS) throw bad(`"retentionDays" must be a whole number from 1 to ${MAX_RETENTION_DAYS}`);
    retentionDays = b.retentionDays;
  }
  let honeypot = DEFAULT_HONEYPOT;
  if (b.honeypot !== undefined) {
    if (typeof b.honeypot !== "string" || (!FIELD_NAME_RE.test(b.honeypot) && b.honeypot !== DEFAULT_HONEYPOT)) throw bad('"honeypot" must be a field name');
    honeypot = b.honeypot;
  }
  if (seen.has(honeypot.toLowerCase())) throw bad('"honeypot" must not be one of the fields kept');
  let redirect = null;
  if (b.redirect !== undefined && b.redirect !== null && b.redirect !== "") {
    let u;
    try { u = new URL(String(b.redirect)); } catch { throw bad('"redirect" must be a page on one of the allowed origins'); }
    if (!origins.includes(u.origin) || u.username || u.password || String(b.redirect).length > 2048) throw bad('"redirect" must be a page on one of the allowed origins');
    redirect = u.href;
  }
  let turnstileSecret = null;
  if (b.turnstileSecret !== undefined && b.turnstileSecret !== null && b.turnstileSecret !== "") {
    if (typeof b.turnstileSecret !== "string" || !/^[A-Za-z0-9_.-]{20,200}$/.test(b.turnstileSecret)) throw bad('"turnstileSecret" must be the secret key of your Turnstile widget');
    turnstileSecret = b.turnstileSecret;
  }
  const digest = b.digest === undefined ? true : b.digest === true;
  if (b.digest !== undefined && typeof b.digest !== "boolean") throw bad('"digest" must be true or false');
  const webhook = parseWebhookUrl(b.webhookUrl);
  return { name: name || null, fields, allowedOrigins: origins, retentionDays, honeypot, redirect, turnstileSecret, digest, webhook };
}
/** True for an inbox spec whose every origin is a documentation host: answered in full, nothing stored. */
export const isDocumentationSpec = (spec) => spec.allowedOrigins.every((o) => DOC_ORIGIN.test(o));

// ---- one post --------------------------------------------------------------

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;
const TEL_RE = /^[0-9+().\s-]{3,32}$/;
/** The fields one post keeps, checked against the inbox's fields, with every
 *  card number, SSN, private or wallet key and recovery phrase masked
 *  (maskPost): `masked` is true when one was and `kinds` names them. Throws
 *  a 400 naming the field for a missing, mistyped or overlong value only;
 *  nothing is refused for what a value holds. */
export function screenPost(inbox, body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const kept = {};
  for (const f of inbox.fields) {
    let v = b[f.name];
    if (Array.isArray(v)) v = v[0];
    if (v === undefined || v === null || v === "") {
      if (f.required) throw bad(`"${f.name}" is required`, 400, { field: f.name });
      continue;
    }
    if (typeof v === "number" || typeof v === "boolean") v = String(v);
    if (typeof v !== "string") throw bad(`"${f.name}" must be text`, 400, { field: f.name });
    v = v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
    if (v.length > f.maxLength) throw bad(`"${f.name}" is longer than ${f.maxLength} characters`, 400, { field: f.name });
    if (f.type === "email" && !EMAIL_RE.test(v)) throw bad(`"${f.name}" must be an email address`, 400, { field: f.name });
    if (f.type === "number" && !(v.trim() !== "" && Number.isFinite(Number(v)))) throw bad(`"${f.name}" must be a number`, 400, { field: f.name });
    if (f.type === "url") { let u = null; try { u = new URL(v); } catch { /* below */ } if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) throw bad(`"${f.name}" must be an http or https address`, 400, { field: f.name }); }
    if (f.type === "tel" && !TEL_RE.test(v)) throw bad(`"${f.name}" must be a phone number`, 400, { field: f.name });
    if (f.type === "choice" && !f.options.includes(v)) throw bad(`"${f.name}" must be one of the listed choices`, 400, { field: f.name });
    if (f.type === "checkbox") v = "on";
    kept[f.name] = v;
  }
  if (!Object.keys(kept).length) throw bad("the post holds none of this form's fields", 400);
  // Masked, never refused: what is kept is what the masks leave.
  const names = Object.keys(kept);
  const { values, masked, kinds } = maskPost(Object.values(kept), { names });
  names.forEach((n, i) => { kept[n] = values[i]; });
  return { fields: kept, masked, kinds };
}
/** The fields one post keeps (masked); see screenPost. */
export const checkPost = (inbox, body) => screenPost(inbox, body).fields;
export const postBytes = (fields) => Buffer.byteLength(JSON.stringify(fields), "utf8");

/** CSV cell: quoted, and a value a spreadsheet would read as a formula is
 *  prefixed with '. A spreadsheet skips leading spaces and folds the
 *  full-width forms (＝＋－＠), so the first character that is not a space
 *  (any Unicode space, tab, CR or LF) decides, in either width. */
const FORMULA_LEAD_RE = /^[\t\r\n\p{Zs}\u200b\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r\n]/u;
export function csvCell(v) {
  let s = String(v ?? "");
  if (FORMULA_LEAD_RE.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/** The query parameter a redirect after a post carries when something was
 *  masked: the kinds (MASKS keys), comma separated, so the owner's page can
 *  tell the visitor what was removed. Added only then, so a page that does
 *  not read it is shown exactly as before. */
export const REMOVED_PARAM = "form_removed";
export function redirectWithRemoved(redirect, kinds) {
  if (!redirect || !kinds.length) return redirect;
  try { const u = new URL(redirect); u.searchParams.set(REMOVED_PARAM, kinds.join(",")); return u.href; } catch { return redirect; }
}
// The digest's line on masked posts: how many held each kind, never a value.
function removedDigestLine(removed) {
  const parts = KINDS.filter((k) => removed[k] > 0).map((k) => `${KIND_WORDS[k]} (${removed[k]})`);
  return parts.length ? `\n\nText was removed from some of them before they were stored, where it looked like ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}`}.` : "";
}

// ---- stores ----------------------------------------------------------------
// Both keep inbox records and, per inbox, its submissions in id order (an id
// starts with the time it was made, so id order is arrival order).

const INBOX_COLL = "form-inbox";
const subColl = (id) => `form-inbox-subs:${id}`;
const META_COLL = "form-inbox-meta";

export function createMemoryStore({ dir = null } = {}) {
  const inboxes = new Map();
  const subs = new Map(); // id -> array of { id, at, fields }, in id order
  let sweptAt = null; // this process's last finished sweep (a file store is one process's)
  const file = (id) => join(dir, `${id}.json`);
  const save = (id) => {
    if (!dir) return;
    const rec = inboxes.get(id);
    if (!rec) { try { unlinkSync(file(id)); } catch { /* gone */ } return; }
    ensurePrivateDir(dir);
    privateWriteAtomic(file(id), JSON.stringify({ inbox: rec, subs: subs.get(id) || [] }));
  };
  if (dir) {
    let names = [];
    try { names = readdirSync(dir); } catch { names = []; }
    for (const n of names) {
      const id = n.endsWith(".json") ? n.slice(0, -5) : "";
      if (!ID_RE.test(id)) continue;
      try { const d = JSON.parse(privateReadFile(file(id))); if (d?.inbox?.id === id) { inboxes.set(id, d.inbox); subs.set(id, Array.isArray(d.subs) ? d.subs : []); } } catch { /* unreadable: skipped */ }
    }
  }
  return {
    backend: dir ? "file" : "memory",
    async getInbox(id) { const r = inboxes.get(id); return r ? structuredClone(r) : null; },
    async putInbox(rec) { inboxes.set(rec.id, structuredClone(rec)); save(rec.id); return true; },
    // Count and write in one synchronous step, so no other create runs between them.
    async createUnderCaps(rec, { max, perOwner }) {
      if (inboxes.size >= max) return "server";
      let owned = 0;
      for (const r of inboxes.values()) if (r.owner === rec.owner) owned++;
      if (owned >= perOwner) return "owner";
      inboxes.set(rec.id, structuredClone(rec)); save(rec.id);
      return null;
    },
    async delInbox(id) { const had = inboxes.delete(id); subs.delete(id); save(id); return had; },
    async listInboxes() { return [...inboxes.values()].map((r) => structuredClone(r)); },
    async addSub(id, sub) { const list = subs.get(id) || []; let i = list.length; while (i > 0 && list[i - 1].id > sub.id) i--; list.splice(i, 0, structuredClone(sub)); subs.set(id, list); save(id); return true; },
    async pageSubs(id, { after = "", limit = PAGE_DEFAULT } = {}) { return (subs.get(id) || []).filter((s) => s.id > after).slice(0, limit).map((s) => structuredClone(s)); },
    async getSub(id, sid) { const s = (subs.get(id) || []).find((x) => x.id === sid); return s ? structuredClone(s) : null; },
    async delSub(id, sid) { const list = subs.get(id) || []; const i = list.findIndex((s) => s.id === sid); if (i < 0) return null; const [gone] = list.splice(i, 1); save(id); return gone; },
    async pruneSubs(id, before) { const list = subs.get(id) || []; const keep = list.filter((s) => s.at >= before); const gone = list.filter((s) => s.at < before); if (gone.length) { subs.set(id, keep); save(id); } return gone; },
    async countSubs(id) { return (subs.get(id) || []).length; },
    async hasInboxes() { return inboxes.size > 0; },
    async sweptAt() { return sweptAt; },
    async markSwept(t) { sweptAt = t; return true; },
  };
}

export function createPgStore() {
  const RT = () => `${stateDbSchema()}.records`;
  return {
    backend: "pg",
    async getInbox(id) { return ID_RE.test(id) ? records.get(INBOX_COLL, id) : null; },
    async putInbox(rec) { return records.put(INBOX_COLL, rec.id, rec); },
    // Count and insert under one transaction-scoped advisory lock, so creates
    // from every process (replicas, a deploy's overlap) take turns.
    async createUnderCaps(rec, { max, perOwner }) {
      return withStateTx(async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${INBOX_COLL}:create`]);
        const r = await c.query(`SELECT count(*)::bigint AS n, count(*) FILTER (WHERE body ->> 'owner' = $2)::bigint AS mine FROM ${RT()} WHERE collection = $1`, [INBOX_COLL, String(rec.owner)]);
        if (Number(r.rows[0].n) >= max) return "server";
        if (Number(r.rows[0].mine) >= perOwner) return "owner";
        await c.query(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb)`, [INBOX_COLL, rec.id, JSON.stringify(rec)]);
        return null;
      });
    },
    async delInbox(id) {
      await stateQuery(`DELETE FROM ${RT()} WHERE collection = $1`, [subColl(id)]);
      return records.del(INBOX_COLL, id);
    },
    async listInboxes() { return (await records.list(INBOX_COLL, { limit: 100_000 })).map((x) => x.body).filter(Boolean); },
    async addSub(id, sub) { return records.put(subColl(id), sub.id, sub); },
    async pageSubs(id, { after = "", limit = PAGE_DEFAULT } = {}) { return (await records.list(subColl(id), { after, limit })).map((x) => x.body).filter(Boolean); },
    async getSub(id, sid) { return records.get(subColl(id), sid); },
    async delSub(id, sid) {
      const r = await stateQuery(`DELETE FROM ${RT()} WHERE collection = $1 AND id = $2 RETURNING body`, [subColl(id), sid]);
      return r.rows[0]?.body || null;
    },
    async pruneSubs(id, before) {
      const r = await stateQuery(`DELETE FROM ${RT()} WHERE collection = $1 AND (body ->> 'at')::bigint < $2 RETURNING body`, [subColl(id), before]);
      return r.rows.map((x) => x.body);
    },
    async countSubs(id) { return records.count(subColl(id)); },
    async hasInboxes() { const r = await stateQuery(`SELECT 1 FROM ${RT()} WHERE collection = $1 LIMIT 1`, [INBOX_COLL]); return r.rows.length > 0; },
    async sweptAt() { const b = await records.get(META_COLL, "sweep"); return Number.isFinite(b?.at) ? b.at : null; },
    async markSwept(t) { return records.put(META_COLL, "sweep", { at: t }); },
  };
}

// ---- the inbox service -----------------------------------------------------

/** A sliding window per key, in this process (one bounded map per limit). */
function windowLimiter({ max, ms, maxKeys = 50_000, now }) {
  const m = new Map();
  return {
    take(key) {
      const t = now();
      let hits = m.get(key);
      if (!hits) { if (m.size >= maxKeys) m.delete(m.keys().next().value); hits = []; m.set(key, hits); }
      while (hits.length && hits[0] <= t - ms) hits.shift();
      if (hits.length >= max) return Math.max(1, Math.ceil((hits[0] + ms - t) / 1000));
      hits.push(t);
      return 0;
    },
    size: () => m.size,
    sweep() { const t = now(); for (const [k, hits] of m) { while (hits.length && hits[0] <= t - ms) hits.shift(); if (!hits.length) m.delete(k); } },
  };
}

/** The Turnstile verdict for one token: true, false, or throws (could not ask). The visitor's address is never sent. */
export async function verifyTurnstile({ secret, token, fetchImpl = fetch }) {
  const body = new URLSearchParams({ secret, response: token });
  const r = await fetchImpl(TURNSTILE_VERIFY_URL, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS), redirect: "error" });
  if (!r.ok) throw new Error(`bot check answered ${r.status}`);
  const j = await r.json();
  return j?.success === true;
}

export function createFormInboxes({
  store,
  now = () => Date.now(),
  env = process.env,
  baseUrl = "",
  ownerEmailOf = async () => null,
  sendEmail = async () => false,
  verifyBotCheck = verifyTurnstile,
  checkWebhookUrl = (url) => assertPublicUrl(url),
  sendWebhook = sendDelivery,
  hookInflight = createInflight(),
  log = console.warn,
} = {}) {
  if (!store) throw new Error("createFormInboxes needs a store");
  const addrMinute = windowLimiter({ max: PER_ADDRESS_PER_MINUTE, ms: 60_000, now });
  const addrDay = windowLimiter({ max: PER_ADDRESS_PER_DAY, ms: DAY_MS, now });
  const inboxMinute = windowLimiter({ max: PER_INBOX_PER_MINUTE, ms: 60_000, maxKeys: 10_000, now });
  const readMinute = windowLimiter({ max: READS_PER_MINUTE, ms: 60_000, maxKeys: 10_000, now });
  const counts = { posts: 0, masked: 0, maskedKinds: {}, honeypot: 0, botCheckFailed: 0, rateLimited: 0, full: 0, networkShare: 0, missCached: 0, hookDelivered: 0, hookRetried: 0, hookDropped: 0, hookOff: 0, hookDeferred: 0 };
  // Well-formed ids with no inbox, read a moment ago: a form address that
  // names nothing is answered from here, so repeated posts and preflights to
  // it do not each reach the store. An id is new when made (random), so no
  // inbox is created under an id remembered here; create() forgets it anyway.
  const misses = new Map(); // id -> when it was read missing
  /** The inbox at a form address, read once per request (the post and its CORS share it), or null. */
  async function lookup(id) {
    if (!genuineInboxId(id, env)) return null;
    const t = now();
    const m = misses.get(id);
    if (m !== undefined) {
      if (t - m < MISS_CACHE_MS && t >= m) { counts.missCached++; return null; }
      misses.delete(id);
    }
    const rec = await store.getInbox(id);
    if (!rec) {
      if (misses.size >= MISS_CACHE_MAX) misses.delete(misses.keys().next().value);
      misses.set(id, t);
    }
    return rec;
  }
  // One change to an inbox at a time in this process (its counters and its submissions move together).
  const chains = new Map();
  const serial = (id, fn) => {
    const prev = chains.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    chains.set(id, tail);
    tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
    return next;
  };
  const postUrlOf = (id) => `${baseUrl}${POST_PATH_PREFIX}${id}`;
  const apiUrlOf = (id) => `${baseUrl}/api/form-inbox/${id}`;
  const postsUntil = (rec) => rec.at + FORM_INBOX_DAYS * DAY_MS;
  const endsAt = (rec) => postsUntil(rec) + rec.retentionDays * DAY_MS;

  /** What the owner is told about an inbox (never the read key, the secret or the owner's key). */
  function shown(rec, { count = null } = {}) {
    return {
      id: rec.id,
      name: rec.name,
      postUrl: postUrlOf(rec.id),
      fields: rec.fields,
      allowedOrigins: rec.allowedOrigins,
      honeypot: rec.honeypot,
      redirect: rec.redirect,
      botCheck: rec.turnstile ? "turnstile" : null,
      digest: rec.digest,
      retentionDays: rec.retentionDays,
      acceptsPostsUntil: new Date(postsUntil(rec)).toISOString(),
      deletedBy: new Date(endsAt(rec)).toISOString(),
      postsThisPeriod: rec.posts || 0,
      ...(count === null ? {} : { stored: count }),
      limits: { postsStored: MAX_POSTS_PER_INBOX, postsStoredPerNetwork: MAX_POSTS_PER_NETWORK, bytesStored: MAX_INBOX_BYTES, perAddressPerMinute: PER_ADDRESS_PER_MINUTE, perAddressPerDay: PER_ADDRESS_PER_DAY, perInboxPerMinute: PER_INBOX_PER_MINUTE },
      webhook: webhookShown(rec),
      status: rec.disabled ? "disabled" : now() > postsUntil(rec) ? "closed" : "open",
      ...(rec.hold ? { recordsHold: true } : {}),
    };
  }
  function howTo(rec, readKey) {
    const inputs = rec.fields.map((f) => `  <input name="${f.name}"${f.type === "email" ? ' type="email"' : ""}${f.required ? " required" : ""}>`).join("\n");
    return {
      read: { method: "GET", url: `${apiUrlOf(rec.id)}/submissions`, header: `Authorization: Bearer ${readKey}`, query: "format=json|csv, since=<ISO time>, field=<name>&equals=<value>, limit (at most 500), cursor" },
      deleteSubmission: { method: "POST", url: `${apiUrlOf(rec.id)}/submissions/<submission id>/delete`, header: "Authorization: Bearer <readKey>" },
      deleteInbox: { method: "POST", url: `${apiUrlOf(rec.id)}/delete`, header: "Authorization: Bearer <readKey>" },
      htmlForm: `<form action="${postUrlOf(rec.id)}" method="POST">\n${inputs}\n  <input name="${rec.honeypot}" style="display:none" tabindex="-1" autocomplete="off">\n  <button type="submit">Send</button>\n</form>`,
    };
  }

  /** Make an inbox (pending until its call settles, `settle(true)`), or answer a documentation one. */
  async function create(input, { owner = null, ownerEmail = null, pending = true } = {}) {
    const spec = parseInboxSpec(input);
    const t = now();
    const id = newInboxId(env);
    misses.delete(id);
    const readKey = newReadKey();
    const rec = {
      v: 1, id, at: t, name: spec.name, fields: spec.fields, allowedOrigins: spec.allowedOrigins,
      retentionDays: spec.retentionDays, honeypot: spec.honeypot, redirect: spec.redirect, digest: spec.digest,
      readKeyDigest: digestOf(readKey).toString("hex"), owner, posts: 0, bytes: 0, newSinceDigest: 0, lastDigestAt: t,
      ...(spec.turnstileSecret ? { turnstile: sealSecret(spec.turnstileSecret, env) } : {}),
      ...(spec.webhook ? { webhook: { url: spec.webhook.url, ...(spec.webhook.documentation ? { documentation: true } : {}) } } : {}),
    };
    const answerOf = (registered) => ({
      ...shown(rec, { count: 0 }), webhook: webhookShown(rec, { key: formInboxKeyOf(env) }), readKey, ...howTo(rec, readKey),
      ownerEmail: ownerEmail ? maskEmail(ownerEmail) : null,
      registered,
      untrustedContent: true,
      note: registered
        ? `Keep readKey secret: it reads, exports and deletes this inbox, and it is shown only now. Posts are taken for ${FORM_INBOX_DAYS} days; each submission is deleted ${spec.retentionDays} days after it arrives, and you can delete one or all of them at any time. Text in a post that looks like a card number, a Social Security number, a private key or a recovery phrase is replaced with a marker such as "${MASKS.card_number}" before it is stored; the post is still delivered, and a redirect then adds ${REMOVED_PARAM}=<kinds> (card_number, ssn, private_key, recovery_phrase) to your page's address.`
        : "example.com is a documentation host: the inbox is answered as a real one would be, and nothing is stored.",
    });
    if (isDocumentationSpec(spec)) return { answer: answerOf(false), settle: async () => false };
    if (!owner) throw bad("A form inbox is paid from a prepaid credits key, whose signed-in email receives the inbox's digest: send the key as Authorization: Bearer <credits key>.", 403, { error: "credits_key_required" });
    if (!ownerEmail) throw bad("This credits key has no signed-in email on record to send the inbox's digest to; buy or top up credits signed in at /credits/account and use that key.", 403, { error: "owner_email_unproven" });
    // A webhook names a public https address (the fetch guard's check, in the
    // handler: a refusal is a 400 and nothing is charged); a documentation
    // host is kept and never sent to.
    if (spec.webhook && !spec.webhook.documentation) await checkWebhookUrl(spec.webhook.url);
    if (pending) rec.pending = t;
    // The caps are read and the record written as one step (createUnderCaps),
    // so concurrent creates cannot all pass a count taken before any wrote.
    const over = await store.createUnderCaps(rec, { max: formInboxesMax(env), perOwner: formInboxesPerOwner(env) });
    if (over === "server") throw bad("This server holds as many form inboxes as it keeps; try again later.", 503, { retryAfterSeconds: 3600 });
    if (over === "owner") throw bad(`One credits key holds at most ${formInboxesPerOwner(env)} form inboxes; delete one first.`, 409);
    const settle = (ok) => serial(id, async () => {
      const cur = await store.getInbox(id);
      if (!cur || !cur.pending) return false;
      if (!ok) { await store.delInbox(id); return false; }
      delete cur.pending;
      await store.putInbox(cur);
      return true;
    });
    return { answer: answerOf(true), settle };
  }

  /** The inbox a read key opens, or a throw (404 for an unknown id or a wrong key alike). */
  async function opened(id, key, { forDelete = false } = {}) {
    if (!ID_RE.test(String(id))) throw bad("no form inbox with that id and key", 404);
    const rec = await store.getInbox(id);
    if (!rec || rec.pending || (rec.deleteRequested && !forDelete) || !readKeyMatches(rec, key)) throw bad("no form inbox with that id and key", 404);
    // Counted only for the holder of the key, so nobody else can spend an owner's reads.
    const wait = readMinute.take(id);
    if (wait) throw bad("Too many reads of this inbox; retry after Retry-After.", 429, { retryAfterSeconds: wait });
    if (rec.disabled && !forDelete) throw bad("This form inbox was disabled by the operator; you can still delete it.", 410, { error: "inbox_disabled" });
    return rec;
  }

  async function info(id, key) {
    const rec = await opened(id, key);
    return { ...shown(rec, { count: await store.countSubs(id) }), webhook: webhookShown(rec, { key: formInboxKeyOf(env) }), untrustedContent: true };
  }

  /** One page of submissions, oldest first, with the filters applied. */
  async function read(id, key, { since = null, field = null, equals = null, limit = PAGE_DEFAULT, cursor = "" } = {}) {
    const rec = await opened(id, key);
    const lim = Math.max(1, Math.min(PAGE_MAX, Number.isInteger(limit) ? limit : PAGE_DEFAULT));
    let sinceMs = null;
    if (since !== null && since !== undefined && since !== "") { sinceMs = Date.parse(String(since)); if (!Number.isFinite(sinceMs)) throw bad('"since" must be an ISO date or time'); }
    if (field !== null && field !== undefined && field !== "" && !rec.fields.some((f) => f.name === field)) throw bad('"field" must be one of this inbox\'s fields');
    if ((equals !== null && equals !== undefined) && !field) throw bad('"equals" needs "field"');
    if (cursor && !SUB_ID_RE.test(String(cursor))) throw bad('"cursor" is not one this inbox gave');
    // Scan in id order from the cursor, filtering, until a page is full or
    // the inbox ends; bounded by the inbox's own size (MAX_POSTS_PER_INBOX).
    const out = [];
    let after = String(cursor || "");
    let more = false;
    for (let scanned = 0; scanned <= MAX_POSTS_PER_INBOX * 2;) {
      const batch = await store.pageSubs(id, { after, limit: PAGE_MAX });
      if (!batch.length) break;
      scanned += batch.length;
      for (const s of batch) {
        after = s.id;
        if (sinceMs !== null && s.at < sinceMs) continue;
        if (field && (equals === null || equals === undefined ? !(field in s.fields) : s.fields[field] !== String(equals))) continue;
        if (out.length === lim) { more = true; break; }
        out.push({ id: s.id, at: new Date(s.at).toISOString(), fields: s.fields });
      }
      if (more || batch.length < PAGE_MAX) break;
    }
    const nextCursor = more ? out[out.length - 1].id : null;
    return { inbox: rec.id, fields: rec.fields.map((f) => f.name), submissions: out, returned: out.length, complete: !more, truncated: more, nextCursor, untrustedContent: true };
  }

  function toCsv(page) {
    const head = ["id", "at", ...page.fields].map(csvCell).join(",");
    const rows = page.submissions.map((s) => [s.id, s.at, ...page.fields.map((f) => s.fields[f] ?? "")].map(csvCell).join(","));
    return `${[head, ...rows].join("\r\n")}\r\n`;
  }

  async function deleteSubmission(id, key, sid) {
    const rec = await opened(id, key, { forDelete: true });
    if (!SUB_ID_RE.test(String(sid))) throw bad("no submission with that id", 404);
    if (rec.hold) throw bad("This inbox is kept under a records hold; nothing in it is deleted until the hold ends.", 409, { error: "records_hold" });
    return serial(id, async () => {
      const gone = await store.delSub(id, sid);
      if (!gone) throw bad("no submission with that id", 404);
      const cur = await store.getInbox(id);
      if (cur) { cur.bytes = Math.max(0, (cur.bytes || 0) - postBytes(gone.fields)); releaseTags(cur, [gone]); await store.putInbox(cur); }
      return { deleted: true, id: sid };
    });
  }

  async function deleteInbox(id, key) {
    const rec = await opened(id, key, { forDelete: true });
    return serial(id, async () => {
      if (rec.hold) {
        const cur = await store.getInbox(id);
        if (cur) { cur.deleteRequested = now(); cur.disabled = cur.disabled || "owner-deleted"; await store.putInbox(cur); }
        return { deleted: false, held: true, note: "This inbox is kept under a records hold: it takes no more posts and is deleted with everything in it when the hold ends." };
      }
      await store.delInbox(id);
      return { deleted: true, id };
    });
  }

  /** One post from a form. `origin` the request's Origin, `ip` its client
   *  address; `rec` the inbox the route already read with lookup() (one read
   *  per request), else it is read here. */
  async function post(id, { origin = "", ip = "", body = {}, rec: given } = {}) {
    if (!genuineInboxId(id, env)) throw bad("no form inbox at this address", 404);
    const rec = given !== undefined ? (given && given.id === id ? given : null) : await lookup(id);
    if (!rec || rec.pending || rec.deleteRequested) throw bad("no form inbox at this address", 404);
    if (rec.disabled) throw bad("This form no longer takes posts.", 410, { error: "inbox_disabled" });
    if (now() > postsUntil(rec)) throw bad("This form no longer takes posts.", 410, { error: "inbox_closed" });
    if (!rec.allowedOrigins.includes(String(origin))) throw bad("This form takes posts only from its own site.", 403, { error: "origin_not_allowed" });
    // The address windows are the poster's own: a refused post spends them.
    const h = addressHash(ip, env);
    const wait = addrMinute.take(`${id}|${h}`) || addrDay.take(`${id}|${h}`);
    if (wait) { counts.rateLimited++; throw bad("Too many posts; retry after Retry-After.", 429, { retryAfterSeconds: wait }); }
    const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    // A filled honeypot is a bot: answered as a success, nothing stored.
    const pot = b[rec.honeypot];
    if (pot !== undefined && pot !== null && pot !== "" && !(Array.isArray(pot) && pot.every((x) => x === ""))) { counts.honeypot++; return { ok: true, stored: false, redirect: rec.redirect }; }
    const { fields, masked, kinds } = screenPost(rec, b);
    if (rec.turnstile) {
      const token = typeof b[TURNSTILE_TOKEN_FIELD] === "string" ? b[TURNSTILE_TOKEN_FIELD] : "";
      if (!token || token.length > 2048) { counts.botCheckFailed++; throw bad("The bot check was not completed; reload the page and try again.", 403, { error: "bot_check_failed" }); }
      let passed;
      try { passed = await verifyBotCheck({ secret: openSecret(rec.turnstile, env), token }); } catch { throw bad("The bot check could not be completed right now; try again shortly.", 503, { retryAfterSeconds: 5, error: "bot_check_unavailable" }); }
      if (!passed) { counts.botCheckFailed++; throw bad("The bot check did not pass; reload the page and try again.", 403, { error: "bot_check_failed" }); }
    }
    // The inbox-wide window is shared by every visitor, so only a post that
    // passed every check above takes a place in it: a refused post (a bad
    // field, a failed bot check, a honeypot) never spends it.
    const inboxWait = inboxMinute.take(id);
    if (inboxWait) { counts.rateLimited++; throw bad("Too many posts; retry after Retry-After.", 429, { retryAfterSeconds: inboxWait }); }
    const size = postBytes(fields);
    const tag = networkTag(id, ip, env);
    return serial(id, async () => {
      const cur = await store.getInbox(id);
      if (!cur || cur.pending || cur.disabled || cur.deleteRequested) throw bad("no form inbox at this address", 404);
      // Counted from what the inbox holds now, so an owner who deletes posts
      // (or the retention sweep) opens room again within the paid period.
      if ((await store.countSubs(id)) >= MAX_POSTS_PER_INBOX || (cur.bytes || 0) + size > MAX_INBOX_BYTES) { counts.full++; throw bad("This form is not taking more posts right now.", 429, { retryAfterSeconds: 3600, error: "inbox_full" }); }
      // One network's share of the places: its posts held now, by their tag.
      const nets = cur.nets && typeof cur.nets === "object" ? cur.nets : {};
      if ((nets[tag] || 0) >= MAX_POSTS_PER_NETWORK) { counts.networkShare++; throw bad("This form is not taking more posts from this network right now.", 429, { retryAfterSeconds: 3600, error: "network_share" }); }
      const t = now();
      const sub = { id: newSubId(t), at: t, fields, nt: tag };
      await store.addSub(id, sub);
      nets[tag] = (nets[tag] || 0) + 1;
      cur.nets = nets;
      cur.posts = (cur.posts || 0) + 1;
      cur.bytes = (cur.bytes || 0) + size;
      cur.newSinceDigest = (cur.newSinceDigest || 0) + 1;
      // What was masked, by kind, for the owner's next digest (counts only).
      if (masked) { const r = cur.removedSinceDigest && typeof cur.removedSinceDigest === "object" ? cur.removedSinceDigest : {}; for (const k of kinds) r[k] = (r[k] || 0) + 1; cur.removedSinceDigest = r; }
      // The webhook's delivery of this submission (src/form-inbox-webhook.js),
      // queued with the post; the oldest goes past HOOK_QUEUE_MAX.
      const hooked = hookLive(cur);
      if (hooked) {
        const q = Array.isArray(cur.hookQueue) ? cur.hookQueue : [];
        q.push({ sid: sub.id, tries: 0, next: t, ...(masked ? { rm: kinds } : {}) });
        while (q.length > HOOK_QUEUE_MAX) { q.shift(); cur.webhook.dropped = (Number(cur.webhook.dropped) || 0) + 1; counts.hookDropped++; }
        cur.hookQueue = q;
      }
      await store.putInbox(cur);
      counts.posts++;
      if (masked) { counts.masked++; for (const k of kinds) counts.maskedKinds[k] = (counts.maskedKinds[k] || 0) + 1; }
      // The first attempt starts now, after the post is stored; the visitor's answer never waits on it.
      if (hooked) Promise.resolve().then(() => deliverHooks(id)).catch(() => {});
      return { ok: true, stored: true, redirect: masked ? redirectWithRemoved(cur.redirect, kinds) : cur.redirect, ...(masked ? { masked: true, removed: kinds } : {}) };
    });
  }

  // ---- the webhook (src/form-inbox-webhook.js) ----
  const hookLive = (rec) => Boolean(rec && rec.webhook && typeof rec.webhook === "object" && !rec.webhook.off && !rec.webhook.documentation);
  /** Send this inbox's due webhook deliveries (at most HOOK_PER_PASS). The
   *  queue is read and written under the inbox's chain; the requests are sent
   *  outside it, each holding its place for HOOK_LEASE_MS, so a post to the
   *  inbox never waits on a receiver. Never throws. */
  async function deliverHooks(id) {
    const key = formInboxKeyOf(env);
    if (!key || !formInboxEnabled(env)) return { sent: 0 };
    let picked = [];
    let rec = null;
    try {
      picked = await serial(id, async () => {
        const cur = await store.getInbox(id);
        if (!cur || cur.pending || cur.disabled || cur.deleteRequested || !hookLive(cur) || !Array.isArray(cur.hookQueue) || !cur.hookQueue.length) return [];
        const t = now();
        const due = cur.hookQueue.filter((q) => q.next <= t).slice(0, HOOK_PER_PASS);
        if (!due.length) return [];
        for (const q of due) q.next = t + HOOK_LEASE_MS;
        await store.putInbox(cur);
        rec = cur;
        return due.map((q) => ({ ...q }));
      });
    } catch { return { sent: 0 }; }
    const outcomes = [];
    for (const q of picked) {
      if (!hookInflight.take(rec.owner)) { counts.hookDeferred++; outcomes.push({ sid: q.sid, deferred: true }); continue; }
      try {
        const sub = await store.getSub(id, q.sid);
        if (!sub) { outcomes.push({ sid: q.sid, gone: true }); continue; }
        const at = now();
        const d = buildDelivery({ rec, sub, removed: Array.isArray(q.rm) ? q.rm : [], key, at, attempt: q.tries + 1 });
        let status = 0;
        try { status = Number((await sendWebhook(rec.webhook.url, d))?.status) || 0; } catch { status = 0; }
        outcomes.push({ sid: q.sid, status });
      } catch { outcomes.push({ sid: q.sid, status: 0 }); } finally { hookInflight.give(rec.owner); }
    }
    if (!outcomes.length) return { sent: 0 };
    let more = false;
    await serial(id, async () => {
      const cur = await store.getInbox(id);
      if (!cur || !cur.webhook) return;
      let q = Array.isArray(cur.hookQueue) ? cur.hookQueue : [];
      const t = now();
      for (const o of outcomes) {
        const item = q.find((x) => x.sid === o.sid);
        if (!item) continue;
        if (o.deferred) { item.next = t; continue; }
        if (o.gone || (o.status >= 200 && o.status < 300)) { q = q.filter((x) => x !== item); if (!o.gone) { counts.hookDelivered++; delete cur.webhook.failing; } continue; }
        if (o.status === 410) { cur.webhook.off = "receiver answered 410"; q = []; counts.hookOff++; break; }
        item.tries += 1;
        cur.webhook.failing = true;
        if (item.tries > HOOK_RETRY_DELAYS_MS.length) { q = q.filter((x) => x !== item); cur.webhook.dropped = (Number(cur.webhook.dropped) || 0) + 1; counts.hookDropped++; continue; }
        item.next = t + HOOK_RETRY_DELAYS_MS[item.tries - 1];
        counts.hookRetried++;
      }
      if (q.length) cur.hookQueue = q; else delete cur.hookQueue;
      await store.putInbox(cur);
      more = q.some((x) => x.next <= t);
    }).catch(() => {});
    // What waited for a place goes out after a pass the receiver answered, not
    // at the next sweep (a pass that delivered nothing starts no other).
    if (more && outcomes.some((o) => o.status >= 200 && o.status < 300)) Promise.resolve().then(() => deliverHooks(id)).catch(() => {});
    return { sent: outcomes.filter((o) => !o.deferred && !o.gone).length };
  }

  // ---- operator ----
  async function operatorSet(id, change) {
    if (!ID_RE.test(String(id))) return { status: "unknown" };
    return serial(id, async () => {
      const cur = await store.getInbox(id);
      if (!cur) return { status: "unknown" };
      const note = typeof change.note === "string" ? change.note.slice(0, 300) : "";
      if (change.takedown === true) { cur.disabled = "operator"; cur.takedown = { at: now(), note }; }
      if (change.takedown === false) { delete cur.disabled; delete cur.takedown; }
      if (change.hold === true) cur.hold = { at: now(), note };
      if (change.hold === false) delete cur.hold;
      await store.putInbox(cur);
      return { status: "ok", id, disabled: Boolean(cur.disabled), hold: Boolean(cur.hold) };
    });
  }
  /** Operator read of one inbox (a legal request): its settings and a page of its submissions. */
  async function operatorExport(id, { cursor = "", limit = PAGE_MAX } = {}) {
    const rec = ID_RE.test(String(id)) ? await store.getInbox(id) : null;
    if (!rec) return null;
    const subs = await store.pageSubs(id, { after: SUB_ID_RE.test(String(cursor)) ? cursor : "", limit: Math.max(1, Math.min(PAGE_MAX, Number(limit) || PAGE_MAX)) });
    return { inbox: { ...shown(rec, { count: await store.countSubs(id) }), owner: rec.owner, at: new Date(rec.at).toISOString(), takedown: rec.takedown || null, hold: rec.hold || null }, submissions: subs.map((s) => ({ id: s.id, at: new Date(s.at).toISOString(), fields: s.fields })), nextCursor: subs.length ? subs[subs.length - 1].id : null, untrustedContent: true };
  }
  /** Operator deletion of one submission (a visitor's request through us). Refused under a hold. */
  async function operatorDeleteSubmission(id, sid) {
    if (!ID_RE.test(String(id)) || !SUB_ID_RE.test(String(sid))) return { status: "unknown" };
    return serial(id, async () => {
      const cur = await store.getInbox(id);
      if (!cur) return { status: "unknown" };
      if (cur.hold) return { status: "held" };
      const gone = await store.delSub(id, sid);
      if (!gone) return { status: "unknown" };
      cur.bytes = Math.max(0, (cur.bytes || 0) - postBytes(gone.fields));
      releaseTags(cur, [gone]);
      await store.putInbox(cur);
      return { status: "deleted", id, submission: sid };
    });
  }
  async function status() {
    const all = await store.listInboxes();
    const t = now();
    return {
      backend: store.backend,
      inboxes: all.length,
      missCache: misses.size,
      open: all.filter((r) => !r.pending && !r.disabled && t <= postsUntil(r)).length,
      pending: all.filter((r) => r.pending).length,
      disabled: all.filter((r) => r.disabled).length,
      held: all.filter((r) => r.hold).length,
      counts: { ...counts, maskedKinds: { ...counts.maskedKinds } },
      max: formInboxesMax(env),
    };
  }

  // ---- the sweep: retention, pending, owner deletes under a released hold, digests ----
  // `deletionOnly` (FORM_INBOX unset: the data is no longer served) runs
  // every deletion and sends no digest. A finished sweep is marked in the
  // store (markSwept), which formInboxSweepWord reads.
  async function sweep({ deletionOnly = false } = {}) {
    const t = now();
    const out = { prunedSubmissions: 0, deletedInboxes: 0, droppedPending: 0, digests: 0, digestSkipped: 0, digestFailed: 0, hookDeliveries: 0 };
    const hookDue = new Map(); // owner -> its inboxes with a delivery due
    addrMinute.sweep(); addrDay.sweep(); inboxMinute.sweep(); readMinute.sweep();
    for (const rec of await store.listInboxes()) {
      await serial(rec.id, async () => {
        const cur = await store.getInbox(rec.id);
        if (!cur) return;
        if (cur.pending) { if (t - cur.pending >= PENDING_MS) { await store.delInbox(cur.id); out.droppedPending++; } return; }
        if (cur.hold) return; // a records hold suspends every deletion
        if (cur.deleteRequested || t >= endsAt(cur)) { await store.delInbox(cur.id); out.deletedInboxes++; return; }
        if (!deletionOnly && hookLive(cur) && !cur.disabled && Array.isArray(cur.hookQueue) && cur.hookQueue.some((q) => q.next <= t)) { if (!hookDue.has(cur.owner)) hookDue.set(cur.owner, []); hookDue.get(cur.owner).push(cur.id); }
        const gone = await store.pruneSubs(cur.id, t - cur.retentionDays * DAY_MS);
        if (gone.length) {
          out.prunedSubmissions += gone.length;
          cur.bytes = Math.max(0, (cur.bytes || 0) - gone.reduce((a, s) => a + postBytes(s.fields), 0));
          releaseTags(cur, gone);
          await store.putInbox(cur);
        }
        if (!deletionOnly && cur.digest && !cur.disabled && (cur.newSinceDigest || 0) > 0 && t - (cur.lastDigestAt || 0) >= DIGEST_EVERY_MS) {
          const to = await ownerEmailOf(cur.owner).catch(() => null);
          const n = cur.newSinceDigest;
          const removed = cur.removedSinceDigest && typeof cur.removedSinceDigest === "object" ? { ...cur.removedSinceDigest } : {};
          // The count is cleared only by a digest that was sent: with no
          // recipient now, or a send that failed, it is kept and the next
          // digest period counts it with what arrives meanwhile.
          cur.lastDigestAt = t;
          if (!to) { await store.putInbox(cur); out.digestSkipped++; return; }
          const label = cur.name ? `"${cur.name}"` : cur.id;
          // Counts and the read address only: no submitted value leaves this server by email.
          const text = `Your form inbox ${label} received ${n} new submission${n === 1 ? "" : "s"} since the last notice.${removedDigestLine(removed)}\n\nRead them with your read key: GET ${apiUrlOf(cur.id)}/submissions (Authorization: Bearer <readKey>).\nEach submission is deleted ${cur.retentionDays} days after it arrives.\n\nAgent402.tools`;
          let delivered = false;
          try { delivered = (await sendEmail({ to, subject: `Form inbox ${cur.name ? cur.name.slice(0, 60) : cur.id}: ${n} new submission${n === 1 ? "" : "s"}`, text, html: `<p>${text.split("\n\n").map((p) => p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")).join("</p><p>")}</p>` })) !== false; } catch { delivered = false; }
          if (delivered) {
            cur.newSinceDigest = Math.max(0, (cur.newSinceDigest || 0) - n);
            const left = {};
            for (const [k, c] of Object.entries(cur.removedSinceDigest || {})) if (c - (removed[k] || 0) > 0) left[k] = c - (removed[k] || 0);
            if (Object.keys(left).length) cur.removedSinceDigest = left; else delete cur.removedSinceDigest;
            out.digests++;
          }
          else { out.digestFailed++; log("[form-inbox] a digest could not be sent; its count is kept for the next one"); }
          await store.putInbox(cur);
        }
      });
    }
    // Webhook retries: HOOK_SWEEP_OWNERS owners at once, each owner's inboxes
    // one after another (at most HOOK_PER_PASS attempts an inbox), so one
    // owner's slow receivers never hold back the rest.
    const owners = [...hookDue.values()];
    await Promise.all(Array.from({ length: Math.min(HOOK_SWEEP_OWNERS, owners.length) }, async () => {
      for (let ids = owners.shift(); ids; ids = owners.shift()) for (const id of ids) { const { sent } = await deliverHooks(id); out.hookDeliveries += sent; }
    }));
    try { await store.markSwept(t); } catch { /* the word reads the last mark that landed */ }
    return out;
  }

  return { create, info, read, toCsv, deleteSubmission, deleteInbox, post, lookup, deliverHooks, operatorSet, operatorExport, operatorDeleteSubmission, status, sweep, shown, _store: store };
}

let instance = null;
let deps = {};
/** server.js hands over what the service reads at run time (base URL, the credits email lookup, mail). */
export function configureFormInboxes(d = {}) { deps = { ...deps, ...d }; instance = null; }
function storeFromEnv(env = process.env) {
  if (stateDbEnabled(env)) return createPgStore();
  const dir = String(env.FORM_INBOX_DIR || "").trim() || join(dataRoot(env), "form-inbox");
  return createMemoryStore({ dir });
}
export function formInboxes() { return (instance ||= createFormInboxes({ store: deps.store || storeFromEnv(), ...deps })); }
let timer = null;
/**
 * Start the sweep (leased, so one replica runs it) whatever the switch says:
 * stored submissions are deleted on their retention whether FORM_INBOX is
 * on, closing or unset, so turning the switch off (or losing its key) never
 * stops a deletion /privacy promises. `deletionOnly()` (default: the data is
 * not served, FORM_INBOX unset) sends no digest. With no inbox stored a turn
 * is one listing read.
 */
export function startFormInboxSweep({ intervalMs = SWEEP_MS, deletionOnly = () => false } = {}) {
  if (timer) return false;
  const turn = leased("form-inbox-sweep", { ttlMs: 5 * 60_000 }, () => formInboxes().sweep({ deletionOnly: Boolean(deletionOnly()) }));
  timer = setInterval(contained("form-inbox-sweep", () => turn()), intervalMs);
  timer.unref?.();
  return true;
}

// The operator word: ok, stale (inboxes are stored and no sweep finished in
// SWEEP_STALE_MS, so retention is not running), unknown (the store could not
// be read). Read from a cache refreshed in the background at most every
// WORD_REFRESH_MS, so a status read never waits on the store.
const WORD_REFRESH_MS = 60_000;
const bootAt = Date.now();
let word = { status: "unknown", at: 0 };
let wordReading = null;
export async function readFormInboxSweepWord({ now = Date.now(), store = formInboxes()._store } = {}) {
  try {
    if (!(await store.hasInboxes())) return "ok";
    const at = await store.sweptAt();
    const since = Number.isFinite(at) ? at : bootAt;
    return now - since > SWEEP_STALE_MS ? "stale" : "ok";
  } catch { return "unknown"; }
}
/** One word, never a figure; starts a refresh when the cached one is old. */
export function formInboxSweepWord({ now = Date.now() } = {}) {
  if (!wordReading && now - word.at >= WORD_REFRESH_MS) {
    wordReading = readFormInboxSweepWord({ now }).then((status) => { word = { status, at: Date.now() }; }, () => { word = { status: "unknown", at: Date.now() }; }).finally(() => { wordReading = null; });
  }
  return word.status;
}
export function __resetFormInboxesForTest() { if (timer) clearInterval(timer); timer = null; instance = null; deps = {}; word = { status: "unknown", at: 0 }; wordReading = null; }
