#!/usr/bin/env node
// Model retirement copy is written so it stays true on either side of its date.
//
//   node scripts/test-retirement-copy.js        (offline, no server)
//
// A sentence like "gpt-5-nano while it is served as itself, which ends on
// 2026-12-11" or "served as itself until 2027-01-22" is true the day it ships
// and false (or a stale promise) the day after its date, so every such line
// needed a hand edit after each retirement. The timeless forms state the day a
// mapping starts ("From 2027-01-22 a call naming X is served by Y") or drop the
// date once only the mapping is left ("X is served by Y"). This guard fails on
// the self-expiring phrasings in the public trees: the wiki, docs, every
// README, and the strings of src/ (page modules, llms text, tool descriptions).
// Code comments and the changelog are not read: the changelog is history,
// dated by its own groups.
//
// The check reads no clock, so it can never start failing on its own.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error(`FAIL - ${m}`); } };

const DATE = String.raw`\d{4}-\d{2}-\d{2}`;
// A model id or family name, so "until 2027-01-01" in an unrelated sentence
// (a terms date, a promo window) is not read as model copy.
const MODEL = String.raw`(?:gpt-?\d|\bo[134](?:-|\b)|claude|opus|sonnet|haiku|fable|gemini|llama|qwen|mistral|ministral|grok|deepseek|laguna|mercury|argon|\bmodels?\b|\bids?\b)`;
// One sentence: a period counts as its end only before a space or line end,
// so "GPT-4.1" and "Opus 4.5" stay inside it.
const SAME = String.raw`(?:[^.\n]|\.(?=\S))`;
const RETIRE = String.raw`(?:retires|shuts down|(?:is|are) scheduled to (?:be )?retire(?:d)?|will be (?:retired|shut down))`;
const RULES = [
  { name: "while ... served as itself", re: /\bwhile (?:it|they|each|the id|that id) (?:is|are) (?:still )?served as (?:itself|themselves)\b/i },
  { name: "served as itself until", re: /\bserved as (?:itself|themselves) until\b/i },
  { name: "ends on <date> near a model", re: new RegExp(String.raw`(?:${MODEL}${SAME}{0,100})?\bends? on ${DATE}`, "i"), near: new RegExp(MODEL, "i") },
  { name: "until <date> near a model", re: new RegExp(String.raw`(?:${MODEL}${SAME}{0,100}\buntil ${DATE}|\buntil ${DATE}${SAME}{0,100}${MODEL})`, "i") },
  { name: "retires/shuts down on <date> near a model", re: new RegExp(String.raw`(?:${MODEL}${SAME}{0,100})?\b${RETIRE}\b${SAME}{0,100}\bon ${DATE}`, "i"), near: new RegExp(MODEL, "i") },
];
export function findings(text) {
  const out = [];
  for (const { name, re, near } of RULES) {
    const m = text.match(re);
    if (m && (!near || near.test(m[0]))) out.push({ rule: name, at: m[0].slice(0, 120) });
  }
  return out;
}

// src/: only what a reader can see, the string literals, never a comment.
// Block comments and whole-line comments are dropped; a trailing comment is
// dropped when it follows code punctuation (a URL inside a string keeps its //).
export function servedText(js) {
  return js
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .map((l) => (/^\s*\/\//.test(l) ? "" : l.replace(/([,;{}()\]])\s*\/\/.*$/, "$1")))
    .join("\n");
}

function walk(dir, pick, out = []) {
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (f === "node_modules" || f.startsWith(".")) continue;
    const p = join(dir, f);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, pick, out);
    else if (pick(p)) out.push(p);
  }
  return out;
}

const md = (p) => p.endsWith(".md");
const files = [
  ...walk(join(ROOT, "wiki"), md),
  ...walk(join(ROOT, "docs"), (p) => md(p) || p.endsWith(".txt")),
  join(ROOT, "README.md"),
  ...readdirSync(ROOT).map((d) => join(ROOT, d, "README.md")).filter((p) => existsSync(p)),
  ...walk(join(ROOT, "adapters"), (p) => p.endsWith("README.md")),
  ...walk(join(ROOT, "plugins"), md),
].filter((p, i, a) => a.indexOf(p) === i);
const srcFiles = walk(join(ROOT, "src"), (p) => p.endsWith(".js") && !/[\\/]src[\\/]changelog\.js$/.test(p) && !/[\\/]generated[\\/]/.test(p));

ok(files.some((p) => p.endsWith("LLM-Gateway-Models.md")) && files.some((p) => p.endsWith("LLM-Proxy.md")), "the scan reads the gateway model pages");
ok(srcFiles.some((p) => p.endsWith("llm-gateway-kit.js")) && !srcFiles.some((p) => p.endsWith("changelog.js")), "the scan reads the gateway kit's strings and skips the changelog");

const hits = [];
for (const p of files) for (const f of findings(readFileSync(p, "utf8").replace(/\s+/g, " "))) hits.push(`${relative(ROOT, p)}: ${f.rule}: "${f.at}"`);
for (const p of srcFiles) for (const f of findings(servedText(readFileSync(p, "utf8")))) hits.push(`${relative(ROOT, p)}: ${f.rule}: "${f.at}"`);
for (const h of hits) console.error(`  ${h}`);
ok(hits.length === 0, `no self-expiring retirement wording in ${files.length} markdown files and ${srcFiles.length} src modules (${hits.length} found)`);

// Controls: each old phrasing is caught, each timeless form is not.
const BAD = [
  "gpt-5-nano while it is served as itself, which ends on 2026-12-11",
  "`anthropic/claude-opus-4.5` is served as itself until its upstream expiration on 2027-01-22, then by `anthropic/claude-opus-5.5`.",
  "Each is served as itself until then; from that day a call naming one is served by its successor.",
  "Claude Opus 4.5 is available until 2027-01-22.",
  "OpenAI shuts down GPT-4o on 2027-01-14.",
  "GPT-4o, GPT-4o mini, GPT-4.1 and GPT-4.1 mini are scheduled to be retired upstream on 2027-01-14.",
];
const GOOD = [
  "From 2027-01-22 a call naming `anthropic/claude-opus-4.5` is served by `anthropic/claude-opus-5.5`.",
  "From 2027-01-14, OpenAI's shutdown date for GPT-4o, GPT-4o mini, GPT-4.1 and GPT-4.1 mini, a call naming one is served by its successor.",
  "`openai/gpt-5` and `openai/o3` are served by `openai/gpt-6.1-sol`.",
  "The offer is valid until 2027-01-22.",
  "The trial ends on 2027-01-22.",
];
for (const s of BAD) ok(findings(s).length > 0, `control: caught "${s.slice(0, 60)}"`);
for (const s of GOOD) ok(findings(s).length === 0, `control: timeless form passes "${s.slice(0, 60)}" (${findings(s).map((f) => f.rule).join(", ")})`);
ok(findings(servedText('const a = 1; // served as itself until 2027-01-22\n/* gpt-5 ends on 2026-12-11 */')).length === 0
  && findings(servedText('const d = "gpt-5 is served as itself until then";')).length > 0, "control: comments are skipped, strings are read");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
