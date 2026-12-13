#!/usr/bin/env node
// One evidence scale and one confidence scale across the extraction packs
// (src/evidence-scale.js). A buyer keeps one rule for every pack ("store only
// listed or photo"), so:
//   1. every pack on EVIDENCE_PACKS carries `evidenceScale` (the one scale)
//      in its answer and its published example, and each per-field value it
//      writes carries an `evidence` word on that scale, the same word for the
//      same meaning (read from the page: listed; not stated: not_listed);
//   2. every `confidence` the source writes as a word is on CONFIDENCE_WORDS
//      or "none", in the files of the tools CONFIDENCE_WORD_TOOLS lists; a new
//      file that writes a confidence word fails here until it is listed, and a
//      new word fails until it is on the scale.
//
//   node scripts/test-evidence-scale.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVIDENCE_SCALE, EVIDENCE_WORDS, EVIDENCE_PACKS, statedEvidence, CONFIDENCE_WORDS, CONFIDENCE_NONE, CONFIDENCE_WORD_TOOLS } from "../src/evidence-scale.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

ok(same(EVIDENCE_PACKS, ["room-types", "room-types-batch", "policy-finder"]), `the packs on the evidence scale are listed (${EVIDENCE_PACKS.join(", ")})`);
ok(same(CONFIDENCE_WORDS, ["high", "medium", "low"]) && CONFIDENCE_NONE === "none", "the confidence scale is high, medium, low, with none for no reading");
ok(statedEvidence(true) === "listed" && statedEvidence(false) === "not_listed", "a stated field is listed, an unstated one not_listed");

// Every `evidence` and `confidence` value in an object, with its path.
function* walk(v, path = "") {
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) yield* walk(v[i], `${path}[${i}]`); return; }
  if (!v || typeof v !== "object") return;
  for (const [k, x] of Object.entries(v)) {
    if (k === "evidence" || k === "confidence") yield { key: k, value: x, path: `${path}.${k}` };
    yield* walk(x, `${path}.${k}`);
  }
}
const offScale = (obj) => [...walk(obj)].filter(({ key, value }) => (key === "evidence" ? !EVIDENCE_WORDS.includes(value) : typeof value === "string" && !CONFIDENCE_WORDS.includes(value) && value !== CONFIDENCE_NONE));

// 1. The packs' published examples.
process.env.X402_UPTO_NETWORKS ||= "eip155:8453";
process.env.POLICY_FINDER ||= "on";
const { ALL_SKILL_PACKS } = await import("../src/skills.js");
const roomPack = ALL_SKILL_PACKS.find((p) => p.slug === "room-types");
const roomEx = roomPack?.answerExample;
ok(roomEx && same(roomEx.evidenceScale, EVIDENCE_SCALE), "room-types: the published example carries the one evidence scale");
ok(roomEx && ["resortFee", "parking"].every((t) => roomEx[t]?.evidence === statedEvidence(roomEx[t].state !== "not_on_this_page")), `room-types: each term in the example carries its evidence word (${JSON.stringify([roomEx?.resortFee, roomEx?.parking])})`);
ok(roomEx && roomEx.rows.every((r) => Object.values(r.features || {}).every((f) => EVIDENCE_WORDS.includes(f.evidence))), "room-types: every feature in the example carries an evidence word on the scale");
ok(roomEx && offScale(roomEx).length === 0, `room-types: no evidence or confidence word off the scales (${JSON.stringify(offScale(roomEx || {}))})`);
const { roomTypesBatchDef } = await import("../src/tools/room-types-multi.js");
const batch = roomTypesBatchDef({ perPageUsd: 0.05, packDef: { discovery: { input: { url: "https://x.example/r" }, inputSchema: { properties: {} }, output: { example: roomEx } } }, runOne: async () => ({}) });
ok(same(batch.discovery.output.example.evidenceScale, EVIDENCE_SCALE) && offScale(batch.discovery.output.example).length === 0, "room-types-batch: the published example carries the one evidence scale, every word on it");
const multiSrc = readFileSync(new URL("../src/tools/room-types-multi.js", import.meta.url), "utf8");
ok(/const answer = \{[\s\S]*?evidenceScale: EVIDENCE_SCALE,[\s\S]*?\};/.test(multiSrc), "room-types-batch: the answer it builds carries the one evidence scale");
const roomSrc = readFileSync(new URL("../src/tools/room-rows.js", import.meta.url), "utf8");
ok(/resortFee: withEvidence\(/.test(roomSrc) && /parking: withEvidence\(/.test(roomSrc) && /evidenceScale: EVIDENCE_SCALE/.test(roomSrc), "room-types: the answer's terms are given their evidence word and the answer the scale");
const { POLICY_FINDER_TOOL } = await import("../src/tools/policy-finder-kit.js");
const pfEx = POLICY_FINDER_TOOL.discovery.output.example;
ok(same(pfEx.evidenceScale, EVIDENCE_SCALE), "policy-finder: the published example carries the one evidence scale");
ok(Object.values(pfEx.current).every((f) => f.evidence === statedEvidence(f.state === "posted")), `policy-finder: every current field in the example carries the evidence its state means (${Object.entries(pfEx.current).map(([k, f]) => `${k}:${f.state}/${f.evidence}`).join(", ")})`);
// The answer path: chooseCurrent writes the word for posted, unposted and conflicting fields.
const T = await import("../src/tools/policy-finder-text.js");
const page = { url: "https://x.example/policies", status: "current", window: {}, family: "policies" };
const page2 = { url: "https://x.example/faq", status: "current", window: {}, family: "faq" };
const cands = [
  ...T.fieldsOnPage(["Check-in after 4 pm."], page.url, ["checkIn"]),
  ...T.fieldsOnPage(["Pets are welcome for $15 per night."], page.url, ["pets"]),
  ...T.fieldsOnPage(["Guests must be 21 years or older."], page.url, ["minimumAge"]),
  ...T.fieldsOnPage(["Guests must be 18 years or older."], page2.url, ["minimumAge"]),
];
const cur = T.chooseCurrent(cands, [page, page2], ["checkIn", "pets", "minimumAge", "parking"], "2026-12-12", { complete: true, policyPageRead: true }).current;
ok(cur.checkIn.evidence === "listed" && cur.pets.evidence === "listed" && cur.parking.state === "not_posted" && cur.parking.evidence === "not_listed",
  `policy-finder: a posted field is listed and an unposted one not_listed (${JSON.stringify({ checkIn: cur.checkIn.evidence, pets: cur.pets.evidence, parking: [cur.parking.state, cur.parking.evidence] })})`);
ok(cur.minimumAge.conflict === true && cur.minimumAge.evidence === "listed", `policy-finder: a field two pages state differently is listed, with its conflict (${JSON.stringify(cur.minimumAge)})`);
const partialCur = T.chooseCurrent([], [page], ["parking"], "2026-12-12", { complete: false, policyPageRead: false }).current;
ok(partialCur.parking.state === "not_on_pages_read" && partialCur.parking.evidence === "not_listed", "policy-finder: a field not on the pages read is not_listed (its state says where it looked)");
const pfSrc = readFileSync(new URL("../src/tools/policy-finder-kit.js", import.meta.url), "utf8");
ok(/evidenceScale: EVIDENCE_SCALE,/.test(pfSrc), "policy-finder: the answer it builds carries the one evidence scale");

// 2. Every confidence word the source writes, and the tools that write one.
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const files = [];
(function list(dir) { for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) { if (n !== "generated") list(p); } else if (n.endsWith(".js")) files.push(p); } })(SRC);
// A coin search names how a symbol matched under this key: a match kind, not a reading's certainty (a pinned public shape).
const NOT_A_CONFIDENCE = { "tools/crypto-markets-kit.js": ["exact"] };
const WORD_RE = /\bconfidence"?\s*(?::|===|!==|=)\s*"([A-Za-z_ -]+)"/g;
const WRITERS = { "tools/image-describe-kit.js": "image-describe", "tools/named-entities-kit.js": "named-entities", "tools/official-site-kit.js": "official-site", "tools/room-rows.js": "room-types", "skills.js": "room-types",
  // The rule image-describe's `overall` and the room types pack's photo answer share.
  "tools/photo-overall.js": ["image-describe", "room-types"] };
const off = [], unlisted = [];
for (const f of files) {
  const rel = f.slice(SRC.length);
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(WORD_RE)) {
    if (m[1] === "number" || m[1] === "string") continue; // a typeof comparison
    if ((NOT_A_CONFIDENCE[rel] || []).includes(m[1])) continue;
    if (!CONFIDENCE_WORDS.includes(m[1]) && m[1] !== CONFIDENCE_NONE) off.push(`${rel}: ${m[1]}`);
    if (!WRITERS[rel] || ![WRITERS[rel]].flat().every((t) => CONFIDENCE_WORD_TOOLS.includes(t))) unlisted.push(rel);
  }
}
ok(off.length === 0, `every confidence word in the source is on the scale (${off.join(", ") || "none off"})`);
ok(unlisted.length === 0, `every file that writes a confidence word belongs to a tool on CONFIDENCE_WORD_TOOLS (${[...new Set(unlisted)].join(", ") || "all listed"})`);
// The tools' own published examples.
const { IMAGE_DESCRIBE_TOOLS } = await import("../src/tools/image-describe-kit.js");
const { NAMED_ENTITY_TOOLS } = await import("../src/tools/named-entities-kit.js");
const { OFFICIAL_SITE_TOOLS } = await import("../src/tools/official-site-kit.js");
const word = [...IMAGE_DESCRIBE_TOOLS, ...NAMED_ENTITY_TOOLS, ...OFFICIAL_SITE_TOOLS];
const exOff = word.flatMap((t) => offScale(t.discovery?.output?.example || {}).map((x) => `${t.slug}${x.path}=${x.value}`));
const exWords = word.flatMap((t) => [...walk(t.discovery?.output?.example || {})].filter((x) => x.key === "confidence" && typeof x.value === "string"));
ok(exWords.length >= 3 && exOff.length === 0, `the confidence-word tools' examples write words on the scale (${exWords.length} words; off: ${exOff.join(", ") || "none"})`);
ok(word.every((t) => CONFIDENCE_WORD_TOOLS.includes(t.slug)), `each of those tools is listed (${word.map((t) => t.slug).join(", ")})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
