#!/usr/bin/env node
// The front door leads every machine surface in three lines, says the same
// thing on each, quotes the catalog's own price and free-tier count, keeps
// the recovery lines on /agents.md under their own heading, and offers the
// first-call allowance only while its switch is on.
//
// Part 1 renders the block in-process from a synthetic catalog (the price,
// the free-tier count and the allowance clause must follow their sources).
// Part 1c checks /llms.txt names each machine surface in one clause while
// /llms-full.txt keeps every line whole.
// Part 2 boots this tree twice in paid mode against a stub facilitator (one
// rail, nothing settles), FIRST_CALL_ALLOWANCE off and then on, and reads:
// /llms.txt, /agents.md, the MCP server.describe answer, the unpaid 402
// (header and body), /openapi.json info and /.well-known/x402.
// Part 3 boots it once more with production's switches (receipt key, every
// rail a stub can stand in for, and every other switch that adds a line) and
// holds /llms.txt at most 15,000 bytes, as the two boots before it.
// Offline: no upstream is called; only free surfaces and unpaid 402s are read.
//
//   node scripts/test-front-door.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { BAZAAR_DESCRIPTIONS, isExamplePointer } from "../src/payments.js";
import {
  FRONT_DOOR_SLUG, FRONT_DOOR_QUERY, AGENTS_MD_PATH, POW_LIST_PATH, RECOVERY_HEADING, RECOVERY_ANCHOR, FIRST_CALL_FREE_COPY,
  LATE_SETTLE_EXCEPTION, UNCONFIRMED_RECEIPT_EXCEPTION, frontDoorMarkdown, frontDoorJson, frontDoor402Json, agentsMd, paidWiresPhrase,
} from "../src/front-door.js";
import { RAILS } from "../src/rails.js";
import { PAYMENT_RETRY_VERBS_NOTE } from "../src/tool-error-fields.js";
import { FLAGSHIP_MCP_NAMES } from "../src/mcp-flagship.js";
import { isComputePayable } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { firstCallAllowanceEnabled } from "../src/first-call-allowance.js";
import { stripTags } from "./lib/html-text.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, failed = 0;
// The first call is named by its flagship name when it has one, else by its slug.
const frontName = FLAGSHIP_MCP_NAMES[FRONT_DOOR_SLUG] || FRONT_DOOR_SLUG;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };
const EM_DASH = /[—–]/;
const strip = (s) => String(s).replace(/`/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
/** Words that belong to the recovery lines: none of them may sit in the three-line block. */
const RECOVERY_WORDS = /If a call fails|If an answer is lost|To retry|If a call is slow|If a payment is refused|PAYMENT-RESPONSE|X-Replayed-Answer|Idempotency-Key|Prefer: respond-async|\/api\/jobs/;
const LABELS = ["First call", "Access", "Use when"];
const RECOVERY_LABELS = ["If a call fails", "If an answer is lost", "To retry", "If a call is slow", "If a payment is refused"];

/** A labeled bullet list under a "## heading", up to the next blank line. */
function listOf(md, heading, label, labels) {
  const at = md.indexOf(`## ${heading}\n`);
  ok(at >= 0, `${label}: carries the "## ${heading}" block`);
  const end = md.indexOf("\n\n", at + `## ${heading}\n\n`.length);
  const block = md.slice(at, end < 0 ? undefined : end);
  const lines = {};
  const order = [];
  for (const l of block.split("\n")) { const m = l.match(/^- \*\*([^:*]+):\*\* (.*)$/); if (m) { lines[m[1]] = m[2]; order.push(m[1]); } }
  ok(order.length === labels.length && labels.every((k, i) => order[i] === k && lines[k].length > 20), `${label}: "${heading}" is exactly ${labels.length} lines (${order.join(", ")})`);
  return { at, block, lines };
}

/** Scope words each recovery sentence must carry (the place it holds). */
function assertRecoveryScope(label, rec, { tempo = false } = {}) {
  ok(/x402/.test(rec[0]) && /under 400/.test(rec[0]) && /PAYMENT-RESPONSE/.test(rec[0]) && rec[0].includes(LATE_SETTLE_EXCEPTION),
    `${label}: the not-charged sentence is scoped to x402 and names the late-settle exception`);
  ok(rec[0].includes(UNCONFIRMED_RECEIPT_EXCEPTION) && rec[0].indexOf(UNCONFIRMED_RECEIPT_EXCEPTION) > rec[0].indexOf("PAYMENT-RESPONSE"),
    `${label}: the not-charged sentence carries the unconfirmed-receipt clause after its no-receipt claim`);
  ok(/Tempo push payment/.test(rec[0]) === tempo, `${label}: the Tempo push exception appears only while Tempo is offered (${tempo ? "on" : "off"})`);
  ok(/EVM x402/.test(rec[1]) && /same signed payment/.test(rec[1]) && /replay window/.test(rec[1]) && /X-Replayed-Answer: 1/.test(rec[1]) && /identity-bound/.test(rec[1]) && /lasting effect/.test(rec[1]) && /streamed/.test(rec[1]),
    `${label}: the implicit replay is scoped to an EVM x402 payment, with its three exclusions`);
  ok(/Idempotency-Key/.test(rec[2]) && /same credits key, the same signed payment/.test(rec[2]) && /same wallet over x402 exact on Base or another EVM chain/.test(rec[2]) && /a new payment is a new charge/.test(rec[2]) && /route and body/.test(rec[2]) && /first 200 answer/.test(rec[2]) && /\d+ MB/.test(rec[2]),
    `${label}: the explicit key is bound to the same buyer, route and body, says where a new payment is charged, first 200 only, with its size cap`);
  ok(/slow route/.test(rec[3]) && /Prefer: respond-async/.test(rec[3]) && /\/api\/jobs\/\{id\}/.test(rec[3]) && /delivered answer/.test(rec[3]),
    `${label}: the async sentence is scoped to a slow route`);
  ok(rec[4] === PAYMENT_RETRY_VERBS_NOTE && /watch-transaction/.test(rec[4]) && /check-wallet/.test(rec[4]) && /same-payment/.test(rec[4]),
    `${label}: the refused-payment line is the retry-verbs note`);
}

/** The access line: no account or key, the free tier first with its count and
 *  where it is listed, then the paid wires (scoped to Tempo's own coins). */
function assertAccess(label, text, powCount, wires) {
  const t = strip(text);
  ok(/^No account, no API key\./.test(t), `${label}: access opens with no account and no API key`);
  ok(t.includes(`${powCount} pure-CPU tools run free with proof-of-work and no wallet`), `${label}: access leads with the free tier at its derived count (${powCount})`);
  ok(t.includes(`GET ${POW_LIST_PATH}`), `${label}: access says where the free tools are listed (${POW_LIST_PATH})`);
  ok(t.indexOf("proof-of-work") < t.indexOf("x402") && t.includes(`paid per call in ${wires}, quoted in the 402 before you pay`),
    `${label}: then pay per call in ${wires}, quoted before payment`);
}

// ---------------------------------------------------------------------------
// Part 1: in-process, a synthetic catalog. The price, the free-tier count and
// the allowance clause follow their sources, so a typed value fails here.
{
  const saved = { on: process.env.FIRST_CALL_ALLOWANCE, max: process.env.FIRST_CALL_ALLOWANCE_MAX_USD, slugs: process.env.FIRST_CALL_ALLOWANCE_SLUGS };
  const free = [...FREE_TIER_SLUGS].filter((slug) => isComputePayable({ slug })).slice(0, 4);
  const cat = (nFree, searchPrice) => {
    const c = {
      [`GET /api/${FRONT_DOOR_SLUG}`]: { slug: FRONT_DOOR_SLUG, price: searchPrice },
      "GET /api/answer": { slug: "answer", price: "$0.5", modelBacked: true },
    };
    for (const slug of free.slice(0, nFree)) c[`POST /api/${slug}`] = { slug, price: "$0.001" };
    return c;
  };
  const B = "http://unit.test";
  delete process.env.FIRST_CALL_ALLOWANCE; delete process.env.FIRST_CALL_ALLOWANCE_SLUGS; delete process.env.FIRST_CALL_ALLOWANCE_MAX_USD;
  const a = frontDoorMarkdown(cat(3, "$0.777"), B);
  const b = frontDoorMarkdown(cat(4, "$0.333"), B);
  ok(a.includes("$0.777 per call") && b.includes("$0.333 per call"), "unit: the first-call price is the catalog's, whatever it is");
  ok(a.includes("3 pure-CPU tools") && b.includes("4 pure-CPU tools"), "unit: the free-tier count follows the catalog's proof-of-work tools");
  ok(!firstCallAllowanceEnabled(), "unit: the allowance switch reads off with FIRST_CALL_ALLOWANCE unset");
  const offSurfaces = [a, agentsMd(B, cat(3, "$0.777")), JSON.stringify(frontDoorJson(cat(3, "$0.777"), B)), JSON.stringify(frontDoor402Json(cat(3, "$0.777"), B))];
  ok(offSurfaces.every((s) => !FIRST_CALL_FREE_COPY.test(s)), "unit: switch off, no surface offers a free first call");
  process.env.FIRST_CALL_ALLOWANCE = "on"; process.env.FIRST_CALL_ALLOWANCE_SLUGS = `${FRONT_DOOR_SLUG},answer`; process.env.FIRST_CALL_ALLOWANCE_MAX_USD = "0.9";
  const catOn = cat(3, "$0.777");
  const on = frontDoorMarkdown(catOn, B);
  ok(firstCallAllowanceEnabled() && FIRST_CALL_FREE_COPY.test(on), "unit: switch on, the access line offers the free first call");
  ok(on.includes(`to answer or ${frontName} (at or under $0.90)`), "unit: the clause names the eligible tools (a tool that is not a flagship by its slug) and the cap from the allowance config");
  ok([agentsMd(B, catOn), JSON.stringify(frontDoorJson(catOn, B)), JSON.stringify(frontDoor402Json(catOn, B))].every((s) => FIRST_CALL_FREE_COPY.test(s)), "unit: switch on, agents.md, the JSON block and the 402 part carry the clause (the JSON memo follows the switch)");
  ok(agentsMd(B, catOn).includes("nor for a free first call (a re-send of its payment inside the replay window is refused and not charged)"), "unit: switch on, the replay line excludes a free first call");
  process.env.FIRST_CALL_ALLOWANCE_MAX_USD = "0.6";
  const capped = frontDoorMarkdown(catOn, B);
  ok(capped.includes("to answer (at or under $0.60)") && !new RegExp(`call to [^(]*\\b${frontName}\\b`).test(capped), "unit: a tool over the cap is left out of the clause");
  // The Link agent attestation clause rides the allowance clause only while
  // LINK_IDENTITY_PERK=on (src/link-identity.js); off, or with the allowance
  // off, no surface names the token.
  const LINK_CLAUSE = "with a separate per-address count for a call that carries a Link agent attestation token (`Authorization: PrivateToken`)";
  const savedPerk = process.env.LINK_IDENTITY_PERK;
  delete process.env.LINK_IDENTITY_PERK;
  ok(!frontDoorMarkdown(catOn, B).includes("Link agent attestation"), "unit: perk off, the allowance clause names no Link token");
  process.env.LINK_IDENTITY_PERK = "on";
  const perkOn = frontDoorMarkdown(catOn, B);
  ok(perkOn.includes(LINK_CLAUSE) && JSON.stringify(frontDoorJson(catOn, B)).includes("Link agent attestation token (Authorization: PrivateToken)"), "unit: perk on, the markdown (llms.txt) and the memoized JSON name the Link token's separate count");
  const { llmsTxt: llmsOf } = await import("../src/seo.js");
  ok(llmsOf(B, catOn).includes("Link agent attestation token"), "unit: perk on, /llms.txt carries the Link token clause");
  process.env.FIRST_CALL_ALLOWANCE = "off";
  ok(!frontDoorMarkdown(catOn, B).includes("Link agent attestation") && !llmsOf(B, catOn).includes("Link agent attestation"), "unit: perk on with the allowance off, no surface names the Link token");
  if (savedPerk === undefined) delete process.env.LINK_IDENTITY_PERK; else process.env.LINK_IDENTITY_PERK = savedPerk;
  process.env.FIRST_CALL_ALLOWANCE = "on";
  ok(!frontDoorMarkdown(catOn, B).includes("Link agent attestation"), "unit: perk back off, the Link clause is gone (the memo follows the switch)");
  process.env.FIRST_CALL_ALLOWANCE = "off";
  ok(!agentsMd(B, catOn).includes("free first call (a re-send"), "unit: switch off, the replay line does not mention a free first call");
  ok(!FIRST_CALL_FREE_COPY.test(frontDoorMarkdown(catOn, B)) && !FIRST_CALL_FREE_COPY.test(JSON.stringify(frontDoorJson(catOn, B))), "unit: switch back off, the clause is gone from markdown and the memoized JSON");
  for (const [k, v] of [["FIRST_CALL_ALLOWANCE", saved.on], ["FIRST_CALL_ALLOWANCE_MAX_USD", saved.max], ["FIRST_CALL_ALLOWANCE_SLUGS", saved.slugs]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

// ---------------------------------------------------------------------------
// Part 1b: the access line names coins and wires from the live config.
{
  const keys = ["MPP_SECRET_KEY", "TEMPO_API_KEY", "TEMPO_RECIPIENT_ADDRESS", "WALLET_ADDRESS", "TEMPO_RELAY", "STRIPE_SECRET_KEY", "NETWORK", "PAYMENT_NETWORKS", "TEMPO_CURRENCY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const B = "http://unit.test";
  const c = { [`GET /api/${FRONT_DOOR_SLUG}`]: { slug: FRONT_DOOR_SLUG, price: "$0.01" } };
  const others = RAILS.filter((r) => r.asset !== "USDC");
  const coins = others.length ? `stablecoins (USDC, and ${others.map((r) => `${r.asset} on ${r.name}`).join(" and ")})` : "USDC";
  ok(paidWiresPhrase() === `${coins} over x402`, `unit: MPP off, the access line says ${coins} over x402 (${paidWiresPhrase()})`);
  const offAccess = frontDoorJson(c, B).access;
  ok(!/MPP|Tempo/.test(offAccess) && offAccess.includes(`in ${coins} over x402,`), "unit: MPP off, the access line names neither MPP nor Tempo");
  ok(others.every((r) => offAccess.includes(`${r.asset} on ${r.name}`)), "unit: every non-USDC rail's coin is named on its chain");
  const offAgents = agentsMd(B, c);
  ok(offAgents.includes("the x402 offer (`PAYMENT-REQUIRED`)") && !offAgents.includes("both offers"), "unit: MPP off, /agents.md Connect names the x402 offer only");
  const { llmsTxt } = await import("../src/seo.js");
  const llmsSummary = () => llmsTxt(B, c).split("\n").find((l) => l.startsWith("> ")) || "";
  const { frontDoorLead } = await import("../src/front-door-copy.js");
  // The short index opens with the front door's lead (src/front-door-copy.js);
  // this process sells no credits, so its pay sentence offers no card.
  { const s = llmsSummary(); ok(s.startsWith(`> ${frontDoorLead({ mpp: false, card: false })}`) && !/MPP|by card/.test(s), "unit: MPP off, the llms.txt summary (the front door's lead, no card while credits are off) names x402 only"); }
  process.env.MPP_SECRET_KEY = "unit";
  ok(paidWiresPhrase() === `${coins} over x402 or MPP`, `unit: MPP on, the access line adds MPP (${paidWiresPhrase()})`);
  ok(frontDoorJson(c, B).access.includes(`in ${coins} over x402 or MPP,`), "unit: MPP on, the memoized JSON follows the switch");
  const onAgents = agentsMd(B, c);
  ok(onAgents.includes("both offers (x402 `PAYMENT-REQUIRED` and MPP `WWW-Authenticate: Payment`)"), "unit: MPP on, /agents.md Connect names both offers (the memo follows the switch)");
  ok(!/Tempo push payment/.test(onAgents), "unit: MPP on without Tempo, no Tempo push sentence");
  { const s = llmsSummary(); ok(s.startsWith(`> ${frontDoorLead({ mpp: true, card: false })}`) && /both offers/.test(s) && /MPP on Base[^)]*\(USDC\)/.test(s) && !/Tempo/.test(s), "unit: MPP on (EVM), the llms.txt summary names MPP and its EVM rails, not Tempo"); }
  process.env.TEMPO_API_KEY = "unit"; process.env.TEMPO_RECIPIENT_ADDRESS = "0x000000000000000000000000000000000000dEaD";
  const tempoAgents = agentsMd(B, c);
  ok(paidWiresPhrase().includes("Tempo"), "unit: a relay key and a recipient turn Tempo on");
  {
    ok(paidWiresPhrase() === `${coins} over x402 or MPP (Tempo settles in its own stablecoins)`, "unit: Tempo on, the access line scopes Tempo's own coins");
    ok(/Tempo push payment/.test(tempoAgents), "unit: Tempo on, the recovery line names the Tempo push exception");
    ok(/or Tempo \(USDC\.e or OUSD, native\)/.test(llmsSummary()), "unit: Tempo on (its default currencies, USDC.e then OUSD), the llms.txt summary names Tempo with both");
    process.env.TEMPO_CURRENCY = "usdc,pathusd";
    ok(/or Tempo \(USDC\.e or pathUSD, native\)/.test(llmsSummary()), "unit: Tempo on with USDC.e and pathUSD configured, the llms.txt summary names both");
  }
  ok(offAgents.includes(`When a call fails: [${AGENTS_MD_PATH}](${RECOVERY_ANCHOR})`) && RECOVERY_ANCHOR === "#when-a-call-fails", `unit: /agents.md links its own recovery heading by fragment (${RECOVERY_ANCHOR})`);
  ok(offAgents.includes(`## ${RECOVERY_HEADING}\n`), "unit: the fragment's heading is on the page");
  for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
}

// ---------------------------------------------------------------------------
// Part 1c: the class. Any copy that says no PAYMENT-RESPONSE means nothing
// settled (or not charged) carries the late-settle exception right after it.
{
  const CLAIM = /\bno\s*\*{0,2}\s*(?:\$\{\w+\(["'])?\\?`?PAYMENT-RESPONSE\\?`?(?:["']\)\})?\s*(?:header)?\s*\*{0,2}\s*(?:=|means|-)\s*(?:nothing settled|you were not charged)/gi;
  const EXC = /timed-out settle, or a disconnect during settle, is booked\s+as a refund owed and repaid after on-chain proof|a transfer that lands after a timed-out settle[^.]*booked as a refund owed and repaid after on-chain proof|\$\{LATE_SETTLE_EXCEPTION\}/;
  const files = [];
  const walk = (dir) => { if (!existsSync(dir)) return; for (const n of readdirSync(dir)) { const f = join(dir, n); const st = statSync(f); if (st.isDirectory()) { if (n !== "node_modules" && n !== "generated") walk(f); } else if (/\.(js|mjs|md|txt)$/.test(n)) files.push(f); } };
  for (const d of ["src", "wiki", "docs"]) walk(join(ROOT, d));
  for (const f of ["README.md", "mcp/README.md", "mcp/index.js", "client/README.md", "tollbooth/README.md", "tollbooth/REFERENCE.md", "openclaw/README.md"]) if (existsSync(join(ROOT, f))) files.push(join(ROOT, f));
  let claims = 0;
  const bare = [];
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(CLAIM)) {
      claims++;
      const after = text.slice(m.index, m.index + m[0].length + 700).replace(/\\?\n\s*/g, " ");
      if (!EXC.test(after)) bare.push(`${f.slice(ROOT.length + 1)}:${text.slice(0, m.index).split("\n").length}`);
    }
  }
  ok(claims >= 5, `class: the no-receipt claim is found where it is made (${claims} places)`);
  ok(bare.length === 0, `class: every no-receipt claim carries the late-settle exception${bare.length ? ` (missing: ${bare.join(", ")})` : ""}`);
  // The same claim in other words ("no payment receipt ... moved no money",
  // "no receipt header was not charged") carries the exception too.
  const CLAIM2 = /\bno (?:payment )?receipt(?: header)?\b[^.;]{0,90}?(?:moved no money|(?:was|were|is|are) not charged|nothing (?:moved|settled))/gi;
  let claims2 = 0;
  const bare2 = [];
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(CLAIM2)) {
      // A code comment is not copy (one describes a served allowance grant).
      if (/^\s*(?:\/\/|\/?\*)/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index))) continue;
      claims2++;
      const after = text.slice(m.index, m.index + m[0].length + 700).replace(/\\?\n\s*/g, " ");
      if (!EXC.test(after)) bare2.push(`${f.slice(ROOT.length + 1)}:${text.slice(0, m.index).split("\n").length}`);
    }
  }
  ok(claims2 >= 3, `class: the no-receipt claim in other words is found where it is made (${claims2} places)`);
  ok(bare2.length === 0, `class: every such claim carries the late-settle exception${bare2.length ? ` (missing: ${bare2.join(", ")})` : ""}`);
  ok("so a response with no payment receipt, or a receipt marked success:false, moved no money.".match(CLAIM2) && "a response with no receipt header was not charged, and".match(CLAIM2),
    "control: both sentences that made the claim bare are matched");
  // A markdown file cannot interpolate the constant: the README carries its text word for word.
  // The README links the wiki's Why-Pay-Here page for the seven points; the page carries the text word for word.
  ok(readFileSync(join(ROOT, "wiki", "Why-Pay-Here.md"), "utf8").includes(LATE_SETTLE_EXCEPTION) && readFileSync(join(ROOT, "README.md"), "utf8").includes("https://github.com/MikeyPetrillo/Agent402/wiki/Why-Pay-Here)"), "the failed-call point the README links (wiki/Why-Pay-Here.md) carries LATE_SETTLE_EXCEPTION word for word");
  ok(readFileSync(join(ROOT, "wiki/Why-Pay-Here.md"), "utf8").includes(LATE_SETTLE_EXCEPTION), "the wiki's failed-call point carries LATE_SETTLE_EXCEPTION word for word");
}

// ---------------------------------------------------------------------------
// Part 1c: /llms.txt names each machine surface in one clause and points at
// /llms-full.txt, which keeps every line whole, so the short index stays
// short as surfaces are added.
{
  const { llmsTxt, llmsFullTxt } = await import("../src/seo.js");
  const B = "https://agent402.tools";
  const sectionOf = (t, name) => { const a = t.indexOf(`\n## ${name}\n`); if (a < 0) return ""; const b = t.indexOf("\n## ", a + 4); return t.slice(a + 1, b < 0 ? undefined : b); };
  const short = sectionOf(llmsTxt(B, {}), "Key machine surfaces"), full = sectionOf(llmsFullTxt(B, {}), "Key machine surfaces");
  const entries = (s) => s.split("\n").filter((l) => /^- \[/.test(l));
  // The short list links each surface as a path on its Base URL line; the
  // full one keeps the origin. Both name the same address.
  const linkOf = (l) => (l.match(/^- \[[^\]]+\]\([^)\s]+\)/) || [""])[0].split(`](${B}/`).join("](/");
  const S = entries(short), F = entries(full);
  ok(S.length > 0 && S.every((l) => /^- \[[^\]]+\]\(\/[^/)]/.test(l)) && /\nBase URL: https:\/\/agent402\.tools \(every path below is on it\)\n/.test(llmsTxt(B, {})), "unit: each /llms.txt surface links a path, and the Base URL line it resolves against is in the file");
  ok(F.length >= 20 && S.length === F.length && F.every((l, i) => linkOf(S[i]) === linkOf(l)), `unit: /llms.txt lists every machine surface /llms-full.txt does, in order (${S.length} of ${F.length})`);
  // Two briefs carry what other suites pin in the short index: the
  // leaderboard's method and readers, the route-execute tier prices.
  const KEPT = ["- [/api/leaderboard](", "- [/api/route/execute]("];
  const long = S.filter((l) => !KEPT.some((p) => l.startsWith(p)) && l.length - linkOf(l).length > 140);
  ok(!long.length, `unit: each other /llms.txt surface line is one clause, at most 140 characters after its link${long.length ? ` (over: ${long.map(linkOf).join(", ")})` : ""}`);
  ok(S.every((l) => !/[.,;:]$/.test(l) && (l.match(/`/g) || []).length % 2 === 0 && (l.match(/\(/g) || []).length === (l.match(/\)/g) || []).length), "unit: no surface line is cut mid-clause (no trailing mark, balanced code and parentheses)");
  ok(Buffer.byteLength(short) <= 4_000, `unit: the /llms.txt surfaces section stays short (${Buffer.byteLength(short)} bytes, at most 4,000)`);
  ok(/\/llms-full\.txt/.test(short.split("\n").slice(0, 3).join("\n")), "unit: the short section points at /llms-full.txt for each line in full");
  ok(F.some((l) => l.length > 400) && full.includes("Proportional tiers") && full.length > short.length * 1.5, "unit: /llms-full.txt keeps each surface line in full");
}

// ---------------------------------------------------------------------------
// Part 2: two paid boots, then one with production's switches (Part 3).
// Every EVM chain a local stub can stand in for; the first two boots offer Base alone.
const EVM_KINDS = ["eip155:8453", "eip155:137", "eip155:42161", "eip155:143", "eip155:42220", "eip155:43114", "eip155:1329", "eip155:10", "eip155:57073", "eip155:4663"];
const fac = createServer((req, res) => {
  const known = req.url === "/supported" || req.url === "/rpc";
  res.writeHead(known ? 200 : 404, { "Content-Type": "application/json" });
  if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
  res.end(JSON.stringify(req.url === "/supported" ? { kinds: EVM_KINDS.map((network) => ({ x402Version: 2, scheme: "exact", network })), extensions: [], signers: {} } : {}));
});
await new Promise((r) => fac.listen(0, "127.0.0.1", r));
const FAC_PORT = fac.address().port;
const BASE_URL = "http://agent402.test";
// /llms.txt's own bound: the deploy workflow fails production's file at
// 16,384 bytes, and every boot here (switches off, MPP on, and every switch
// production can turn on) stays at most this, about 1.4 KB under it, so the
// next added line does not reach the cap unseen. With every switch on, the
// file also keeps LLMS_HEADROOM under the bound, so a release that adds a
// few lines does not have to trim the index first.
const LLMS_BOUND = 15_000;
const LLMS_HEADROOM = 800; // 1,000 until the /api/find notice (what is kept of a search) took 170 bytes
let proc = null;
const stopProc = () => { try { proc?.kill("SIGKILL"); } catch {} proc = null; };
process.on("exit", () => { stopProc(); try { fac.close(); } catch {} });

async function boot(extraEnv, args = []) {
  const TMP = mkdtempSync(join(tmpdir(), "front-door-"));
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  const srv = await bootServer({
    stores: "front-door", args, timeoutMs: 80_000,
    env: {
      FREE_MODE: "", TARGET_URL: "", BASE_URL,
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      STATS_ALLOW_EPHEMERAL: "true", FRONT_DOOR_402: "", PAYMENT_REQUIRED_BODY: "",
      FIRST_CALL_ALLOWANCE: "", FIRST_CALL_ALLOWANCE_SLUGS: "", FIRST_CALL_ALLOWANCE_MAX_USD: "",
      DECIDE_LEDGER_DB: join(TMP, "decide.db"),
      AGENT402_TASK_DATA_DIR: join(TMP, "tasks"), REFUND_DB_DIR: TMP, SALES_LEDGER_DB: join(TMP, "sales.db"), HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
      ...extraEnv,
    },
  }).catch((e) => { console.log(`FAIL - the paid server booted (${String(e?.message || e).slice(-800)})`); process.exit(1); });
  proc = srv.child;
  return srv.url;
}

const decode = (r) => { const h = r.headers.get("payment-required"); return h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null; };

async function describeOf(B, name = "server.describe") {
  const mcpRes = await fetch(`${B}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  });
  const mcpText = await mcpRes.text();
  const rpc = (mcpRes.headers.get("content-type") || "").startsWith("text/event-stream")
    ? JSON.parse(mcpText.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""))
    : JSON.parse(mcpText);
  return rpc.result?.structuredContent || JSON.parse(rpc.result?.content?.[0]?.text || "{}");
}

/** Every surface of one boot; returns the texts the switch checks read. */
async function readSurfaces(B, tag, { mpp = false, door402 = true } = {}) {
  const wires = `${RAILS.some((r) => r.asset !== "USDC") ? `stablecoins (USDC, and ${RAILS.filter((r) => r.asset !== "USDC").map((r) => `${r.asset} on ${r.name}`).join(" and ")})` : "USDC"} over x402${mpp ? " or MPP" : ""}`;
  const pricing = await (await fetch(`${B}/api/pricing`)).json();
  const row = (pricing.endpoints || []).find((e) => e.slug === FRONT_DOOR_SLUG);
  ok(!!row && typeof row.price === "string" && /^\$\d/.test(row.price), `${tag}: the catalog prices the first call (${FRONT_DOOR_SLUG}: ${row?.price})`);
  const PRICE = row?.price;
  const ROUTE = `${row?.method} ${row?.path}`;
  const mcpName = frontName;
  const pow = await (await fetch(`${B}${POW_LIST_PATH}`)).json();
  const powCount = Array.isArray(pow.eligibleTools) ? pow.eligibleTools.length : -1;
  ok(powCount > 0, `${tag}: ${POW_LIST_PATH} lists the proof-of-work tools (${powCount})`);

  const assertFirstCall = (label, text) => {
    ok(text.includes(`${PRICE} per call`), `${label}: the first call quotes the catalog price ${PRICE}`);
    ok(strip(text).includes(`${row.method} ${BASE_URL}${row.path}?${FRONT_DOOR_QUERY}`), `${label}: ...and the catalog route ${ROUTE}`);
    ok(strip(text).startsWith(mcpName), `${label}: ...named ${mcpName}`);
    const priced = [...text.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => `$${m[1]}`);
    const catalogPrices = new Set((pricing.endpoints || []).map((e) => e.price));
    ok(priced.length >= 1 && priced.every((p) => catalogPrices.has(p)), `${label}: every price in the first-call line is a catalog price (${priced.join(", ")})`);
  };
  const assertUse = (label, text) => {
    const t = strip(text);
    ok(/^You need live web results, a cited answer \(model-backed\), current public data/.test(t) && /; not when you already hold the URL/.test(t) && /local computation/.test(t), `${label}: use when and do not use when share one line`);
    ok(t.endsWith(`When a call fails: ${AGENTS_MD_PATH}.`), `${label}: the use line points at ${AGENTS_MD_PATH} for failures`);
  };

  // The lead sentence follows the MPP switch on every served surface: the
  // home hero, the connector's serverInfo, its instructions and server.describe.
  // These boots load no receipt signing key, so the line carries no
  // signed-receipt clause (scripts/test-receipt-signing.js boots with one).
  {
    const { LEAD_ACTIONS_LINE, LEAD_FRESH, leadSentence } = await import("../src/positioning.js");
    const lead = leadSentence({ mpp, receipts: false });
    const home = await (await fetch(`${B}/`)).text();
    const lede = stripTags((home.match(/<p class="hm-lede"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "", "").replace(/&#39;/g, "'");
    ok(lede.startsWith(LEAD_ACTIONS_LINE) && lede.includes(LEAD_FRESH), `${tag} GET /: the hero lede is the approved lead (actions line and live-data sentence) for MPP ${mpp ? "on" : "off"} ("${lede.slice(0, 120)}")`);
    // /pricing's lead reads the same switch as the home page: with MPP off it
    // names x402 alone (it once said "x402 and MPP" whatever the switch read).
    {
      const { payLine } = await import("../src/positioning.js");
      const page = await (await fetch(`${B}/pricing`)).text();
      const leadP = stripTags((page.match(/<p[^>]*>([^<]*<a id="pricing-card-path"[\s\S]*?|Pay per call[\s\S]*?)<\/p>/) || [])[1] || "", "").replace(/&#39;/g, "'");
      const want = payLine({ cards: false, mpp });
      ok(leadP.startsWith(want) && (mpp ? /x402 and MPP/.test(leadP) : !/MPP/.test(leadP)), `${tag} GET /pricing: the lead's pay sentence is "${want}" for MPP ${mpp ? "on" : "off"} ("${leadP.slice(0, 120)}")`);
      const meta = (page.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
      ok(mpp ? /over x402 or MPP\./.test(meta) : (/over x402\./.test(meta) && !/MPP/.test(meta)), `${tag} GET /pricing: the meta description names MPP only while it is on ("${meta.slice(0, 140)}")`);
    }
    const init = await fetch(`${B}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "front-door-test", version: "0" } } }),
    });
    const t = await init.text();
    const r = (init.headers.get("content-type") || "").startsWith("text/event-stream") ? JSON.parse(t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("")) : JSON.parse(t);
    const desc = r.result?.serverInfo?.description || "", instr = r.result?.instructions || "";
    // The front door's lead first (src/front-door-copy.js; these boots sell no credits, so no card), then the lead sentence.
    const { frontDoorLead: fdl } = await import("../src/front-door-copy.js");
    const opens = `${fdl({ card: false, mpp })} ${lead}`;
    ok(desc.startsWith(opens) && (mpp || !/MPP/.test(desc)), `${tag} MCP initialize: serverInfo.description opens with the front door's lead (no card) and that lead sentence${mpp ? "" : " and names no MPP"}`);
    ok(instr.split("\n")[0].startsWith(opens), `${tag} MCP initialize: the instructions open with the front door's lead (no card) and that lead sentence`);
    const pos = (await describeOf(B)).positioning || "";
    ok(pos.startsWith(lead) && (mpp || !/MPP/.test(pos)), `${tag} server.describe: positioning opens with that lead sentence${mpp ? "" : " and names no MPP"}`);
  }

  // /llms.txt: title, summary blockquote, then the three lines, then the rest.
  const llmsRes = await fetch(`${B}/llms.txt`);
  const llms = await llmsRes.text();
  ok(llmsRes.status === 200, `${tag} /llms.txt answers 200`);
  ok(/^# Agent402\.Tools\n\n> [^\n]+\n\n\| I need to \| Call \| Price \|\n(?:\|[^\n]*\|\n)+\nBase URL: [^\n]+\n\nThe full text[^\n]+\n\n## Start here\n\n- \*\*First call:\*\*/.test(llms), `${tag} /llms.txt: title, summary blockquote, the task table (src/task-table.js), the pre-H2 paragraphs (base URL, full text), then the three lines under the first H2`);
  ok(llms.indexOf("\n## ") === llms.indexOf("\n## Start here"), `${tag} /llms.txt: "## Start here" is the first H2`);
  const L = listOf(llms, "Start here", `${tag} /llms.txt`, LABELS);
  for (const wire of ["## Settlement chains", "## Connect via MCP"]) {
    ok(llms.indexOf(wire) > L.at + L.block.length, `${tag} /llms.txt: "${wire}" comes after the block`);
  }
  assertFirstCall(`${tag} /llms.txt`, L.lines["First call"]);
  assertAccess(`${tag} /llms.txt`, L.lines.Access, powCount, wires);
  assertUse(`${tag} /llms.txt`, L.lines["Use when"]);
  ok(L.lines["Use when"].includes(`[${AGENTS_MD_PATH}](${BASE_URL}${AGENTS_MD_PATH}${RECOVERY_ANCHOR})`), `${tag} /llms.txt: the use line links ${AGENTS_MD_PATH}${RECOVERY_ANCHOR}`);
  ok(!RECOVERY_WORDS.test(llms.slice(0, L.at + L.block.length)) && !llms.includes(`## ${RECOVERY_HEADING}`), `${tag} /llms.txt: no recovery line at the top (they live on ${AGENTS_MD_PATH})`);
  ok(!EM_DASH.test(L.block), `${tag} /llms.txt: no em or en dash in the block`);
  ok(Buffer.byteLength(llms) <= LLMS_BOUND, `${tag} /llms.txt stays a short index, at most ${LLMS_BOUND} bytes (${Buffer.byteLength(llms)} bytes)`);

  // /agents.md: the same three lines first, then the recovery heading, then Connect and Pay.
  const agentsRes = await fetch(`${B}${AGENTS_MD_PATH}`);
  const agents = await agentsRes.text();
  ok(agentsRes.status === 200 && /^text\/markdown/.test(agentsRes.headers.get("content-type") || ""), `${tag} ${AGENTS_MD_PATH} answers 200 as text/markdown`);
  const A = listOf(agents, "Start here", `${tag} ${AGENTS_MD_PATH}`, LABELS);
  ok(agents.indexOf("\n## ") === A.at - 1, `${tag} ${AGENTS_MD_PATH}: the block is the first section`);
  ok(A.block === L.block.replace(`(${BASE_URL}${AGENTS_MD_PATH}${RECOVERY_ANCHOR})`, `(${RECOVERY_ANCHOR})`), `${tag} ${AGENTS_MD_PATH}: the block is the same text /llms.txt carries, its failure link a fragment on the page itself`);
  ok(!agents.includes(`](${BASE_URL}${AGENTS_MD_PATH})`), `${tag} ${AGENTS_MD_PATH}: never links to itself by URL`);
  const R = listOf(agents, RECOVERY_HEADING, `${tag} ${AGENTS_MD_PATH}`, RECOVERY_LABELS);
  ok(R.at > A.at && R.at < agents.indexOf("## Connect") && agents.indexOf("## Connect") < agents.indexOf("## Pay"), `${tag} ${AGENTS_MD_PATH}: "${RECOVERY_HEADING}" follows the block, ahead of Connect and Pay`);
  assertRecoveryScope(`${tag} ${AGENTS_MD_PATH}`, RECOVERY_LABELS.map((k) => R.lines[k]));
  ok(mpp ? agents.includes("both offers (x402") : agents.includes("the x402 offer (`PAYMENT-REQUIRED`)") && !agents.includes("both offers"), `${tag} ${AGENTS_MD_PATH}: Connect names ${mpp ? "both offers" : "the x402 offer only"}`);
  ok(!EM_DASH.test(agents), `${tag} ${AGENTS_MD_PATH}: no em or en dash anywhere`);

  // MCP server.describe: frontDoor first, the same three sentences and the guide.
  const about = await describeOf(B);
  ok(Object.keys(about)[0] === "frontDoor", `${tag} server.describe: frontDoor is the first key`);
  ok(typeof about.service === "string" && typeof about.startHere === "object" && typeof about.install === "object", `${tag} server.describe: the rest of the contract is intact`);
  ok(typeof about.startHere?.firstJob === "string" && about.startHere.firstJob.startsWith(about.frontDoor?.firstCall || "\u0000"), `${tag} server.describe: startHere.firstJob opens with the frontDoor first call (one first-call answer)`);
  const fd = about.frontDoor || {};
  ok(JSON.stringify(Object.keys(fd)) === JSON.stringify(["firstCall", "access", "use", "guide"]), `${tag} server.describe: frontDoor is the three lines and the guide (${Object.keys(fd).join(",")})`);
  ok(fd.firstCall === strip(L.lines["First call"]) && fd.access === strip(L.lines.Access) && fd.use === strip(L.lines["Use when"]), `${tag} server.describe: the three sentences are the /llms.txt sentences`);
  ok(fd.guide === `${BASE_URL}${AGENTS_MD_PATH}`, `${tag} server.describe: the guide points at ${AGENTS_MD_PATH}`);
  ok(!RECOVERY_WORDS.test(JSON.stringify(fd)) && !EM_DASH.test(JSON.stringify(fd)), `${tag} server.describe: no recovery line and no em or en dash in frontDoor`);
  // The front door's lead (src/front-door-copy.js) on server.describe and
  // payment.info: these boots sell no credits, so no card is offered (the
  // control for the production boot below, which sells them).
  {
    const { frontDoorLead, NOT_FEATURED } = await import("../src/front-door-copy.js");
    ok(about.lead === frontDoorLead({ mpp, card: false }) && !/by card/.test(about.lead), `${tag} server.describe: lead is the front door's lead, no card while credits are off`);
    const payInfo = await describeOf(B, "payment.info");
    ok(!("payByCard" in about) && !("payByCard" in payInfo) && !/Pay by card/.test(JSON.stringify(about) + JSON.stringify(payInfo)), `${tag} server.describe and payment.info: no card path while credits are off`);
    ok(/Start with the weather \(weather\.current, slug weather-risk-brief\), a live page \(browser\.render, slug extract, slug fetch-json\)/.test(about.startHere?.firstJob || "") && NOT_FEATURED.every((x) => !(about.startHere?.firstJob || "").includes(x)), `${tag} server.describe: firstJob features the weather first, then a live page, and neither ${NOT_FEATURED.join(" nor ")}`);
  }

  // The unpaid 402: the access line and the guide lead the body; the header carries none of it.
  // A bare probe: input the tool refuses is answered 400 before any 402
  // (src/unpaid-input-check.js), so the price is asked with no input at all.
  const r = await fetch(`${B}${row.path}`);
  const body402 = JSON.parse(await r.text());
  const hdr = decode(r);
  ok(r.status === 402 && !!hdr, `${tag} unpaid ${ROUTE} -> 402 with PAYMENT-REQUIRED (${r.status})`);
  if (door402) {
    ok(Object.keys(body402)[0] === "frontDoor", `${tag} 402 body: with FRONT_DOOR_402=on, frontDoor is the first key on a wallet-only route`);
    ok(JSON.stringify(body402.frontDoor) === JSON.stringify({ access: fd.access, guide: fd.guide }), `${tag} 402 body: frontDoor is the access line and the guide`);
  } else {
    ok(!("frontDoor" in body402), `${tag} 402 body: FRONT_DOOR_402 unset, the body is the offer alone (no frontDoor)`);
  }
  ok(!JSON.stringify(hdr).includes("frontDoor") && !JSON.stringify(hdr).includes("pure-CPU"), `${tag} 402 header: carries no front-door text (the challenge does not grow)`);
  ok(Array.isArray(body402.accepts) && body402.accepts.length > 0 && body402.x402Version === hdr.x402Version, `${tag} 402 body: the offer is still mirrored`);
  return { pricing, row, PRICE, ROUTE, llms, agents, fd, body402, hdr, L };
}

// --- boot 1: FIRST_CALL_ALLOWANCE off -----------------------------------------
{
  const B = await boot({});
  const s = await readSurfaces(B, "off", { door402: false });
  const texts = { "/llms.txt": s.llms, [AGENTS_MD_PATH]: s.agents, "server.describe": JSON.stringify(s.fd), "402 body": JSON.stringify(s.body402) };
  for (const [where, text] of Object.entries(texts)) ok(!FIRST_CALL_FREE_COPY.test(text), `off: ${where} offers no free first call`);
  ok(BAZAAR_DESCRIPTIONS[FRONT_DOOR_SLUG] ? s.hdr.resource?.description === BAZAAR_DESCRIPTIONS[FRONT_DOOR_SLUG] : typeof s.hdr.resource?.description === "string" && s.hdr.resource.description.length > 0, "402 header: the listing description is the curated copy, untrimmed, where one is written");
  {
    const r = await fetch(`${B}/api/hash`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
    const body = JSON.parse(await r.text());
    ok(r.status === 402 && Object.keys(body)[0] === "altPayment" && !("frontDoor" in body), `402 body on a proof-of-work tool: altPayment first, no frontDoor while FRONT_DOOR_402 is unset (${Object.keys(body).slice(0, 3).join(",")})`);
  }
  {
    // A refused payment keeps its own explanation: no block.
    const bogus = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "lightning", network: "eip155:8453" }, payload: {} })).toString("base64");
    const r = await fetch(`${B}${s.row.path}?q=test`, { headers: { "payment-signature": bogus } });
    let body = {}; try { body = JSON.parse(await r.text()); } catch {}
    ok(r.status === 402 && !("frontDoor" in body), `a refused payment's 402 carries no frontDoor (${r.status})`);
    const p = await fetch(`${B}/api/hash`, { method: "POST", headers: { "content-type": "application/json", "x-pow-solution": "bad:1" }, body: JSON.stringify({ text: "x" }) });
    let pb = {}; try { pb = JSON.parse(await p.text()); } catch {}
    ok(!("frontDoor" in pb), `a refused proof-of-work's answer carries no frontDoor (${p.status})`);
  }
  const sitemap = await (await fetch(`${B}/sitemap.xml`)).text();
  ok(sitemap.includes(`${BASE_URL}${AGENTS_MD_PATH}`), "the sitemap lists /agents.md");
  const robots = await (await fetch(`${B}/robots.txt`)).text();
  ok(robots.includes(`${BASE_URL}${AGENTS_MD_PATH}`) && !new RegExp(`Disallow:\\s*${AGENTS_MD_PATH}`).test(robots), "robots.txt names /agents.md and never disallows it");

  // Bazaar listings of the front-door flagships: curated copy and a full sample output.
  for (const slug of ["search", "answer", "search-news", "render"]) {
    const e = (s.pricing.endpoints || []).find((x) => x.slug === slug);
    const r = await fetch(`${B}${e.path}${e.method === "GET" ? "?q=test" : ""}`, e.method === "GET" ? {} : { method: e.method, headers: { "content-type": "application/json" }, body: "{}" });
    const hdr = decode(r);
    const info = hdr?.extensions?.bazaar?.info;
    ok(hdr?.resource?.description === BAZAAR_DESCRIPTIONS[slug] && /^(?:[A-Z][a-z]+(?: [a-z]+)*: one|One) call (returns|loads)/.test(BAZAAR_DESCRIPTIONS[slug]), `${slug}: the listing says what one call gets, untrimmed`);
    const ex = info?.output?.example;
    ok(ex && !isExamplePointer(ex), `${slug}: the listing carries the full sample output, not the pointer`);
    if (Array.isArray(ex?.results)) ok(ex.results.length === ex.count && ex.count > 1, `${slug}: the sample's count matches its results (${ex.count} vs ${ex.results.length})`);
  }

  // Origin-level descriptions lead with the first call.
  const openapi = await (await fetch(`${B}/openapi.json`)).json();
  // openapi opens with the front door's lead (src/front-door-copy.js; these
  // boots sell no credits, so no card), then the first call.
  const { frontDoorLead: lead402 } = await import("../src/front-door-copy.js");
  ok(String(openapi.info?.description || "").startsWith(`${lead402({ mpp: false, card: false })} First call: ${s.ROUTE}?${FRONT_DOOR_QUERY}`) && openapi.info.description.includes(`${s.PRICE} a call`) && !/by card/.test(openapi.info.description.slice(0, 400)), "openapi info.description leads with the front door's lead (no card while credits are off), then the first call at the catalog price");
  const manifest = await (await fetch(`${B}/.well-known/x402`)).json();
  ok(String(manifest.summary || "").startsWith(`First call: ${s.ROUTE}?${FRONT_DOOR_QUERY}`) && manifest.summary.includes(`${s.PRICE} a call`), "/.well-known/x402 summary leads with the first call at the catalog price");
  ok(!EM_DASH.test(openapi.info.description.slice(0, 300)) && !EM_DASH.test(manifest.summary.slice(0, 300)), "no em or en dash in either lead sentence");
  ok(!FIRST_CALL_FREE_COPY.test(openapi.info.description) && !FIRST_CALL_FREE_COPY.test(manifest.summary), "off: neither origin description offers a free first call");
  stopProc();
}

// --- boot 2: FIRST_CALL_ALLOWANCE on, a non-default cap -------------------------
{
  const MAX_USD = "0.02";
  const B = await boot({ FIRST_CALL_ALLOWANCE: "on", FIRST_CALL_ALLOWANCE_MAX_USD: MAX_USD, MPP_SECRET_KEY: "front-door-test-mpp-secret", FRONT_DOOR_402: "on" });
  const s = await readSurfaces(B, "on", { mpp: true });
  {
    const r = await fetch(`${B}/api/hash`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
    const body = JSON.parse(await r.text());
    ok(r.status === 402 && Object.keys(body)[0] === "altPayment" && Object.keys(body)[1] === "frontDoor", `on: 402 body on a proof-of-work tool: altPayment stays first, frontDoor next (${Object.keys(body).slice(0, 3).join(",")})`);
  }
  const texts = { "/llms.txt": s.llms, [AGENTS_MD_PATH]: s.agents, "server.describe": JSON.stringify(s.fd), "402 body": JSON.stringify(s.body402) };
  for (const [where, text] of Object.entries(texts)) ok(FIRST_CALL_FREE_COPY.test(text), `on: ${where} offers the free first call`);
  const access = strip(s.L.lines.Access);
  const m = access.match(/; a wallet's first EVM x402 call to (.+) \(at or under (\$[\d.]+)\) is free while the daily allowance lasts\.$/);
  ok(!!m, `on: the access line ends with one allowance clause, scoped to EVM x402 and the daily allowance (${access.slice(-200)})`);
  const cap = Number(MAX_USD);
  ok(m && Number(m[2].slice(1)) === cap, `on: the clause's cap is the configured FIRST_CALL_ALLOWANCE_MAX_USD (${m?.[2]})`);
  const named = m ? m[1].split(/, | or /) : [];
  const priceOf = (name) => {
    const slug = Object.keys(FLAGSHIP_MCP_NAMES).find((k) => FLAGSHIP_MCP_NAMES[k] === name) || name;
    const e = (s.pricing.endpoints || []).find((x) => x.slug === slug);
    return e ? Number(String(e.price).replace(/[^0-9.]/g, "")) : NaN;
  };
  ok(named.length > 0 && named.includes(FLAGSHIP_MCP_NAMES["pdf-to-markdown"]) && named.every((n) => priceOf(n) > 0 && priceOf(n) <= cap), `on: every tool the clause names is a catalog route at or under the cap, pdf.markdown among them (${named.join(", ")})`);
  ok(named.every((n) => Object.values(FLAGSHIP_MCP_NAMES).includes(n)), "on: with no slug list set, the clause names flagships only");
  stopProc();
}

// --- boot 3: production's switches --------------------------------------------
// /llms.txt has a 16,384-byte bound, and production serves it with switches
// the two boots above leave off: a receipt signing key, MPP with Tempo (both
// currencies) and card, every EVM chain, the first-call allowance, a chain
// premium, the public settlement index, the registry id and the key-gated
// routes, plus signed offers, MPP sessions, the three Lightning wires,
// credits on sale with the connector sign-in, the provider-region rule and
// bring your own key. This boot turns each of them on (nothing leaves the
// machine), so the bound covers what production can serve. What a local
// stub cannot stand in for (the Circle Gateway batched option, payment
// channels, the public index clause on a chain this boot does not serve and
// the second Robinhood asset) is added by the bytes each renders.
{
  const { generateKeyPairSync, randomBytes } = await import("node:crypto");
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  const F = `http://127.0.0.1:${FAC_PORT}`;
  const PUBLIC_INDEX_CHAINS = "solana,ink,robinhood";
  const B = await boot({
    NODE_ENV: "test", RECEIPT_SIGNING_KEY: Buffer.from(pem).toString("base64"), RECEIPT_SIGNING_KEY_ID: "front-door",
    PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,celo,ink,robinhood",
    PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, CELO_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F, AGENT402_BASE_RPC: `${F}/rpc`,
    PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", ROBINHOOD_RELAYER_KEY: "", CIRCLE_FACILITATOR_API_KEY: "", FACILITATOR_GAS_CHECK: "off",
    SOLVADOR_KEY: "front-door-placeholder", SOLVADOR_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "front-door-placeholder",
    DECIDE_SERVICE_URL: "http://127.0.0.1:1", DECIDE_INTERNAL_TOKEN: "front-door-placeholder-token-0123456789",
    MPP_SECRET_KEY: "front-door-test-mpp-secret", TEMPO_API_KEY: "front-door-placeholder", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD", TEMPO_CURRENCY: "usdc,pathusd", TEMPO_RELAY: "",
    STRIPE_SECRET_KEY: "sk_test_front_door_placeholder", STRIPE_PROFILE_ID: "profile_front_door",
    FIRST_CALL_ALLOWANCE: "on", FRONT_DOOR_402: "on", NETWORK_PRICE_PREMIUMS: "eip155:137=0.001", FACILITATOR_PUBLIC_INDEX_CHAINS: PUBLIC_INDEX_CHAINS, ERC8004_AGENT_ID: "1",
    X_BEARER_TOKEN: "front-door-placeholder", NEYNAR_API_KEY: "front-door-placeholder", EXA_API_KEY: "front-door-placeholder", TYPESAFE_API_KEY: "front-door-placeholder", RUGCHECK_TOOLS: "on", OPENROUTER_TTS_ENABLED: "true",
    REVENUE_WARMUP: "off", REVENUE_LEDGER: "off",
    // Every other switch production can turn on that adds a line to /llms.txt:
    // signed offers, MPP sessions, the three Lightning wires (a test wallet,
    // held in memory), credits on sale with the connector sign-in, the
    // provider-region rule, the public index on Solana and bring your own key.
    OFFER_SIGNING_KEY: Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"), OFFER_SIGNING_KEY_ID: "front-door-offer",
    TEMPO_SESSION_OPERATOR_KEY: `0x${randomBytes(32).toString("hex")}`, MPP_SESSION_STORE: "memory",
    MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000",
    CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_GUARDS_FILE: join(ROOT, "docs/example-credits-guards.json"), CREDITS_GUARDS_JSON: "",
    PROVIDER_REGIONS: "on", SANCTIONS_GEO_BLOCK: "on", UPSTREAM_KEY: "on", AGENT402_SHOW_ROUTER: "1",
    // The other switch-gated clauses, all at once: the Link agent token perk
    // (its access clause), sponsored listings (the ads paragraph), the AWS
    // listing (the bill line: the /aws gate with a test key and the public
    // listing address), the Onramp link, the returning-wallet and cheaper-retry
    // prices, the answer contracts and every credits sales option.
    LINK_IDENTITY_PERK: "on", SPONSORED_LISTINGS: "on",
    SELLER_ADS: "on", STRIPE_WEBHOOK_SECRET: "whsec_front_door_placeholder", EMAIL_FROM: "ads@agent402.test", RESEND_API_KEY: "re_front_door_placeholder",
    AWS_MARKETPLACE_QUOTE_KEY: Buffer.from(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
    AWS_MARKETPLACE_QUOTE_KEY_ID: "front-door-q1", AWS_MARKETPLACE_PRODUCT_ID: "prod-frontdoortest01", AWS_MARKETPLACE_SLUGS: "",
    AWS_MARKETPLACE_LISTING_URL: "https://aws.amazon.com/marketplace/pp/prodview-77f44jq2e4kki",
    CDP_ONRAMP_PROJECT_ID: "front-door-placeholder", CDP_ONRAMP_API_KEY_ID: "front-door-placeholder", CDP_ONRAMP_API_KEY_SECRET: "front-door-placeholder",
    RETURNING_WALLET_PRICE: "on", CHEAPER_RETRY: "on", PAID_ANSWER_CONTRACT: "on",
    CREDITS_PERSONAL_US: "on", CREDITS_PERSONAL_ALL: "on", CREDITS_PROMO_CODES: "on", CREDITS_CRYPTO: "on",
  }, ["--import", "./scripts/lib/loopback-only-preload.js"]);
  const llms = await (await fetch(`${B}/llms.txt`)).text();
  const { leadSentence } = await import("../src/positioning.js");
  const { frontDoorLead, cardPaySentence } = await import("../src/front-door-copy.js");
  const llmsFull = await (await fetch(`${B}/llms-full.txt`)).text();
  ok(llms.includes(`> ${frontDoorLead({ mpp: true, card: true })} ${cardPaySentence(BASE_URL, { card: true, connector: true, short: true })} `), "prod: /llms.txt opens with the front door's lead, the card first while credits are on sale, and the /credits sign-in");
  ok(!/sign in at \S*\/mcp\/credits/.test(llms) && llms.includes(`By card: sign in at ${BASE_URL}/credits, send Authorization: Bearer a402_<key>.`), "prod: /llms.txt sends a card buyer to /credits, a page, never to the connector address");
  ok(llmsFull.includes(`> ${frontDoorLead({ mpp: true, card: true })} ${cardPaySentence(BASE_URL, { card: true, connector: true })} ${leadSentence({ mpp: true, receipts: true })}`), "prod: /llms-full.txt carries the lead, the card sentence and the lead sentence with both wires and the receipt clause (the key is loaded)");
  ok(/or Tempo \(USDC\.e or pathUSD, native\)/.test(llms) && /`stripe` charge/.test(llms) && /\*\*MPP: start here\.\*\*/.test(llms), "prod: /llms.txt carries Tempo with both currencies, the card method and the MPP start-here block");
  ok(FIRST_CALL_FREE_COPY.test(llms) && /Prices by chain: /.test(llms) && /publishes each settlement on its public index/.test(llms) && /Ink/.test(llms), "prod: /llms.txt carries the allowance clause, the chain premium and the public index lines");
  ok(/- \[\/api\/decide\]\(/.test(llms), "prod: the key-gated decide route is in the catalog and on /llms.txt");
  // Live controls: each switch this boot turns on renders its line, so the
  // bound below is read with every one of them in the text.
  ok(/\*\*MPP sessions, one deposit for many calls/.test(llms) && /\/guides\/mpp-sessions/.test(llms) && /\*\*Signed offers\.\*\*/.test(llms), "prod: /llms.txt carries the MPP sessions and signed offers lines");
  ok(/`lightning` charge/.test(llms) && /- Regions: /.test(llms) && /listed on the hosted connector/.test(llms), "prod: /llms.txt carries the Lightning method, the regions line and the hosted sellers.list");
  ok(/Link agent attestation token/.test(llms) && /^Ads: /m.test(llms) && /AWS Marketplace/.test(llms), "prod: /llms.txt carries the Link token perk clause, the ads paragraph and the AWS bill line, so the bound is read with each of them in the text");
  ok(/^Sell to agents: [^\n]* Optional labeled ad: [^\n]*: \/sell\/ads$/m.test(llms), "prod: /llms.txt carries the seller ad on its Sell line, so the bound is read with it too");
  // Bring your own key: the switch is on in this boot, but the line renders
  // only while a tool takes a key (upstreamKeyAnyTool, src/upstream-key.js).
  // This tree lists none, so neither index says anything about own keys; the
  // control is a process with the key fixture, where a tool takes one.
  {
    const { upstreamKeyAnyTool } = await import("../src/upstream-key.js");
    const anyTool = upstreamKeyAnyTool({ ...process.env, UPSTREAM_KEY: "on" });
    const ownKey = /Bring your own key|own key in the|X-Agent402-Upstream-Key|own-key price/i;
    const full = await (await fetch(`${B}/llms-full.txt`)).text();
    ok(anyTool ? /\*\*Bring your own key:\*\*/.test(llms) : !ownKey.test(llms) && !ownKey.test(full), `prod: /llms.txt and /llms-full.txt ${anyTool ? "offer" : "say nothing about"} own keys (a tool takes one: ${anyTool})`);
    const { execFileSync } = await import("node:child_process");
    const fixture = execFileSync(process.execPath, ["--input-type=module", "-e", "const m = await import('./src/upstream-key.js'); process.stdout.write(String(m.upstreamKeyAnyTool({ UPSTREAM_KEY: 'on' })));"], { cwd: ROOT, env: { ...process.env, NODE_ENV: "test", UPSTREAM_KEY: "on", UPSTREAM_KEY_TEST_FIXTURE: "1" }, encoding: "utf8" });
    ok(fixture === "true", `control: with the key fixture a tool takes a key, so the line's switch can turn on (${fixture})`);
  }
  ok(/`AGENT402_CREDITS_KEY` for a prepaid credits key\)/.test(llms), "prod: with credits on sale, the npm server line offers a credits key (not only one already issued)");
  // Credits on sale with the connector sign-in: every agent surface names the
  // card, the connector sign-in first (src/front-door-copy.js).
  {
    const card = cardPaySentence(BASE_URL, { card: true, connector: true });
    ok(card.startsWith(`No wallet? Pay by card: add ${BASE_URL}/mcp/credits as the connector`), "prod: the card sentence names the connector sign-in first");
    const about = await describeOf(B);
    ok(about.lead === frontDoorLead({ mpp: true, card: true }) && about.payByCard === card, "prod: server.describe carries the lead with the card and the connector sign-in");
    ok(String(about.paidAccess || "").startsWith(`${card} From a wallet: every tool`), "prod: server.describe paidAccess names the card path before the wallet");
    const payInfo = await describeOf(B, "payment.info");
    ok(Object.keys(payInfo)[0] === "payByCard" && payInfo.payByCard === card, "prod: payment.info opens with the card path, the connector sign-in first");
    const init = await fetch(`${B}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "front-door-test", version: "0" } } }) });
    const it = await init.text();
    const ir = (init.headers.get("content-type") || "").startsWith("text/event-stream") ? JSON.parse(it.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("")) : JSON.parse(it);
    // CREDITS_CRYPTO is on in this boot, so the method reads "card or crypto (USDC)".
    ok(/\nNo wallet\? Pay by card[^:\n]*: connect [^\n]*\/mcp\/credits instead/.test(ir.result?.instructions || ""), "prod: the hosted initialize instructions name the card sign-in");
    const openapi = await (await fetch(`${B}/openapi.json`)).json();
    ok(String(openapi.info?.description || "").startsWith(`${frontDoorLead({ mpp: true, card: true })} ${card} First call:`), "prod: openapi info.description opens with the lead and the card sentence");
  }
  stopProc();
  // The two offers a stub cannot stand in for: each block's own bytes.
  const { llmsTxt } = await import("../src/seo.js");
  const { setGatewayOffer } = await import("../src/gateway-nanopayments.js");
  const { setBatchOffer } = await import("../src/batch-settlement.js");
  const bytes = () => Buffer.byteLength(llmsTxt(BASE_URL, {}));
  const before = bytes();
  const gwKind = (network) => ({ network, name: "GatewayWalletBatched", version: "1", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", verifyingContract: "0x0077777d7EBA4688BDeF3E311b846F25870A19B9", maxTimeoutSeconds: 604900, minValiditySeconds: 604800 });
  setGatewayOffer(new Map([["base", gwKind("eip155:8453")], ["arc", gwKind("eip155:5042")]]));
  const gateway = bytes() - before;
  setGatewayOffer(new Map());
  setBatchOffer({ networks: ["eip155:8453"] });
  const channels = bytes() - before;
  setBatchOffer({ networks: [] });
  ok(gateway > 300 && channels > 200, `prod: the batched option (${gateway} bytes) and payment channels (${channels} bytes) each render a block`);
  // Production's origin is longer than this boot's: each URL in the text grows by the difference.
  const PROD_ORIGIN = "https://agent402.tools";
  const hostGrowth = (llms.split(BASE_URL).length - 1) * (PROD_ORIGIN.length - BASE_URL.length);
  // The public index clause on each listed chain whose line this boot leaves
  // without it (a chain it does not serve), and CASHCAT beside USDG.
  const indexClause = `; the facilitator that settles it publishes each settlement on its public index (${PROD_ORIGIN}/privacy#public-settlement-index)`;
  const chainLine = (key) => llms.split("\n").find((l) => l.includes(`](/${key}): `)) || "";
  const unindexed = PUBLIC_INDEX_CHAINS.split(",").filter((k) => chainLine(k) && !chainLine(k).includes("public index"));
  const stubGaps = unindexed.length * indexClause.length + (chainLine("robinhood").includes("CASHCAT") ? 0 : " or CASHCAT".length);
  const total = Buffer.byteLength(llms) + hostGrowth + gateway + channels + stubGaps;
  // This measures the tree under test with every switch production can turn
  // on; production's own served file is read by the deploy workflow's
  // surface check, at 16,384.
  ok(total <= LLMS_BOUND - LLMS_HEADROOM, `prod: /llms.txt with every switch on stays at most ${LLMS_BOUND - LLMS_HEADROOM} bytes, ${LLMS_HEADROOM} under its ${LLMS_BOUND}-byte bound (${Buffer.byteLength(llms)} served here, ${total} on production's origin with the batched option, channels and ${unindexed.join(", ") || "no"} public index clause added)`);
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
