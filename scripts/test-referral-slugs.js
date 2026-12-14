#!/usr/bin/env node
// REFERRAL_SLUGS is read in one place (src/referral-slugs.js), the way the
// /ref gate serves it: trimmed, lower-cased, unique. The settlement-accounting
// review's F4: three readers kept the case as written, so a slug listed as
// "FX-Rate" was served at /ref/fx-rate while the public route still gave the
// batch discount and the returning-wallet price beside it.
//
//   1. The reader: case, spaces, empties and repeats.
//   2. Every reader that must not undercut a referral copy refuses a slug
//      listed in another case (control: a slug not listed is unaffected).
//   3. The guard: no file under src/ or scripts/ reads the variable directly
//      but the reader itself (writes, such as a test's env object, are not reads).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { referralSlugsOf, referralSlugSet } from "../src/referral-slugs.js";
import { returningWalletRouteRefusal } from "../src/returning-wallet.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

ok(referralSlugsOf({ REFERRAL_SLUGS: " FX-Rate ,whois,,fx-rate, Whois" }).join() === "fx-rate,whois", "trimmed, lower-cased, empties and repeats dropped, list order kept");
ok(referralSlugsOf({}).length === 0 && referralSlugsOf(null).length === 0 && referralSlugSet({ REFERRAL_SLUGS: "a" }).has("a"), "unset reads empty; the Set form holds the same slugs");

const def = { slug: "fx-rate", price: "$0.010" };
ok(returningWalletRouteRefusal(def, { REFERRAL_SLUGS: "other, FX-Rate" }) === "sold on the referral routes", "the returning-wallet price is not offered on a slug listed in another case");
ok(returningWalletRouteRefusal(def, { REFERRAL_SLUGS: "other" }) === null, "control: a slug not listed keeps the returning-wallet price");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const files = [];
const walk = (d) => { for (const n of readdirSync(d)) { if (n === "node_modules" || n.startsWith(".")) continue; const p = join(d, n); const st = statSync(p); if (st.isDirectory()) walk(p); else if (/\.(m?js)$/.test(n)) files.push(p); } };
walk(join(ROOT, "src")); walk(join(ROOT, "scripts"));
// A read: a member access (env.REFERRAL_SLUGS, env?.REFERRAL_SLUGS,
// env["REFERRAL_SLUGS"]) that is not the left side of an assignment.
const READ = /(?:\??\.REFERRAL_SLUGS|\[\s*["'`]REFERRAL_SLUGS["'`]\s*\])(?!\s*=[^=])/;
const offenders = [];
for (const f of files) {
  const rel = relative(ROOT, f);
  if (rel === "src/referral-slugs.js" || rel === "scripts/test-referral-slugs.js") continue;
  const lines = readFileSync(f, "utf8").split("\n");
  lines.forEach((line, i) => { const code = line.replace(/\/\/.*$/, ""); if (READ.test(code) && !/delete\s+[\w.]*REFERRAL_SLUGS/.test(code)) offenders.push(`${rel}:${i + 1}`); });
}
ok(offenders.length === 0, `no file reads REFERRAL_SLUGS but src/referral-slugs.js (${offenders.slice(0, 8).join(", ") || "none"})`);
ok(READ.test("x = env.REFERRAL_SLUGS;") && READ.test('String(env?.["REFERRAL_SLUGS"])') && !READ.test("process.env.REFERRAL_SLUGS = 'a';"), "control: the guard sees a read and leaves a write alone");
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
