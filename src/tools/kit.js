// The utility kit: many small, deterministic, pay-per-call tools.
// Each entry: { route, name, slug, category, price, description, tags,
//   discovery, mimeType?, handler(input) -> result | { __binary, contentType } }
// Handlers receive merged { ...query, ...body } and throw { statusCode: 400 }
// (via bad()) for invalid input.
import { noteAmbiguousDates } from "./ambiguous-date.js";
import { listedOption } from "./listed-option.js";
import { limiterKey } from "../rate-limit.js";
import { createHash, createHmac, randomBytes, randomUUID, randomInt } from "node:crypto";
import { isKind, sourceFieldMissing } from "./source-field.js";
import { resolveHedged, reverseNameOf } from "./dns-resolve.js";
import { mailboxProviderOf } from "./mailbox-provider.js";
import { markEndsAtCeiling, capByCeiling, atCeiling, ceilingPassed, ceilingCutError, assertBeforeCeiling } from "../run-ceiling.js";
import { isIP } from "node:net";
import { FETCH_UA } from "../user-agents.js";
import { noteHostRequest } from "../seller-load.js"; // the request log /crawler describes
import { registryLimits } from "./rdap-registry-limits.js";
import tls from "node:tls";
import { assertQueryableName, canonicalDnsName } from "./dns-name-filter.js";
import { Worker } from "node:worker_threads";
import { threadEnv } from "./child-env.js";
import { fileURLToPath } from "node:url";
import { hiddenMode, HIDDEN_INPUT_SCHEMA, HIDDEN_OUTPUT_EXAMPLE } from "./hidden-content.js";
import { runHtml } from "./html-pool.js";
import { countSentenceEnds } from "./sentence-ends.js";
// Named imports, not a default import: js-yaml v5 dropped the default export
// ("does not provide an export named 'default'", which broke the v5 bump on
// CI). Named imports resolve on both v4 (synthesized from the CJS build) and
// v5, so this stays correct across the upgrade.
import { load as yamlLoad, dump as yamlDump, JSON_SCHEMA as YAML_JSON_SCHEMA } from "js-yaml";
import { renderMarkdown, MARKDOWN_INLINE_MAX_CHARS } from "./markdown-render.js";
import { runMarkdown } from "./markdown-pool.js";
import QRCode from "qrcode";
import { assertPublicUrl, safeFetch, ssrfDispatcher, isSsrfBlock, UNRESOLVED_OR_PRIVATE, isTransientLookupError, lookupUnavailable, resolveHostAddress, httpUrlOf } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { jsonLeafBytes, jsonStringBytes } from "../json-bytes.js";
import { markResaleCleared } from "../resale-terms.js";
import { sitemapBlocks, sitemapTexts, sitemapsDeclared } from "./sitemap-scan.js";
import { relaysStrangersText } from "./provenance.js";

const REGEX_WORKER_DEFAULT = fileURLToPath(new URL("./regex-worker.js", import.meta.url));
let REGEX_WORKER = REGEX_WORKER_DEFAULT;
const REGEX_TIMEOUT_MS = 750;
/** Test seam: run the regex tool on another worker file (a fixture that starts slowly); null restores the real one. */
export function setRegexWorkerForTest(path) { REGEX_WORKER = path || REGEX_WORKER_DEFAULT; }

// How long a regex worker may take to start (thread spawn and module load on a
// busy host) before the call is answered 503. The regex budget above starts
// only once the worker says it is about to run the pattern.
const REGEX_START_TIMEOUT_MS = 10_000;

// Run a user regex in a worker thread with a hard timeout. ReDoS patterns are
// contained to a single terminated worker instead of freezing the event loop.
// The timeout covers the regex run alone: the worker posts { started } just
// before it compiles the pattern, and only then is the budget armed, so a slow
// thread start cannot fail a benign pattern while a hostile one is still cut
// at its own budget.
export function runRegexSafely({ pattern, flags, text, maxMatches }, { startTimeoutMs = REGEX_START_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(REGEX_WORKER, { env: threadEnv(), workerData: { pattern, flags, text, maxMatches } });
    let done = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      fn(arg);
    };
    timer = setTimeout(() => {
      const err = new Error("Regex worker did not start in time; retry the call");
      err.statusCode = 503;
      finish(reject, err);
    }, startTimeoutMs);
    worker.on("message", (msg) => {
      if (msg && msg.started === true) {
        clearTimeout(timer);
        timer = setTimeout(
          () => finish(reject, bad("Regex timed out (>750ms) - pattern likely has catastrophic backtracking")),
          REGEX_TIMEOUT_MS
        );
        return;
      }
      msg.error ? finish(reject, bad(msg.error)) : finish(resolve, msg);
    });
    worker.on("error", (e) => finish(reject, bad(`Regex execution error: ${e.message}`)));
    worker.on("exit", (code) => {
      if (!done && code !== 0) finish(reject, bad("Regex worker stopped unexpectedly"));
    });
  });
}

function bad(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function need(input, field, type = "string") {
  const v = input[field];
  if (v === undefined || v === null || (type === "string" && typeof v !== "string"))
    throw bad(`Missing or invalid "${field}"`);
  return v;
}

function capText(text, max = 100_000, label = "text") {
  if (typeof text !== "string") throw bad(`"${label}" must be a string`);
  if (text.length > max) throw bad(`"${label}" exceeds ${max} characters`);
  return text;
}

// A YAML alias points at an anchored node, so a few hundred bytes of nested
// aliases can stand for billions of nodes once written out as JSON. The size
// of the expanded document is measured over the parsed graph, each shared
// node measured once, so the check itself costs one pass over what was parsed.
const YAML_JSON_MAX_BYTES = 2_000_000;
const YAML_MAX_ALIASES = 10_000;
function expandedJsonBytes(root, max) {
  const memo = new Map();
  const active = new Set();
  const size = (v) => {
    if (v === null || typeof v !== "object") return jsonLeafBytes(v);
    if (memo.has(v)) return memo.get(v);
    if (active.has(v)) throw bad("YAML refers to itself through an alias; JSON cannot represent a cycle");
    active.add(v);
    let n = 2;
    if (Array.isArray(v)) {
      for (const x of v) { n += size(x) + 1; if (n > max) break; }
    } else {
      for (const k of Object.keys(v)) { n += jsonStringBytes(k) + 2 + size(v[k]); if (n > max) break; }
    }
    active.delete(v);
    memo.set(v, n);
    return n;
  };
  return size(root);
}

function parseMaybeJson(value, label) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (e) {
    throw bad(`"${label}" is not valid JSON: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Encoding & crypto
// ---------------------------------------------------------------------------

const HASH_ALGOS = ["sha256", "sha512", "sha1", "md5"];

const B32_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid(time = Date.now()) {
  let out = "";
  let t = time;
  for (let i = 0; i < 10; i++) {
    out = B32_CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(16);
  for (let i = 0; i < 16; i++) out += B32_CROCKFORD[rand[i] % 32];
  return out;
}

function uuidV7() {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function base32Decode(str) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = str.toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw bad("Invalid base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The input checks of hash: the text and a listed algorithm. */
function readHashInput(input) {
  const text = capText(need(input, "text"));
  if (input.algo && typeof input.algo !== "string") throw bad('"algo" must be a string');
  const algo = (input.algo || "sha256").toLowerCase();
  if (!HASH_ALGOS.includes(algo)) throw bad(`algo must be one of: ${HASH_ALGOS.join(", ")}`);
  return { text, algo };
}
const ENCODE_MODES = ["encode", "decode"];
const encodingTools = [
  {
    route: "POST /api/hash",
    name: "Hash",
    slug: "hash", aliases: ["md5", "sha256", "sha-256", "sha512", "hex-digest"],
    category: "encoding",
    price: "$0.001",
    description: "Cryptographic hash of a text string (UTF-8): returns algo, hex and base64 digests. Algorithms: sha256 (default), sha512, sha1, md5. Up to 100KB of text; for every digest (plus CRC32) in one call use checksum.",
    tags: ["hash", "sha256", "checksum", "crypto"],
    discovery: {
      bodyType: "json",
      input: { text: "hello world", algo: "sha256" },
      // `algorithm` (or `alg`) sent for `algo` is read as it (src/input-aliases.js):
      // left unread, a caller who named an algorithm got sha256 without a word.
      aliasOptional: ["algo"],
      inputSchema: {
        properties: {
          text: { type: "string", description: "Text to hash (max 100KB)" },
          algo: { type: "string", description: "sha256 | sha512 | sha1 | md5" },
        },
        required: ["text"],
      },
      output: { example: { algo: "sha256", hex: "b94d27…", base64: "uU0n…" } },
    },
    // The handler's own input checks, read before a payment is asked for
    // (src/unpaid-input-check.js) and by the payment gates.
    validateInput: (input) => { readHashInput(input); },
    handler: (input) => {
      const { text, algo } = readHashInput(input);
      const h = createHash(algo).update(text);
      const buf = h.digest();
      return { algo, hex: buf.toString("hex"), base64: buf.toString("base64") };
    },
  },
  {
    route: "POST /api/hmac",
    name: "HMAC",
    slug: "hmac",
    category: "encoding",
    price: "$0.001",
    description: "HMAC signature of a message with a shared key. Algorithms: sha256 (default), sha512, sha1. Returns hex and base64.",
    tags: ["hmac", "signature", "webhook", "crypto"],
    discovery: {
      bodyType: "json",
      input: { text: "payload", key: "secret", algo: "sha256" },
      // `algorithm` (or `alg`) sent for `algo` is read as it (src/input-aliases.js):
      // left unread, a caller who named an algorithm got sha256 without a word.
      aliasOptional: ["algo"],
      inputSchema: {
        properties: {
          text: { type: "string", description: "Message to sign (max 100KB)" },
          key: { type: "string", description: "Shared secret key" },
          algo: { type: "string", description: "sha256 | sha512 | sha1" },
        },
        required: ["text", "key"],
      },
      output: { example: { algo: "sha256", hex: "f7bc…", base64: "97w…" } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"));
      const key = need(input, "key");
      if (input.algo && typeof input.algo !== "string") throw bad('"algo" must be a string');
      const algo = (input.algo || "sha256").toLowerCase();
      if (!["sha256", "sha512", "sha1"].includes(algo)) throw bad("algo must be sha256, sha512, or sha1");
      const buf = createHmac(algo, key).update(text).digest();
      return { algo, hex: buf.toString("hex"), base64: buf.toString("base64") };
    },
  },
  {
    route: "POST /api/base64",
    name: "Base64",
    slug: "base64", aliases: ["utf-8", "base64-decode", "base64-encode"],
    category: "encoding",
    price: "$0.001",
    description: "Base64 encode or decode text. mode: encode (default) or decode. Handles URL-safe base64 on decode.",
    tags: ["base64", "encode", "decode"],
    discovery: {
      bodyType: "json",
      input: { text: "hello", mode: "encode" },
      inputSchema: {
        properties: {
          text: { type: "string", description: "Input text (max 100KB)" },
          mode: { type: "string", description: "encode | decode" },
        },
        required: ["text"],
      },
      output: { example: { mode: "encode", result: "aGVsbG8=" } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"));
      const mode = listedOption(input, "mode", ENCODE_MODES);
      if (mode === "encode") return { mode, result: Buffer.from(text, "utf8").toString("base64") };
      const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(normalized, "base64");
      return { mode, result: decoded.toString("utf8") };
    },
  },
  {
    route: "POST /api/hex",
    name: "Hex",
    slug: "hex",
    category: "encoding",
    price: "$0.001",
    description: "Hex encode or decode text. mode: encode (default) or decode.",
    tags: ["hex", "encode", "decode"],
    discovery: {
      bodyType: "json",
      input: { text: "hi", mode: "encode" },
      inputSchema: {
        properties: {
          text: { type: "string", description: "Input text (max 100KB)" },
          mode: { type: "string", description: "encode | decode" },
        },
        required: ["text"],
      },
      output: { example: { mode: "encode", result: "6869" } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"));
      const mode = listedOption(input, "mode", ENCODE_MODES);
      if (mode === "encode") return { mode, result: Buffer.from(text, "utf8").toString("hex") };
      if (!/^[0-9a-fA-F]*$/.test(text) || text.length % 2) throw bad("Not a valid hex string");
      return { mode, result: Buffer.from(text, "hex").toString("utf8") };
    },
  },
  {
    route: "POST /api/url-code",
    name: "URL encode/decode",
    slug: "url-code",
    category: "encoding",
    price: "$0.001",
    description: "Percent-encode or decode a string for URLs. mode: encode (default) or decode. component: true (default) uses encodeURIComponent semantics.",
    tags: ["url", "percent-encoding", "encode", "decode"],
    discovery: {
      bodyType: "json",
      input: { text: "a b&c", mode: "encode" },
      inputSchema: {
        properties: {
          text: { type: "string", description: "Input text (max 100KB)" },
          mode: { type: "string", description: "encode | decode" },
          component: { type: "boolean", description: "Use component encoding (default true)" },
        },
        required: ["text"],
      },
      output: { example: { mode: "encode", result: "a%20b%26c" } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"));
      const mode = listedOption(input, "mode", ENCODE_MODES);
      const component = input.component !== false && input.component !== "false";
      try {
        const result =
          mode === "encode"
            ? component
              ? encodeURIComponent(text)
              : encodeURI(text)
            : component
              ? decodeURIComponent(text)
              : decodeURI(text);
        return { mode, result };
      } catch {
        throw bad("Malformed percent-encoding");
      }
    },
  },
  {
    route: "POST /api/jwt-decode",
    name: "JWT decode",
    slug: "jwt-decode",
    category: "encoding",
    price: "$0.001",
    description: "Decode a JWT without verification: header (algorithm), payload claims (subject, issuer, expiration), expiry status, and time remaining. (Decoding only: signatures are NOT verified.)",
    tags: ["jwt", "token", "auth", "decode"],
    discovery: {
      bodyType: "json",
      input: { token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZ2VudDQwMiIsIm5hbWUiOiJkZW1vIGFnZW50IiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjk5OTk5OTk5OTl9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c" },
      inputSchema: {
        properties: { token: { type: "string", maxLength: 16384, description: "The JWT string" } },
        required: ["token"],
      },
      output: { example: { header: { alg: "HS256" }, payload: { sub: "agent402", exp: 9999999999 }, expired: false } },
    },
    handler: (input) => {
      const token = capText(need(input, "token"), 16_384, "token");
      const parts = token.split(".");
      if (parts.length < 2) throw bad("Not a JWT (expected at least 2 dot-separated segments)");
      const b64 = (seg) => Buffer.from(seg.replace(/-/g, "+").replace(/_/g, "/"), "base64");
      const asJson = (seg) => { try { return JSON.parse(b64(seg).toString("utf8")); } catch { return undefined; } };
      // The header is JSON in every JOSE object; a token whose first segment
      // is not is not a JWT at all.
      const header = asJson(parts[0]);
      if (!header || typeof header !== "object") throw bad("JWT header segment is not valid base64url JSON");
      // A JWE (five segments, or an "enc" header) carries ciphertext where a
      // JWS carries claims: there is nothing to decode without the key, so the
      // header is answered and the payload is named as encrypted.
      const encrypted = parts.length === 5 || typeof header.enc === "string";
      if (encrypted) {
        return { header, payload: null, encrypted: true, segments: parts.length, verified: false, expired: null, expiresInSeconds: null,
          note: "JWE: the payload is encrypted and cannot be read without the key; only the header is decoded." };
      }
      let payload = asJson(parts[1]);
      let payloadRaw;
      if (payload === undefined || payload === null || typeof payload !== "object") {
        // A JWS whose payload is not a JSON claims set (detached, binary or
        // plain text): hand back the bytes rather than refuse the token.
        const buf = b64(parts[1]);
        const text = buf.toString("utf8");
        payloadRaw = /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text) ? text : buf.toString("base64url");
        payload = null;
      }
      const now = Math.floor(Date.now() / 1000);
      const exp = payload && typeof payload.exp === "number" ? payload.exp : null;
      return {
        header,
        payload,
        ...(payloadRaw !== undefined ? { payloadRaw, note: "The payload is not a JSON claims set; payloadRaw carries it as text or base64url." } : {}),
        signaturePresent: parts.length === 3 && parts[2].length > 0,
        verified: false,
        expired: exp !== null ? exp < now : null,
        expiresInSeconds: exp !== null ? exp - now : null,
      };
    },
  },
  {
    route: "GET /api/uuid",
    name: "Unique ID generator (UUID)",
    slug: "uuid", aliases: ["unique-id", "unique-identifiers", "time-ordered-id", "sortable-id", "uuid-v7", "timestamp-id", "embedded-timestamp"],
    category: "identifiers",
    price: "$0.001",
    description: "Generate UUIDs, the standard unique identifier format: returns version and uuids[] (lowercase, hyphenated). ?version=4 (default) or 7 (time-ordered, sortable by creation time, the better choice for database keys), ?count=1..100.",
    tags: ["uuid", "id", "identifier", "unique", "generator"],
    discovery: {
      input: { version: "7", count: "3" },
      inputSchema: {
        properties: {
          version: { type: "string", description: "4 (random) or 7 (time-ordered)" },
          count: { type: "string", description: "How many (1-100, default 1)" },
        },
      },
      output: { example: { version: 7, uuids: ["0190a1b2-…"] } },
    },
    handler: (input) => {
      const version = String(input.version || "4");
      if (!["4", "7"].includes(version)) throw bad("version must be 4 or 7");
      const count = Math.min(Math.max(parseInt(input.count, 10) || 1, 1), 100);
      const gen = version === "7" ? uuidV7 : randomUUID;
      return { version: Number(version), uuids: Array.from({ length: count }, () => gen()) };
    },
  },
  {
    route: "GET /api/ulid",
    name: "ULID generator",
    slug: "ulid",
    category: "identifiers",
    price: "$0.001",
    description: "ULIDs on demand: 26-character ULID identifiers that sort by creation time to the millisecond (a 48-bit timestamp, then 80 bits of entropy), up to 100 per call. ?count=1..100.",
    tags: ["ulid", "id", "generator", "sortable"],
    discovery: {
      input: { count: "3" },
      inputSchema: { properties: { count: { type: "string", description: "How many (1-100, default 1)" } } },
      output: { example: { ulids: ["01J9ZK7M3N…"] } },
    },
    handler: (input) => {
      const count = Math.min(Math.max(parseInt(input.count, 10) || 1, 1), 100);
      return { ulids: Array.from({ length: count }, () => ulid()) };
    },
  },
  {
    route: "GET /api/password",
    name: "Password generator",
    slug: "password", aliases: ["join-code", "invite-code", "one-time-code", "random-code"],
    category: "identifiers",
    price: "$0.001",
    description: "Generate passwords from a cryptographically secure source: letters and digits plus symbols (on by default), returned as passwords[] with their entropyBits. ?length=8..128 (default 24), ?symbols=true|false, ?count=1..20.",
    tags: ["password", "random", "generator", "security"],
    discovery: {
      input: { length: "32", symbols: "true", count: "1" },
      inputSchema: {
        properties: {
          length: { type: "string", description: "8-128, default 24" },
          symbols: { type: "string", description: "Include symbols (default true)" },
          count: { type: "string", description: "How many (1-20, default 1)" },
        },
      },
      output: { example: { passwords: ["k9#mP2…"], entropyBits: 190 } },
    },
    handler: (input) => {
      const length = Math.min(Math.max(parseInt(input.length, 10) || 24, 8), 128);
      const symbols = input.symbols !== "false" && input.symbols !== false;
      const count = Math.min(Math.max(parseInt(input.count, 10) || 1, 1), 20);
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" + (symbols ? "!@#$%^&*()-_=+[]{}<>?" : "");
      const make = () => Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join("");
      return {
        passwords: Array.from({ length: count }, make),
        entropyBits: Math.floor(length * Math.log2(alphabet.length)),
      };
    },
  },
  {
    route: "GET /api/random",
    name: "Random",
    slug: "random",
    category: "identifiers",
    price: "$0.001",
    description: "Cryptographically secure random values: ?min=&max= returns integers[], each uniform over the inclusive range; or ?bytes=1..1024 returns hex[], each N random bytes as hex. ?count=1..100 values (default 1). Use it for dice, sampling, lottery-style draws, nonces and keys.",
    tags: ["random", "entropy", "dice"],
    discovery: {
      input: { min: "1", max: "100", count: "3" },
      inputSchema: {
        properties: {
          bytes: { type: "string", description: "Return N random bytes as hex (1-1024)" },
          min: { type: "string", description: "Integer lower bound (inclusive)" },
          max: { type: "string", description: "Integer upper bound (inclusive)" },
          count: { type: "string", description: "How many values (1-100, default 1)" },
        },
      },
      output: { example: { integers: [42, 7, 93] } },
    },
    handler: (input) => {
      const count = Math.min(Math.max(parseInt(input.count, 10) || 1, 1), 100);
      if (input.bytes !== undefined) {
        const n = Math.min(Math.max(parseInt(input.bytes, 10) || 16, 1), 1024);
        return { hex: Array.from({ length: count }, () => randomBytes(n).toString("hex")) };
      }
      const min = parseInt(input.min, 10);
      const max = parseInt(input.max, 10);
      if (Number.isNaN(min) || Number.isNaN(max) || max <= min) throw bad("Provide ?bytes= or integer ?min= and ?max= with max > min");
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max + 1) || max - min >= 2 ** 48) throw bad("min and max must be safe integers less than 2^48 apart");
      return { integers: Array.from({ length: count }, () => randomInt(min, max + 1)) };
    },
  },
  {
    route: "POST /api/totp",
    name: "TOTP code",
    slug: "totp",
    category: "encoding",
    price: "$0.002",
    description: "Compute the current TOTP code (RFC 6238, 30s period, SHA-1, 6 digits) from a base32 secret. Useful for agents that must complete 2FA flows they are authorized for.",
    tags: ["totp", "2fa", "otp", "authentication"],
    discovery: {
      bodyType: "json",
      input: { secret: "JBSWY3DPEHPK3PXP" },
      inputSchema: {
        properties: {
          secret: { type: "string", description: "Base32 TOTP secret" },
          digits: { type: "number", description: "6 (default) or 8" },
        },
        required: ["secret"],
      },
      output: { example: { code: "492039", secondsRemaining: 17 } },
    },
    handler: (input) => {
      const secret = need(input, "secret");
      const digits = input.digits === 8 || input.digits === "8" ? 8 : 6;
      const key = base32Decode(secret);
      const counter = Math.floor(Date.now() / 1000 / 30);
      const msg = Buffer.alloc(8);
      msg.writeBigUInt64BE(BigInt(counter));
      const digest = createHmac("sha1", key).update(msg).digest();
      const offset = digest[digest.length - 1] & 0x0f;
      const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
      return {
        code: String(code).padStart(digits, "0"),
        secondsRemaining: 30 - (Math.floor(Date.now() / 1000) % 30),
      };
    },
  },
];

// ---------------------------------------------------------------------------
// Data conversion
// ---------------------------------------------------------------------------

// A sheet is written in slices that hand the event loop back, so its size is
// bounded by what one answer can reasonably carry, not by the serving thread.
export const JSON_TO_CSV_MAX_CELLS = 10_000_000;
export const JSON_TO_CSV_MAX_BYTES = 16_000_000;
const JSON_TO_CSV_SLICE_MS = 4;

function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}

function csvEscape(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// A CSV delimiter from a caller's field: a name (comma, semicolon, tab, pipe),
// "\\t", or any one character that is not a quote or a line break. Absent reads
// as a comma. Any other value also reads as a comma, as it always has, and the
// answer says so (`note`) rather than refusing a call that used to be served.
const CSV_DELIMITER_NAMES = { comma: ",", semicolon: ";", tab: "\t", pipe: "|", space: " ", "\\t": "\t" };
export const CSV_DELIMITER_NOTE = "unrecognized delimiter value; comma used (use comma, semicolon, tab, pipe, or one character other than a quote or a line break)";
// The largest JSON answer a CSV tool builds. An answer that repeats each
// column name per row (or per group) can grow far past its input, so its
// size is estimated from the parsed grid first and a larger one is refused
// 413 before it is built.
export const CSV_ANSWER_MAX_BYTES = 5_000_000;
// Rows times columns a CSV tool may read or write in one call, checked
// before the work: a header of many columns over short rows, which the tool
// pads, multiplies the text far past its size.
export const CSV_CELL_MAX = 200_000;
export function csvCellsTooMany(rows, cols, hint) {
  const n = rows * cols;
  if (!(n > CSV_CELL_MAX)) return null;
  return Object.assign(new Error(`The CSV holds ${n.toLocaleString("en-US")} row-by-column cells, over this tool's ${CSV_CELL_MAX.toLocaleString("en-US")}; ${hint}`), { statusCode: 413 });
}
export function csvAnswerTooLarge(estimate, hint) {
  if (!(estimate > CSV_ANSWER_MAX_BYTES)) return null;
  const err = new Error(`The answer would be about ${Math.ceil(estimate / 1e6)} MB, over the ${CSV_ANSWER_MAX_BYTES / 1e6} MB limit for this tool; ${hint}`);
  err.statusCode = 413;
  return err;
}
export function csvDelimiterOf(raw) {
  if (raw === undefined || raw === null || raw === "") return { delimiter: "," };
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    const named = Object.hasOwn(CSV_DELIMITER_NAMES, key) ? CSV_DELIMITER_NAMES[key] : null;
    if (named) return { delimiter: named };
    if (raw.length === 1 && raw !== '"' && raw !== "\n" && raw !== "\r") return { delimiter: raw };
  }
  return { delimiter: ",", note: CSV_DELIMITER_NOTE };
}

export function parseCsv(text, delimiter = ",") {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function deepDiff(a, b, path = "", out = []) {
  if (out.length >= 1000) return out;
  if (a === b) return out;
  const ta = a === null ? "null" : Array.isArray(a) ? "array" : typeof a;
  const tb = b === null ? "null" : Array.isArray(b) ? "array" : typeof b;
  if (ta !== tb || (ta !== "object" && ta !== "array")) {
    out.push({ path: path || "(root)", type: "changed", a, b });
    return out;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in a)) out.push({ path: p, type: "added", b: b[k] });
    else if (!(k in b)) out.push({ path: p, type: "removed", a: a[k] });
    else deepDiff(a[k], b[k], p, out);
  }
  return out;
}

const dataTools = [
  {
    route: "POST /api/json-format",
    name: "JSON validate and format",
    slug: "json-format", aliases: ["pretty-print", "prettify", "minify", "indent"],
    category: "conversion",
    price: "$0.001",
    description: "Validate, pretty-print (any indentation, 0-8 spaces), or minify JSON, optionally with object keys sorted. canonical: true returns the RFC 8785 (JCS) canonical form (keys sorted, no whitespace, ECMAScript number and string serialization) plus its SHA-256, for hashing and signing. Numbers are read as IEEE-754 doubles and a duplicate key keeps its last value. Returns parse errors with position when invalid.",
    tags: ["json", "format", "validate", "canonical", "pretty-print", "minify", "sort-keys"],
    discovery: {
      bodyType: "json",
      input: { json: '{"b":2,"a":1}', indent: 2, sortKeys: true },
      inputSchema: {
        properties: {
          json: { type: "string", description: "JSON text to validate/format (max 100KB)" },
          indent: { type: "number", description: "Spaces of indentation; 0 = minify (default 2). Ignored when canonical is true." },
          sortKeys: { type: "boolean", description: "Sort object keys at every depth (default false)." },
          canonical: { type: "boolean", description: "Return the RFC 8785 canonical form and its sha256 (default false)." },
        },
        required: ["json"],
      },
      output: { example: { valid: true, formatted: '{\n  "a": 1,\n  "b": 2\n}' } },
    },
    handler: (input) => {
      const text = capText(need(input, "json"), 100_000, "json");
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        return { valid: false, error: e.message };
      }
      const flag = (v, name) => {
        if (v === undefined || v === null || v === "") return false;
        if (v === true || v === "true") return true;
        if (v === false || v === "false") return false;
        throw Object.assign(new Error(`"${name}" must be true or false`), { statusCode: 400 });
      };
      const canonical = flag(input.canonical, "canonical");
      const sortKeys = canonical || flag(input.sortKeys, "sortKeys");
      // Keys sorted by UTF-16 code units (Array.prototype.sort's default), the
      // order RFC 8785 specifies; JSON.stringify already serializes numbers and
      // strings the way it requires.
      const sorted = (v) => Array.isArray(v) ? v.map(sorted)
        : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
      const value = sortKeys ? sorted(parsed) : parsed;
      if (canonical) {
        const out = JSON.stringify(value);
        return { valid: true, formatted: out, canonical: out, sha256: createHash("sha256").update(out, "utf8").digest("hex") };
      }
      const indent = input.indent === undefined ? 2 : Math.min(Math.max(parseInt(input.indent, 10) || 0, 0), 8);
      return { valid: true, formatted: JSON.stringify(value, null, indent || undefined), ...(sortKeys ? { sortedKeys: true } : {}) };
    },
  },
  {
    route: "POST /api/json-to-csv",
    name: "JSON to CSV",
    slug: "json-to-csv",
    category: "conversion",
    price: "$0.002",
    description: "Convert a JSON array of objects to CSV. Nested objects are flattened to dot-path columns. Up to 10,000 rows, 10,000,000 cells (rows times columns) and 16 MB of CSV per call; split a larger table into several calls.",
    tags: ["json", "csv", "convert", "spreadsheet"],
    discovery: {
      bodyType: "json",
      input: { json: [{ name: "Ada", role: { title: "Engineer" } }] },
      inputSchema: {
        properties: {
          json: { description: "Array of objects (or a JSON string of one)" },
          delimiter: { type: "string", description: "Default ," },
        },
        required: ["json"],
      },
      output: { example: { csv: "name,role.title\nAda,Engineer\n", rows: 1, columns: 2 } },
    },
    handler: async (input) => {
      const data = parseMaybeJson(need(input, "json", "any"), "json");
      if (!Array.isArray(data) || !data.length) throw bad('"json" must be a non-empty array of objects');
      if (data.length > 10_000) throw bad("Max 10000 rows");
      const delimiter = typeof input.delimiter === "string" && input.delimiter.length === 1 ? input.delimiter : ",";
      const flat = data.map((row) => flatten(row && typeof row === "object" ? row : { value: row }));
      const columns = [...new Set(flat.flatMap((r) => Object.keys(r)))];
      // Every row is written under every column, so rows that share no keys
      // grow the sheet with the square of the input.
      const shape = `this input makes ${data.length} rows of ${columns.length} columns`;
      const split = "Send fewer rows per call, or convert rows that share columns together";
      if (data.length * columns.length > JSON_TO_CSV_MAX_CELLS) throw bad(`Max ${JSON_TO_CSV_MAX_CELLS} cells (rows times columns); ${shape}. ${split}`);
      const lines = [columns.map(csvEscape).join(delimiter)];
      // Counted as the answer writes it: the CSV is a JSON string, so a
      // control character (a one-character delimiter may be one) is a 6-byte
      // escape, a multi-byte character its UTF-8 length, each newline 2.
      const csvBytes = (line) => jsonStringBytes(line) - 2 + 2;
      let bytes = csvBytes(lines[0]), sliceStart = performance.now(), sinceCheck = 0;
      for (const r of flat) {
        const line = columns.map((c) => csvEscape(r[c])).join(delimiter);
        bytes += csvBytes(line);
        if (bytes > JSON_TO_CSV_MAX_BYTES) throw Object.assign(bad(`Max ${JSON_TO_CSV_MAX_BYTES / 1_000_000} MB of CSV per call; ${shape}. ${split}`), { statusCode: 413 });
        lines.push(line);
        // The clock is read every 20,000 cells; a slice that has run its time ends here.
        if ((sinceCheck += columns.length) >= 20_000) {
          sinceCheck = 0;
          if (performance.now() - sliceStart > JSON_TO_CSV_SLICE_MS) { await new Promise((done) => setImmediate(done)); sliceStart = performance.now(); }
        }
      }
      return { csv: lines.join("\n") + "\n", rows: data.length, columns: columns.length };
    },
  },
  {
    route: "POST /api/csv-to-json",
    name: "CSV to JSON",
    slug: "csv-to-json", aliases: ["csv-parse", "csv-column", "semicolon-separated", "semicolon-delimited"],
    category: "conversion",
    price: "$0.002",
    description: "Parse CSV (quoted fields supported) into a JSON array of objects, using the first row as headers (header=false for arrays). Comma by default, or delimiter: semicolon, tab, pipe, or any single character other than a quote or a line break.",
    tags: ["csv", "json", "convert", "parse"],
    discovery: {
      bodyType: "json",
      input: { csv: "name,age\nAda,36\n" },
      inputSchema: {
        properties: {
          csv: { type: "string", description: "CSV text (max 100KB)" },
          delimiter: { type: "string", description: "comma (default), semicolon, tab, pipe, or any single character other than a quote or a line break" },
          header: { type: "boolean", description: "First row is headers (default true)" },
        },
        required: ["csv"],
      },
      output: { example: { rows: [{ name: "Ada", age: "36" }], count: 1 } },
    },
    handler: (input) => {
      const text = capText(need(input, "csv"), 100_000, "csv");
      const { delimiter, note } = csvDelimiterOf(input.delimiter);
      // Shown only when the value sent was not read, so every other answer is unchanged.
      const fellBack = note ? { delimiterUsed: delimiter, delimiterNote: note } : {};
      const grid = parseCsv(text, delimiter).filter((r) => !(r.length === 1 && r[0] === ""));
      if (!grid.length) throw bad("Empty CSV");
      const header = input.header !== false && input.header !== "false";
      if (!header) return { rows: grid, count: grid.length, ...fellBack };
      const cols = grid[0];
      // Each row object repeats every column name: estimate before building.
      // Names and cells are measured as JSON writes them (a control character
      // is six bytes there), each name once.
      let perRow = 2;
      for (const c of cols) perRow += JSON.stringify(c).length + 4;
      let cells = 0;
      for (let i = 1; i < grid.length; i++) for (const v of grid[i]) cells += JSON.stringify(v).length;
      const tooLarge = csvAnswerTooLarge((grid.length - 1) * perRow + cells, "send fewer rows or columns, or header=false for arrays.");
      if (tooLarge) throw tooLarge;
      const rows = grid.slice(1).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ""])));
      return { rows, count: rows.length, ...fellBack };
    },
  },
  {
    route: "POST /api/yaml-to-json",
    name: "YAML to JSON",
    slug: "yaml-to-json",
    category: "conversion",
    price: "$0.001",
    description: "Parse YAML into JSON (safe schema, no code execution).",
    tags: ["yaml", "json", "convert", "config"],
    discovery: {
      bodyType: "json",
      input: { yaml: "name: Ada\ntags:\n  - eng" },
      inputSchema: {
        properties: { yaml: { type: "string", description: "YAML text (max 100KB)" } },
        required: ["yaml"],
      },
      output: { example: { json: { name: "Ada", tags: ["eng"] } } },
    },
    handler: (input) => {
      const text = capText(need(input, "yaml"), 100_000, "yaml");
      let json;
      try {
        json = yamlLoad(text, { schema: YAML_JSON_SCHEMA, maxAliases: YAML_MAX_ALIASES }) ?? null;
      } catch (e) {
        throw bad(`YAML parse error: ${e.message.split("\n")[0]}`);
      }
      if (expandedJsonBytes(json, YAML_JSON_MAX_BYTES) > YAML_JSON_MAX_BYTES) {
        throw bad(`YAML expands past ${YAML_JSON_MAX_BYTES} bytes of JSON once its aliases are written out; send a document whose aliases expand to less`);
      }
      return { json };
    },
  },
  {
    route: "POST /api/json-to-yaml",
    name: "JSON to YAML",
    slug: "json-to-yaml",
    category: "conversion",
    price: "$0.001",
    description: "Convert any JSON value, or a JSON string of one, to YAML text: objects become mappings, arrays become block lists, lines wrap at 120 columns.",
    tags: ["json", "yaml", "convert", "config"],
    discovery: {
      bodyType: "json",
      input: { json: { name: "Ada", tags: ["eng"] } },
      inputSchema: {
        properties: { json: { description: "Any JSON value (or a JSON string of one)" } },
        required: ["json"],
      },
      output: { example: { yaml: "name: Ada\ntags:\n  - eng\n" } },
    },
    handler: (input) => {
      const data = parseMaybeJson(need(input, "json", "any"), "json");
      return { yaml: yamlDump(data, { lineWidth: 120 }) };
    },
  },
  {
    route: "POST /api/xml-to-json",
    name: "XML to JSON",
    slug: "xml-to-json",
    category: "conversion",
    price: "$0.002",
    description: "Parse XML into a JSON object tree (attributes under _attrs, text under _text; repeated elements become arrays).",
    tags: ["xml", "json", "convert", "parse"],
    discovery: {
      bodyType: "json",
      input: { xml: "<person id='1'><name>Ada</name></person>" },
      inputSchema: {
        properties: { xml: { type: "string", description: "XML text (max 100KB)" } },
        required: ["xml"],
      },
      output: { example: { json: { person: { _attrs: { id: "1" }, name: "Ada" } } } },
    },
    handler: async (input) => {
      const text = capText(need(input, "xml"), 100_000, "xml");
      // The nesting guard, the parse and the walk run in the HTML worker
      // (xmlToJsonText in ./xml-dom-ops.js), so the main thread never imports jsdom.
      return JSON.parse(await runHtml("xmlToJson", { text }, Buffer.byteLength(text)));
    },
  },
  {
    route: "POST /api/markdown-to-html",
    name: "Markdown to HTML",
    slug: "markdown-to-html",
    category: "conversion",
    price: "$0.001",
    description: "Render CommonMark + GFM markdown to HTML; headings carry id attributes. A render that runs past 10 s is stopped with a 400 that says so; a 503 means the workers are busy and the call can be retried. Neither is charged.",
    tags: ["markdown", "html", "convert", "render"],
    discovery: {
      bodyType: "json",
      input: { markdown: "# Hi\n\n**bold**" },
      inputSchema: {
        properties: { markdown: { type: "string", description: "Markdown text (max 100KB)" } },
        required: ["markdown"],
      },
      output: { example: { html: "<h1 id=\"hi\">Hi</h1>\n<p><strong>bold</strong></p>\n" } },
    },
    handler: (input, req) => {
      const text = capText(need(input, "markdown"), 100_000, "markdown");
      // A short document renders here; a longer one renders in a markdown
      // worker (./markdown-pool.js), since the renderer's cost can grow with
      // the square of the input. The pool's waiting room is fair by caller:
      // the client address, read through req.ip alone.
      if (text.length <= MARKDOWN_INLINE_MAX_CHARS) return renderMarkdown(text);
      return runMarkdown(text, { caller: typeof req?.ip === "string" ? limiterKey(req.ip) : "" });
    },
  },
  {
    route: "POST /api/html-to-markdown",
    name: "HTML to Markdown",
    slug: "html-to-markdown",
    category: "conversion",
    price: "$0.001",
    description: "Convert an HTML fragment or document you already have into clean markdown. hiddenContent reports text a reader cannot see (HTML comments, display:none or hidden elements, white-on-white or off-screen text, zero-width characters) and quotes any of it that reads as an instruction to an AI; send hidden: \"drop\" to leave it out of the markdown. (To fetch + convert a live URL, use /api/extract.)",
    tags: ["html", "markdown", "convert"],
    discovery: {
      bodyType: "json",
      input: { html: "<h1>Hi</h1><p><b>bold</b></p>" },
      inputSchema: {
        properties: { html: { type: "string", description: "HTML text (max 100KB)" }, hidden: HIDDEN_INPUT_SCHEMA },
        required: ["html"],
      },
      output: { example: { markdown: "# Hi\n\n**bold**", hiddenContent: HIDDEN_OUTPUT_EXAMPLE } },
    },
    handler: async (input) => {
      // Accept html under several common aliases; agents frequently call this
      // with `body`, `content`, or `text` instead of `html`.
      const raw = input.html ?? input.body ?? input.content ?? input.text;
      if (typeof raw !== "string" || !raw) {
        throw bad('Missing "html". Send {"html":"<h1>Hi</h1>..."} - alternate fields body/content/text are also accepted.');
      }
      const text = capText(raw, 100_000, "html");
      const mode = hiddenMode(input);
      // Parsed and converted in the HTML worker (./html-pool.js): deeply
      // nested markup holds a worker until its time limit, never the event loop.
      return runHtml("markdown", { text, mode }, Buffer.byteLength(text));
    },
  },
  {
    route: "POST /api/json-diff",
    name: "JSON diff",
    slug: "json-diff",
    category: "conversion",
    price: "$0.001",
    description: "Deep-compare two JSON values. Returns a list of changed/added/removed paths (capped at 1000 differences).",
    tags: ["json", "diff", "compare"],
    discovery: {
      bodyType: "json",
      input: { a: { x: 1, y: 2 }, b: { x: 1, y: 3, z: 4 } },
      inputSchema: {
        properties: { a: { description: "First JSON value" }, b: { description: "Second JSON value" } },
        required: ["a", "b"],
      },
      output: { example: { equal: false, differences: [{ path: "y", type: "changed", a: 2, b: 3 }, { path: "z", type: "added", b: 4 }] } },
    },
    handler: (input) => {
      if (!("a" in input) || !("b" in input)) throw bad('Provide "a" and "b"');
      const a = parseMaybeJson(input.a, "a");
      const b = parseMaybeJson(input.b, "b");
      const differences = deepDiff(a, b);
      return { equal: differences.length === 0, differences };
    },
  },
  {
    route: "POST /api/json-query",
    name: "JSON query",
    slug: "json-query",
    category: "conversion",
    price: "$0.001",
    description: 'Extract a value from JSON by dot/bracket path, e.g. "items[2].name".',
    tags: ["json", "query", "jsonpath", "extract"],
    discovery: {
      bodyType: "json",
      input: { json: { items: [{ name: "a" }, { name: "b" }] }, path: "items[1].name" },
      inputSchema: {
        properties: {
          json: { description: "JSON value (or a JSON string of one)" },
          path: { type: "string", description: 'Path like "a.b[0].c"' },
        },
        required: ["json", "path"],
      },
      output: { example: { found: true, value: "b" } },
    },
    handler: (input) => {
      const data = parseMaybeJson(need(input, "json", "any"), "json");
      const path = need(input, "path");
      const segs = path.match(/[^.[\]]+/g) ?? [];
      let cur = data;
      for (const seg of segs) {
        if (cur === null || typeof cur !== "object") return { found: false, value: null };
        cur = cur[/^\d+$/.test(seg) ? Number(seg) : seg];
        if (cur === undefined) return { found: false, value: null };
      }
      return { found: true, value: cur };
    },
  },
];

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  "a about above after again all also am an and any are as at be because been before being below between both but by can did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with you your yours yourself yourselves".split(
    " "
  )
);

function splitWords(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

function lineDiff(aText, bText) {
  const a = aText.split("\n").slice(0, 2000);
  const b = bText.split("\n").slice(0, 2000);
  const m = a.length;
  const n = b.length;
  const lcs = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ op: " ", line: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) ops.push({ op: "-", line: a[i++] });
    else ops.push({ op: "+", line: b[j++] });
  }
  while (i < m) ops.push({ op: "-", line: a[i++] });
  while (j < n) ops.push({ op: "+", line: b[j++] });
  return ops;
}

const LOREM_WORDS =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum eu fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum".split(
    " "
  );

const textTools = [
  {
    route: "POST /api/slugify",
    name: "Slugify",
    slug: "slugify",
    category: "text",
    price: "$0.001",
    description: "Turn any text into a URL-safe slug (lowercase, hyphenated, diacritics stripped).",
    tags: ["slug", "url", "text"],
    discovery: {
      bodyType: "json",
      input: { text: "Héllo, Wörld! 2024" },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: 10000, description: "Text to slugify" },
          separator: { type: "string", description: "Default -" },
        },
        required: ["text"],
      },
      output: { example: { slug: "hello-world-2024" } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"), 10_000);
      const sep = typeof input.separator === "string" && input.separator.length === 1 ? input.separator : "-";
      // Letters NFKD cannot decompose (ß, æ, ø, œ, đ, ł, þ, ð) were DROPPED, so
      // "Straße" slugged to "stra-e" (corpus, 2026-09-06). Transliterate first.
      const TRANSLIT = { "ß": "ss", "æ": "ae", "Æ": "AE", "ø": "o", "Ø": "O", "œ": "oe", "Œ": "OE", "đ": "d", "Đ": "D", "ł": "l", "Ł": "L", "þ": "th", "Þ": "TH", "ð": "d", "Ð": "D" };
      let slug = text
        .replace(/[ßæÆøØœŒđĐłŁþÞðÐ]/g, (c) => TRANSLIT[c])
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, sep);
      // Trim the separator by character, never by splicing it into a regex.
      let a = 0, b = slug.length;
      while (a < b && slug[a] === sep) a++;
      while (b > a && slug[b - 1] === sep) b--;
      slug = slug.slice(a, b);
      return { slug };
    },
  },
  {
    route: "POST /api/case",
    name: "Case convert",
    slug: "case",
    category: "text",
    price: "$0.001",
    description: "Convert text from one letter case to another. Targets: camelCase, PascalCase, snake_case, kebab-case, CONSTANT_CASE, Title Case, lowercase and UPPERCASE.",
    tags: ["case", "camel", "snake", "kebab", "text"],
    aliases: ["lowercase", "uppercase", "capitalize", "capital-letters"],
    discovery: {
      bodyType: "json",
      input: { text: "hello world example", to: "camel" },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: 50000, description: "Input text" },
          to: { type: "string", description: "camel | pascal | snake | kebab | constant | title | lower | upper" },
        },
        required: ["text", "to"],
      },
      output: { example: { result: "helloWorldExample" } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"), 50_000);
      const to = need(input, "to").toLowerCase();
      const words = splitWords(text).map((w) => w.toLowerCase());
      const capitalize = (w) => w.charAt(0).toUpperCase() + w.slice(1);
      const map = {
        camel: () => words.map((w, i) => (i ? capitalize(w) : w)).join(""),
        pascal: () => words.map(capitalize).join(""),
        snake: () => words.join("_"),
        kebab: () => words.join("-"),
        constant: () => words.join("_").toUpperCase(),
        title: () => words.map(capitalize).join(" "),
        lower: () => text.toLowerCase(),
        upper: () => text.toUpperCase(),
      };
      if (!Object.hasOwn(map, to)) throw bad(`"to" must be one of: ${Object.keys(map).join(", ")}`);
      return { result: map[to]() };
    },
  },
  {
    route: "POST /api/text-stats",
    name: "Text statistics",
    slug: "text-stats",
    category: "text",
    price: "$0.001",
    description: "Counts for any text in one call: characters (Unicode code points), words, sentences, paragraphs, avgWordLength, readingTimeMinutes (200 words a minute) and estimatedTokens, a rough LLM token estimate (about 4 characters a token, one per Chinese or Japanese character). Chinese and Japanese text, which has no spaces, is counted a character per word, and 。！？ end sentences. Use it to budget a prompt or size a document before sending it; for an exact count on one model's tokenizer use a tokenizer tool.",
    tags: ["text", "statistics", "tokens", "reading-time"],
    discovery: {
      bodyType: "json",
      input: { text: "The x402 protocol lets an agent pay for a single request. A server answers with payment terms, the agent signs a stablecoin authorization, and the request is retried with the payment attached. Payment settles on chain, so the server needs no account and the agent needs no subscription. The x402 protocol prices each request on its own, and payment terms travel with the request itself." },
      inputSchema: {
        properties: { text: { type: "string", description: "Text to analyze (max 500KB)" } },
        required: ["text"],
      },
      output: { example: { characters: 386, words: 65, sentences: 4, paragraphs: 1, avgWordLength: 4.95, readingTimeMinutes: 0.3, estimatedTokens: 97 } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"), 500_000);
      // Chinese and Japanese are written without spaces, so splitting on
      // whitespace counted a whole paragraph as one word and one sentence.
      // Each Han/kana character counts as a word; a run of anything else
      // between spaces is a word only if it carries a letter or digit (a
      // lone "-" or "。" is punctuation, not a word).
      const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
      const words = (text.match(new RegExp(`[${CJK}]|[^\\s${CJK}]+`, "gu")) || []).filter((w) => /[\p{L}\p{N}]/u.test(w));
      const cjkChars = (text.match(new RegExp(`[${CJK}]`, "gu")) || []).length;
      const codePoints = [...text].length;
      const sentences = (countSentenceEnds(text) + (text.match(/[。！？]+/g) || []).length) || (words.length ? 1 : 0);
      const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim()).length;
      return {
        characters: codePoints,
        words: words.length,
        sentences,
        paragraphs,
        avgWordLength: words.length ? +([...words.join("")].length / words.length).toFixed(2) : 0,
        readingTimeMinutes: +(words.length / 200).toFixed(1),
        estimatedTokens: Math.round((codePoints - cjkChars) / 4 + cjkChars),
      };
    },
  },
  {
    route: "POST /api/keywords",
    name: "Keyword extraction",
    slug: "keywords",
    category: "text",
    price: "$0.002",
    description: "Top keywords and two-word phrases by frequency (stopwords removed). Cheap, deterministic signal for routing, tagging, and dedup.",
    tags: ["keywords", "nlp", "text", "tagging"],
    discovery: {
      bodyType: "json",
      input: { text: "The x402 protocol lets an agent pay for a single request. A server answers with payment terms, the agent signs a stablecoin authorization, and the request is retried with the payment attached. Payment settles on chain, so the server needs no account and the agent needs no subscription. The x402 protocol prices each request on its own, and payment terms travel with the request itself.", limit: 10 },
      inputSchema: {
        properties: {
          text: { type: "string", description: "Text to analyze (max 500KB)" },
          limit: { type: "number", description: "Max keywords (default 15)" },
        },
        required: ["text"],
      },
      output: { example: { keywords: [{ term: "request", count: 4 }, { term: "payment", count: 4 }, { term: "agent", count: 3 }], phrases: [{ term: "x402 protocol", count: 2 }, { term: "payment terms", count: 2 }] } },
    },
    handler: (input) => {
      const text = capText(need(input, "text"), 500_000);
      const limit = Math.min(Math.max(parseInt(input.limit, 10) || 15, 1), 50);
      const words = text.toLowerCase().match(/[a-z][a-z0-9'-]{2,}/g) || [];
      const counts = new Map();
      const pairCounts = new Map();
      let prev = null;
      for (const w of words) {
        const stop = STOPWORDS.has(w);
        if (!stop) counts.set(w, (counts.get(w) || 0) + 1);
        if (prev && !stop && !STOPWORDS.has(prev)) {
          const pair = `${prev} ${w}`;
          pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
        }
        prev = stop ? null : w;
      }
      const top = (m, n) =>
        [...m.entries()]
          .filter(([, c]) => c > 1)
          .sort((x, y) => y[1] - x[1])
          .slice(0, n)
          .map(([term, count]) => ({ term, count }));
      return { keywords: top(counts, limit), phrases: top(pairCounts, Math.min(limit, 10)) };
    },
  },
  {
    route: "POST /api/text-diff",
    name: "Text diff",
    slug: "text-diff",
    category: "text",
    price: "$0.001",
    description: "Line-by-line diff of two texts (LCS). Returns unified-style ops and change counts. Up to 2000 lines per side.",
    tags: ["diff", "compare", "text"],
    discovery: {
      bodyType: "json",
      input: { a: "line1\nline2", b: "line1\nline2 changed" },
      inputSchema: {
        properties: {
          a: { type: "string", description: "Original text" },
          b: { type: "string", description: "New text" },
        },
        required: ["a", "b"],
      },
      output: { example: { added: 1, removed: 1, unchanged: 1, diff: [{ op: " ", line: "line1" }, { op: "-", line: "line2" }, { op: "+", line: "line2 changed" }] } },
    },
    handler: (input) => {
      const a = capText(need(input, "a"), 200_000, "a");
      const b = capText(need(input, "b"), 200_000, "b");
      const diff = lineDiff(a, b);
      return {
        added: diff.filter((d) => d.op === "+").length,
        removed: diff.filter((d) => d.op === "-").length,
        unchanged: diff.filter((d) => d.op === " ").length,
        diff,
      };
    },
  },
  {
    route: "POST /api/regex",
    name: "Regex test",
    slug: "regex",
    category: "text",
    price: "$0.001",
    description: "Run a regular expression against text. Returns up to 100 matches with index and capture groups. Pattern ≤ 200 chars, text ≤ 10KB.",
    tags: ["regex", "match", "text", "pattern"],
    discovery: {
      bodyType: "json",
      input: { pattern: "\\b(\\w+)@(\\w+\\.\\w+)\\b", flags: "g", text: "mail me at a@b.com" },
      inputSchema: {
        properties: {
          pattern: { type: "string", maxLength: 200, description: "Regex pattern (JS syntax, max 200 chars)" },
          flags: { type: "string", description: "Regex flags, e.g. gi (default g)" },
          text: { type: "string", maxLength: 10000, description: "Text to search (max 10KB)" },
        },
        required: ["pattern", "text"],
      },
      output: { example: { matchCount: 1, matches: [{ match: "a@b.com", index: 11, groups: ["a", "b.com"] }] } },
    },
    handler: (input) => {
      const pattern = capText(need(input, "pattern"), 200, "pattern");
      const text = capText(need(input, "text"), 10_000);
      const flags = typeof input.flags === "string" && /^[gimsuy]*$/.test(input.flags) ? input.flags : "g";
      // Executed in a worker with a hard timeout - see runRegexSafely (ReDoS guard).
      return runRegexSafely({ pattern, flags, text, maxMatches: 100 });
    },
  },
  {
    route: "GET /api/lorem",
    name: "Lorem ipsum",
    slug: "lorem",
    category: "text",
    price: "$0.001",
    description: "Lorem ipsum filler text for mockups, layouts and test fixtures: 1 to 20 paragraphs, or an exact count of 1 to 2,000 words. ?paragraphs=1..20 or ?words=1..2000.",
    tags: ["lorem", "placeholder", "generator", "text"],
    discovery: {
      input: { paragraphs: "2" },
      inputSchema: {
        properties: {
          paragraphs: { type: "string", description: "1-20 (default 1)" },
          words: { type: "string", description: "Alternative: exact word count (1-2000)" },
        },
      },
      output: { example: { text: "Lorem ipsum dolor sit amet…" } },
    },
    handler: (input) => {
      const pick = (i) => LOREM_WORDS[(i * 7 + randomInt(5)) % LOREM_WORDS.length];
      if (input.words !== undefined) {
        const n = Math.min(Math.max(parseInt(input.words, 10) || 50, 1), 2000);
        const ws = Array.from({ length: n }, (_, i) => pick(i));
        ws[0] = ws[0][0].toUpperCase() + ws[0].slice(1);
        return { text: ws.join(" ") + "." };
      }
      const paras = Math.min(Math.max(parseInt(input.paragraphs, 10) || 1, 1), 20);
      const out = [];
      for (let p = 0; p < paras; p++) {
        const n = 40 + randomInt(40);
        const ws = Array.from({ length: n }, (_, i) => pick(i + p * 13));
        ws[0] = ws[0][0].toUpperCase() + ws[0].slice(1);
        out.push(ws.join(" ") + ".");
      }
      return { text: out.join("\n\n") };
    },
  },
];

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

function formatInTz(date, tz) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      dateStyle: "short",
      timeStyle: "long",
      hourCycle: "h23",
    }).format(date);
  } catch {
    throw bad(`Unknown timezone: ${tz}`);
  }
}

// The same instant as an ISO 8601 local time with its UTC offset
// ("2026-06-11T19:00:00+09:00"), which a program can parse back; `local` is a
// display string whose layout follows the runtime's locale data. Exported for
// the offline test.
export function isoInTz(date, tz) {
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(date).map((x) => [x.type, x.value]));
  } catch {
    throw bad(`Unknown timezone: ${tz}`);
  }
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offMin = Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const sign = offMin < 0 ? "-" : "+";
  const abs = Math.abs(offMin);
  const utcOffset = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return { localIso: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${utcOffset}`, utcOffset };
}

// A list of IANA zones from an array or a comma-separated string; absent reads
// as none. Each name is checked, and a bad one is a 400 naming the field.
const TIME_CONVERT_MAX_ZONES = 50;
function zoneList(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list || list.length > TIME_CONVERT_MAX_ZONES) throw bad(`"zones" must be a list of at most ${TIME_CONVERT_MAX_ZONES} IANA time zones`);
  const zones = [];
  for (const z of list) {
    if (typeof z !== "string" || !z.trim() || z.length > 64) throw bad('"zones" must hold IANA time zone names, like Asia/Tokyo');
    try { new Intl.DateTimeFormat("en-US", { timeZone: z.trim() }); } catch { throw bad(`"zones" holds an unknown time zone: ${z.trim()}`); }
    zones.push(z.trim());
  }
  return zones;
}

function parseWhen(value) {
  if (value === undefined || value === null || value === "now") return new Date();
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const n = Number(value);
    const at = new Date(n < 1e12 ? n * 1000 : n); // seconds vs ms
    if (Number.isNaN(at.getTime())) throw bad(`Cannot read ${String(value).slice(0, 40)} as an epoch time: send seconds or milliseconds between the years -271821 and 275760`);
    return at;
  }
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) throw bad(`Cannot parse date/time: ${value}`);
  return d;
}

const CRON_MAX_CHARS = 1000; // every value of every field, listed one by one, is under 400
/** The values a cron field names. `last` is the highest number it may name when
 *  that is more than `max`: weekday 7 is Sunday, the same day as 0. */
function parseCronField(field, min, max, last = max) {
  const set = new Set();
  for (const part of field.split(",")) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw bad(`Invalid cron field: ${part}`);
    const step = m[2] ? parseInt(m[2], 10) : 1;
    if (step < 1) throw bad(`Cron step must be 1 or more: ${part}`); // the loop below moves by it
    let lo = min;
    let hi = max;
    if (m[1] !== "*") {
      const range = m[1].split("-").map(Number);
      lo = range[0];
      hi = range.length > 1 ? range[1] : step > 1 ? Math.max(max, lo) : range[0];
    }
    if (lo < min || hi > last || lo > hi) throw bad(`Cron value out of range: ${part}`);
    for (let v = lo; v <= hi; v += step) set.add(v > max ? min : v);
  }
  return set;
}

const timeTools = [
  {
    route: "GET /api/time",
    name: "Current time",
    slug: "time",
    category: "time",
    price: "$0.001",
    description: "Current time: UTC ISO, epoch seconds/ms, day of week/year, ISO week, optionally rendered in any IANA timezone via ?tz=.",
    tags: ["time", "clock", "timezone", "utc"],
    discovery: {
      input: { tz: "America/New_York" },
      inputSchema: { properties: { tz: { type: "string", description: "IANA timezone (optional)" } } },
      output: { example: { utc: "2026-06-11T10:00:00.000Z", epochSeconds: 1781172000, dayOfWeek: "Thursday", local: "2026-06-11 06:00:00 EDT" } },
    },
    handler: (input) => {
      const now = new Date();
      const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
      const dayOfYear = Math.floor((now - start) / 86_400_000) + 1;
      const out = {
        utc: now.toISOString(),
        epochSeconds: Math.floor(now.getTime() / 1000),
        epochMillis: now.getTime(),
        dayOfWeek: now.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }),
        dayOfYear,
      };
      if (input.tz) {
        out.timezone = input.tz;
        out.local = formatInTz(now, input.tz);
      }
      return out;
    },
  },
  {
    route: "POST /api/time-convert",
    name: "Time convert",
    slug: "time-convert",
    category: "time",
    price: "$0.001",
    description: "Convert between epoch (s or ms), ISO 8601, and any IANA time zone. Give a value (epoch seconds or milliseconds, an ISO string, or 'now', the default), get every representation back: utc, epochSeconds, epochMillis and, with tz, timezone, localIso (ISO 8601 with the zone's offset, e.g. 2026-06-11T19:00:00+09:00), utcOffset and local (a display string). zones takes a list of up to 50 IANA time zones and returns the same instant in each, in one answer. A bare number under 1e12 is read as seconds, otherwise as milliseconds.",
    tags: ["time", "epoch", "timezone", "convert", "iso8601"],
    discovery: {
      bodyType: "json",
      input: { value: 1781172000, tz: "Asia/Tokyo" },
      // No value is now: the schema says so, and the synonyms a caller sends
      // for `value` still fill it (src/input-aliases.js).
      aliasOptional: ["value"],
      inputSchema: {
        properties: {
          value: { description: "Epoch seconds/ms, ISO string, or 'now' (the default)" },
          tz: { type: "string", description: "IANA timezone to render in (optional)" },
          zones: { type: "array", items: { type: "string" }, description: `Up to ${TIME_CONVERT_MAX_ZONES} IANA time zones to render the same instant in (optional); a comma-separated string also works` },
        },
      },
      output: { example: { utc: "2026-06-11T10:00:00.000Z", epochSeconds: 1781172000, epochMillis: 1781172000000, timezone: "Asia/Tokyo", local: "2026-06-11, 19:00:00 GMT+9", localIso: "2026-06-11T19:00:00+09:00", utcOffset: "+09:00" } },
    },
    validateInput: (input) => { parseWhen(input.value); },
    handler: (input) => {
      const d = parseWhen(input.value);
      const out = { utc: d.toISOString(), epochSeconds: Math.floor(d.getTime() / 1000), epochMillis: d.getTime() };
      if (input.tz) {
        out.timezone = input.tz;
        out.local = formatInTz(d, input.tz);
        Object.assign(out, isoInTz(d, input.tz));
      }
      const zones = zoneList(input.zones);
      if (zones) out.zones = zones.map((tz) => ({ timezone: tz, local: formatInTz(d, tz), ...isoInTz(d, tz) }));
      return out;
    },
  },
  {
    route: "POST /api/cron-next",
    name: "Cron next runs",
    slug: "cron-next",
    category: "time",
    price: "$0.001",
    description: "Parse a 5-field cron expression and return the next N run times (UTC).",
    tags: ["cron", "schedule", "time"],
    discovery: {
      bodyType: "json",
      input: { expr: "*/15 9-17 * * 1-5", count: 5 },
      inputSchema: {
        properties: {
          expr: { type: "string", maxLength: CRON_MAX_CHARS, description: "5-field cron: minute hour day-of-month month day-of-week" },
          count: { type: "number", description: "How many upcoming runs (1-20, default 5)" },
          from: { description: "Start time (epoch/ISO, default now)" },
        },
        required: ["expr"],
      },
      output: { example: { expr: "*/15 9-17 * * 1-5", next: ["2026-06-11T09:00:00.000Z"] } },
    },
    handler: (input) => {
      const expr = need(input, "expr").trim();
      if (expr.length > CRON_MAX_CHARS) throw bad(`Cron expression is over ${CRON_MAX_CHARS} characters`);
      const fields = expr.split(/\s+/);
      if (fields.length !== 5) throw bad("Cron expression must have 5 fields");
      const [minS, hourS, domS, monS, dowS] = fields;
      const minutes = parseCronField(minS, 0, 59);
      const hours = parseCronField(hourS, 0, 23);
      const doms = parseCronField(domS, 1, 31);
      const months = parseCronField(monS, 1, 12);
      const dows = parseCronField(dowS, 0, 6, 7);
      const count = Math.min(Math.max(parseInt(input.count, 10) || 5, 1), 20);
      const domRestricted = domS !== "*";
      const dowRestricted = dowS !== "*";
      const next = [];
      const cursor = parseWhen(input.from);
      cursor.setUTCSeconds(0, 0);
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
      const end = cursor.getTime() + 366 * 86_400_000;
      while (cursor.getTime() < end && next.length < count) {
        const okDay =
          domRestricted && dowRestricted
            ? doms.has(cursor.getUTCDate()) || dows.has(cursor.getUTCDay())
            : doms.has(cursor.getUTCDate()) && dows.has(cursor.getUTCDay());
        // A day or an hour with no run in it is passed in one step.
        if (!okDay || !months.has(cursor.getUTCMonth() + 1)) { cursor.setUTCHours(24, 0); continue; }
        if (!hours.has(cursor.getUTCHours())) { cursor.setUTCHours(cursor.getUTCHours() + 1, 0); continue; }
        if (minutes.has(cursor.getUTCMinutes())) next.push(cursor.toISOString());
        cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
      }
      return { expr, next };
    },
  },
  {
    route: "POST /api/duration",
    name: "Duration parse/humanize",
    slug: "duration",
    category: "time",
    price: "$0.001",
    description: 'Parse a duration like "2h30m" / "1d4h" / "90s" to seconds, or humanize a number of seconds.',
    tags: ["duration", "time", "parse", "humanize"],
    discovery: {
      bodyType: "json",
      input: { value: "2h30m" },
      inputSchema: {
        properties: { value: { description: 'Duration string ("1d2h3m4s") or number of seconds' } },
        required: ["value"],
      },
      output: { example: { seconds: 9000, human: "2h 30m", iso8601: "PT2H30M" } },
    },
    handler: (input) => {
      let seconds;
      const v = input.value;
      if (typeof v === "number") seconds = v;
      else if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) seconds = Number(v);
      else if (typeof v === "string") {
        // `ms` must precede `m` - JS alternation is first-match-wins, so listing
        // `m` first made `ms` dead code (parsing "500ms" as 500 minutes).
        // Digit runs are bounded and must start at a digit boundary, so a long
        // run of digits is not rescanned from every start position.
        const matches = [...v.toLowerCase().matchAll(/(?<![\d.])(\d{1,15}(?:\.\d{1,15})?)\s*(ms|w|d|h|m|s)/g)];
        if (!matches.length) throw bad(`Cannot parse duration: ${v}`);
        const mult = { w: 604800, d: 86400, h: 3600, m: 60, s: 1, ms: 0.001 };
        seconds = matches.reduce((acc, m) => acc + Number(m[1]) * mult[m[2]], 0);
      } else throw bad('Provide "value" as a duration string or seconds');
      const units = [
        ["d", 86400],
        ["h", 3600],
        ["m", 60],
        ["s", 1],
      ];
      let rest = Math.round(seconds);
      const human = [];
      const isoParts = { d: 0, h: 0, m: 0, s: 0 };
      for (const [u, mul] of units) {
        const q = Math.floor(rest / mul);
        if (q) {
          human.push(`${q}${u}`);
          isoParts[u] = q;
        }
        rest %= mul;
      }
      const iso =
        "P" + (isoParts.d ? `${isoParts.d}D` : "") + ("T" + (isoParts.h ? `${isoParts.h}H` : "") + (isoParts.m ? `${isoParts.m}M` : "") + (isoParts.s ? `${isoParts.s}S` : "")).replace(/^T$/, "T0S");
      return { seconds, human: human.join(" ") || "0s", iso8601: iso };
    },
  },
  {
    route: "POST /api/date-diff",
    name: "Date difference",
    slug: "date-diff", aliases: ["date-difference", "days-between"],
    category: "time",
    price: "$0.001",
    description: "Difference between two dates/times in ms, seconds, minutes, hours, days, and a human summary.",
    tags: ["date", "diff", "time", "compare", "duration"],
    discovery: {
      bodyType: "json",
      input: { from: "2026-01-01", to: "2026-06-11T10:00:00Z" },
      inputSchema: {
        properties: {
          from: { description: "Start (epoch/ISO)" },
          to: { description: "End (epoch/ISO, default now)" },
        },
        required: ["from"],
      },
      output: { example: { millis: 13948800000, days: 161.4, human: "161d 10h" } },
    },
    validateInput: (input) => { parseWhen(input.from); parseWhen(input.to); },
    handler: (input) => {
      const from = parseWhen(need(input, "from", "any"));
      const to = parseWhen(input.to);
      const ms = to.getTime() - from.getTime();
      const abs = Math.abs(ms);
      const days = Math.floor(abs / 86_400_000);
      const hours = Math.floor((abs % 86_400_000) / 3_600_000);
      return {
        from: from.toISOString(),
        to: to.toISOString(),
        millis: ms,
        seconds: +(ms / 1000).toFixed(1),
        minutes: +(ms / 60_000).toFixed(2),
        hours: +(ms / 3_600_000).toFixed(2),
        days: +(ms / 86_400_000).toFixed(2),
        human: `${ms < 0 ? "-" : ""}${days}d ${hours}h`,
      };
    },
  },
];
noteAmbiguousDates(timeTools, { "time-convert": ["value"], "cron-next": ["from"], "date-diff": ["from", "to"] });

// ---------------------------------------------------------------------------
// Validation & parsing
// ---------------------------------------------------------------------------

const MIME_MAP = {
  txt: "text/plain", html: "text/html", css: "text/css", csv: "text/csv", md: "text/markdown",
  js: "text/javascript", mjs: "text/javascript", json: "application/json", xml: "application/xml",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", ico: "image/x-icon", avif: "image/avif", bmp: "image/bmp", tiff: "image/tiff",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", avi: "video/x-msvideo", mkv: "video/x-matroska",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  wasm: "application/wasm", yaml: "application/yaml", yml: "application/yaml", toml: "application/toml",
  webmanifest: "application/manifest+json", epub: "application/epub+zip", rtf: "application/rtf",
};

function hexToRgb(hex) {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) throw bad(`Invalid hex color: ${hex}`);
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function rgbToHsl(r, g, b) {
  (r /= 255), (g /= 255), (b /= 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

function luhnValid(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function parseSemver(v) {
  const m = String(v).trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!m) throw bad(`Not a valid semver: ${v}`);
  return { major: +m[1], minor: +m[2], patch: +m[3], prerelease: m[4] ?? null, build: m[5] ?? null };
}

function compareSemver(a, b) {
  for (const k of ["major", "minor", "patch"]) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

// email-validate's MX lookup, replaceable in a test (no network there).
// Through the shared lookup (dns-resolve.js): the domain is the caller's, and
// an answer for a name that leads into the host's private zone is not read back.
const resolveMx = (name) => resolveHedged(name, "MX");
let mxLookup = resolveMx;
/** Test seam: `fn(domain)` answers the MX rows; no argument restores DNS. */
export function _setMxLookupForTest(fn) { mxLookup = typeof fn === "function" ? fn : resolveMx; }
/** The input checks of ip-info, run before payment and before any source is read. */
function readIpInfoInput(input) {
  const ip = need(input, "ip").trim();
  const version = isIP(ip);
  if (!version) throw bad("Not a valid IP address");
  return { ip, version };
}
/** The input checks of email-validate, run before payment and before any source is read. */
function readEmailValidateInput(input) {
  const email = need(input, "email").trim();
  return { email };
}

const validationTools = [
  {
    route: "POST /api/email-validate",
    name: "Email validate",
    slug: "email-validate",
    category: "validation",
    price: "$0.001",
    description: "Validate an email address: syntax check plus live MX record lookup on the domain (deliverability signal, not a guarantee). mailboxProvider names who hosts the domain's mail, read from those MX records: {id, name, type}, with type hosted (Google Workspace / Gmail, Microsoft 365 / Outlook, Zoho and other known hosts), gateway, forwarding, disposable, self-hosted or unknown; null when the domain has no MX.",
    tags: ["email", "validate", "mx", "deliverability", "mailbox-provider", "disposable"],
    discovery: {
      bodyType: "json",
      input: { email: "someone@gmail.com" },
      inputSchema: {
        properties: { email: { type: "string", description: "Email address to check" } },
        required: ["email"],
      },
      // example.com publishes a null MX (RFC 7505: accepts no mail), so its
      // honest answer is deliverableDomain:false with no records; the
      // documented example must show a domain that does receive mail.
      output: { example: { email: "someone@gmail.com", syntaxValid: true, domain: "gmail.com", mxRecords: ["gmail-smtp-in.l.google.com", "alt1.gmail-smtp-in.l.google.com"], deliverableDomain: true, mailboxProvider: { id: "google", name: "Google Workspace / Gmail", type: "hosted" } } },
    },
    validateInput: readEmailValidateInput,
    handler: async (input) => {
      const { email } = readEmailValidateInput(input);
      const syntaxValid = email.length <= 254 && /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]{2,}$/.test(email);
      const domain = syntaxValid ? email.split("@")[1].toLowerCase() : null;
      let mxRecords = [];
      // The name the filter judged (its canonical form) is the name asked
      // for; a domain that has none is asked of no resolver.
      const asked = domain && canonicalDnsName(domain) ? assertQueryableName(domain) : null;
      if (asked) {
        try {
          // RFC 7505 null MX ("0 .") declares the domain accepts NO mail; Node
          // hands it back as exchange "" or "." and it used to count as a
          // record, so example.com read deliverable (corpus, 2026-09-06).
          mxRecords = (await mxLookup(asked)).sort((a, b) => a.priority - b.priority).map((r) => r.exchange).filter((x) => x && x !== ".");
        } catch {
          mxRecords = [];
        }
      }
      // Who hosts the mail, from the MX hosts just read (no further lookup).
      return { email, syntaxValid, domain, mxRecords: mxRecords.slice(0, 10), deliverableDomain: mxRecords.length > 0, mailboxProvider: mailboxProviderOf(mxRecords, domain) };
    },
  },
  {
    route: "POST /api/url-parse",
    name: "URL parse",
    slug: "url-parse",
    category: "validation",
    price: "$0.001",
    description: "Parse a URL into components: protocol, host, port, path, query params (decoded), hash, origin, punycode hostname.",
    tags: ["url", "parse", "query-string"],
    discovery: {
      bodyType: "json",
      input: { url: "https://ex.com:8080/a/b?x=1&y=hello%20world#frag" },
      inputSchema: {
        properties: { url: { type: "string", description: "URL to parse" } },
        required: ["url"],
      },
      output: { example: { protocol: "https:", hostname: "ex.com", port: "8080", pathname: "/a/b", query: { x: "1", y: "hello world" }, hash: "#frag" } },
    },
    handler: (input) => {
      let u;
      try {
        u = new URL(need(input, "url"));
      } catch {
        throw bad("Invalid URL");
      }
      return {
        href: u.href,
        protocol: u.protocol,
        username: u.username,
        hostname: u.hostname,
        port: u.port,
        pathname: u.pathname,
        query: Object.fromEntries(u.searchParams.entries()),
        hash: u.hash,
        origin: u.origin,
      };
    },
  },
  {
    route: "POST /api/ip-info",
    // It reads the address itself and its PTR record, never a location: no
    // name, tag or description word offers it as a geolocation tool.
    name: "IP address type and reverse DNS",
    slug: "ip-info",
    category: "validation",
    price: "$0.001",
    description: "Classify an IP address by type: version (4 or 6), scope (public, private, loopback, link-local or CGNAT), its integer form for IPv4, and its reverse-DNS (PTR) names. It reads the address and its PTR record only, so it reports no country, city or network owner.",
    tags: ["ip", "ip-address", "network", "ptr", "reverse-dns"],
    // Search-only names (aliases stay out of the 402 listing text).
    aliases: ["reverse-dns", "ptr-lookup"],
    discovery: {
      bodyType: "json",
      input: { ip: "8.8.8.8" },
      inputSchema: {
        properties: { ip: { type: "string", description: "IPv4 or IPv6 address" } },
        required: ["ip"],
      },
      output: { example: { ip: "8.8.8.8", version: 4, scope: "public", ptr: ["dns.google"] } },
    },
    validateInput: readIpInfoInput,
    handler: async (input) => {
      const { ip, version } = readIpInfoInput(input);
      let scope = "public";
      if (version === 4) {
        const [a, b] = ip.split(".").map(Number);
        if (a === 127) scope = "loopback";
        else if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) scope = "private";
        else if (a === 169 && b === 254) scope = "link-local";
        else if (a === 100 && b >= 64 && b <= 127) scope = "cgnat";
      } else {
        const lower = ip.toLowerCase();
        if (lower === "::1") scope = "loopback";
        else if (lower.startsWith("fe80")) scope = "link-local";
        else if (lower.startsWith("fc") || lower.startsWith("fd")) scope = "private";
      }
      let ptr = [];
      if (scope === "public") {
        // The shared lookup (dns-resolve.js: a reverse name that is an alias
        // is answered by the public resolvers), under a signal of its own so
        // that a run's ceiling (src/run-ceiling.js; none on a direct route)
        // can end the query.
        const ending = new AbortController();
        const off = atCeiling(() => ending.abort());
        try {
          assertBeforeCeiling();
          ptr = await resolveHedged(reverseNameOf(ip), "PTR", { signal: ending.signal });
        } catch (e) {
          // A lookup the ceiling ended is a run that did not finish, never "no PTR record".
          if (e?.ceilingCut || ceilingPassed()) throw ceilingCutError();
          ptr = [];
        } finally { off(); }
      }
      const out = { ip, version, scope, ptr: ptr.slice(0, 5) };
      if (version === 4) out.integer = ip.split(".").reduce((acc, o) => acc * 256 + Number(o), 0);
      return out;
    },
  },
  {
    route: "POST /api/user-agent",
    name: "User-agent parse",
    slug: "user-agent",
    category: "validation",
    price: "$0.001",
    description: "Heuristic user-agent string parser: browser, version, OS, device class, and bot detection.",
    tags: ["user-agent", "browser", "bot-detection", "parse"],
    discovery: {
      bodyType: "json",
      input: { ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36" },
      inputSchema: {
        properties: { ua: { type: "string", maxLength: 2000, description: "User-Agent header value" } },
        required: ["ua"],
      },
      output: { example: { browser: "Chrome", version: "125.0", os: "Windows", device: "desktop", bot: false } },
    },
    handler: (input) => {
      const ua = capText(need(input, "ua"), 2000, "ua");
      const bot = /bot|crawler|spider|scraper|curl|wget|python-requests|httpclient|gptbot|claudebot|googlebot|bingbot/i.test(ua);
      const tests = [
        ["Edge", /Edg(?:e|A|iOS)?\/([\d.]+)/],
        ["Opera", /OPR\/([\d.]+)/],
        ["Samsung Internet", /SamsungBrowser\/([\d.]+)/],
        ["Chrome", /Chrome\/([\d.]+)/],
        ["Firefox", /Firefox\/([\d.]+)/],
        ["Safari", /Version\/([\d.]+).*Safari/],
      ];
      let browser = null;
      let version = null;
      for (const [name, re] of tests) {
        const m = ua.match(re);
        if (m) {
          browser = name;
          version = m[1];
          break;
        }
      }
      const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
      const device = /Mobile|iPhone|Android.*Mobile/.test(ua) ? "mobile" : /iPad|Tablet/.test(ua) ? "tablet" : "desktop";
      return { browser, version, os, device, bot };
    },
  },
  {
    route: "POST /api/color",
    name: "Color convert",
    slug: "color",
    category: "validation",
    price: "$0.001",
    description: 'Convert a color between hex, RGB, and HSL. Accepts "#1a2b3c", "rgb(26,43,60)", or "hsl(210,40%,17%)".',
    tags: ["color", "hex", "rgb", "hsl", "convert"],
    discovery: {
      bodyType: "json",
      input: { color: "#4ade80" },
      inputSchema: {
        properties: { color: { type: "string", description: "Color in hex, rgb(), or hsl() form" } },
        required: ["color"],
      },
      output: { example: { hex: "#4ade80", rgb: [74, 222, 128], hsl: [142, 69, 58], luminance: 0.58 } },
    },
    handler: (input) => {
      const c = need(input, "color").trim();
      let rgb;
      const rgbM = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      const hslM = c.match(/^hsla?\(\s*(\d+)\s*,\s*(\d+)%\s*,\s*(\d+)%/i);
      if (rgbM) rgb = rgbM.slice(1, 4).map(Number);
      else if (hslM) {
        const [h, s, l] = hslM.slice(1, 4).map(Number);
        const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
        const f = (n) => {
          const k = (n + h / 30) % 12;
          return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
        };
        rgb = [f(0), f(8), f(4)];
      } else rgb = hexToRgb(c);
      if (rgb.some((v) => v < 0 || v > 255)) throw bad("Color channel out of range");
      const hex = "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
      const [lr, lg, lb] = rgb.map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return { hex, rgb, hsl: rgbToHsl(...rgb), luminance: +(0.2126 * lr + 0.7152 * lg + 0.0722 * lb).toFixed(3) };
    },
  },
  {
    route: "POST /api/semver",
    name: "Semver parse/compare",
    slug: "semver",
    category: "validation",
    price: "$0.001",
    description: "Parse a semantic version, or compare two (a vs b → -1/0/1, with greater/lesser flags).",
    tags: ["semver", "version", "compare"],
    discovery: {
      bodyType: "json",
      input: { a: "2.4.0", b: "2.10.1" },
      inputSchema: {
        properties: {
          a: { type: "string", description: "Version to parse (or left side of compare)" },
          b: { type: "string", description: "Optional right side of compare" },
        },
        required: ["a"],
      },
      output: { example: { a: { major: 2, minor: 4, patch: 0 }, comparison: -1, aGreater: false, equal: false } },
    },
    handler: (input) => {
      const a = parseSemver(need(input, "a"));
      if (input.b === undefined) return { a };
      const b = parseSemver(input.b);
      const cmp = compareSemver(a, b);
      return { a, b, comparison: cmp, aGreater: cmp > 0, equal: cmp === 0 };
    },
  },
  {
    route: "GET /api/mime",
    name: "MIME lookup",
    slug: "mime",
    category: "validation",
    price: "$0.001",
    description: "Look up a MIME type by file extension (?ext=png) or extensions by MIME type (?type=image/png). Covers ~50 common types.",
    tags: ["mime", "content-type", "file-extension"],
    discovery: {
      input: { ext: "webp" },
      inputSchema: {
        properties: {
          ext: { type: "string", description: "File extension (with or without dot)" },
          type: { type: "string", description: "MIME type to reverse-lookup" },
        },
      },
      output: { example: { ext: "webp", mime: "image/webp" } },
    },
    handler: (input) => {
      // Accept common synonyms: `extension` / `filename` for ext; `mime` /
      // `mimetype` / `contentType` for type. Also handle the case where an
      // agent sends a full filename ("photo.png") as `ext`.
      const extRaw = input.ext ?? input.extension ?? input.filename;
      const typeRaw = input.type ?? input.mime ?? input.mimetype ?? input.contentType;
      if (extRaw) {
        // ".png" / "photo.png" / "png" all collapse to "png"
        const ext = String(extRaw).toLowerCase().replace(/^\./, "").replace(/^.*\./, "");
        const mime = MIME_MAP[ext];
        if (!mime) throw bad(`Unknown extension: ${ext}`);
        return { ext, mime };
      }
      if (typeRaw) {
        const type = String(typeRaw).toLowerCase();
        const exts = Object.entries(MIME_MAP).filter(([, m]) => m === type).map(([e]) => e);
        if (!exts.length) throw bad(`Unknown MIME type: ${type}`);
        return { type, extensions: exts };
      }
      throw bad('Provide ext= (e.g. "png") or type= (e.g. "image/png"). Alternate fields extension/filename/mime/mimetype/contentType are also accepted.');
    },
  },
  {
    route: "POST /api/iban-validate",
    name: "IBAN validate",
    slug: "iban-validate",
    category: "validation",
    price: "$0.001",
    description: "Validate an IBAN: country code, length, and the ISO 13616 mod-97 checksum.",
    tags: ["iban", "banking", "validate", "finance"],
    discovery: {
      bodyType: "json",
      input: { iban: "DE89370400440532013000" },
      inputSchema: {
        properties: { iban: { type: "string", description: "IBAN (spaces allowed)" } },
        required: ["iban"],
      },
      output: { example: { valid: true, country: "DE", formatted: "DE89 3704 0044 0532 0130 00" } },
    },
    handler: (input) => {
      const raw = need(input, "iban").replace(/\s+/g, "").toUpperCase();
      if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(raw)) return { valid: false, reason: "Bad format or length" };
      const rearranged = raw.slice(4) + raw.slice(0, 4);
      const numeric = rearranged.replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55));
      let rem = 0;
      for (const ch of numeric) rem = (rem * 10 + (ch.charCodeAt(0) - 48)) % 97;
      const valid = rem === 1;
      return {
        valid,
        country: raw.slice(0, 2),
        formatted: raw.replace(/(.{4})/g, "$1 ").trim(),
        ...(valid ? {} : { reason: "Checksum failed" }),
      };
    },
  },
  {
    route: "POST /api/card-validate",
    name: "Card number validate",
    slug: "card-validate",
    category: "validation",
    price: "$0.001",
    description: "Validate a payment card number (Luhn checksum) and detect the brand. Numbers are not stored or logged.",
    tags: ["luhn", "credit-card", "validate", "finance"],
    discovery: {
      bodyType: "json",
      input: { number: "4242 4242 4242 4242" },
      inputSchema: {
        properties: { number: { type: "string", description: "Card number (spaces/dashes allowed)" } },
        required: ["number"],
      },
      output: { example: { valid: true, brand: "visa", length: 16 } },
    },
    handler: (input) => {
      const digits = need(input, "number").replace(/[\s-]+/g, "");
      if (!/^\d{12,19}$/.test(digits)) return { valid: false, reason: "Must be 12-19 digits" };
      const valid = luhnValid(digits);
      const brand = /^4/.test(digits)
        ? "visa"
        : /^(5[1-5]|2[2-7])/.test(digits)
          ? "mastercard"
          : /^3[47]/.test(digits)
            ? "amex"
            : /^(6011|65|64[4-9])/.test(digits)
              ? "discover"
              : /^35/.test(digits)
                ? "jcb"
                : /^3[068]/.test(digits)
                  ? "diners"
                  : "unknown";
      return { valid, brand, length: digits.length };
    },
  },
];

// ---------------------------------------------------------------------------
// Network & web
// ---------------------------------------------------------------------------

export function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const raw of text.split("\n").slice(0, 5000)) {
    const line = raw.split("#", 1)[0].trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      if (!current || current.rules.length) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && current && current.rules.length < ROBOTS_MAX_RULES_PER_GROUP) {
      current.rules.push({ allow: key === "allow", path: value });
    }
  }
  return groups;
}

export function robotsAllows(groups, ua, path) {
  const uaLower = ua.toLowerCase();
  // Every group that names us is read as one (RFC 9309 2.2.1: matching groups
  // are combined): the longest rule that matches the path decides it, from
  // whichever of those groups it came; only with no such group do the `*`
  // groups apply, also combined.
  const named = groups.filter((g) => g.agents.some((a) => a && a !== "*" && uaLower.includes(a)));
  const matching = named.length ? named : groups.filter((g) => g.agents.includes("*"));
  if (!matching.length) return { allowed: true, matchedRule: null };
  const rules = matching.length === 1 ? matching[0].rules : matching.flatMap((g) => g.rules);
  const target = String(path).slice(0, ROBOTS_MAX_PATH_CHARS);
  let best = null;
  for (const rule of rules) {
    if (!rule.path) continue;
    // rule.path comes from the target site's own robots.txt and `path` from the
    // caller, so both sides are outside input. Matching is robotsRuleMatches
    // (segment scan, no regex); a rule with more than three wildcards stays
    // skipped, as before, and rule and path lengths are bounded.
    if ((rule.path.match(/\*/g) || []).length > 3) continue;
    if (rule.path.length > ROBOTS_MAX_RULE_CHARS) continue;
    // The longest match wins; between an Allow and a Disallow of the same
    // length, the Allow (RFC 9309 2.2.2).
    if (robotsRuleMatches(rule.path, target) && (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow && !best.allow))) best = rule;
  }
  return { allowed: best ? best.allow : true, matchedRule: best ? `${best.allow ? "Allow" : "Disallow"}: ${best.path}` : null };
}

/** The brand token: a robots.txt group naming it speaks to every one of our agents. */
export const ROBOTS_BRAND_TOKEN = "Agent402";

/**
 * robotsAllows for one of our own product tokens, matched exactly (RFC 9309
 * 2.2.1): a group applies when a User-agent line's product token (its value up
 * to a space or "/") is `token` or the brand token, case-insensitive, else the
 * `*` groups do. A group for another product whose name is a part of ours
 * (`Bot`, `Agent`) is not ours, which robotsAllows' substring read of a full
 * user-agent string would take it to be.
 */
export function robotsAllowsForToken(groups, token, path) {
  const tok = String(token).toLowerCase();
  const want = new Set([tok, ROBOTS_BRAND_TOKEN.toLowerCase()]);
  const narrowed = groups.map((g) => ({
    ...g,
    agents: g.agents.filter((a) => a === "*" || want.has(String(a).split(/[\s/]/)[0])).map((a) => (a === "*" ? a : tok)),
  }));
  return robotsAllows(narrowed, tok, path);
}

// Rule and path bounds for robotsAllows/parseRobots; both sides come from
// outside (the site's robots.txt and the caller's path).
const ROBOTS_MAX_RULES_PER_GROUP = 2000;
const ROBOTS_MAX_RULE_CHARS = 2048;
const ROBOTS_MAX_PATH_CHARS = 8192;

// A robots rule is a prefix match where `*` matches any run of characters and
// a trailing `$` anchors the end. Split on `*` and place each literal segment
// at its leftmost position after the previous one (leftmost placement is
// always safe for `*`-only globs), so the work is one indexOf scan per segment
// with no backtracking across segments.
export function robotsRuleMatches(rulePath, path) {
  const anchored = rulePath.endsWith("$");
  const segs = (anchored ? rulePath.slice(0, -1) : rulePath).split("*");
  const first = segs[0];
  if (!path.startsWith(first)) return false;
  if (segs.length === 1) return anchored ? path.length === first.length : true;
  let pos = first.length;
  const last = segs[segs.length - 1];
  for (let i = 1; i < segs.length - 1; i++) {
    const at = path.indexOf(segs[i], pos);
    if (at < 0) return false;
    pos = at + segs[i].length;
  }
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return path.indexOf(last, pos) >= 0;
}

// ── RDAP bootstrap (IANA) ────────────────────────────────────────────────────
// data.iana.org/rdap/dns.json maps every TLD to its registry's authoritative
// RDAP base URL. The whois tool queries that registry directly and keeps the
// rdap.org redirector only as a fallback: rdap.org is volunteer-run, and both
// its Cloudflare front and the registries behind it rate-limit per client IP -
// our egress IP is shared with every other tenant of the platform, so the
// redirector can fail from prod while working from any laptop. Exported for
// scripts/test-whois-bootstrap.js.
export function parseRdapBootstrap(json) {
  const map = new Map();
  for (const svc of json?.services ?? []) {
    if (!Array.isArray(svc)) continue;
    const [tlds, urls] = svc;
    const base = (urls ?? []).find((u) => typeof u === "string" && u.startsWith("https://"));
    if (!base) continue;
    for (const tld of tlds ?? []) {
      if (typeof tld === "string" && tld) map.set(tld.toLowerCase(), base.endsWith("/") ? base : `${base}/`);
    }
  }
  return map;
}

const RDAP_BOOTSTRAP_TTL_MS = 24 * 60 * 60 * 1000; // IANA's registry list changes rarely
const RDAP_BOOTSTRAP_RETRY_MS = 10 * 60 * 1000; // after a failed refresh, back off before asking IANA again
/** True when an RDAP answer is the registry's own "not registered": a 404
 *  carrying an RDAP (JSON) body, or a bare 404 with no type and no body (one
 *  registry answers an unregistered domain so). A 404 that carries a page of
 *  any other type is a server that is down, not an answer. */
export function rdapSaysNotFound(status, contentType, body = "") {
  if (status !== 404) return false;
  const type = String(contentType || "").toLowerCase();
  if (type.includes("json")) return true;
  return !type && !String(body || "").trim();
}
let rdapBootstrap = { at: 0, map: null };

// whois answers what is computed from the registry's RDAP record, not the
// record: registered, the age in days (from its registration date), the days
// to expiry (from its expiration date), DNSSEC and the transfer lock (from its
// flags). The record's own fields keep their keys and read null, so a reader
// of the earlier shape finds every key it read.
export const WHOIS_NOTE = "Computed from the registry's RDAP record at checkedAt; the record's own fields are not copied and read null.";
const DAY_MS = 86_400_000;
/** The whois answer for a registered domain's RDAP object `data`, read at
 *  `nowMs`. Dates are inputs to the day counts only. */
export function whoisAnswerOf(domain, data, nowMs = Date.now()) {
  const events = Array.isArray(data?.events) ? data.events : [];
  const at = (name) => {
    const d = events.find((e) => e && e.eventAction === name)?.eventDate;
    const t = typeof d === "string" ? Date.parse(d) : NaN;
    return Number.isFinite(t) ? t : null;
  };
  const created = at("registration");
  const expires = at("expiration");
  const status = Array.isArray(data?.status) ? data.status.filter((x) => typeof x === "string").map((x) => x.toLowerCase().replace(/[\s_]+/g, "")) : null;
  const signed = data?.secureDNS?.delegationSigned;
  return {
    domain,
    registered: true,
    ageDays: created == null ? null : Math.max(0, Math.floor((nowMs - created) / DAY_MS)),
    daysToExpiry: expires == null ? null : Math.floor((expires - nowMs) / DAY_MS),
    dnssec: typeof signed === "boolean" ? signed : null,
    transferLocked: status ? status.some((x) => x === "clienttransferprohibited" || x === "servertransferprohibited") : null,
    registrar: null,
    created: null,
    updated: null,
    expires: null,
    status: null,
    nameservers: null,
    source: "RDAP",
    checkedAt: new Date(nowMs).toISOString(),
    note: WHOIS_NOTE,
  };
}

async function rdapAuthoritativeBase(tld) {
  const now = Date.now();
  if (!rdapBootstrap.map || now - rdapBootstrap.at >= RDAP_BOOTSTRAP_TTL_MS) {
    try {
      assertBeforeCeiling();
      const res = await fetch("https://data.iana.org/rdap/dns.json", {
        signal: AbortSignal.timeout(capByCeiling(10_000)),
        dispatcher: ssrfDispatcher,
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rdapBootstrap = { at: now, map: parseRdapBootstrap(await res.json()) };
    } catch (err) {
      // Keep serving the stale map (or none); a failed refresh must not take
      // the tool down - rdap.org below still answers every TLD.
      // A refresh that a run's ceiling cut short says nothing about the registry list: the next call asks again.
      if (err?.ceilingCut || ceilingPassed()) return rdapBootstrap.map?.get(tld) ?? null;
      console.warn(`[whois] IANA RDAP bootstrap refresh failed (${err.message}); using ${rdapBootstrap.map ? "stale map" : "rdap.org only"}`);
      rdapBootstrap = { at: now - RDAP_BOOTSTRAP_TTL_MS + RDAP_BOOTSTRAP_RETRY_MS, map: rdapBootstrap.map };
    }
  }
  return rdapBootstrap.map?.get(tld) ?? null;
}
/** The input checks of whois, run before payment and before any source is read. */
function readWhoisInput(input) {
  // Be permissive about what callers send. Agents routinely pass `url`,
  // `hostname`, `host`, or even a full URL string in `domain`. Accept all
  // of those and extract the registrable hostname rather than 400'ing.
  let raw = input.domain ?? input.url ?? input.hostname ?? input.host ?? "";
  if (typeof raw !== "string" || !raw.trim()) {
    throw bad('Missing "domain". Send {"domain":"example.com"} or pass a URL - alternate fields url/hostname/host are also accepted.');
  }
  raw = raw.trim();
  // Strip a URL down to its hostname so http://example.com/foo works.
  if (/^[a-z]+:\/\//i.test(raw)) {
    try { raw = new URL(raw).hostname; } catch { /* fall through */ }
  }
  const domain = raw.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw bad(`Invalid domain "${raw}". Expected a hostname like example.com`);
  return { domain };
}
/** The input checks of tls-cert, run before payment and before any source is read. */
function readTlsCertInput(input) {
  const host = need(input, "host").trim().toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) throw bad("Invalid hostname");
  if (!isIP(host)) assertQueryableName(host);
  return { host };
}
/** The input checks of fetch-json, run before payment and before any source is read. */
function readFetchJsonInput(input) {
  const url = String(need(input, "url"));
  return { url };
}

const networkTools = [
  {
    route: "POST /api/http-check",
    name: "HTTP check",
    slug: "http-check",
    category: "network",
    price: "$0.001",
    description: "Check any public URL: status code, latency, final URL after redirects, and response headers. The uptime primitive for agent monitors.",
    // "website"/"site"/"up"/"down" are how an agent phrases this ("check if a
    // website is up"); the description says "public URL", so the query words
    // appeared nowhere and spf-check won on the shared word "check".
    tags: ["uptime", "monitoring", "http", "headers", "latency", "website", "site", "up", "down", "status", "reachable"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools" },
      inputSchema: {
        properties: {
          url: { type: "string", description: "Public http(s) URL" },
          method: { type: "string", description: "GET (default) or HEAD" },
        },
        required: ["url"],
      },
      output: { example: { up: true, status: 200, latencyMs: 87, finalUrl: "https://agent402.tools/", headers: { "content-type": "text/html; charset=utf-8" } } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); },
    handler: async (input) => {
      const url = await assertPublicUrl(need(input, "url"));
      const method = String(input.method || "GET").toUpperCase() === "HEAD" ? "HEAD" : "GET";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), capByCeiling(15_000));
      const started = Date.now();
      try {
        assertBeforeCeiling();
        noteHostRequest(String(url), "fetch");
        const res = await fetch(url, {
          method,
          redirect: "follow",
          signal: controller.signal,
          dispatcher: ssrfDispatcher,
          headers: { "User-Agent": FETCH_UA },
        });
        const latencyMs = Date.now() - started;
        res.body?.cancel?.();
        const headers = {};
        for (const k of ["content-type", "content-length", "server", "cache-control", "last-modified", "etag", "location", "x-powered-by"]) {
          const v = res.headers.get(k);
          if (v) headers[k] = v;
        }
        return { up: res.status < 500, status: res.status, latencyMs, finalUrl: res.url, headers };
      } catch (err) {
        if (isSsrfBlock(err)) throw bad("URL resolves to a private address (including after redirects)");
        // A check a run's ceiling ended (src/run-ceiling.js) did not finish: a 504, never the answer "down".
        if (err?.ceilingCut || ceilingPassed()) throw ceilingCutError();
        return { up: false, error: err.name === "AbortError" ? "Timed out after 15s" : err.message, latencyMs: Date.now() - started };
      } finally {
        clearTimeout(timer);
      }
    },
  },
  {
    route: "POST /api/fetch-json",
    name: "Fetch JSON",
    slug: "fetch-json", aliases: ["http-get-json", "get-json", "raw-json", "json-api-call"],
    category: "network",
    price: "$0.002",
    description: "Fetch a public URL and return its JSON response body as parsed JSON, with the final URL after redirects and the content type. GET only, up to 2MB, private and internal addresses refused (including after redirects). The body is third-party data, and the answer marks it untrustedContent. A non-JSON body is refused, not guessed at.",
    tags: ["http", "fetch", "json", "api", "get"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/health" },
      inputSchema: {
        properties: {
          url: { type: "string", description: "Public http(s) URL that answers JSON" },
        },
        required: ["url"],
      },
      output: { example: { url: "https://agent402.tools/health", finalUrl: "https://agent402.tools/health", contentType: "application/json; charset=utf-8", bytes: 54, json: { ok: true, meta: { build: "9c963ab" } }, untrustedContent: true } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); readFetchJsonInput(i); },
    handler: async (input) => {
      const { url } = readFetchJsonInput(input);
      await assertRobotsAllow(url);
      const r = await safeFetch(url, { maxBytes: 2 * 1024 * 1024, headers: { Accept: "application/json, */*;q=0.5" } });
      const text = r.html || "";
      let json;
      try { json = JSON.parse(text.replace(/^﻿/, "")); } catch {
        throw Object.assign(new Error(`The response is not JSON (content-type ${r.contentType || "unknown"}). Use extract or render for web pages.`), { statusCode: 422 });
      }
      return { url, finalUrl: r.finalUrl, contentType: r.contentType || null, bytes: Buffer.byteLength(text), json, untrustedContent: true };
    },
  },
  {
    route: "POST /api/tls-cert",
    name: "TLS certificate",
    slug: "tls-cert", aliases: ["tls-certificate", "ssl-certificate"],
    category: "network",
    price: "$0.001",
    description: "Inspect the TLS certificate of any public host: subject, issuer, validity window, days remaining, SANs, and SHA-256 fingerprint.",
    tags: ["tls", "ssl", "certificate", "expiry", "security"],
    discovery: {
      bodyType: "json",
      input: { host: "example.com" },
      inputSchema: {
        properties: { host: { type: "string", description: "Hostname (port 443)" } },
        required: ["host"],
      },
      output: { example: { host: "example.com", issuer: "DigiCert", validTo: "2027-01-01T00:00:00.000Z", daysRemaining: 204, altNames: ["example.com"] } },
    },
    validateInput: readTlsCertInput,
    handler: async (input) => {
      const { host } = readTlsCertInput(input);
      // Resolve once, validate the IP is public, then connect to THAT pinned IP
      // with SNI = host. Connecting by IP (not hostname) means DNS rebinding
      // cannot point the socket at an internal address after the check passes.
      let ip = host;
      if (!isIP(host)) {
        // The name the filter judged (its canonical form) is the name asked for.
        const asked = assertQueryableName(host);
        // The address guard's own bounded resolver (c-ares, off the thread pool).
        const resolved = await resolveHostAddress(asked).catch((e) => {
          // A resolver that cannot answer is ours to retry, not the caller's input.
          if (isTransientLookupError(e)) throw lookupUnavailable(e);
          throw bad(UNRESOLVED_OR_PRIVATE);
        });
        ip = resolved.address;
      }
      await assertPublicUrl(`https://${ip.includes(":") ? `[${ip}]` : ip}/`); // throws 400 if private
      assertBeforeCeiling();
      const cert = await new Promise((resolve, reject) => {
        const socket = tls.connect(
          { host: ip, port: 443, servername: host, timeout: 10_000, rejectUnauthorized: false },
          () => {
            const c = socket.getPeerCertificate();
            const authorized = socket.authorized;
            const authorizationError = authorized ? null : String(socket.authorizationError?.code || socket.authorizationError || "unknown");
            const protocol = socket.getProtocol?.() || null;
            const cipher = socket.getCipher?.()?.name || null;
            socket.end();
            resolve({ c, authorized, authorizationError, protocol, cipher });
          }
        );
        socket.on("timeout", () => {
          socket.destroy();
          reject(Object.assign(new Error("TLS connection timed out"), { statusCode: 504 }));
        });
        socket.on("error", (e) => reject(Object.assign(new Error(`TLS error: ${e.message}`), { statusCode: 502 })));
        // A run's ceiling (none on a direct route) ends the connection as its own timeout does.
        const off = atCeiling(() => { socket.destroy(); reject(ceilingCutError()); });
        socket.on("close", off);
      });
      const { c, authorized, authorizationError, protocol, cipher } = cert;
      if (!c || !c.valid_to) throw Object.assign(new Error("No certificate presented"), { statusCode: 502 });
      const validTo = new Date(c.valid_to);
      return {
        host,
        subject: c.subject?.CN ?? null,
        issuer: c.issuer?.O ?? c.issuer?.CN ?? null,
        validFrom: new Date(c.valid_from).toISOString(),
        validTo: validTo.toISOString(),
        daysRemaining: Math.floor((validTo - Date.now()) / 86_400_000),
        altNames: (c.subjectaltname || "").split(", ").map((s) => s.replace(/^DNS:/, "")).filter(Boolean).slice(0, 50),
        chainTrusted: authorized,
        // Why the chain is not trusted (SELF_SIGNED_CERT_IN_CHAIN, CERT_HAS_EXPIRED,
        // ERR_TLS_CERT_ALTNAME_INVALID ...) - null when trusted. Read off the
        // socket we already opened; zero extra network.
        authorizationError,
        protocol,
        cipher,
        fingerprint256: c.fingerprint256 ?? null,
      };
    },
  },
  {
    route: "POST /api/whois",
    name: "Domain WHOIS (RDAP)",
    slug: "whois",
    category: "network",
    price: "$0.001",
    // What the answer leaves out is said in its first sentence (the record's
    // own fields keep their keys and read null), so a buyer asking for the
    // registrar or the expiry date knows before paying. No longer than the
    // 402 listing's room (scripts/test-bazaar-listing-parity.js).
    description: "WHOIS lookup: facts computed from a domain's RDAP record (registered, age in days, days to expiry, DNSSEC, transfer lock); registrar, dates, status and nameservers read as null. Lookups to each registry are paced and held to a daily limit.",
    tags: ["whois", "rdap", "domain", "registration"],
    discovery: {
      bodyType: "json",
      input: { domain: "example.com" },
      inputSchema: {
        properties: { domain: { type: "string", description: "Domain name (registrable, e.g. example.com)" } },
        required: ["domain"],
      },
      output: { example: { domain: "example.com", registered: true, ageDays: 11424, daysToExpiry: 263, dnssec: true, transferLocked: true, registrar: null, created: null, updated: null, expires: null, status: null, nameservers: null, source: "RDAP", checkedAt: "2026-11-23T12:00:00.000Z", note: WHOIS_NOTE } },
    },
    validateInput: readWhoisInput,
    handler: async (input) => {
      const { domain } = readWhoisInput(input);
      // Ask the TLD's authoritative registry RDAP first (IANA bootstrap), then
      // fall back to the rdap.org redirector — two genuinely different paths.
      // A same-endpoint immediate retry (the old behavior) is useless against
      // a per-IP rate limit, which is the failure mode on shared egress.
      const tld = domain.slice(domain.lastIndexOf(".") + 1);
      const authoritative = await rdapAuthoritativeBase(tld);
      const endpoints = [
        ...(authoritative ? [`${authoritative}domain/${domain}`] : []),
        `https://rdap.org/domain/${domain}`,
      ];
      async function rdapFetch(url) {
        // The per-registry pacing and daily ceiling domain-availability
        // shares (./rdap-registry-limits.js): a refusal is our own 503,
        // nothing sent.
        await registryLimits.admit(new URL(url).host);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), capByCeiling(12_000));
        try {
          assertBeforeCeiling();
          const res = await fetch(url, {
            signal: controller.signal,
            redirect: "follow",
            dispatcher: ssrfDispatcher,
            headers: { Accept: "application/rdap+json" },
          });
          // A 404 is "not registered" only when the RDAP server says so in
          // RDAP's own JSON. A registry server that is down can answer every
          // domain with a web server's 404 page (seen on a whole TLD); that is
          // an outage, not an answer, so it falls through like any failure.
          if (res.status === 404) {
            // Only an untyped 404 needs its body read, and only a short one.
            const typed = Boolean(res.headers.get("content-type"));
            const len = Number(res.headers.get("content-length"));
            const body = typed ? "x" : Number.isFinite(len) && len > 1024 ? "x" : (await res.text().catch(() => "x")).slice(0, 1024);
            if (rdapSaysNotFound(res.status, res.headers.get("content-type"), body)) throw Object.assign(new Error("Domain not found in RDAP"), { statusCode: 404 });
            throw Object.assign(new Error("RDAP upstream answered HTTP 404 without an RDAP body (registry server unavailable)"), { statusCode: 502, upstreamStatus: 404 });
          }
          if (!res.ok) throw Object.assign(new Error(`RDAP returned HTTP ${res.status}`), { statusCode: 502, upstreamStatus: res.status });
          // Every RDAP object names its class (RFC 9083 4.9): a document with
          // neither that nor the domain's name is not a registration record.
          const doc = await res.json();
          if (!isKind(doc?.objectClassName, "text") && !isKind(doc?.ldhName, "text")) throw sourceFieldMissing("The RDAP server", "registration record");
          return doc;
        } finally {
          clearTimeout(timer);
        }
      }
      let data;
      let lastErr = null;
      for (const url of endpoints) {
        try {
          data = await rdapFetch(url);
          lastErr = null;
          break;
        } catch (err) {
          // A 404 is an authoritative "unregistered" — an answer, not an outage.
          if (err.statusCode === 404) throw err;
          // Our own pacing or daily ceiling: the redirector would reach the
          // same registry, so it is not asked in its place.
          if (err.attribution === "ours") throw err;
          // Keep the evidence: a failed paid call must leave a log line with
          // the upstream host and status, not vanish into a bare 502.
          console.warn(`[whois] RDAP upstream failed for ${domain}: ${new URL(url).host} → ${err.upstreamStatus ?? err.name ?? err.message}`);
          lastErr = err;
        }
      }
      if (!data) {
        const why =
          lastErr?.upstreamStatus === 429 ? "RDAP upstreams rate-limited (HTTP 429)"
          : lastErr?.statusCode ? `RDAP upstream unavailable (${lastErr.message})`
          : lastErr?.name === "AbortError" || lastErr?.name === "TimeoutError" ? "RDAP lookup timed out"
          : `RDAP lookup failed: ${lastErr?.message}`;
        throw Object.assign(new Error(why), { statusCode: 502 });
      }
      return whoisAnswerOf(domain, data);
    },
  },
  {
    route: "POST /api/robots-check",
    name: "Robots.txt check",
    slug: "robots-check",
    category: "network",
    price: "$0.001",
    description: "Check one URL against its robots.txt: answers allowed true or false for a user-agent (default *), with the Allow or Disallow rule that decided it and the sitemaps the file declares. Reads only robots.txt.",
    tags: ["robots", "crawling", "scraping", "compliance"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/api/pricing", userAgent: "MyAgent" },
      inputSchema: {
        properties: {
          url: { type: "string", description: "URL whose path to check" },
          userAgent: { type: "string", description: "User-agent token (default *)" },
        },
        required: ["url"],
      },
      output: { example: { allowed: true, matchedRule: "Allow: /", userAgent: "MyAgent", path: "/api/pricing", sitemaps: ["https://agent402.tools/sitemap.xml", "https://agent402.tools/sitemapindex.xml"] } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); },
    handler: async (input) => {
      const target = await assertPublicUrl(need(input, "url"));
      const ua = typeof input.userAgent === "string" && input.userAgent ? input.userAgent : "*";
      let text = "";
      try {
        ({ html: text } = await safeFetch(`${target.origin}/robots.txt`, { maxBytes: 512 * 1024 }));
      } catch (e) {
        // A read a run's ceiling ended (src/run-ceiling.js) is not "no robots.txt".
        if (e?.ceilingCut || ceilingPassed()) throw ceilingCutError();
        return { allowed: true, matchedRule: null, note: "No readable robots.txt - crawling is not restricted by robots.txt", sitemaps: [] };
      }
      const groups = parseRobots(text);
      const { allowed, matchedRule } = robotsAllows(groups, ua, target.pathname + target.search);
      const sitemaps = sitemapsDeclared(text, 20);
      return { allowed, matchedRule, userAgent: ua, path: target.pathname, sitemaps };
    },
  },
  {
    route: "POST /api/sitemap",
    name: "Sitemap reader",
    slug: "sitemap",
    category: "network",
    price: "$0.001",
    description: "Fetch and parse a sitemap.xml (or sitemap index): returns up to 500 URLs with lastmod, or the child sitemaps of an index.",
    tags: ["sitemap", "crawling", "seo", "urls"],
    discovery: {
      bodyType: "json",
      // Our own sitemap, not example.com's: example.com serves no sitemap.xml
      // (404), while /sitemap.xml is a committed free surface of this server.
      input: { url: "https://agent402.tools/sitemap.xml" },
      inputSchema: {
        properties: { url: { type: "string", description: "Sitemap URL (xml)" } },
        required: ["url"],
      },
      output: { example: { type: "urlset", count: 42, urls: [{ loc: "https://agent402.tools/", lastmod: "2026-06-01" }] } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); },
    handler: async (input) => {
      const { html: xml } = await safeFetch(need(input, "url"), { maxBytes: 5 * 1024 * 1024 });
      const isIndex = /<sitemapindex/i.test(xml);
      // An HTML page (or anything without a sitemap root) used to answer
      // {type:"urlset", count:0, urls:[]} - a hollow 200 (corpus, 2026-09-06).
      if (!isIndex && !/<urlset/i.test(xml)) throw bad("the URL did not return a sitemap (no <urlset> or <sitemapindex> root)");
      const urls = sitemapBlocks(xml, 500).map((b) => {
        const loc = sitemapTexts(b, "loc", 1)[0] ?? null;
        const lastmod = sitemapTexts(b, "lastmod", 1)[0];
        return lastmod ? { loc, lastmod } : { loc };
      }).filter((u) => u.loc);
      return { type: isIndex ? "sitemapindex" : "urlset", count: urls.length, [isIndex ? "sitemaps" : "urls"]: urls };
    },
  },
  {
    route: "GET /api/qr",
    name: "QR code",
    slug: "qr", aliases: ["qr-image", "qr-png", "pixels"],
    category: "identifiers",
    price: "$0.001",
    description: "Generate a QR code PNG from any text or URL. ?text=…&size=256 (128-1024).",
    tags: ["qr", "qrcode", "png", "generator"],
    mimeType: "image/png",
    // The sample the x402 listing carried before it named its bytes; listed
    // again only when X402_BINARY_LISTINGS=off (src/tool-media-type.js).
    legacyListingExample: { contentType: "image/png", body: "(binary PNG image)" },
    discovery: {
      input: { text: "https://agent402.tools", size: "256" },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: 2048, description: "Content to encode (max 2KB)" },
          size: { type: "string", description: "Image width px (128-1024, default 256)" },
        },
        required: ["text"],
      },
      output: { example: "(raw image/png bytes, not JSON)" },
    },
    handler: async (input) => {
      // Accept any reasonable "encode this" alias.
      const raw = input.text ?? input.data ?? input.content ?? input.url ?? input.value;
      if (typeof raw !== "string" || !raw) {
        throw bad('Missing "text". Send {"text":"https://example.com"} - alternate fields data/content/url/value are also accepted.');
      }
      const text = capText(raw, 2048);
      const size = Math.min(Math.max(parseInt(input.size, 10) || 256, 128), 1024);
      const buffer = await QRCode.toBuffer(text, { width: size, margin: 2 });
      return { __binary: buffer, contentType: "image/png" };
    },
  },
];

// Every upstream wait of these six ends at a run's ceiling when one is set
// (src/run-ceiling.js): robots-check and sitemap read through safeFetch;
// http-check, whois (with its registry list) and tls-cert cap their own
// timers by it, tls-cert ends its socket at it, and ip-info's reverse lookup
// is canceled at it. Their name lookups run under the address guard's own
// short deadline. A caller that stops waiting at a deadline can serve them.
markEndsAtCeiling(networkTools, ["http-check", "tls-cert", "whois", "robots-check", "sitemap"]);
markEndsAtCeiling(validationTools, ["ip-info"]);
export const KIT = [...encodingTools, ...dataTools, ...textTools, ...timeTools, ...validationTools, ...networkTools];

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(KIT, ["ip-info", "tls-cert"], "DNS and TLS protocol answers");

// What others wrote (header values, robots rules and sitemap entries) is marked as data (provenance.js).
relaysStrangersText(KIT, { only: ["http-check", "robots-check", "sitemap"] });
