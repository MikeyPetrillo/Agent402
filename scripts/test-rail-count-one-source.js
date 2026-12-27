#!/usr/bin/env node
// One chain count and one chain list, on every surface.
//
// Until 2.29.15 a page read its count from one of two places: the static list
// (src/rails.js RAILS) or the live offer (liveRails(): RAILS plus each gated
// rail the 402 offers). With a gated rail on, the home page said "12 chains",
// /why said 11, /pricing "eleven" and /how-to-pay "twelve". Now every served
// count and list is derived from the live offer, the list /api/rails and the
// 402 are built from, so it is the same number before a gated rail is
// offered, while it is, and after it graduates into RAILS.
//
// This file:
//   - derives the copy for the static list and for the live offer with a gated
//     rail on, and checks the exported strings and tokens follow the offer;
//   - renders the pages that state a count, before and after a gated rail
//     joins the offer, and fails any that still states the other count;
//   - sweeps src/ for a chain count that is typed, or read from RAILS.length,
//     instead of derived; and README, wiki/, docs/ and the package READMEs
//     (files a request cannot rewrite) for a count that is not the hosted
//     service's own (hostedRails(): RAILS plus each counted gated rail).
//   node scripts/test-rail-count-one-source.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

process.env.NODE_ENV = "test";
const rails = await import("../src/rails.js");
const { markGatedRailOffered } = await import("../src/gated-rails.js");
const logos = await import("../src/chain-logos.js");
const { RAILS, GATED_RAILS, countWord, railCopyFor, liveRails, resolveRailCountTokens, hostedRails } = rails;
const HOSTED = hostedRails();

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const root = fileURLToPath(new URL("..", import.meta.url));
const text = (html) => String(html).replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ");

// A count of chains in prose: "12 chains", "eleven x402 networks", "9 more
// chains". "up to 5 chains" is a tool's own bound, not the rail count.
const COUNT = /(?<![-\w])(?<up>up to\s+)?(?<n>\d{1,2}|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen)(?<mid>(?:\s+(?:more|other|x402|EVM|USDC|payment|settlement|mainnet))*)\s+(?:chains|rails|networks)\b/gi;
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen"];
const num = (s) => (/^\d+$/.test(s) ? Number(s) : WORDS.indexOf(s.toLowerCase()));
/** The counts a text states, each with the numbers it may be for `list`. */
function countsIn(str, list) {
  const usdc = list.filter((r) => r.asset === "USDC").length;
  const evm = list.filter((r) => r.chainId).length;
  const out = [];
  for (const m of String(str).matchAll(COUNT)) {
    if (m.groups.up) continue;
    const mid = m.groups.mid.toLowerCase(), before = String(str).slice(Math.max(0, m.index - 24), m.index);
    // "Base + 9 more chains" and "Base and ten other chains" count the rest
    // of the USDC chains or of all of them; "USDC on 10 chains" the USDC ones.
    const allowed = /more|other/.test(mid) ? [usdc - 1, list.length - 1] : /evm/.test(mid) ? [evm] : /usdc/.test(mid) || /USDC on\s*$/.test(before) ? [usdc] : [list.length];
    out.push({ said: m[0], n: num(m.groups.n), allowed });
  }
  return out;
}
const wrongIn = (str, list) => countsIn(str, list).filter((c) => !c.allowed.includes(c.n)).map((c) => c.said);
ok(wrongIn("Pay on 11 chains. USDC on Base + 9 more chains. Up to 5 chains.", RAILS.concat([{ name: "X", asset: "Y", chainId: 1 }])).join() === "11 chains"
  && wrongIn("eleven x402 networks; USDC on 10 chains", RAILS).length === (RAILS.length === 11 ? 0 : 2), "control: the reader finds a stated count and fails the one that is not the list's");

// --- the derived copy follows the offer ---------------------------------------
const before = railCopyFor(RAILS);
ok(rails.RAILS_SHORT === before.short && rails.RAILS_COUNT === before.count && rails.RAILS_OR === before.or && rails.RAILS_AMP === before.amp && rails.RAILS_PAREN === before.paren && rails.RAILS_COUNT_MD === before.countMd,
  `with no gated rail offered the exported copy is the static list's (${rails.RAILS_COUNT})`);
ok(before.count.includes(`${countWord(RAILS.length)} chains`) && logos.CHAIN_ORDER.length === RAILS.length && resolveRailCountTokens("{{railCountNum}}|{{railsCountPhrase}}|{{railsShort}}|{{railsAmp}}") === `${RAILS.length}|${before.count}|${before.short}|${before.amp}`,
  "the count, the chip row and the tokens agree with it");

const pages = {
  "/why claims": async () => (await import("../src/why.js")).whyHomeClaims().map((c) => `${c.t} ${c.s}`).join(" "),
  "/why points": async () => (await import("../src/why.js")).whyPointsPlain().join(" "),
  "/faq": async () => (await import("../src/pages.js")).faqItems().map((f) => `${f.q} ${f.a}`).join(" "),
  "/what-is-x402": async () => (await import("../src/what-is-x402.js")).whatIsX402Page("https://h.test", {}),
  "/sell": async () => (await import("../src/sell.js")).sellPage("https://h.test"),
  "/skills": async () => (await import("../src/skills.js")).skillsIndex("https://h.test"),
  "/guides": async () => (await import("../src/guides.js")).guidesIndex("https://h.test"),
  "/guides/x402-quickstart": async () => { const g = await import("../src/guides.js"); return g.guideSlugs().filter((s) => /quickstart|sell|x402/.test(s)).slice(0, 6).map((s) => g.guidePage("https://h.test", s)).join(" "); },
  "/pricing": async () => (await import("../src/ledger-pricing.js")).ledgerPricingPage("https://h.test", {}),
  "/.well-known/agent.json": async () => JSON.stringify((await import("../src/tools/a2a-card.js")).buildOurAgentCard({ baseUrl: "https://h.test", version: "0.0.0", toolCount: 1 })),
};
const render = async () => {
  const out = {};
  for (const [name, fn] of Object.entries(pages)) {
    try { out[name] = text(await fn()); } catch (e) { out[name] = null; console.error(`  (${name} did not render: ${e?.message})`); }
  }
  return out;
};
const stale = (rendered, list) => Object.entries(rendered).flatMap(([name, t]) => (t === null ? [`${name}: did not render`] : wrongIn(t, list).map((s) => `${name}: "${s}"`)));
const counted = (rendered) => Object.values(rendered).reduce((n, t) => n + (t ? countsIn(t, RAILS).length : 0), 0);

{
  const r = await render();
  const bad = stale(r, RAILS);
  ok(counted(r) >= 6, `the rendered pages state a chain count ${counted(r)} times (a collapsed render must fail)`);
  ok(bad.length === 0, `no gated rail offered: every page states the static list's count (${RAILS.length})${bad.length ? ` - ${bad.join("; ")}` : ""}`);
}
if (GATED_RAILS.length) {
  const gated = GATED_RAILS[0];
  markGatedRailOffered(gated.caip2);
  const live = liveRails(), after = railCopyFor(live);
  ok(live.length === RAILS.length + 1 && rails.RAILS_SHORT === after.short && rails.RAILS_COUNT === after.count && rails.RAILS_OR === after.or && rails.RAILS_OR.includes(gated.name) && rails.RAILS_COUNT.includes(`${countWord(live.length)} chains`),
    `${gated.name} joins the offer: the exported copy is the live offer's (${rails.RAILS_COUNT})`);
  ok(logos.CHAIN_ORDER.length === live.length && logos.CHAIN_ORDER.some(([, name]) => name === gated.name) && resolveRailCountTokens("{{railCountNum}} {{railCount}} {{railsCountPhrase}}") === `${live.length} ${countWord(live.length)} ${after.count}`,
    "the chip row and the tokens follow it");
  const r = await render();
  const bad = stale(r, live);
  ok(bad.length === 0, `${gated.name} offered: every page states the live count (${live.length}), none the static one${bad.length ? ` - ${bad.join("; ")}` : ""}`);
  ok((r["/faq"] || "").includes(`${gated.asset} on ${gated.name}`) && (r["/.well-known/agent.json"] || "").includes(`${gated.asset} on ${gated.name}`), `the FAQ and the agent card name ${gated.asset} on ${gated.name} while it is offered`);
} else {
  ok(true, "no gated rail today: the live offer is the static list");
}

// --- no count is typed, or read from the static list ----------------------------
const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) { if (!/node_modules|\.git$/.test(f)) walk(p); } else if (/\.(js|md)$/.test(f)) files.push(p); } };
for (const d of ["src", "wiki", "docs"]) walk(join(root, d));
for (const f of ["README.md", "mcp/README.md", "client/README.md", "llms-install.md"]) if (existsSync(join(root, f))) files.push(join(root, f));
const rel = (f) => f.slice(root.length);
const codeLines = (src) => src.split("\n").map((l, i) => [l, i + 1]).filter(([l]) => !/^\s*(?:\/\/|\*|\/\*)/.test(l));
// A served module derives its count: none is typed. The changelog narrates
// past releases, and a tool's own "up to N chains" bound is skipped by the reader.
const typed = [], fromStatic = [], staticDocs = [];
// RAILS.length where it is an index or a bound, not a count a reader is told.
const LENGTH_KEPT = new Map([["src/market-page.js", 1], ["src/rails.js", Infinity]]);
for (const f of files) {
  const src = readFileSync(f, "utf8"), name = rel(f);
  if (/\.md$/.test(f)) { for (const s of wrongIn(src, HOSTED)) staticDocs.push(`${name}: "${s}"`); continue; }
  if (name === "src/changelog.js") continue;
  for (const [line, n] of codeLines(src)) for (const c of countsIn(line, RAILS)) typed.push(`${name}:${n}: "${c.said}"`);
  const uses = codeLines(src).filter(([l]) => /(?<![A-Z_])RAILS\.length\b/.test(l));
  if (uses.length > (LENGTH_KEPT.get(name) ?? 0)) fromStatic.push(`${name}:${uses.map(([, n]) => n).join(",")}`);
}
ok(files.length > 300, `swept ${files.length} files`);
ok(countsIn('t: "Pay on 11 chains or over MPP."', RAILS).length === 1 && /(?<![A-Z_])RAILS\.length\b/.test("`on ${RAILS.length} chains`") && !/(?<![A-Z_])RAILS\.length\b/.test("GATED_RAILS.length"), "control: a typed count and a count read from RAILS.length are both found");
ok(typed.length === 0, `no served module types a chain count${typed.length ? ` - ${typed.join("; ")}` : ""}`);
ok(fromStatic.length === 0, `no served module counts RAILS.length for a reader (the live offer is counted: liveRails(), liveRailCount(), the RAILS_* copy)${fromStatic.length ? ` - ${fromStatic.join("; ")}` : ""}`);
ok(HOSTED.length === 12 && HOSTED.length === RAILS.length + GATED_RAILS.filter((r) => r.counted).length && HOSTED.at(-1).name === "BNB Chain", `the hosted service counts ${HOSTED.length} chains: RAILS plus each counted gated rail (pinned: 12, BNB Chain counted)`);
ok(staticDocs.length === 0, `every count in README, wiki/ and docs/ is the hosted service's own (${HOSTED.length} chains, ${HOSTED.filter((r) => r.asset === "USDC").length} on USDC)${staticDocs.length ? ` - ${staticDocs.join("; ")}` : ""}`);

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
