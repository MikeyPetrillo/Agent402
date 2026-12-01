// The server builds and verifies Tempo transactions with `ox` (src/mpp-tempo.js,
// src/mppx-store.js) while mppx signs and parses them with its own `ox`, and
// viem declares an exact ox too. One copy is installed and every side shares
// its encoders and parsers: the direct dependency and the root `overrides`
// entry pin the same exact version, which every installed copy resolves to.
// The override may lift mppx's or viem's declared ox by a patch release within
// the same minor (a parser hardening that reaches the buyer-supplied Tempo
// credentials we parse), never by a minor or major, and never lower it. A
// drift reinstalls a second copy under mppx or viem and fails here.
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const EXACT = /^(\d+)\.(\d+)\.(\d+)$/;
const pin = pkg.dependencies?.ox;
ok(typeof pin === "string" && EXACT.test(pin), `the direct ox dependency is an exact version (${pin})`);
ok(pkg.overrides?.ox === pin, `the root override pins the same ox (${pkg.overrides?.ox})`);
ok(lock.packages["node_modules/ox"]?.version === pin, "the hoisted ox is that version");
// A declared version the pin may stand in for: the same major and minor, no newer.
const liftable = (declared) => {
  const d = EXACT.exec(String(declared || "")), p = EXACT.exec(pin || "");
  return Boolean(d && p && d[1] === p[1] && d[2] === p[2] && Number(d[3]) <= Number(p[3]));
};
for (const dep of ["mppx", "viem"]) {
  const declared = lock.packages[`node_modules/${dep}`]?.dependencies?.ox;
  ok(EXACT.test(String(declared || "")) && liftable(declared), `${dep} declares an exact ox the pin lifts by a patch at most (${dep} ${declared}, pin ${pin})`);
  ok(!lock.packages[`node_modules/${dep}/node_modules/ox`], `${dep} installs no second ox of its own`);
}
const nested = Object.keys(lock.packages).filter((k) => k !== "node_modules/ox" && /(^|\/)node_modules\/ox$/.test(k));
ok(nested.length === 0, `no package installs a nested ox (${nested.join(", ") || "none"})`);

console.log(`test-ox-single-copy: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
