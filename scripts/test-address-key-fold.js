#!/usr/bin/env node
// CLASS GUARD: a per-address key built from the raw client address. A host is
// routinely given a whole IPv6 /64, so a count keyed on the raw address hands
// it a fresh count per address: the first-call allowance's per-address cap,
// the hang-up forgiveness budget's address key, the sponsored first call (no
// address count at all) and nine other per-address keys were found that way.
// Every limiter reads an address through limiterKey (src/rate-limit.js: an
// IPv6 address by its /64, an IPv4 address as given); this suite holds every
// other per-address key to the same rule. scripts/test-limiter-identity.js is
// the sibling for the registered limiters.
//
//   node scripts/test-address-key-fold.js
//
//   A. The scan. Every file in src/ is read for a key built from a raw client
//      address (req.ip, the socket address, clientIp(req), clientIpOf(req)):
//      a template that interpolates one, a Map read or written with one, and
//      a variable assigned one and then used as a key (a template, a Map, a
//      shared counter or window, a key digest) within the lines that follow.
//      One folded through limiterKey (or a reader that folds: wideNetworkKey,
//      hangupAddressKey, sponsoredAddressKey, ...) passes. The exceptions are
//      named below with the reason each bounds nothing; a stale one fails.
//   B. The handoffs. A function handed the raw address that keys on it inside
//      (the allowance's keysFor, the Lightning mint budget, the discovery CPU
//      budget, the wish intake, ...) is named with the text that folds it, so
//      a revert fails here; the cheap ones are driven: addresses rotated in one
//      /64 share one count, another /64 has its own, IPv4 is keyed as before.
import "./lib/offline-stores.js";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLASS = "[per-address key built from the raw client address]";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${CLASS} ${m}`); } };
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

// ---- A. the scan ----------------------------------------------------------------
const RAW = /(req\??\.ip\b|req\??\.socket\??\.remoteAddress|\bclientIp\(\s*\w*\s*\)|\bclientIpOf\(\s*\w*\s*\))/;
// A raw address at the start of an assignment's value (a plain read of it,
// through String(), a typeof guard or a fallback chain), not one passed along.
const RAW_VALUE = /^\(?\s*(?:String\(\s*)?\(?\s*(?:typeof\s+req\??\.ip\s*===\s*["']string["'][^?]*\?\s*)?(?:req\??\.ip\b|req\??\.socket\??\.remoteAddress|clientIp\(|clientIpOf\()/;
const FOLD = /\b(limiterKey|wideNetworkKey|providerBlockKey|netKey|wideNetKey|connectorLimitKey|clientKeyOf|hangupAddressKey|sponsoredAddressKey)\(/;
// file -> [{ match, why }]: each a key that bounds nothing a caller gains by
// rotating addresses. Matched against the reported line's text.
const EXEMPT = {
  "src/mpp-fallback.js": [{ match: /`\$\{ip\}\|\$\{ua\}`/, why: "a steering fingerprint (address and User-Agent) that only chooses which payment offers a 402 shows; it bounds nothing" }],
  "src/request-timing.js": [{ match: /caller-key\|\$\{ip\}/, why: "a telemetry caller key for per-caller timing figures; it bounds nothing" }],
  "src/svm-facilitator-split.js": [{ match: /\$\{ip\}\|\$\{String\(req\?\.method/, why: "the quote identity that picks a facilitator for a Solana quote, so a re-read is the same quote; it bounds nothing" }],
  "src/tools/browser-session-kit.js": [{ match: /free-mode:\$\{String\(req\?\.ip/, why: "the session owner in FREE_MODE, a local build with nothing to bound" }],
};
function scan(root) {
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith(".js")) files.push(p); } };
  walk(join(root, "src"));
  const found = [];
  for (const f of files) {
    const rel = relative(root, f);
    const lines = readFileSync(f, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const m of line.matchAll(/\$\{([^}]*)\}/g)) if (RAW.test(m[1]) && !FOLD.test(m[1])) found.push({ rel, line: i + 1, text: line.trim(), kind: "template" });
      for (const m of line.matchAll(/\.(?:get|set|has|delete)\(\s*(?:req\??\.ip\b|clientIp\(\s*\w*\s*\))/g)) found.push({ rel, line: i + 1, text: line.trim(), kind: `map ${m[0]}` });
      const a = /(?:const|let)\s+(\w+)\s*=\s*(.*)$/.exec(line);
      if (!a || !RAW_VALUE.test(a[2]) || FOLD.test(a[2])) return;
      const v = a[1];
      const use = new RegExp(`(\\$\\{[^}]*\\b${v}\\b|\\.(?:get|set|has)\\(\\s*${v}\\b|counterAdd\\([^)]*\\b${v}\\b|windowAdd\\([^)]*\\b${v}\\b|keyOf\\([^)]*\\b${v}\\b|KeyDigest\\([^)]*\\b${v}\\b)`);
      for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
        if (new RegExp(`(?:const|let)\\s+${v}\\b`).test(lines[j]) || /^\s*(?:export\s+)?(?:async\s+)?function\b/.test(lines[j])) break;
        if (use.test(lines[j]) && !FOLD.test(lines[j])) { found.push({ rel, line: j + 1, text: lines[j].trim(), kind: `variable ${v} (assigned the raw address at line ${i + 1})` }); break; }
      }
    });
  }
  return found;
}
{
  const found = scan(ROOT);
  const exempted = new Set();
  const offenders = found.filter((o) => {
    const e = (EXEMPT[o.rel] || []).find((x) => x.match.test(o.text));
    if (e) { exempted.add(`${o.rel}|${e.match}`); return false; }
    return true;
  });
  ok(offenders.length === 0, `no per-address key in src/ is built from the raw client address (${offenders.map((o) => `${o.rel}:${o.line} ${o.kind}: ${o.text.slice(0, 90)}`).join("; ") || "none"}${offenders.length ? "; key it on limiterKey(ip) from src/rate-limit.js (an IPv6 /64 is one client), or name it in EXEMPT with why it bounds nothing" : ""})`);
  const stale = Object.entries(EXEMPT).flatMap(([rel, list]) => list.filter((x) => !exempted.has(`${rel}|${x.match}`)).map((x) => `${rel} ${x.match}`));
  ok(stale.length === 0, `every exception still names a key the scan finds (${stale.join(", ") || "all"})`);
  // The scan reads the shapes it is meant to: a probe tree of each.
  const probe = [
    "const k = `ip:${req.ip}`;",
    "const n = perIp.get(req.ip);",
    "const ip = String(req.ip || \"\");\nif ((perIp.get(ip) || 0) > 1) {}",
    "const ip = req.ip;\nawait counter.counterAdd(\"x\", `${ip}:${minute}`, 1);",
    "const ip = typeof req.ip === \"string\" ? req.ip : null;\nconst b = `trial:${String(ip).trim()}`;",
  ];
  const caught = probe.filter((src) => {
    const lines = src.split("\n");
    return lines.some((line, i) => {
      if ([...line.matchAll(/\$\{([^}]*)\}/g)].some((m) => RAW.test(m[1]) && !FOLD.test(m[1]))) return true;
      if (/\.(?:get|set|has|delete)\(\s*(?:req\??\.ip\b)/.test(line)) return true;
      const a = /(?:const|let)\s+(\w+)\s*=\s*(.*)$/.exec(line);
      if (!a || !RAW_VALUE.test(a[2])) return false;
      const use = new RegExp(`(\\$\\{[^}]*\\b${a[1]}\\b|\\.(?:get|set|has)\\(\\s*${a[1]}\\b)`);
      return lines.slice(i + 1).some((l) => use.test(l));
    });
  });
  ok(caught.length === probe.length, `the scan catches every shape of a raw address key in its probes (${caught.length} of ${probe.length})`);
  const folded = ["const k = `ip:${limiterKey(String(req.ip))}`;", "const ip = limiterKey(String(req.ip || \"\"));"];
  ok(folded.every((src) => !RAW_VALUE.test((/=\s*(.*)$/.exec(src) || [])[1] || "") || FOLD.test(src)) && folded.every((src) => ![...src.matchAll(/\$\{([^}]*)\}/g)].some((m) => RAW.test(m[1]) && !FOLD.test(m[1]))), "CONTROL: a key folded through limiterKey passes the scan");
}

// ---- B. the handoffs ------------------------------------------------------------
// Each is a function handed the raw address that keys on it inside: named with
// the text that folds it, so a revert of the fold fails here.
const HANDOFFS = [
  ["src/first-call-allowance.js", /const keysFor = \(payer, rawIp, now\) => \{\s*const day = dayOf\(now\);\s*const ip = limiterKey\(rawIp\);/, "the first-call allowance's per-address counts (fca-ip, fca-ipa)"],
  ["src/server.js", /function hangupForgivenessKeys\(req\) \{[^]{0,400}?return \[who, hangupAddressKey\(clientIp\(req\)\)\];/, "the hang-up forgiveness ticket's address key"],
  ["src/hangup-forgiveness.js", /export function hangupAddressKey\(ip\) \{\s*return `ip:\$\{limiterKey\(String\(ip \?\? "\?"\)\)\}`;/, "the hang-up address key"],
  ["src/server.js", /function discoveryClientBudget\(rawIp\) \{[^]*?const ip = limiterKey\(String\(rawIp \?\? "\?"\)\);\s*let b = discoveryClientCpu\.get\(ip\);/, "the discovery routes' per-client CPU budget"],
  ["src/server.js", /claimFirstCallAllowance\(req, res, def, \{ ip: req\.ip,/, "the allowance is handed req.ip (folded in keysFor)"],
  ["src/sponsored-listing.js", /export function sponsoredAddressKey\(ip\) \{[^}]*return hangupKeyDigest\(`ip:\$\{limiterKey\(ip\.trim\(\)\)\}`\);/, "the sponsored first call's per-address count"],
  ["src/sponsored-listing.js", /const a = sponsoredAddressKey\(address\);\s*if \(!a\) return \{ reason: "no client address" \};/, "the sponsored claim counts the address in its one update"],
  ["src/lightning-rail.js", /async take\(rawIp\) \{[^}]*const ip = limiterKey\(String\(rawIp \|\| "-"\)\);/, "the Lightning invoice mint budget per address"],
  ["src/async-jobs.js", /const ip = limiterKey\(String\(req\.ip \|\| ""\)\);\s*if \(\(perIp\.get\(ip\)/, "the async jobs per client"],
  ["src/payments.js", /const ip = limiterKey\(String\(req\?\.ip \|\| req\?\.socket\?\.remoteAddress \|\| "unknown"\)\.slice\(0, 64\)\);[^]{0,120}counterAdd\("arc-cw-ip"/, "the Arc contract-wallet verify count per address"],
  ["src/wish.js", /export function recordWish\(\{ need, context, source, ip: rawIp \} = \{\}\) \{[^]{0,240}const ip = typeof rawIp === "string" \? limiterKey\(rawIp\) : rawIp;/, "the wish intake's per-address bounds and caller credit"],
  ["src/answer-share.js", /\|\| `ip:\$\{limiterKey\(String\(req\?\.ip \|\| "\?"\)\)\}`;/, "the share-link creation limit's address fallback"],
  ["src/tools/kit.js", /runMarkdown\(text, \{ caller: typeof req\?\.ip === "string" \? limiterKey\(req\.ip\) : "" \}\)/, "the markdown pool's per-caller places"],
  ["src/tools/llm-gateway-kit.js", /basis = `trial:\$\{limiterKey\(String\(ip\)\.split\(","\)\[0\]\.trim\(\)\)\}`/, "the trial caller's upstream user id"],
  ["src/tools/route-execute.js", /\(req\?\.ip \? `ip:\$\{limiterKey\(String\(req\.ip\)\)\}` : null\)/, "route-execute's spend key fallback"],
  ["src/tools/seller-payability-kit.js", /\(req\?\.ip \? `ip:\$\{limiterKey\(String\(req\.ip\)\)\}` : null\)/, "seller-payability's spend key fallback"],
  ["src/tools/flights-kit.js", /\(req\?\.ip \? `ip:\$\{limiterKey\(String\(req\.ip\)\)\}` : null\)/, "the flights tools' spend key fallback"],
  ["src/tools/decide-kit.js", /\(req\.ip \? `ip:\$\{limiterKey\(String\(req\.ip\)\)\}` : null\)/, "decide's payer key fallback"],
  ["src/tools/decide-kit.js", /const replanKey = \(req\) => payerOf\(req\) \|\| \(req\?\.ip \? limiterKey\(String\(req\.ip\)\) : "anonymous"\);/, "decide's replan key"],
];
for (const [rel, re, what] of HANDOFFS) ok(re.test(read(rel)), `${what} folds the address (${rel})`);

// Driven: one /64 is one count, another /64 its own, IPv4 as before.
{
  const { hangupAddressKey } = await import("../src/hangup-forgiveness.js");
  const in64 = Array.from({ length: 12 }, (_, i) => `2001:db8:a:b:${(i * 4099).toString(16)}:${(i * 7).toString(16)}::${(i + 1).toString(16)}`);
  ok(new Set(in64.map(hangupAddressKey)).size === 1 && hangupAddressKey("2001:db8:a:c::1") !== hangupAddressKey(in64[0]), "hang-up address key: one per /64, another /64 another");
  ok(hangupAddressKey("198.51.100.7") === "ip:198.51.100.7" && hangupAddressKey("::ffff:198.51.100.7") === "ip:198.51.100.7", "CONTROL: an IPv4 address keys exactly as before (mapped spellings fold to it)");
  const { sponsoredAddressKey } = await import("../src/sponsored-listing.js");
  ok(new Set(in64.map(sponsoredAddressKey)).size === 1 && sponsoredAddressKey("2001:db8:a:c::1") !== sponsoredAddressKey(in64[0]) && sponsoredAddressKey("198.51.100.7") !== sponsoredAddressKey("198.51.100.8"), "sponsored address key: one per /64; two IPv4 hosts stay two");
  ok(sponsoredAddressKey("") === null && sponsoredAddressKey(undefined) === null && !String(sponsoredAddressKey("198.51.100.7")).includes("198.51"), "sponsored address key: none without an address, and a digest, never the address");

  const { createMintBudget } = await import("../src/lightning-rail.js");
  const mint = createMintBudget({ perIpPerMin: 2, perMin: 1000 });
  let minted = 0;
  for (const ip of in64) if (await mint.take(ip)) minted++;
  ok(minted === 2 && await mint.take("2001:db8:a:c::1") && await mint.take("203.0.113.9"), `Lightning mint budget: 12 addresses in one /64 mint ${minted} (the per-address 2); CONTROL another /64 and an IPv4 address still mint`);

  const { contractVerifyAllowed, CONTRACT_VERIFY_PER_IP_PER_MIN } = await import("../src/payments.js");
  const counts = new Map();
  const counter = { async counterAdd(name, key, d) { const k = `${name}|${key}`; counts.set(k, (counts.get(k) || 0) + d); return { ok: true, value: counts.get(k) }; } };
  const max = CONTRACT_VERIFY_PER_IP_PER_MIN();
  let allowed = 0;
  for (let i = 0; i < max + 10; i++) if (await contractVerifyAllowed({ ip: `2001:db8:a:b::${(i + 1).toString(16)}` }, `0x${String(i).padStart(40, "0")}`, { now: 0, counter })) allowed++;
  ok(allowed === max, `Arc contract-wallet verify: ${max + 10} addresses in one /64 are allowed ${allowed} (the per-address ${max})`);
  ok(await contractVerifyAllowed({ ip: "2001:db8:a:c::1" }, `0x${"e".repeat(40)}`, { now: 0, counter }) && [...counts.keys()].some((k) => k === "arc-cw-ip|203.0.113.9:0") === false, "CONTROL: another /64 is allowed");
  await contractVerifyAllowed({ ip: "203.0.113.9" }, `0x${"f".repeat(40)}`, { now: 0, counter });
  ok(counts.has("arc-cw-ip|203.0.113.9:0"), "CONTROL: an IPv4 address keys exactly as before");
}

console.log(`\ntest-address-key-fold: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
