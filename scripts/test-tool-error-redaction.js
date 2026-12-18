// A tool error never carries a configured secret or a credential-bearing URL
// to the buyer or the log (src/tools/redact.js, the route binder's error path
// and logToolError in src/server.js).
//
//   1. redactSecrets in process: secret-named values, database and Redis URLs
//      (STATE_DATABASE_URL, REDIS_URL) whole, any *_URL with userinfo or a
//      credential query parameter (and each entry of a URL list), a
//      userinfo password in the text itself; a plain URL and innocent text
//      pass through.
//   2. The caller path: a real FREE_MODE boot (port 0) with a secret and a
//      database URL configured, and a tool (regex) whose error message quotes
//      its input. The 400 body and every server log line carry neither value.
//      A bespoke route (/api/meta, sendToolError) whose refusal text is a
//      configured value answers and logs it scrubbed, and so does an operator
//      route (/__operator/well-known). The discovery, wish and memory catches,
//      and every route block in server.js, are read from source.
//
//   node scripts/test-tool-error-redaction.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs, leastOurs, bound } from "./lib/ours-clock.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serverSource } from "./lib/server-source.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// Values built at runtime so the tree carries no credential-shaped literal.
// RUN is the per-run part: a digit and twelve random hex characters, the same
// length on every machine. A process id or a clock remainder is one to seven
// digits, and in a fresh container (a pid under 1000) a canary built from it
// is shorter than the shortest value the redactor reads as a credential.
const RUN = `9${randomBytes(6).toString("hex")}`;
const SECRET = ["canary", "Secret", "Value", RUN].join("");
const DB_PASS = ["pw", "Canary", RUN].join("");
const DB_URL = `postgres://agent:${DB_PASS}@db.internal.test:5432/state`;
const REDIS_PASS = ["rd", "Canary", "Pass9"].join("");
const REDIS_URL = `redis://default:${REDIS_PASS}@redis.internal.test:6379`;
const FEED_KEY = ["feed", "Canary", "Key77"].join("");
// /api/meta refuses a non-http URL with exactly this text (src/tools/extract.js).
const ECHO_VALUE = "Only http(s) URLs are supported";
// /__operator/well-known refuses an unknown content type with exactly this text
// (src/well-known-store.js); the operator token is built at runtime.
const OP_ECHO_VALUE = 'contentType must be "application/json" or "text/plain"';
const OP_TOKEN = ["op", "Canary", "Token", RUN].join("");

// --- 1. redactSecrets in process ---------------------------------------------
{
  const saved = { ...process.env };
  Object.assign(process.env, {
    PROBE_UPSTREAM_TOKEN: SECRET,
    STATE_DATABASE_URL: DB_URL,
    REDIS_URL,
    PROBE_FEED_URL: `https://feed.example.test/v1?api_key=${FEED_KEY}&fmt=json`,
    PROBE_FALLBACK_URLS: `https://a.example.test/, https://user:${DB_PASS}x@b.example.test/`,
    PROBE_PLAIN_URL: "https://public.example.test/docs",
  });
  const { redactSecrets } = await import("../src/tools/redact.js");
  const r = (s) => redactSecrets(s);
  ok(!r(`upstream said ${SECRET}`).includes(SECRET), "a secret-named value is redacted");
  ok(!r(`connect ECONNREFUSED ${DB_URL}`).includes(DB_URL) && !r(`connect ECONNREFUSED ${DB_URL}`).includes(DB_PASS), "STATE_DATABASE_URL is redacted whole");
  ok(!r(`password authentication failed (${DB_PASS})`).includes(DB_PASS), "...and its password on its own");
  ok(!r(`redis error at ${REDIS_URL}`).includes(REDIS_PASS), "REDIS_URL is redacted");
  ok(!r(`GET https://feed.example.test/v1?api_key=${FEED_KEY}&fmt=json failed`).includes(FEED_KEY), "a *_URL with a credential query parameter is redacted");
  ok(!r(`fell back past ${FEED_KEY}`).includes(FEED_KEY), "...and the parameter's value on its own");
  ok(!r(`b failed: https://user:${DB_PASS}x@b.example.test/`).includes(`${DB_PASS}x`), "an entry of a *_URLS list with userinfo is redacted");
  const loose = ["loose", "Canary", "Pw"].join("");
  ok(!r(`dial mysql://root:${loose}@10.0.0.9/app`).includes(loose), "a userinfo password in the text itself is redacted even when no variable names it");
  ok(r("see https://public.example.test/docs for the shape") === "see https://public.example.test/docs for the shape", "a plain URL passes through unchanged");
  ok(r("Missing or invalid \"pattern\"") === "Missing or invalid \"pattern\"", "innocent text passes through unchanged");
  // RPC endpoints carry the key in the path; Basic credentials are base64;
  // salts are secrets under a name that says neither KEY nor TOKEN.
  const PATH_KEY = ["Rpc", "Canary", "Path", "Key", RUN].join("");
  process.env.PROBE_SOLANA_RPC_URL = `https://sol.example.test/v2/${PATH_KEY}`;
  process.env.PROBE_BASE_RPCS = `https://a.example.test/${PATH_KEY}b, https://b.example.test/rpc?x=${PATH_KEY}c`;
  process.env.PROBE_TEMPO_RPC = `https://tempo.example.test/${PATH_KEY}d`;
  process.env.PROBE_HOOK_URL = `https://hooks.example.test/services/${PATH_KEY}e`;
  process.env.PROBE_FEED_API_KEY = `fk-${PATH_KEY}f`;
  process.env.PROBE_ID_SALT = `salt-${PATH_KEY}g`;
  ok(!r(`fetch failed: https://sol.example.test/v2/${PATH_KEY}`).includes(PATH_KEY), "a *_RPC_URL whose path carries the key is redacted");
  ok(!r(`HTTP request failed. URL: https://sol.example.test/v2/${PATH_KEY}/`).includes(PATH_KEY), "...in its parsed form too, and its key segment on its own");
  ok(!r(`a failed: https://a.example.test/${PATH_KEY}b`).includes(PATH_KEY), "an entry of a *_RPCS list is redacted");
  ok(!r(`b failed: https://b.example.test/rpc?x=${PATH_KEY}c`).includes(PATH_KEY), "...and an RPC query value under any parameter name");
  ok(!r(`dial https://tempo.example.test/${PATH_KEY}d`).includes(PATH_KEY), "a *_RPC value is redacted");
  // A name that carries a suffix after RPC or URL (a chain id, a chain name,
  // a role) is read by the same rule; a setting that only shares the word is
  // not (its value is no endpoint).
  // Keys of their own: no other variable in this suite holds them.
  const SFX_TAG = ["Sfx", "Canary", RUN].join("");
  const SFX = (c) => `${c}9${SFX_TAG}`;
  process.env.EVM_RPC_57073 = `https://ink.example.test/v2/${SFX("h")}`;
  process.env.REFUND_RPC_8453 = `https://refund.example.test/${SFX("i")}`;
  process.env.PROBE_LOGS_RPCS_BASE = `https://l1.example.test/${SFX("j")}, wss://l2.example.test/ws?x=${SFX("k")}`;
  process.env.PROBE_RPC_FALLBACK_URLS = `https://fb.example.test/${SFX("l")}`;
  process.env.PROBE_HOOK_URL_8453 = `https://hooks.example.test/services/${SFX("m")}?fmt=json`;
  process.env.PROBE_DATABASE_URL_REPLICA = `postgres://app:${SFX("n")}@db2.example.test:5432/app`;
  process.env.PROBE_PGURL_REPLICA = `postgres://app:${SFX("o")}@db3.example.test:5432/app`;
  process.env.PROBE_RPC_METHODS = "eth_getBalance,eth_blockNumber,eth_getTransactionReceipt";
  process.env.PROBE_RPC_TIMEOUT_NOTE = "milliseconds";
  process.env.PROBE_RPC_DOCS = "see-the-wiki-page";
  process.env.PROBE_WARPCAST_HOST = "https://warp.example.test/open/path";
  // The word stands alone in the name: CURLS and GRPC only contain it, so a
  // key-shaped segment under them is not read as a configured endpoint.
  const OPEN_SEG = ["Open", "Seg", "A1b2C3d4E5f6", RUN].join("");
  process.env.PROBE_CURLS_8453 = `https://curl.example.test/${OPEN_SEG}`;
  process.env.PROBE_GRPC_TARGET = `https://grpc.example.test/${OPEN_SEG}x`;
  ok(!r(`fetch failed: https://ink.example.test/v2/${SFX("h")}`).includes(SFX_TAG) && !r(`dial ink.example.test/v2/${SFX("h")}`).includes(SFX_TAG), "an RPC name ending in a chain id (EVM_RPC_<id>) is redacted whole, and its key segment alone");
  ok(!r(`refund read https://refund.example.test/${SFX("i")} failed`).includes(SFX_TAG), "REFUND_RPC_<id> is redacted");
  ok(!r(`a: https://l1.example.test/${SFX("j")}`).includes(SFX_TAG) && !r(`b: wss://l2.example.test/ws?x=${SFX("k")}`).includes(SFX_TAG), "each entry of an RPC list named with a chain suffix is redacted, a websocket one included");
  ok(!r(`fallback https://fb.example.test/${SFX("l")}`).includes("fb.example.test"), "an RPC name with words after RPC (*_RPC_FALLBACK_URLS) is redacted whole");
  ok(!r(`post https://hooks.example.test/services/${SFX("m")}?fmt=json`).includes(SFX_TAG), "a *_URL_<suffix> name gives up its key-like path segment");
  ok(r("post https://hooks.example.test/services/ok?fmt=json").includes("hooks.example.test/services/ok?fmt=json"), "...and the rest of that URL stays readable");
  ok(!r(`connect postgres://app:${SFX("n")}@db2.example.test:5432/app`).includes("db2.example.test"), "a database URL name with a suffix is redacted whole");
  ok(!r(`connect postgres://app:${SFX("o")}@db3.example.test:5432/app`).includes("db3.example.test"), "...and one that joins the word to its prefix (PGURL_<suffix>)");
  for (const plain of ["method eth_getBalance is not allowed", "eth_getTransactionReceipt returned null", "timeout in milliseconds", "see-the-wiki-page", "GET https://warp.example.test/open/path", `GET https://curl.example.test/${OPEN_SEG}`, `dial https://grpc.example.test/${OPEN_SEG}x`]) ok(r(plain) === plain, `a setting that shares the word RPC or URL flags no ordinary text ("${plain}")`);
  // A URL of any scheme with userinfo is read under these names, as it was
  // before a suffix was: a proxy URL's password, and the entry itself.
  process.env.PROBE_RPC_PROXY_URL = `socks5://relay:${SFX("p")}@proxy.example.test:1080`;
  process.env.PROBE_RPC_TUNNEL_8453 = `socks5h://relay:${SFX("q")}@tunnel.example.test:1080`;
  process.env.PROBE_RPC_PROXY_URLS = `socks5://proxy2.example.test:1080/${SFX("s")}`;
  ok(!r(`proxy connect socks5://relay:${SFX("p")}@proxy.example.test:1080 refused`).includes(SFX_TAG) && !r(`auth failed for password ${SFX("p")}`).includes(SFX_TAG), "a proxy URL under *_RPC_PROXY_URL (socks5 with userinfo) loses its password");
  ok(!r(`tunnel socks5h://relay:${SFX("q")}@tunnel.example.test:1080 closed`).includes(SFX_TAG) && !r(`bad password ${SFX("q")}`).includes(SFX_TAG), "...and so does one under a name that ends in a chain id");
  ok(!r(`dial socks5://proxy2.example.test:1080/${SFX("s")}`).includes(SFX_TAG), "a name that ends in URLS reads a URL of any scheme");
  ok(r("method eth_getBalance is not allowed").includes("eth_getBalance") && r("eth_blockNumber failed").includes("eth_blockNumber"), "a method list under *_RPC_METHODS still flags nothing");
  // A database name is redacted whole whatever else the name holds and
  // whatever the value looks like: a keyword connection string is no URL,
  // and the name may carry an RPC word before the database one.
  process.env.PROBE_RPC_DATABASE_URL = `host=rpcdb.example.test port=5432 dbname=rpcstate user=rpcapp password=${SFX("t")}`;
  process.env.PROBE_EVM_RPC_PG_URL = `host=evmdb.example.test password=${SFX("u")} sslmode=require`;
  process.env.PROBE_RPC_REDIS_URL_REPLICA = `rediss://default:${SFX("v")}@cache.example.test:6380`;
  process.env.PROBE_PLAIN_DATABASE_URL = `host=plaindb.example.test dbname=plainstate password='${SFX("w")}'`;
  process.env.EVM_RPC_METHODS = "eth_getBalance,eth_blockNumber,eth_getTransactionReceipt";
  const dsnOut = r(`could not connect: host=rpcdb.example.test port=5432 dbname=rpcstate user=rpcapp password=${SFX("t")}`);
  ok(!dsnOut.includes(SFX_TAG) && !dsnOut.includes("rpcdb.example.test") && !dsnOut.includes("dbname=rpcstate"), `a keyword connection string under a database name that also holds an RPC word (RPC_DATABASE_URL) is redacted entry by entry (${dsnOut})`);
  ok(!r(`password authentication failed (${SFX("t")})`).includes(SFX_TAG), "...and its password on its own");
  ok(!r(`dial host=evmdb.example.test password=${SFX("u")} sslmode=require`).includes(SFX_TAG) && !r(`dial evmdb failed for host=evmdb.example.test`).includes("evmdb.example.test") && !r(`bad password ${SFX("u")}`).includes(SFX_TAG), "...and one under EVM_RPC_PG_URL");
  ok(!r(`connect rediss://default:${SFX("v")}@cache.example.test:6380 refused`).includes("cache.example.test"), "a URL under such a name is still redacted whole");
  ok(!r(`connect host=plaindb.example.test dbname=plainstate password='${SFX("w")}'`).includes(SFX_TAG) && !r(`auth failed: ${SFX("w")}`).includes(SFX_TAG), "a keyword connection string under a plain database name loses its quoted password, alone too");
  ok(r("method eth_getBalance is not allowed") === "method eth_getBalance is not allowed" && r("eth_getTransactionReceipt returned null") === "eth_getTransactionReceipt returned null", "EVM_RPC_METHODS flags nothing");
  delete process.env.EVM_RPC_METHODS;
  // The name rule runs over every variable name on each call: a long hostile
  // name costs time in its length, not its square.
  {
    const hostile = ["_RPC".repeat(20000), "RPCS_".repeat(20000), "_URL_RPC_URLS".repeat(8000) + "x", "R".repeat(100000), "_".repeat(100000) + "RPC"];
    for (const [i, name] of hostile.entries()) process.env[`PROBE_H${i}${name}`] = "plain-value-here";
    const t0 = oursMs();
    for (let i = 0; i < 20; i++) r(`line ${i} ordinary words`);
    const ms = oursMs() - t0;
    for (const [i, name] of hostile.entries()) delete process.env[`PROBE_H${i}${name}`];
    ok(ms < 1500, `20 redactions with five 100 KB variable names take ${ms.toFixed(0)} ms (under 1500)`);
  }
  // A long secret with a space or a character that shows nothing inside it.
  {
    const K = ["AcmeQ7w9ZpLk3Vx", "8Rt2Yb6Nc4Md1Fg5Hj0S"];
    process.env.PROBE_SPLIT_API_KEY = K.join("");
    const gaps = ["\ufe0f", "\u034f", "\u180e", "\u202a", "\u2066", "\u0301", " ", "  ", "\u200b", "\u2060", "\u00ad", "\u00a0", "\t"];
    const left = gaps.filter((g) => { const o = r(`bad key ${K.join(g)} given`); return o !== "bad key [redacted] given"; });
    ok(left.length === 0, `a configured key split by a space or a zero-width character is redacted whole (${gaps.length} forms; left: ${left.map((g) => JSON.stringify(g)).join(" ") || "none"})`);
    const K2 = K.join(""), hexKey = "4c0883a69102937d".repeat(4), b64 = Buffer.from(K2).toString("base64");
    process.env.PROBE_SPLIT_PRIVATE_KEY = `0x${hexKey}`;
    process.env.PROBE_SPLIT_RPC_URL = "https://rpc.example.test/v2/Zx9yWv8uTs7rQp6oNm5lKj4i";
    const forms = { "cut short after a space": `${K2.slice(0, 12)} ${K2.slice(12, 28)}...`, "hex with no 0x": `${hexKey.slice(0, 28)} ${hexKey.slice(28)}`, "hex in capitals": `${hexKey.slice(0, 28)} ${hexKey.slice(28)}`.toUpperCase(), base64: `${b64.slice(0, 20)} ${b64.slice(20)}`, "an RPC path": "Zx9yWv8uTs7r Qp6oNm5lKj4i" };
    const open = Object.entries(forms).filter(([, f]) => !/^bad key \[redacted\](?:\.\.\.|=*)? given$/.test(r(`bad key ${f} given`))).map(([n]) => n);
    ok(open.length === 0, `a spaced secret is redacted in every form it is printed in (${Object.keys(forms).length}; left: ${open.join(", ") || "none"})`);
    delete process.env.PROBE_SPLIT_PRIVATE_KEY; delete process.env.PROBE_SPLIT_RPC_URL;
    ok(r("Ça e\u0301té vérifié \u{1F44D}\ufe0f, order 12345 of 2024-01-01") === "Ça e\u0301té vérifié \u{1F44D}\ufe0f, order 12345 of 2024-01-01", "control: marks and emoji in ordinary text are kept");
    ok(r(`key ${K[0]} was not found, try another`) === `key ${K[0]} was not found, try another`, "control: ordinary words around a part of it are kept");
    const t = oursMs(); r("a b ".repeat(50_000)); const ms = oursMs() - t;
    ok(ms < 500, `200,000 characters of spaced text are read in ${ms.toFixed(0)} ms`);
    delete process.env.PROBE_SPLIT_API_KEY;
  }
  ok(!r(`post to https://hooks.example.test/services/${PATH_KEY}e failed`).includes(PATH_KEY), "a long key-like path segment of a *_URL is redacted");
  const basicKey = Buffer.from(`fk-${PATH_KEY}f:`).toString("base64");
  const basicPair = Buffer.from(`fk-${PATH_KEY}f:pw123`).toString("base64");
  ok(!r(`echo ${basicKey}`).includes(basicKey.slice(0, 12)), "a secret's base64 form as a Basic user is redacted");
  const pairOut = r(`echo ${basicPair}`);
  ok(!pairOut.includes(basicPair.slice(0, 12)) && !pairOut.includes(basicPair.slice(-8)), "...with the rest of its base64 run");
  const other = Buffer.from("someone:" + ["other", "Canary", "Pw"].join("")).toString("base64");
  ok(r(`Authorization: Basic ${other}`) === "Authorization: Basic [redacted]", "a Basic token in the text loses its credentials whatever their source");
  ok(!r(`hash salt salt-${PATH_KEY}g`).includes(PATH_KEY), "a *_SALT value is redacted");
  for (const prose of ["Basic arithmetic is fine", "Basic Authentication required", "use Basic AuthenticationHeaders"]) ok(r(prose) === prose, `the word Basic in prose passes through ("${prose}")`);
  // A configured *_URL that carries no credential stays readable, whatever
  // its path; one that carries a credential loses that part only.
  process.env.PROBE_DOCS_URL = "https://docs.example.test/guides/getting-started-guide-2024/configuration-reference?section=webhooks-and-retries";
  const docsText = "see https://docs.example.test/guides/getting-started-guide-2024/configuration-reference?section=webhooks-and-retries";
  ok(r(docsText) === docsText, `a non-secret *_URL with long word segments passes through (${r(docsText)})`);
  const HOOK_TOKEN = ["Hook", "Canary", "Tok", RUN, "zz"].join("");
  process.env.PROBE_WEBHOOK_URL = `https://hooks.example.test/services/team-alerts/${HOOK_TOKEN}?channel=ops`;
  const hookOut = r(`post to https://hooks.example.test/services/team-alerts/${HOOK_TOKEN}?channel=ops failed`);
  ok(hookOut === "post to https://hooks.example.test/services/team-alerts/[redacted]?channel=ops failed", `a *_URL loses only its credential segment (${hookOut})`);
  const QTOKEN = ["q", "Canary", RUN, "Abc", "def"].join("");
  process.env.PROBE_EXPORT_URL = `https://export.example.test/v1/data?cursor=${QTOKEN}&format=csv`;
  ok(r(`GET https://export.example.test/v1/data?cursor=${QTOKEN}&format=csv`) === "GET https://export.example.test/v1/data?cursor=[redacted]&format=csv", "a credential-looking query value under any name is redacted, the rest kept");
  // Known key shapes and random runs are credentials; words are not.
  const { looksLikeCredential } = await import("../src/tools/redact.js");
  const shapes = [["sk", "live", "Q1w2E3r4T5y6U7i8"].join("_"), ["ghp", "AbCdEfGhIjKlMnOpQrSt"].join("_"), "123e4567-e89b-42d3-a456-426614174000", "xqzvbnmlkjhgfdsapoiuyt"];
  for (const s of shapes) ok(looksLikeCredential(s), `looksLikeCredential: ${s.slice(0, 6)}... is a credential`);
  for (const s of ["getting-started-guide-2024", "configuration-reference", "internationalization", "release-notes-2026-11-04"]) ok(!looksLikeCredential(s), `looksLikeCredential: ${s} is not`);
  // Encoded spellings of a secret: percent-encoded (either hex case), hex
  // (either case) and with JSON-escaped slashes.
  const ENC = ["enc", "Canary", "/Key+", RUN, "=x"].join("");
  process.env.PROBE_ENCODED_API_KEY = ENC;
  const pct = encodeURIComponent(ENC);
  for (const [label, form] of [["percent-encoded", pct], ["percent-encoded, lowercase escapes", pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())],
    ["hex", Buffer.from(ENC).toString("hex")], ["uppercase hex", Buffer.from(ENC).toString("hex").toUpperCase()], ["JSON-escaped slashes", ENC.replaceAll("/", "\\/")]]) {
    const out = r(`upstream echoed ${form} back`);
    ok(out === "upstream echoed [redacted] back", `a secret's ${label} form is redacted (${out.slice(0, 60)})`);
  }
  // upstreamErrorText: what a keyless kit relays from an upstream error body.
  {
    const { upstreamErrorText: u } = await import("../src/tools/redact.js");
    ok(u(JSON.stringify({ error: { code: 7, message: "unknown product" }, html: "<p>".repeat(100) })) === "unknown product", "upstreamErrorText: a JSON body gives up its message field only");
    ok(u(JSON.stringify({ message: `bad key fk-${PATH_KEY}f` })).includes("[redacted]") && !u(JSON.stringify({ message: `bad key fk-${PATH_KEY}f` })).includes(PATH_KEY), "upstreamErrorText: the relayed text is redacted");
    const long = u(`x${"\u200b"}y\n\n\tz ${"w".repeat(5000)}`, 120);
    ok(long.startsWith("xy z ") && long.length <= 123 && !long.includes("\u200b") && !/[\n\t]/.test(long), "upstreamErrorText: hidden and control characters go, whitespace folds, the text is bounded");
    const straddle = u(`${"a".repeat(195)} fk-${PATH_KEY}f`, 200);
    ok(!straddle.includes("fk-"), "upstreamErrorText: the whole text is redacted before it is cut, so a cut leaves no key head");
    ok(u("") === "" && u(null) === "" && u("plain text") === "plain text", "upstreamErrorText: empty and plain text pass through");
  }
  // Error text can carry a caller's input, so the scan must stay linear on
  // any shape: a long dotted run, and the same with URLs and @ in it.
  for (const [label, text] of [
    ["a dotted run", "Cannot parse duration: " + "a.".repeat(50_000) + "-"],
    ["a dotted run with a URL and @", "x://" + "a.".repeat(50_000) + "@"],
    ["repeated scheme-like runs", ("ab+c.d-".repeat(20) + "://u:" + "p".repeat(300) + " ").repeat(200) + "@"],
  ]) {
    // Synchronous, so read as the time the thread had a core, least of three.
    const { ms } = leastOurs(() => r(text), { giveUp: 1000 });
    ok(ms < 100, `redaction of ${text.length} chars (${label}) takes ${ms.toFixed(1)} ms, under 100`);
  }
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

// --- 1a. a 5xx's fixed-text rule reads private IPv6, CGNAT and store URLs ------
// A fault that names a unique-local or link-local IPv6 address (a private
// network's own), a shared-address-space (CGNAT) address with its port, or a
// data store's connection URL is answered as FAULT_TEXT; a public IPv6
// address, an outside URL, an address just outside 100.64.0.0/10 and the
// words alone are answered unchanged. Each pattern is timed on 100,000
// characters of the shapes that would make it rescan, read whole.
{
  const { holdsInternalDetail, faultAnswerText, redactSecrets: r, FAULT_TEXT } = await import("../src/tools/redact.js");
  for (const [text, why] of [
    ["connect ECONNREFUSED fd12:3456:789a:1::5:6379", "a unique-local IPv6 address with its port"],
    ["connect ETIMEDOUT [fd7a:115c:a1e0::1]:5432", "a bracketed unique-local IPv6 address"],
    ["connect EHOSTUNREACH fc00::2", "an fc00::/8 address"],
    ["connect ECONNREFUSED fe80::1%eth0:6379", "a link-local IPv6 address"],
    ["connect ECONNREFUSED FEC0::7:443", "a site-local IPv6 address, upper case"],
    ["connect ECONNREFUSED 100.64.0.7:5432", "a CGNAT address at the start of the range"],
    ["read ECONNRESET 100.127.255.254:6379", "a CGNAT address at the end of the range"],
    ["Reached the max retries per request limit (redis://default:hunter2@cache:6379)", "a redis:// URL"],
    ["Connection is closed. rediss://cache.example.net:6380", "a rediss:// URL"],
    ["password authentication failed: postgres://app@db:5432/app", "a postgres:// URL"],
    ["could not connect to postgresql://db.example.net/app", "a postgresql:// URL"],
    ["MongoServerSelectionError: mongodb://10.1.2.3:27017", "a mongodb:// URL"],
    ["querySrv ENOTFOUND mongodb+srv://u:pw@cluster0.example.net", "a mongodb+srv:// URL"],
    ["amqp://guest:guest@queue:5672 refused", "an amqp:// URL"],
  ]) ok(holdsInternalDetail(text) && faultAnswerText(text) === FAULT_TEXT, `a 5xx answers the fixed text for ${why}`);
  for (const [text, why] of [
    ["upstream 2001:4860:4860::8888 answered 503", "a public IPv6 address"],
    ["upstream [2606:4700::6810:84e5]:443 answered 502", "a bracketed public IPv6 address"],
    ["upstream answered 503 for https://api.example.test/v1/items/7?x=1", "a public URL"],
    ["upstream 100.63.255.1:80 answered 503", "the address below 100.64.0.0/10"],
    ["upstream 100.128.0.1:443 answered 503", "the address above 100.64.0.0/10"],
    ["upstream 100.64.0.7 answered 503", "a CGNAT address with no port"],
    ["fcfs: first come, first served; the fd12 handle; coffee:cafe:1", "words and hex that are not an address"],
    ["the redis cache and the postgres store are busy; see https://redis.io/docs", "the stores' names and a public docs URL"],
  ]) ok(!holdsInternalDetail(text) && faultAnswerText(text) === text, `control: a 5xx answers unchanged ${why}`);
  // A connection URL's userinfo is a credential wherever it is answered (a
  // 4xx text is not held to the fixed-text rule): redactSecrets takes it.
  for (const url of ["postgres://app:hunter2pw@db.example.net:5432/app", "redis://:s3cr3tpass@cache:6379", "rediss://default:s3cr3tpass@cache:6380", "mongodb+srv://u:pAsSw0rd99@cluster0.example.net", "postgresql://app:hunter2pw@db/app"]) {
    const out = r(`connect failed: ${url}`);
    ok(out.includes(":[redacted]@") && !/hunter2pw|s3cr3tpass|pAsSw0rd99/.test(out), `redactSecrets takes the password of ${url.split(":")[0]}:// userinfo`);
  }
  ok(r("https://api.example.test/v1/items") === "https://api.example.test/v1/items", "control: a public URL with no userinfo passes redactSecrets unchanged");
  // Linear on 100,000 characters of each shape, read whole by the patterns.
  const N = 100_000;
  const shapes = {
    ula: "fd12:".repeat(N / 5), ulaRun: "fd12:a".repeat(N / 6) + "!", hexColons: "f".repeat(N) + ":", colons: ":".repeat(N),
    linkLocal: "fe80:".repeat(N / 5), letters: "fcfd".repeat(N / 4), scheme: "redis:/".repeat(N / 7), schemes: "postgresql:".repeat(N / 11),
    hexGroups: "ab:".repeat(N / 3) + "!", srv: "mongodb+".repeat(N / 8), cgnat: "100.64.".repeat(N / 7), cgnatPort: "100.64.1.1:".repeat(N / 11) + "x", digits: "100.".repeat(N / 4),
  };
  const LIMIT = bound(40, 2);
  let worst = { ms: 0, name: "" };
  for (const [name, shape] of Object.entries(shapes)) {
    const { ms } = leastOurs(() => holdsInternalDetail(shape), { enough: LIMIT.ms / 4 });
    if (ms > worst.ms) worst = { ms, name };
  }
  ok(worst.ms <= LIMIT.ms, `the new patterns hold no turn past the bound on 100,000-character inputs (worst ${worst.ms.toFixed(1)} ms on ${worst.name}; ${LIMIT.note})`);
  // The control for the timer: a nested-quantifier form of the IPv6 rule
  // (a run of groups before the closing literal) is over the bound on a
  // 15,000-character prefix of the hex-group shape (the whole one would take
  // seconds), so the timer reads a pattern that rescans.
  const nested = /(?:[0-9a-f]{1,4}:)+fd12::\d/i;
  const control = leastOurs(() => nested.test(shapes.hexGroups.slice(0, 15_000)), { attempts: 1 });
  ok(control.ms > LIMIT.ms, `the control: a nested-quantifier IPv6 pattern is over the bound on a prefix of the same text (${control.ms.toFixed(1)} ms)`);
}

// --- 1b. every other buyer-facing error responder scrubs too -------------------
// The discovery routes (/api/find, /api/route) cannot be made to throw from
// outside, so their catch is read from source, with the wish and memory ones.
{
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  // The whole function, to its closing brace at the start of a line, so the
  // check reads its catch however long the body above it grows.
  const discoveryAt = server.indexOf("async function serveCachedDiscovery(");
  const discovery = server.slice(discoveryAt, server.indexOf("\n}\n", discoveryAt) + 3);
  ok(/const errorMessage = redactSecrets\(err\?\.message\);\s+logToolError\(analyticsSlug, status, errorMessage[^;]*;\s+res\.status\(status\)\.json\(\{ error: status >= 500 \? faultAnswerText\(errorMessage\) : errorMessage \}\)/.test(discovery), "the discovery catch answers and logs the scrubbed message (a 5xx through faultAnswerText)");
  const send = server.slice(server.indexOf("function sendToolError("), server.indexOf("function sendToolError(") + 1500);
  ok(/const errorMessage = redactSecrets\(err\?\.message\)/.test(send) && /error: \(status >= 500 \? faultAnswerText\(errorMessage\) : errorMessage\) \|\| "request failed"/.test(send) && !/err\?\.message \|\| "request failed"/.test(send), "sendToolError answers the scrubbed message");
  const wish = server.slice(server.indexOf('app.post("/api/wish"'), server.indexOf('app.post("/api/wish"') + 600);
  ok(/json\(\{ error: redactSecrets\(err\?\.message\) \}\)/.test(wish), "/api/wish answers the scrubbed message");
  const mem = server.slice(server.indexOf("const memHandler = "), server.indexOf("const memHandler = ") + 2500);
  // The answer may carry the stable errorCode beside the scrubbed message (src/stable-error-code.js).
  ok(/const message = redactSecrets\(err\?\.message\);\s+res\.status\(status\)\.json\(\{ error: status >= 500 \? faultAnswerText\(message\) : message(?:, \.\.\.errorCodeField\(status\))? \}\)/.test(mem) && !/error: err\?\.message/.test(mem), "the memory routes answer the scrubbed message (a 5xx through faultAnswerText)");
  // No route block answers or logs a thrown message raw: inside every app
  // route (literal paths, paths held in a named constant and the catalog binder's app[method](path, ...)), a
  // line that builds a json/send answer, a problem body, an error/detail/message field or a
  // console line from e.message or err.message wraps it in redactSecrets.
  // ALLOW lists lines whose message is proven constant (none today).
  const ALLOW = [];
  const ANSWER = /json\(|send\(|Problem\(|\b(?:error|detail|message):|console\.(?:log|warn|error)\(/;
  const RAW = /(?<!redactSecrets\()(?<!redactSecrets\(String\()\b(?:e|err)\??\.message\b/;
  const lines = server.split("\n");
  let route = null; const raw = []; let routes = 0, opRoutes = 0;
  for (const [i, line] of lines.entries()) {
    const m = /^\s*app\.(?:get|post|put|delete|all|use)\(\s*(?:"([^"]+)"|([A-Z][A-Z0-9_]*)\s*,)|^\s*app\[/.exec(line);
    if (m) { route = m[1] || m[2] || "catalog binder"; routes++; if (route.startsWith("/__operator")) opRoutes++; }
    else if (/^(?:function|async function|const|let|export|for) /.test(line)) route = null;
    if (!route || /^\s*\/\//.test(line) || !ANSWER.test(line) || !RAW.test(line)) continue;
    if (ALLOW.some((a) => line.includes(a))) continue;
    raw.push(`${i + 1} ${route}`);
  }
  ok(opRoutes > 40 && routes > 200 && raw.length === 0, `no route answers or logs a raw thrown message (${routes} route blocks, ${opRoutes} operator${raw.length ? `; raw at ${raw.join(", ")}` : ""})`);
}

// --- 2. the caller path: route binder answer and log ---------------------------
const TMP = mkdtempSync(join(tmpdir(), "a402-err-redact-"));
const child = spawn(process.execPath, [join(ROOT, "src", "server.js")], {
  cwd: ROOT,
  env: {
    ...process.env,
    FREE_MODE: "true",
    PORT: "0",
    X402_SYNC_ON_START: "false",
    X402_INDEX_CRAWL: "off",
    X402_PAYWALL_PROBES_PER_CYCLE: "0",
    AGENT402_TASK_DATA_DIR: join(TMP, "tasks"),
    MEMORY_DB_FILE: process.env.MEMORY_DB_FILE || join(TMP, "memory.db"),
    PROBE_UPSTREAM_TOKEN: SECRET,
    // A credential-bearing database URL under a URL name the server does not
    // read (STATE_DATABASE_URL itself would switch the state store on).
    PROBE_DATABASE_URL: DB_URL,
    // A configured value that a bespoke route's own refusal carries verbatim:
    // the sendToolError answer must scrub it like any secret.
    PROBE_ECHO_SECRET: ECHO_VALUE,
    PROBE_OPERATOR_ECHO_SECRET: OP_ECHO_VALUE,
    AGENT402_OPERATOR_TOKEN: OP_TOKEN,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
try {
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not listen within 120s\n${log.slice(-2000)}`)), 120_000);
    const onData = (d) => {
      log += d.toString();
      const m = log.match(/Agent402 listening on :(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited ${code} before listening\n${log.slice(-2000)}`)); });
  });
  // The regex tool's error quotes its pattern, so the handler throws an error
  // whose message carries both configured values.
  const res = await fetch(`http://127.0.0.1:${port}/api/regex`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pattern: `(${SECRET} ${DB_URL}`, text: "a" }),
  });
  const body = await res.text();
  ok(res.status === 400, `the throwing handler answers 400 (${res.status})`);
  ok(/Invalid regex/.test(body) && body.includes("[redacted]"), `the answer keeps the error and marks what it removed (${body.slice(0, 120)})`);
  ok(!body.includes(SECRET), "the answer carries no configured secret");
  ok(!body.includes(DB_PASS) && !body.includes(DB_URL), "the answer carries no database URL or its password");
  // A bespoke route's error (sendToolError): the refusal text is a configured value.
  const meta = await fetch(`http://127.0.0.1:${port}/api/meta?url=${encodeURIComponent("ftp://bad.example.com/")}`);
  const metaBody = await meta.text();
  ok(meta.status === 400 && /"error":"\[redacted\]"/.test(metaBody) && !metaBody.includes(ECHO_VALUE), `a bespoke route's error answer (sendToolError) is scrubbed (${meta.status} ${metaBody.slice(0, 80)})`);
  await new Promise((r) => setTimeout(r, 300));
  ok(!log.split("\n").some((l) => l.includes("[tool-error]") && l.includes("slug=meta") && l.includes(ECHO_VALUE)), "...and its [tool-error] line too");
  // An operator route's error answer (operator-only, still never a secret).
  const op = await fetch(`http://127.0.0.1:${port}/__operator/well-known`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-operator-token": OP_TOKEN },
    body: JSON.stringify({ path: "probe-verification/x", body: "x", contentType: "text/html" }),
  });
  const opBody = await op.text();
  ok(op.status === 400 && opBody.includes("[redacted]") && !opBody.includes(OP_ECHO_VALUE), `an operator route's error answer is scrubbed (${op.status} ${opBody.slice(0, 80)})`);
  // The MCP connector's free path books a tool error through logToolError with
  // the handler's own message, so the scrub inside logToolError is the only
  // one between that message and the log.
  const mcp = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "regex", params: { pattern: `(${SECRET} ${DB_URL}`, text: "a" } } } }),
  });
  const mcpBody = await mcp.text();
  await new Promise((r) => setTimeout(r, 300));
  const regexLines = log.split("\n").filter((l) => l.includes("[tool-error]") && l.includes("slug=regex"));
  ok(regexLines.length >= 2 && /Invalid regex/.test(mcpBody), `an MCP catalog.call error is logged under [tool-error] too (${regexLines.length} regex lines)`);
  ok(!regexLines.some((l) => l.includes(SECRET) || l.includes(DB_PASS)), "...and its log line is scrubbed");
  const errLine = regexLines[0] || "";
  ok(errLine.length > 0, "the error is logged under [tool-error]");
  ok(!log.includes(SECRET), "no log line carries the configured secret");
  ok(!log.includes(DB_PASS), "no log line carries the database URL's password");
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => { child.once("exit", r); setTimeout(r, 5000); });
  rmSync(TMP, { recursive: true, force: true });
}

// The secret list is built once per distinct set of secret-bearing variables,
// not on every call: a page redacts hundreds of lines in one turn, and the
// encoded forms of a large secret cost far more than the scan.
{
  const { redactSecrets, _secretBuildsForTests } = await import("../src/tools/redact.js");
  process.env.CACHE_PROBE_API_KEY = "cacheprobe-" + "k".repeat(24);
  redactSecrets("warm");
  const before = _secretBuildsForTests();
  let allRedacted = true;
  for (let i = 0; i < 100; i++) if (!redactSecrets(`line ${i} ${process.env.CACHE_PROBE_API_KEY}`).includes("[redacted]")) allRedacted = false;
  ok(_secretBuildsForTests() === before && allRedacted, `100 redactions with the same variables build the secret list once (${_secretBuildsForTests() - before} rebuilds) and redact every line`);
  ok(redactSecrets(`jwt=${Buffer.from(process.env.CACHE_PROBE_API_KEY).toString("base64url")}`).includes("[redacted]"), "a secret's base64url form is redacted too");
  process.env.CACHE_PROBE_API_KEY = "cacheprobe-" + "z".repeat(24);
  const next = redactSecrets(`after the change ${process.env.CACHE_PROBE_API_KEY}`);
  ok(_secretBuildsForTests() === before + 1 && next.includes("[redacted]") && !next.includes("zzzz"), "...and a changed secret is picked up and redacted on the next call");
  delete process.env.CACHE_PROBE_API_KEY;
}

// A configured secret that is also a URL scheme word (a database whose
// password is "postgres") is replaced in the scheme of ANOTHER URL in the same
// text. The password in that other URL is still redacted.
{
  const { redactSecrets } = await import("../src/tools/redact.js");
  const OTHER = "hunter2pgSecretPass";
  for (const [name, value, text] of [
    ["SCHEME_PROBE_PGURL", "postgres://postgres:postgres@127.0.0.1:5432/postgres", `reading postgres://agent:${OTHER}@db.internal.example:5432/state failed`],
    ["SCHEME_PROBE_DATABASE_URL", "postgresql://app:postgres@127.0.0.1:5432/app", `reading postgresql://agent:${OTHER}@db.internal.example:5432/state failed`],
    ["SCHEME_PROBE_API_KEY", "mongodb+", `reading mongodb+srv://agent:${OTHER}@cluster.example/state failed`],
  ]) {
    process.env[name] = value;
    const out = redactSecrets(text);
    ok(!out.includes(OTHER) && out.includes("[redacted]@") && out.includes("db.internal.example") === text.includes("db.internal.example"),
      `a password in a URL whose scheme holds a configured secret's text is still redacted (${name}: ${out})`);
    delete process.env[name];
  }
  ok(redactSecrets("see [redacted] and a@b") === "see [redacted] and a@b", "control: text with no URL credential is left as it is");
}

// The [tool-error] console line strips control characters from the message as
// well as the key names, so a caller-chosen message is always one log line.
{
  const { stripControlChars } = await import("../src/prepayment-refusal.js");
  const { readFileSync: rf } = await import("node:fs");
  ok(!/[\n\r\u2028\u2029\u0007]/.test(stripControlChars("a\nb\r\u2028c\u2029d\u0007e")), "stripControlChars leaves no newline, carriage return, line or paragraph separator or bell");
  const server = serverSource();
  const at = server.indexOf("function logToolError(");
  const fn = server.slice(at, at + 4000);
  ok(/console\.error\(`\[tool-error\][^`]*msg=\$\{stripControlChars\(message/.test(fn), "logToolError prints the message through stripControlChars");
}

// A skill pack's failed step answers its 5xx as the step's own route does
// (src/tools/skill-runner.js stepErrorText, src/tool-error-fields.js
// packFailureOf): the fixed text when it holds internal detail. Controls: the
// same words at 4xx, and an upstream's relayed 5xx reason, are kept as said.
{
  const { __test: runner } = await import("../src/tools/skill-runner.js");
  const { ALL_SKILL_PACKS } = await import("../src/skills.js");
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const { FAULT_TEXT } = await import("../src/tools/redact.js");
  const packIndex = new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p]));
  const FAULT = `connect ECONNREFUSED ${["state-db", "railway", "internal"].join(".")}:5432 in SELECT payer FROM sales\n    at digest (/app/node_modules/x/index.js:10:3)`;
  const RELAYED = "the source answered HTTP 503; retry in a minute";
  const throwing = (statusCode, message) => async () => { throw Object.assign(new Error(message), { statusCode }); };
  const okH = async () => ({ ok: true });
  const part = await runner.runPack("launch-pack", { url: "https://shop.example-launch.com/" }, { packIndex, catalog: {}, inlineHandlers: {
    "launch-check": throwing(500, FAULT), "page-speed": throwing(400, FAULT), meta: throwing(502, RELAYED), "http-headers": okH } });
  const stepOf = (slug) => part.steps.find((x) => x.slug === slug);
  ok(stepOf("launch-check")?.error === FAULT_TEXT && stepOf("launch-check")?.statusCode === 500, "a partial answer's 5xx step holding internal detail reads the fixed text, its status kept");
  ok(stepOf("page-speed")?.error === FAULT && stepOf("page-speed")?.statusCode === 400, "control: a 4xx step with the same words is answered as the tool said it");
  ok(stepOf("meta")?.error === RELAYED && stepOf("meta")?.statusCode === 502, "control: an upstream's relayed 5xx reason is kept");
  let err = null;
  try {
    await runner.runPack("launch-pack", { url: "https://shop.example-launch2.com/" }, { packIndex, catalog: {}, inlineHandlers: {
      "launch-check": throwing(500, FAULT), "page-speed": throwing(502, RELAYED), meta: throwing(502, RELAYED), "http-headers": throwing(503, FAULT) } });
  } catch (e) { err = e; }
  const fs = toolErrorFields(err || {}).failedSteps || [];
  ok(err?.statusCode === 502 && !/node_modules|SELECT|\.internal|\/app\//.test(err.message) && err.message.includes(RELAYED), "the all-steps-failed message carries no 5xx step's internal detail and keeps the relayed reason");
  ok(fs.find((x) => x.slug === "launch-check")?.error === FAULT_TEXT && fs.find((x) => x.slug === "http-headers")?.error === FAULT_TEXT && fs.find((x) => x.slug === "meta")?.error === RELAYED,
    "failedSteps carry the fixed text for a 5xx step's internal detail and the relayed reason as said");
  // packFailureOf on its own, for a failedSteps list it did not build.
  const own = toolErrorFields(Object.assign(new Error("x"), { statusCode: 502, pack: "launch-pack", failedSteps: [{ slug: "meta", statusCode: 500, error: FAULT }, { slug: "page-speed", statusCode: 422, error: FAULT }] })).failedSteps || [];
  ok(own[0]?.error === FAULT_TEXT && own[1]?.error === FAULT.slice(0, 400), "packFailureOf answers a 5xx step's internal detail as the fixed text and keeps a 4xx step's words (control)");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
