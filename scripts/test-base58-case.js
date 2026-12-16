#!/usr/bin/env node
// Base58 case flips in negative checks (scripts/lib/base58-case.js).
//
// Base58 has no I, O or l, so upper-casing the first lower-case letter of an
// address can leave the alphabet (an "o" or "i" becomes O or I). A check that
// means "another casing is another address" then reads a shape refusal, and
// fails or passes for the wrong reason depending on the random key. Offline:
//   - otherCaseBase58 always answers a valid, different base58 string, also
//     for an address whose first lower-case letter is o or i;
//   - otherCaseOutsideBase58 answers a string that is not base58, or null;
//   - no suite under scripts/ flips a letter with replace(/[a-z]/, toUpperCase)
//     or replace(/[A-Z]/, toLowerCase) (one letter, no g flag): it uses the helper.
//
//   node scripts/test-base58-case.js
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE58_ALPHABET, isBase58, otherCaseBase58, otherCaseOutsideBase58 } from "./lib/base58-case.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

ok(BASE58_ALPHABET.length === 58 && !/[0IOl]/.test(BASE58_ALPHABET), "the alphabet is base58: 58 characters, no 0, I, O or l");
// The address that failed CI: its first lower-case letter is an "o".
const O_FIRST = "AoVsGaj8MSJ6xwKxfFxo9iZWH3enC8RRTXKH2fx2F8os";
const I_FIRST = "2iXtA8oeZqUU5pofxK971TCEvFGfems2AcDRaZHKD2pQ";
const L_ONLY = "1111L111111111111111111111111111";
for (const a of [O_FIRST, I_FIRST, "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"]) {
  const f = otherCaseBase58(a);
  ok(isBase58(a) && isBase58(f) && f !== a && f.toLowerCase() === a.toLowerCase(), `a valid, different base58 casing of ${a.slice(0, 6)}... (${f.slice(0, 6)}...)`);
}
ok(!isBase58(O_FIRST.replace(/[a-z]/, (c) => c.toUpperCase())) && !isBase58(I_FIRST.replace(/[a-z]/, (c) => c.toUpperCase())), "CONTROL: the naive first-lower-case flip leaves the alphabet on these two");
for (const a of [O_FIRST, I_FIRST, L_ONLY]) {
  const f = otherCaseOutsideBase58(a);
  ok(typeof f === "string" && f !== a && !isBase58(f) && f.toLowerCase() === a.toLowerCase(), `a casing outside base58 of ${a.slice(0, 6)}...`);
}
ok(otherCaseOutsideBase58("ABCDEFGH123") === null, "no letter that leaves the alphabet: null");
let threw = false;
try { otherCaseBase58("1111L1111") } catch { threw = true; }
ok(threw, "no letter with a base58 other case: throws rather than answering the same string");

// No suite flips the first letter of a value by hand.
const here = dirname(fileURLToPath(import.meta.url));
const NAIVE = /\.replace\(\/\[(?:a-z|A-Z)\]\/,\s*\(?\w*\)?\s*=>\s*\w+\.to(?:Upper|Lower)Case\(\)\)/;
const hits = [];
for (const f of readdirSync(here)) {
  if (!/\.(m?js)$/.test(f) || f === "test-base58-case.js") continue;
  readFileSync(join(here, f), "utf8").split("\n").forEach((line, i) => { if (NAIVE.test(line)) hits.push(`scripts/${f}:${i + 1}`); });
}
ok(NAIVE.test('const flipped = sol.address.replace(/[a-z]/, (c) => c.toUpperCase());'), "CONTROL: the scan matches the naive flip");
ok(!NAIVE.test("t.replace(/[a-z]/g, (c) => c.toUpperCase())"), "CONTROL: a global case change is not this pattern");
ok(hits.length === 0, `no suite flips one letter by hand; use scripts/lib/base58-case.js (${hits.join(", ") || "none"})`);

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
