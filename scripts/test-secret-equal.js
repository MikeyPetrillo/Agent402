#!/usr/bin/env node
// CLASS GUARD: a secret compare whose time tells a prober something. The
// operator token compare returned early when the presented value's length
// differed from the token's (a length check before timingSafeEqual), so its
// timing told a prober the token's length; most other compares in src/ had
// the same shape. Every secret, token, signature and MAC compare now goes
// through one helper, src/secret-equal.js secretEqual, which hashes both
// sides with SHA-256 and compares the two digests in constant time.
//
//   node scripts/test-secret-equal.js
//
//   A. secretEqual: equal values are equal (strings, Buffers, typed arrays),
//      a one-byte change, a prefix, a longer value and an empty value are not,
//      and a non-string, non-bytes value is never equal; the constant-time
//      compare runs on two 32-byte digests every time, whatever the lengths
//      (no early return on a length mismatch).
//   B. The scan over src/: timingSafeEqual is called only in
//      src/secret-equal.js; no === or !== has a secret-named operand (an
//      UPPER_SNAKE name holding SECRET, PASSWORD, OPERATOR_TOKEN, API_KEY and
//      the like, process.env of one, or a secret-named variable such as
//      `secret`, `mac`, `apiKey`); no digest is compared with === (a named
//      exception below says why it is not a secret); and the operator and
//      status probe token checks in server.js call secretEqual. The services
//      (deployed on their own, outside src/) never check a raw length before
//      timingSafeEqual and never compare a secret-named operand with ===.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createRequire, syncBuiltinESMExports } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { serverSource } from "./lib/server-source.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- A. the helper ---------------------------------------------------------------
{
  // Watch every constant-time compare the helper makes (the builtin's ESM
  // export is synced from the CommonJS object before the helper is loaded).
  const crypto = createRequire(import.meta.url)("node:crypto");
  const real = crypto.timingSafeEqual;
  const seen = [];
  crypto.timingSafeEqual = (a, b) => { seen.push([a.length, b.length]); return real(a, b); };
  syncBuiltinESMExports();
  const { secretEqual } = await import("../src/secret-equal.js");
  const T = "op_9f2c1d7e5a4b3c2d1e0f9a8b7c6d5e4f";
  ok(secretEqual(T, T) && secretEqual(Buffer.from(T), T) && secretEqual(new Uint8Array(Buffer.from(T)), Buffer.from(T)), "equal values are equal as strings, Buffers and typed arrays");
  ok(!secretEqual(T, T.slice(0, -1) + "0") && !secretEqual(T, T.slice(0, 8)) && !secretEqual(T, T + "x") && !secretEqual(T, ""), "a one-byte change, a prefix, a longer value and an empty value are not equal");
  ok(secretEqual("", "") && secretEqual("é", Buffer.from("é", "utf8")), "two empty values are equal (a caller refuses an empty secret itself), and a string is read as UTF-8");
  ok([null, undefined, 1, {}, [], { length: 3 }].every((v) => !secretEqual(v, T) && !secretEqual(T, v) && !secretEqual(v, v)), "a non-string, non-bytes value is never equal, even to itself");
  seen.length = 0;
  for (const g of ["", "x", T.slice(0, 8), T, T + "-longer-than-the-token", "y".repeat(5000)]) secretEqual(g, T);
  ok(seen.length === 6 && seen.every(([a, b]) => a === 32 && b === 32), `the constant-time compare runs on two 32-byte digests for every presented length, never skipped on a length mismatch (${JSON.stringify(seen)})`);
  crypto.timingSafeEqual = real;
  syncBuiltinESMExports();
}

// ---- B. the scan -----------------------------------------------------------------
const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith(".js")) files.push(p); } };
walk(join(ROOT, "src"));
const HELPER = join("src", "secret-equal.js");
// A digest compared with === where neither side is a secret: each says why.
const DIGEST_EXCEPTIONS = new Map([
  ["src/guides.js", "a published answer's SHA-256 against the receipt's public responseSha256 (both public)"],
]);
// Sample code a page prints for a buyer's own server (it never runs here): the
// file and the opening of the one string that holds it, and why. Only lines
// inside that string are skipped, and inside it a timingSafeEqual still may not
// sit beside a length check (the sample hashes both sides first).
const PRINTED_SAMPLES = new Map([
  ["src/alerts-page.js", { opens: "const VERIFY = `", why: "the webhook signature check /alerts prints for the buyer's receiver" }],
]);
const UPPER = /^[A-Z0-9_]*(SECRET|PASSWORD|PASSPHRASE|OPERATOR_TOKEN|PROBE_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|API_TOKEN|BEARER_TOKEN|API_KEY|PRIVATE_KEY|SIGNING_KEY|_KEY_SECRET)[A-Z0-9_]*$/;
const LOWER = new Set(["secret", "secretKey", "operatorToken", "apiKey", "password", "hmac", "mac", "wantMac", "expectedMac", "expectedSig", "wantSig", "expectedSignature", "signingKey", "privateKey", "rootKey", "sharedSecret", "webhookSecret", "authToken", "bearerToken", "accessToken", "refreshToken"]);
const secretish = (chain) => {
  const segs = chain.split(".");
  const last = segs.at(-1);
  if (segs.length === 1) return UPPER.test(last) || LOWER.has(last);
  if (segs[0] === "process" && segs[1] === "env") return UPPER.test(last);
  if (/^(env|cfg|config|opts|options)$/.test(segs.at(-2))) return UPPER.test(last) || LOWER.has(last);
  return false;
};
const LITERAL = /^(null|undefined|true|false)$/;
/** Offending lines in one file's text: [line number, why]. */
export function scanText(text, file) {
  const out = [];
  const rel = file.split("\\").join("/");
  const sample = PRINTED_SAMPLES.get(rel);
  let inSample = false;
  text.split("\n").forEach((line, i) => {
    const code = line.replace(/\/\/.*$/, "");
    if (sample && !inSample && line.startsWith(sample.opens)) inSample = true;
    if (inSample) {
      if (/\btimingSafeEqual\(/.test(code) && /\.length\b/.test(code)) out.push([i + 1, "a printed sample checks a length beside timingSafeEqual (hash both sides first)"]);
      if (/`;\s*$/.test(line)) inSample = false;
      return;
    }
    if (rel !== HELPER.split("\\").join("/") && /\btimingSafeEqual\b/.test(code)) out.push([i + 1, "timingSafeEqual outside src/secret-equal.js (call secretEqual)"]);
    // Each === or !== on the line: the name chain just before it and just
    // after it (either may be a call or an expression, which has none).
    for (const m of code.matchAll(/[!=]==/g)) {
      const before = /(typeof\s+)?([A-Za-z_$][\w$.?]*)\s*$/.exec(code.slice(0, m.index)) || [];
      if (before[1]) continue; // typeof x === "string": a type check
      const l = (before[2] || "").replace(/\?/g, "");
      const r = ((/^\s*([A-Za-z_$][\w$.?]*)/.exec(code.slice(m.index + 3)) || [])[1] || "").replace(/\?/g, "");
      if (LITERAL.test(l) || LITERAL.test(r)) continue;
      if (secretish(l) || secretish(r)) out.push([i + 1, `a secret compared with ${m[0]} (${`${l} ${m[0]} ${r}`.trim()}; call secretEqual)`]);
    }
    if (!DIGEST_EXCEPTIONS.has(rel) && /\.digest\([^)]*\)\s*[!=]==|[!=]==\s*[\w$.]*\.digest\(|[!=]==\s*createHmac\(/.test(code)) out.push([i + 1, "a digest compared with === (call secretEqual)"]);
  });
  return out;
}
{
  // The scan catches each shape it exists for (the controls below it pass).
  const caught = (src) => scanText(src, "src/x.js").length > 0;
  ok(caught('import { timingSafeEqual } from "node:crypto";') && caught("return a.length === b.length && timingSafeEqual(a, b);"), "the scan catches timingSafeEqual outside the helper");
  ok(caught("if (t === OPERATOR_TOKEN) return true;") && caught("if (STATUS_PROBE_TOKEN === OPERATOR_TOKEN) warn();") && caught("ok = req.get('x') === process.env.ADMIN_API_KEY;") && caught("if (given !== secret) return false;") && caught("return mac === got;"), "the scan catches a direct compare with a secret-named operand");
  ok(caught('return createHmac("sha256", k).update(b).digest("hex") === sig;') && caught("if (sig !== createHmac('sha256', k).update(b).digest('hex')) return;"), "the scan catches a digest compared with ===");
  ok(!caught("if (OPERATOR_TOKEN === undefined) return;") && !caught("if (typeof secret !== 'string') return;") && !caught("if (secret.length < 32) warn();") && !caught("return secretEqual(t, OPERATOR_TOKEN);") && !caught("if (token === lockToken) release();"), "CONTROL: a presence, type or length check, a secretEqual call and a non-secret compare pass");
  const found = [];
  for (const f of files) for (const [n, why] of scanText(readFileSync(f, "utf8"), relative(ROOT, f))) found.push(`${relative(ROOT, f)}:${n} ${why}`);
  ok(files.length > 100 && found.length === 0, `no direct secret compare in src/ (${files.length} files; ${found.join("; ") || "none"})`);
  ok(readFileSync(join(ROOT, HELPER), "utf8").includes("timingSafeEqual(digestOf(a), digestOf(b))"), "the helper compares the two SHA-256 digests");
  for (const [file, { opens }] of PRINTED_SAMPLES) { const t = readFileSync(join(ROOT, file), "utf8"); const at = t.indexOf(opens); ok(at >= 0 && /\btimingSafeEqual\(/.test(t.slice(at, t.indexOf("`;", at))), `the printed-sample exception for ${file} names a string that still holds a timingSafeEqual sample`); }
  ok(scanText('const VERIFY = `x\n  return a.length === b.length && timingSafeEqual(a, b);\n}`;\ntimingSafeEqual(c, d);', "src/alerts-page.js").length === 2, "control: a length check in the printed sample and a compare after the string are both still flagged");
  for (const [file] of DIGEST_EXCEPTIONS) ok(/\.digest\([^)]*\)\s*[!=]==/.test(readFileSync(join(ROOT, file), "utf8")), `the digest exception for ${file} is still needed (remove it when it is not)`);
  // The services deploy on their own and cannot import src/: each compares
  // with timingSafeEqual itself, never after a length check of the raw values
  // (hash both sides first) and never with a secret-named === operand.
  const svcFiles = [];
  const walkSvc = (d) => { for (const f of readdirSync(d)) { if (f === "node_modules") continue; const p = join(d, f); if (statSync(p).isDirectory()) walkSvc(p); else if (f.endsWith(".js")) svcFiles.push(p); } };
  walkSvc(join(ROOT, "services"));
  const lengthFirst = /\.length\s*[!=]==[^;]*timingSafeEqual|timingSafeEqual\([^;]*\.length\s*[!=]==/;
  ok(lengthFirst.test("return got.length === want.length && timingSafeEqual(got, want);") && !lengthFirst.test("return timingSafeEqual(digest(a), digest(b));"), "the services scan catches a length check before timingSafeEqual (control: a digest compare passes)");
  const svcFound = [];
  for (const f of svcFiles) {
    const text = readFileSync(f, "utf8");
    text.split("\n").forEach((line, i) => { if (lengthFirst.test(line.replace(/\/\/.*$/, ""))) svcFound.push(`${relative(ROOT, f)}:${i + 1} a length check before timingSafeEqual`); });
    for (const [n, why] of scanText(text, relative(ROOT, f))) if (!/timingSafeEqual outside/.test(why)) svcFound.push(`${relative(ROOT, f)}:${n} ${why}`);
  }
  ok(svcFiles.length > 5 && svcFound.length === 0, `no length-first or direct secret compare in services/ (${svcFiles.length} files; ${svcFound.join("; ") || "none"})`);
  const server = serverSource();
  const bodyOf = (name) => (new RegExp(`const ${name} = \\(t\\) => \\{([\\s\\S]*?)\\n\\};`).exec(server) || [])[1] || "";
  ok(/secretEqual\(t, OPERATOR_TOKEN\)/.test(bodyOf("operatorTokenOk")) && !/\.length/.test(bodyOf("operatorTokenOk")), "operatorTokenOk compares through secretEqual with no length check of its own");
  ok(/secretEqual\(t, STATUS_PROBE_TOKEN\)/.test(bodyOf("statusProbeTokenOk")), "statusProbeTokenOk compares through secretEqual");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
