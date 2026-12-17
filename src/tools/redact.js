// redactSecrets — scrub configured secret VALUES out of upstream-derived text
// before it can reach a buyer-facing error message.
//
// The paid kits deliberately relay an upstream 4xx error message (parsed
// error.message or a 200-char body slice) so agents can self-correct — but
// that text comes from the upstream, and an upstream CAN echo the credential
// we sent it (OpenAI's real invalid_api_key message quotes the key; a
// misbehaving or compromised upstream could echo it on any status). The route
// binder returns err.message, so anything a handler throws is buyer-visible
// AND logged; it runs this on every status before either. This helper makes
// the relay categorically safe: any occurrence of a configured secret value is
// replaced with "[redacted]", everything else passes through unchanged.
//
// Scope: every env var whose NAME looks secret-bearing (KEY/TOKEN/SECRET/
// PASSWORD/MNEMONIC/PRIVATE). Values shorter than 8 chars are skipped — real
// keys are longer, and redacting tiny values would mangle innocent substrings.
//
// Connection strings and URLs carry credentials under names that say URL:
// a database or Redis URL (*DATABASE_URL, *REDIS_URL) is redacted whole.
// Any other *_URL value (or each entry of a comma or space separated list)
// gives up only the parts that carry a credential: its password (or a
// credential-looking username), a credential-named or credential-looking
// query value, and a credential-looking path segment (looksLikeCredential:
// a known key shape, or a long run mixing letters with digits, or a long
// random-looking run). The rest of the URL, a docs link included, stays
// readable. A `scheme://user:password@` in the text itself loses its
// password even when no variable names it.
//
// RPC endpoints carry their key in the path (https://host/v2/<key>) as often
// as in the query, so every *_RPC, *_RPCS, *_RPC_URL and *_RPC_URLS entry,
// and every URL under a name that goes on after the word (*_RPC_<chain id>), is
// redacted whole, along with each long path segment and every query value.
// Each secret's base64 form (alone and as `value:`), its percent-encoded and
// hex forms (either case) and its JSON-escaped-slash form are redacted too,
// and a `Basic <credentials>` token in the text loses its credentials whatever
// variable they came from. *_SALT values count as secrets.
//
// Three shapes reach the text without matching a configured value byte for
// byte, and are redacted too:
//  - a value broken across lines (a newline, with any indentation after it,
//    anywhere in it, its known prefix included), and a long one, in
//    any of its forms or cut short, with spaces, format characters or marks in it;
//  - a value an upstream cut short: a run of 16 or more of its leading
//    characters that looks like a credential (looksLikeCredential), whatever
//    follows it ("...", an ellipsis, a quote, the end of the text);
//  - a 64-hex-digit run, the shape of an EVM private key, in any case: a
//    configured hex value in every case and with or without 0x, and any such
//    run in the text when it carries no 0x (a key exported bare) or when a key
//    word (key, private, secret, mnemonic, seed) comes just before it. A 0x
//    run with no key word stays readable: that is the shape of a transaction
//    hash, which is public on chain and is what a buyer needs to trace a
//    failed settle. A bare run named as a hash just before it (hash, digest,
//    sha256, txid, tx, checksum) stays readable for the same reason.
import { pushAll } from "../spread-safe.js";
import { stripHiddenCharacters } from "../hidden-chars.js";

const SECRET_NAME_RE = /(KEY|TOKEN|SECRET|PASSWORD|MNEMONIC|PRIVATE|SALT)/i;
const URL_NAME_RE = /URLS?$/i;
const RPC_NAME_RE = /RPCS?(_URLS?)?$/i;
// The same words with more of the name after them: a chain id (EVM_RPC_57073,
// REFUND_RPC_8453), a chain name (*_RPCS_BASE), a role (*_RPC_FALLBACK_URLS,
// *_URL_REPLICA). The word stands alone between underscores, so WARPCAST and
// CURLS are not read. A setting can share the word (EVM_RPC_METHODS,
// EVM_RPC_TIMEOUT_MS), so under these names only an entry that is an http(s)
// or ws(s) URL counts as an endpoint. One literal with no repetition: a name
// of any length is read in one pass.
const RPC_WORD_RE = /(?:^|_)RPCS?_/i;
const URL_WORD_RE = /(?:^|_)URLS?_/i;
const ENDPOINT_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
/** How a variable name is read: `rpc` (an endpoint, redacted whole), `url`
 *  (credential parts only), `suffixed` (the word is followed by more name, so
 *  only URL-shaped entries count), or null when the name says neither. */
function endpointName(name) {
  const rpcEnd = RPC_NAME_RE.test(name);
  const rpcWord = !rpcEnd && RPC_WORD_RE.test(name);
  const urlEnd = URL_NAME_RE.test(name);
  const urlWord = !urlEnd && URL_WORD_RE.test(name);
  // A database name can join the word to its prefix (PGURL_REPLICA).
  if (!rpcEnd && !rpcWord && !urlEnd && !urlWord && !DB_URL_NAME_RE.test(name)) return null;
  return { rpc: rpcEnd || rpcWord, suffixed: !rpcEnd && (rpcWord || !urlEnd), urlEnd };
}
const PATH_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/;
const BASIC_IN_TEXT_RE = /\b(Basic\s+)([A-Za-z0-9+/]{8,1024}={0,2})(?![A-Za-z0-9+/=])/gi;
// An encoded `user:password` is a whole number of 4-character groups and is
// not a plain word ("Basic authentication", "Basic arithmetic").
const looksLikeBase64Token = (t) => t.length % 4 === 0 && /[0-9+/=]|.[A-Z]/.test(t);
const DB_URL_NAME_RE = /(DATABASE|REDIS|POSTGRES|PG|MONGO|AMQP)_?URLS?(?:_|$)/i;
// One entry of a keyword connection string that carries the password
// (password=..., quoted or bare). Anchored, one pass.
const DSN_PASSWORD_RE = /^(?:password|passwd|pwd)=(?:'([^']*)'|"([^"]*)"|(.*))$/i;
const CREDENTIAL_PARAM_RE = /^(key|api[-_]?key|apikey|token|access[-_]?token|auth|secret|password|pass|sig|signature|x-api-key)$/i;
// Bounded parts, so the scan is linear: error text can carry a caller's input
// (100 KB of "a.a.a..." once took seconds with an unbounded scheme).
// The scheme may itself have been replaced a step earlier: a configured
// secret that is also a scheme word (a database password "postgres") turns
// "postgres://" into "[redacted]://", and the password after it still goes.
const USERINFO_IN_TEXT_RE = /((?:\b[a-z][a-z0-9+.-]{0,31}|\[redacted\]):\/\/[^\s:@/]{0,256}:)([^\s@/]{1,256})@/gi;
const MIN_SECRET_LEN = 8;
// An API key a URL carries as a query value (`?apikey=...`, `&api_key=...`),
// whichever variable it came from: a request URL printed into an error or a
// log line loses that value. Bounded, so the scan stays linear.
const API_KEY_QUERY_IN_TEXT_RE = /([?&]api[-_]?key=)([^&#\s"'<>]{8,1024})/gi;

// Known key shapes: provider prefixes, a JWT, a UUID.
const KEY_SHAPE_RE = /^(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}$|^(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abpres])[-_][A-Za-z0-9_-]{8,}$|^(?:AKIA|ASIA|AIza)[A-Za-z0-9_-]{12,}$|^eyJ[A-Za-z0-9_-]{8,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Shannon entropy of `s`, in bits per character. */
function entropy(s) {
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) || 0) + 1);
  let h = 0;
  for (const n of counts.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}
/** Does one path segment or query value of a *_URL look like a credential?
 *  A known key shape, or a run between separators that is long and mixes
 *  letters with digits, or is long and random-looking. Words joined by
 *  hyphens ("getting-started-guide-2024") do not. */
export function looksLikeCredential(s) {
  const v = String(s || "");
  if (v.length < 16 || v.length > 4096) return false;
  if (KEY_SHAPE_RE.test(v)) return true;
  return v.split(/[-_.~]+/).some((run) => (run.length >= 12 && /[A-Za-z]/.test(run) && /[0-9]/.test(run))
    || (run.length >= 16 && entropy(run) >= 3.7));
}

/** The credential-bearing strings in one URL- or RPC-named variable's value.
 *  An RPC or database URL is redacted whole; any other *_URL gives up only
 *  the parts that carry a credential (a password, a credential-named or
 *  credential-looking query value, a credential-looking path segment). */
function urlSecrets(name, value) {
  const out = [];
  const kind = endpointName(name);
  if (!kind) return out;
  const { rpc, suffixed, urlEnd } = kind;
  const db = DB_URL_NAME_RE.test(name);
  for (const entry of value.split(/[\s,]+/)) {
    if (!entry) continue;
    let u = null;
    try { u = new URL(entry); } catch { /* not a URL */ }
    // A database name is redacted whole whatever its entries look like: a
    // connection string need not be a URL ("host=... password=..."), and the
    // name may hold an RPC word too (RPC_DATABASE_URL, EVM_RPC_PG_URL). That
    // rule is read first. Under any other suffixed name an entry counts only
    // when it is a URL: of any scheme where the name ends in URL
    // (FOO_RPC_PROXY_URL=socks5://...) or where the URL carries userinfo;
    // otherwise http(s) or ws(s). A setting that shares the word (a method
    // list) is no URL.
    if (!db && suffixed && !(u && (urlEnd || ENDPOINT_PROTOCOLS.has(u.protocol) || u.password || u.username))) continue;
    const whole = rpc || db;
    const parts = [];
    if (u) {
      if (u.password) parts.push(decodeURIComponent(u.password), u.password);
      else if (u.username && looksLikeCredential(decodeURIComponent(u.username))) parts.push(decodeURIComponent(u.username), u.username);
      for (const [k, v] of u.searchParams) if (v && (rpc || CREDENTIAL_PARAM_RE.test(k) || looksLikeCredential(v))) parts.push(v);
      for (const seg of u.pathname.split("/")) {
        if (!PATH_SEGMENT_RE.test(seg)) continue;
        if (rpc || looksLikeCredential(seg)) parts.push(seg);
      }
    }
    // A keyword connection string names its password: that value on its own.
    if (db && !u) { const pw = DSN_PASSWORD_RE.exec(entry); if (pw) parts.push(pw[1] ?? pw[2] ?? pw[3]); }
    if (whole) {
      out.push(entry);
      // A client prints the parsed form (trailing slash added, case folded).
      if (u && u.href !== entry) out.push(u.href);
    }
    pushAll(out, parts);
  }
  return out;
}

/** A secret's encoded spellings: percent-encoded (either hex case), hex
 *  (either case) and with JSON-escaped slashes. */
function encodedForms(value) {
  const forms = [];
  const pct = encodeURIComponent(value);
  if (pct !== value) forms.push(pct, pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  const hex = Buffer.from(value, "utf8").toString("hex");
  forms.push(hex, hex.toUpperCase());
  if (value.includes("/")) forms.push(value.replaceAll("/", "\\/"));
  // A hex value (a private key) is printed in either case, with or without 0x.
  const bare = /^(?:0x)?([0-9a-f]{32,})$/i.exec(value)?.[1];
  if (bare) forms.push(bare.toLowerCase(), bare.toUpperCase(), `0x${bare.toLowerCase()}`, `0x${bare.toUpperCase()}`);
  return forms;
}

/** A secret's base64 forms: alone, and as the user part of `value:password`
 *  (its 3-byte-aligned prefix, which begins every such encoding). */
function base64Forms(value) {
  const user = Buffer.from(`${value}:`, "utf8");
  const std = [Buffer.from(value, "utf8").toString("base64"), user.subarray(0, user.length - (user.length % 3)).toString("base64")];
  // The URL-safe alphabet (JWTs, signed URLs) spells the same bytes with - and _.
  return [...std, ...std.map((f) => f.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""))];
}

const BASE64_TAIL = "[A-Za-z0-9+/]{0,1024}={0,2}";
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** [value, isBase64] pairs, longest first, so a whole URL goes before the
 *  password inside it. Built once per distinct set of secret-bearing
 *  variables: the encoded forms of a large secret cost far more than a scan,
 *  and a page can redact hundreds of lines in one turn. */
let secretCache = { sig: null, values: [], long: [], prefixes: [] };
function secretSignature() {
  let sig = "";
  for (const [name, raw] of Object.entries(process.env)) {
    if (typeof raw === "string" && (SECRET_NAME_RE.test(name) || endpointName(name))) sig += `${name}\u0000${raw}\u0000`;
  }
  return sig;
}
function secretState() {
  const sig = secretSignature();
  if (sig === secretCache.sig) return secretCache;
  const { values, prefixes } = buildSecretValues();
  secretBuilds++;
  secretCache = { sig, values, long: values.filter(([v]) => v.length >= TRUNCATED_MIN), prefixes };
  return secretCache;
}
let secretBuilds = 0;
/** Test hook: how many times the secret list was built. */
export function _secretBuildsForTests() { return secretBuilds; }
function buildSecretValues() {
  const plain = [];
  const named = [];
  const encoded = new Set();
  for (const [name, raw] of Object.entries(process.env)) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value.length < MIN_SECRET_LEN) continue;
    if (SECRET_NAME_RE.test(name)) {
      plain.push(value);
      named.push(value);
      for (const form of base64Forms(value)) encoded.add(form);
    }
    if (endpointName(name)) pushAll(plain, urlSecrets(name, value));
  }
  const kept = plain.filter((v) => v.length >= MIN_SECRET_LEN);
  for (const v of [...kept]) pushAll(kept, encodedForms(v));
  const all = [...new Set(kept).values()].map((v) => [v, false]);
  for (const form of encoded) if (form.length >= MIN_SECRET_LEN) all.push([form, true]);
  // A secret-named value long enough to be cut short and still identify it.
  const prefixes = [...new Set(named)].filter((v) => v.length > TRUNCATED_MIN && looksLikeCredential(v.slice(0, TRUNCATED_MIN)));
  return { values: all.sort((a, b) => b[0].length - a[0].length), prefixes };
}

const TRUNCATED_MIN = 16;
/** [start, end) spans of every configured secret cut short in `s`: from each
 *  place its first TRUNCATED_MIN characters appear, the longest run that still
 *  matches it. */
function truncatedSpans(s, prefixes) {
  const spans = [];
  for (const v of prefixes) {
    const head = v.slice(0, TRUNCATED_MIN);
    for (let i = s.indexOf(head); i !== -1;) {
      let k = TRUNCATED_MIN;
      while (k < v.length && i + k < s.length && s[i + k] === v[k]) k++;
      spans.push([i, i + k]);
      i = s.indexOf(head, i + k);
    }
  }
  return spans;
}

// A 64-hex-digit run standing alone (no letter or digit on either side).
const HEX64_RE = /(?<![0-9A-Za-z])(0[xX])?[0-9a-fA-F]{64}(?![0-9A-Za-z])/g;
// The name sitting immediately before a run: one identifier, then only
// separators and quotes ("PRIVATE_KEY=", "\"txHash\":\"", "block ").
// The name just before a run: up to three words joined by spaces or tabs
// ("Private Key Hex"), ended by separators and quotes; any other punctuation
// (";", ",", ".") ends the name, so a key word in an earlier clause is not read.
const NAME_BEFORE_RE = /((?:[A-Za-z0-9_-]+[ \t]+){0,2}[A-Za-z0-9_-]+)[\s:="'`]*$/;
// The words of a name: snake_case, kebab-case and camelCase pieces.
const NAME_WORD_RE = /[A-Z]+[0-9]*(?![a-z])|[A-Z]?[a-z0-9]+/g;
const KEY_WORDS = new Set(["key", "keys", "privkey", "private", "secret", "mnemonic", "seed"]);
const HASH_WORDS = new Set(["digest", "sha256", "sha3", "keccak", "keccak256", "txid", "tx", "transaction", "checksum", "block"]);
const isHashWord = (w) => HASH_WORDS.has(w) || w.endsWith("hash");
const LABEL_WINDOW = 32;
/** How the name just before a run labels it: "key", "hash" or null. Of a
 *  name holding both, the word nearer the run wins (privateKeyHash is a hash,
 *  KEY_HEX a key). */
function runLabel(before) {
  const name = NAME_BEFORE_RE.exec(before)?.[1];
  if (!name) return null;
  const words = name.match(NAME_WORD_RE) || [];
  // "sha-256", "sha_256": a hash name split by its own separator.
  if (/sha[-_]?256$/i.test(name)) return "hash";
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i].toLowerCase();
    if (KEY_WORDS.has(w)) return "key";
    if (isHashWord(w)) return "hash";
  }
  return null;
}
/** [start, end) spans of the 64-hex runs in `s` that are redacted: one named
 *  as a key, and a bare one (no 0x) that no hash name precedes. */
function hexKeySpans(s) {
  const spans = [];
  if (s.length < 64) return spans;
  for (const m of s.matchAll(HEX64_RE)) {
    const label = runLabel(s.slice(Math.max(0, m.index - LABEL_WINDOW), m.index));
    if (label === "key" || (!m[1] && label !== "hash")) spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}
/** [start, end) spans of every configured value in `s`. */
function knownSpans(s, values) {
  const spans = [];
  for (const [value] of values) {
    for (let i = s.indexOf(value); i !== -1; i = s.indexOf(value, i + value.length)) spans.push([i, i + value.length]);
  }
  return spans;
}
/** Replace each span (merged where they overlap) with [redacted]. */
function replaceSpans(s, spans) {
  if (!spans.length) return s;
  spans.sort((a, b) => a[0] - b[0]);
  let out = "", at = 0;
  for (const [a0, b] of spans) {
    const a = Math.max(a0, at);
    if (b <= a) continue;
    out += `${s.slice(at, a)}${a0 < at ? "" : "[redacted]"}`;
    at = b;
  }
  return out + s.slice(at);
}
// A line break inside a value, with the indentation a wrapped line carries.
const BREAK_RE = /\r?\n[ \t]*/g;
// Spaces and characters that show nothing: every format character (a
// zero-width space, a direction mark) and every mark (a variation selector).
const GAP_RE = /[\s\p{Cf}\p{M}]+/gu;
/** Spans found in the text with its line breaks removed, mapped back onto
 *  the text: only a span that crosses a break is kept (the others were
 *  already judged on the text as it is). */
function spansAcrossBreaks(text, find, gap = BREAK_RE) {
  const s = String(text);
  const keep = [];
  // One entry per kept segment: [start in the joined text, start in s]. A
  // joined index maps back by the segment it falls in, so the map grows with
  // the line breaks, not with the length of the text.
  const segs = [];
  const parts = [];
  let at = 0, joinedLen = 0;
  for (const m of s.matchAll(gap)) {
    segs.push([joinedLen, at]);
    parts.push(s.slice(at, m.index));
    joinedLen += m.index - at;
    at = m.index + m[0].length;
  }
  segs.push([joinedLen, at]);
  parts.push(s.slice(at));
  const joined = parts.join("");
  const toS = (j) => {
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (segs[mid][0] <= j) lo = mid; else hi = mid - 1; }
    return segs[lo][1] + (j - segs[lo][0]);
  };
  for (const [a, b] of find(joined)) {
    const start = toS(a), end = toS(b - 1) + 1;
    if (end - start !== b - a) keep.push([start, end]);
  }
  return keep;
}

export function redactSecrets(text) {
  let out = String(text ?? "");
  if (!out) return out;
  // A prepaid credits key (src/credits.js KEY_SCAN_RE): its prefix stays, the secret goes.
  if (out.includes("a402_")) out = out.replace(/a402_(?:ck_)?[A-Za-z0-9_-]{29,64}/g, "a402_[redacted]");
  // A connector sign-in token (src/mcp-oauth.js): access a402m_, refresh a402r_.
  if (out.includes("a402m_") || out.includes("a402r_")) out = out.replace(/a402([mr])_[A-Za-z0-9_-]{20,64}/g, "a402$1_[redacted]");
  if (/basic/i.test(out)) out = out.replace(BASIC_IN_TEXT_RE, (m, head, token) => (looksLikeBase64Token(token) ? `${head}[redacted]` : m));
  const { values, long, prefixes } = secretState();
  for (const [value, isBase64] of values) {
    if (!out.includes(value)) continue;
    // An encoded form takes the rest of its base64 run with it (the password
    // half of `user:password`, the padding).
    out = isBase64 ? out.replace(new RegExp(escapeRe(value) + BASE64_TAIL, "g"), "[redacted]") : out.split(value).join("[redacted]");
  }
  // A value broken across lines first, so a cut-short match never takes
  // only the first line of it.
  if (out.includes("\n")) out = replaceSpans(out, spansAcrossBreaks(out, (j) => [...knownSpans(j, values), ...hexKeySpans(j)]));
  // A long secret, in any of its forms or cut short, with a space or a
  // character that shows nothing in it, anywhere.
  if (out.search(GAP_RE) !== -1) out = replaceSpans(out, spansAcrossBreaks(out, (j) => [...knownSpans(j, long), ...truncatedSpans(j, prefixes)], GAP_RE));
  if (prefixes.length) out = replaceSpans(out, truncatedSpans(out, prefixes));
  out = replaceSpans(out, hexKeySpans(out));
  if (/api[-_]?key=/i.test(out)) out = out.replace(API_KEY_QUERY_IN_TEXT_RE, "$1[redacted]");
  if (!out.includes("://") || !out.includes("@")) return out;
  return out.replace(USERINFO_IN_TEXT_RE, "$1[redacted]@");
}

// A 5xx a handler did not plan says what failed inside this server: a
// dependency's own message can carry an absolute path (this build's tree, a
// package under node_modules, a file URL), stack frames, a private network
// host and port, a database statement or driver wording, or a setting's name.
// None of that is the buyer's to read, so such a message is answered as the
// fixed FAULT_TEXT, as is one that runs past FAULT_TEXT_SCAN_MAX (4,096)
// characters; every other message (our own 5xx wording, an upstream's relayed
// reason) is answered unchanged, and the log keeps the original.
export const FAULT_TEXT = "The tool failed on our side.";
// Every pattern costs time linear in the text: a fault's message can carry a
// caller's whole input (a 20,000-character dotted name), so no pattern opens
// with an unbounded run that a later literal can fail after (that rescans the
// run from every start and held the event loop for a second). A stack frame's
// newline is the LAST one before "at" ([^\S\n]*, not \s*), and an internal
// host is the label character before ".internal", not the whole name.
const INTERNAL_DETAIL_RES = [
  /file:\/\/\/[\w.@~%-]/i,
  /node_modules|node:internal\//,
  /(?<![\w.:/~%-])\/(?:app|Users|home|private|tmp|var|opt|usr|srv|root|workspace|mnt|etc|proc|runner)\/[\w.@+-]/,
  /\n[^\S\n]*at\s\S/,
  /\bat\s+(?:[^\s()]+\s+)?\(?(?:file:|node:|\/)[^\s()]*:\d+:\d+/,
  /[a-z0-9-]\.internal\b/i,
  // A private, loopback or shared-address-space (CGNAT, 100.64.0.0/10) IPv4
  // address with its port.
  /\b(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}):\d{1,5}\b|\[::1\]:\d/,
  // A unique-local (fc00::/7) or link-local and site-local (fe80::/9) IPv6
  // address: its first group and the separator after the next, a fixed width
  // read once from each start.
  /(?<![\w:.])(?:f[cd][0-9a-f]{2}|fe[89a-f][0-9a-f]):[0-9a-f]{0,4}:/i,
  // A data store's or a queue's connection URL (its userinfo is a credential,
  // its host a private one): the scheme and its separator.
  /\b(?:rediss?|postgres(?:ql)?|mongodb(?:\+srv)?|amqps?|mysql):\/\//i,
  /\bSELECT\b[^\n]{0,200}?\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bCREATE\s+(?:TABLE|INDEX)\b|syntax error at or near|relation "[^"\n]{0,200}" does not exist|duplicate key value violates|\bSQLITE_[A-Z]+/,
  /\b[A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:URL|URLS|KEY|TOKEN|SECRET|PASSWORD|MNEMONIC)\b/,
];
// A message longer than this is answered as FAULT_TEXT unread, so the rule's
// cost is bounded by this length whatever a pattern does: no 5xx message a
// buyer is owed runs to pages, and one that does is a fault quoting its input.
export const FAULT_TEXT_SCAN_MAX = 4096;
/** Whether `text` holds internal detail, read over its whole length (each pattern is linear). */
export function holdsInternalDetail(text) {
  const s = String(text ?? "");
  return INTERNAL_DETAIL_RES.some((re) => re.test(s));
}
/** The text a 5xx answer carries for `text` (already passed through redactSecrets). */
export function faultAnswerText(text) {
  const s = String(text ?? "");
  if (s.length > FAULT_TEXT_SCAN_MAX) return FAULT_TEXT;
  return holdsInternalDetail(s) ? FAULT_TEXT : s;
}

// Upstream error text a keyless kit relays to the buyer: the message field of
// a JSON body when there is one (else the text), redacted whole before it is
// cut, with hidden and control characters removed and whitespace folded, at
// most `max` characters. The buyer keeps the upstream's reason, not its page.
const MESSAGE_FIELDS = ["message", "error_message", "error_description", "error", "detail", "details", "msg", "reason", "title"];
function messageOf(v, depth = 0) {
  if (typeof v === "string") return v.trim() || null;
  if (!v || typeof v !== "object" || depth > 2) return null;
  if (Array.isArray(v)) return v.length ? messageOf(v[0], depth + 1) : null;
  for (const k of MESSAGE_FIELDS) {
    const m = messageOf(v[k], depth + 1);
    if (m) return m;
  }
  return null;
}
export function upstreamErrorText(raw, max = 200) {
  let s = typeof raw === "string" ? raw : (raw == null ? "" : JSON.stringify(raw));
  s = redactSecrets(s.slice(0, 65_536));
  if (/^\s*[[{"]/.test(s)) {
    try { const m = messageOf(JSON.parse(s)); if (m) s = m; } catch { /* not JSON: keep the text */ }
  }
  s = stripHiddenCharacters(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}
