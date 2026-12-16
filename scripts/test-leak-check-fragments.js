// A leak check looks for something only the secret produces. A check that a
// text does NOT include a short fragment of a random value (one byte and a
// comma, the first four characters of a key) fails whenever innocent text
// holds the fragment: test-load-run's "!out.includes(String(seed[0]) + ',')"
// failed every run whose random key began with 4, against "count 4,".
// This guard scans the test trees for a negated includes() of an indexed
// element or of a slice shorter than MIN_RUN, and proves scripts/lib/secret-leak.js
// reads a printed key in each form while passing text that only shares a fragment.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { MIN_RUN, base58, leakedForms, leaksSecret, secretForms } from "./lib/secret-leak.js";

let failed = 0, passed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const TREES = ["scripts", "mcp", "client", "tollbooth", "adapters", "openclaw", "workers", "services", "facilitator"];

// --- the scanner ---
const SLICE = /!\s*[\w$.()[\]"'`]*?\.includes\(\s*(?:String\()?\s*[\w$.]+(?:\([^()]*\))?\.(slice|substring|substr)\(\s*(-?\d+)\s*(?:,\s*(-?\d+)\s*)?\)/g;
// One element of a value: any String(x[n]), or x[n] of a value named as a secret.
const INDEXED = /!\s*[\w$.()[\]"'`]*?\.includes\(\s*(?:String\(\s*[\w$.]+\[\d+\]|[\w$.]*(?:seed|key|secret|priv|mnemonic|token|bytes)[\w$]*\[\d+\])/gi;
function fragmentFindings(text) {
  const out = [];
  for (const m of text.matchAll(SLICE)) {
    const [, fn, aRaw, bRaw] = m;
    const a = Number(aRaw), b = bRaw === undefined ? undefined : Number(bRaw);
    let len;
    if (fn === "substr") len = b;
    else if (b === undefined) len = a < 0 ? -a : undefined;
    else if (a >= 0 && b >= 0) len = b - a;
    else if (a < 0 && b < 0) len = b - a;
    if (len !== undefined && len < MIN_RUN) out.push(`${m[0].trim()} (a ${len}-character fragment)`);
  }
  for (const m of text.matchAll(INDEXED)) out.push(`${m[0].trim()} (one element)`);
  return out;
}

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* files(p);
    else if (/\.(c|m)?js$/.test(name)) yield p;
  }
}

ok(fragmentFindings(`ok(!wrong.out.includes(String(seed[0]) + ","), "x")`).length === 1 && fragmentFindings(`!o.includes(secretBytes[3])`).length === 1, "control: the scanner flags one byte of a key, with or without a comma");
ok(fragmentFindings(`!files.includes(m[1]) && !list.includes(chain[1])`).length === 0, "control: an element of a match or a list is not a secret fragment");
ok(fragmentFindings(`ok(!JSON.stringify(p).includes(TOP.slice(0, 4)))`).length === 1 && fragmentFindings(`!id.includes(W.slice(2, 8))`).length === 1 && fragmentFindings(`!o.includes(k.slice(-6))`).length === 1, "control: the scanner flags a slice of 4, a slice of 6 and a tail of 6");
ok(fragmentFindings(`!o.includes(k.slice(2)) && !o.includes(k.slice(0, 8)) && !o.includes(k.slice(2, 30)) && !o.includes(k.slice(-8)) && o.includes(k.slice(0, 4))`).length === 0, "control: the rest of a key, a run of 8 or more and a positive includes are not flagged");

const found = [];
for (const tree of TREES) {
  let st; try { st = statSync(join(ROOT, tree)); } catch { continue; }
  if (!st.isDirectory()) continue;
  for (const f of files(join(ROOT, tree))) {
    if (f === SELF) continue; // its controls hold the flagged forms on purpose
    const lines = readFileSync(f, "utf8").split("\n");
    lines.forEach((line, i) => { for (const hit of fragmentFindings(line)) found.push(`${relative(ROOT, f)}:${i + 1}: ${hit}`); });
  }
}
ok(found.length === 0, `no leak check looks for a fragment shorter than ${MIN_RUN} (${found.length})${found.length ? "\n  " + found.join("\n  ") : ""}`);

// --- the helper ---
const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => (4 + i * 37) & 255));
const pub = Buffer.from(Array.from({ length: 32 }, (_, i) => (200 + i * 11) & 255));
const key = [...seed, ...pub];
const innocent = "load-run: 2 tools in the load set; network solana, count 4, 2/s (ramp 60 s), cap $1\nexit 41, 78, 115";
ok(innocent.includes(`${seed[0]},`) && leakedForms(innocent, key).length === 0, "control: text holding the key's first byte and a comma is not a leak");
ok(leaksSecret(`key ${JSON.stringify(key)}`, key), "the whole key as a JSON byte list is read");
ok(leaksSecret(`bytes ${seed.subarray(5, 5 + MIN_RUN).join(",")} then`, key) && leaksSecret(`bytes [${[...seed.subarray(9, 9 + MIN_RUN)].join(", ")}]`, key), `any run of ${MIN_RUN} bytes, with or without spaces, is read`);
ok(!leaksSecret(seed.subarray(5, 5 + MIN_RUN - 1).join(","), key), `control: a run of ${MIN_RUN - 1} bytes is not a leak by itself`);
ok(leaksSecret(`k=${Buffer.from(key).toString("hex").toUpperCase()}`, key) && leaksSecret(`k=${seed.subarray(3, 3 + MIN_RUN).toString("hex")}`, key), "hex, in either case and as an 8-byte run, is read");
ok(leaksSecret(`k=${Buffer.from(key).toString("base64")}`, key) && leaksSecret(`k=${base58(key)}`, key), "base64 and base58 are read");
ok(base58([0, 0, 1]) === "112" && base58(Buffer.from("hello world")) === "StV1DL6CwTryKyV", "control: base58 encodes with the usual alphabet");
let threw = false; try { secretForms([1, 2, 3]); } catch { threw = true; }
ok(threw, `a secret of fewer than ${MIN_RUN} bytes is refused, never checked by fragment`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
