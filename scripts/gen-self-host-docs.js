// Generate what a self-hoster starts from, out of the same tables the server
// reads:
//   .env.example                     a short, ordered starter file: what boots
//                                    free mode, then paid mode, then each
//                                    optional rail, then the keys tools need.
//   wiki/Self-Hosting-Variables.md   the "Payment rails and their switches"
//                                    table (between the self-host:rails marks).
//   wiki/Self-Hosting.md             the "Which tools need what" tables
//                                    (between the self-host:tools marks).
//
//   node scripts/gen-self-host-docs.js           print what would change
//   node scripts/gen-self-host-docs.js --write   write the three files
//   node scripts/gen-self-host-docs.js --check   exit 1 when any is stale
//
// Sources: docs/configuration.json (each variable's purpose line; a variable
// is added there first), src/rail-switches.js (the rails and the variables
// that turn each on) and src/tool-requirements.js (what a listed tool needs,
// and which tools a switch adds). scripts/test-self-host-docs.js fails on a
// stale file, on a starter variable the reference does not list, and on a
// starter file that does not boot free mode as written.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RAIL_SWITCHES } from "../src/rail-switches.js";
import { TOOL_REQUIREMENTS, SWITCHED_TOOLS } from "../src/tool-requirements.js";

// A requirement's words as a table cell: a variable name and a bare route path
// (such as /v1) are set as code, the way the rest of the page writes them. Text
// already in code is left as it is.
const asCode = (text) => String(text).split(/(`[^`]*`)/).map((part) => (part.startsWith("`") ? part : part.replace(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g, "`$1`").replace(/(^|[\s(])(\/[a-z0-9][\w/.-]*)/g, "$1`$2`"))).join("");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_EXAMPLE_PATH = join(ROOT, ".env.example");
export const WIKI_VARIABLES_PATH = join(ROOT, "wiki", "Self-Hosting-Variables.md");
export const WIKI_SELF_HOSTING_PATH = join(ROOT, "wiki", "Self-Hosting.md");
const CONFIG = JSON.parse(readFileSync(join(ROOT, "docs", "configuration.json"), "utf8"));

/** A variable's purpose line from the reference; throws for one it lacks. */
export function purposeOf(name, vars = CONFIG.vars) {
  const p = vars[name];
  if (typeof p !== "string" || !p.trim()) throw new Error(`${name} has no line in docs/configuration.json (add it there first)`);
  return p.trim();
}
/** The purpose's first sentence: the starter file stays short, and the whole
 *  line is in docs/configuration.md. */
export function firstSentence(text) {
  const t = String(text).trim();
  // The first break (a period or a colon before a capital or a bracket) that
  // does not fall inside an open bracket: "(unset: WALLET_ADDRESS)" is one
  // thought, and cutting it at its colon left "(unset." in the starter file.
  const breaks = /[.:](?=\s+[A-Z(]|$)/g;
  for (let m = breaks.exec(t); m; m = breaks.exec(t)) {
    const head = t.slice(0, m.index + 1);
    const open = (head.match(/\(/g) || []).length - (head.match(/\)/g) || []).length;
    if (open === 0) return head.replace(/:$/, ".");
  }
  return t.replace(/:$/, ".");
}

// The starter file's first two sections, in the order an operator meets
// them. [name, value, set]: `set` writes the line live, anything else is a
// comment to uncomment. A value is a safe example, never a credential.
export const STARTER_BOOT = Object.freeze([
  ["FREE_MODE", "true", true],
  ["PORT", "3000", true],
  ["AGENT402_DATA_DIR", "./data"],
  ["BASE_URL", "https://tools.example.com"],
  ["TRUST_PROXY_HOPS", "1"],
  ["AGENT402_OPERATOR_TOKEN", ""],
]);
export const STARTER_PAID = Object.freeze([
  ["WALLET_ADDRESS", ""],
  ["NETWORK", "base-sepolia"],
  ["CDP_API_KEY_ID", ""],
  ["CDP_API_KEY_SECRET", ""],
  ["FACILITATOR_URL", ""],
  ["POW_SECRET", ""],
  ["PAYMENT_NETWORKS", "base,solana"],
  ["SOLANA_WALLET_ADDRESS", ""],
  ["STELLAR_WALLET_ADDRESS", ""],
  ["ALGORAND_WALLET_ADDRESS", ""],
  ["OPERATOR_NAME", "ExampleTools"],
  ["OPERATOR_SITE_NAME", "ExampleTools"],
  ["OPERATOR_CONTACT_EMAIL", "ops@example.com"],
  ["SECURITY_CONTACT_EMAIL", "security@example.com"],
  ["OPERATOR_TERMS_URL", "https://example.com/terms"],
  ["OPERATOR_PRIVACY_URL", "https://example.com/privacy"],
  ["OPERATOR_REFUND_URL", "https://example.com/refunds"],
  ["TOOL_OVERRIDES_FILE", "./tool-overrides.json"],
  ["OPERATOR_TOOLS_DIR", "./my-tools"],
]);
export const STARTER_INFRA = Object.freeze([
  ["REDIS_URL", ""],
  ["STATE_DATABASE_URL", ""],
  ["ANALYTICS_DATABASE_URL", ""],
  ["RENDER_WORKER_URL", ""],
  ["RENDER_WORKER_TOKEN", ""],
]);
/** Example values for the switches the tables name; every other is blank. */
const EXAMPLE = Object.freeze({
  BNB_RAIL: "on", GATEWAY_NANOPAYMENTS: "on", GATEWAY_NANOPAYMENT_NETWORKS: "arc,base", X402_BATCH_SETTLEMENT_NETWORKS: "eip155:8453",
  MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", CREDITS_SALES: "on", TEMPO_RELAY: "off",
  BATCH_JOBS: "on", FORM_INBOX: "on", TRANSCRIBE_LONG: "on", OPENROUTER_TTS_ENABLED: "true", X402_UPTO_NETWORKS: "all",
  KALSHI_TOOLS: "on", RUGCHECK_TOOLS: "on", CONTRACTOR_REPORT: "on", STOCK_DATA_PROVIDER: "databento",
});

const wrap = (text, width = 76) => {
  const out = [];
  let line = "";
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + w.length > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.map((l) => `# ${l}`);
};
const rule = (title) => [`# ${"-".repeat(74)}`, `# ${title}`, `# ${"-".repeat(74)}`];

/** The starter file's text. Every variable appears once, with the reference's
 *  purpose line above it. */
export function envExampleText(vars = CONFIG.vars) {
  const seen = new Set();
  const entry = ([name, value = "", live = false]) => {
    if (seen.has(name)) return [];
    seen.add(name);
    return [...wrap(firstSentence(purposeOf(name, vars))), `${live ? "" : "# "}${name}=${value}`, ""];
  };
  const L = [
    "# Agent402 starter settings. Copy to .env, edit, then load it one of these ways:",
    "#   node --env-file=.env src/server.js        (Node reads the file; npm start does not)",
    "#   docker run --env-file .env -p 3000:3000 agent402",
    "#   or set the same names as your platform's service variables.",
    "# One NAME=value per line, no quotes, no spaces around the equals sign: both",
    "# loaders read it that way. Never commit your .env.",
    "#",
    "# This file is generated: node scripts/gen-self-host-docs.js --write. It is the",
    "# short list a new server needs, in order. Every variable the server reads is",
    "# in docs/configuration.md.",
    "",
    ...rule("1. Boot in free mode: these two lines are enough"),
    "",
    ...STARTER_BOOT.flatMap(entry),
    ...rule("2. Paid mode: comment FREE_MODE out above, then set these"),
    "# A wallet address and a facilitator are the minimum. NETWORK=base-sepolia with",
    "# no facilitator set boots on the public testnet facilitator, so you can try",
    "# paid mode before any real money moves; NETWORK=base needs the CDP key pair or",
    "# FACILITATOR_URL.",
    "",
    ...STARTER_PAID.flatMap(entry),
    ...rule("3. Optional payment rails: each is off until its switch is set"),
    "# The boot log lists every rail as on, or off with the names it still needs.",
    "",
    ...RAIL_SWITCHES.filter((r) => !["x402", "pow"].includes(r.id)).flatMap((r) => {
      const names = [...r.variables, ...r.also].filter((n) => !seen.has(n));
      if (!names.length) return [`# ${r.name}: every setting it reads is above.`, ""];
      return [`# ${r.name}. ${r.setup}`, ...names.flatMap((n) => entry([n, EXAMPLE[n] || ""]))];
    }),
    ...rule("4. Keys and switches tools need"),
    "# A listed tool whose key is missing answers a free 503 and the boot log",
    "# names it; a tool behind a switch is not listed until the switch is set.",
    "",
    ...TOOL_REQUIREMENTS.filter((r) => r.kind === "key").flatMap((r) => r.needs.split(/ or /).map((n) => n.trim()).filter((n) => /^[A-Z0-9_]+$/.test(n)).flatMap((n) => entry([n, ""]))),
    ...SWITCHED_TOOLS.flatMap((s) => {
      const names = s.needs.filter((n) => !seen.has(n));
      return names.length ? [`# Lists: ${s.slugs.join(", ")}.`, ...names.flatMap((n) => entry([n, EXAMPLE[n] || ""]))] : [];
    }),
    ...rule("5. Optional infrastructure"),
    "",
    ...STARTER_INFRA.flatMap(entry),
  ];
  while (L[L.length - 1] === "") L.pop();
  return `${L.join("\n")}\n`;
}

/** Every variable the starter file names, in order. */
export function starterVariables() {
  return [...envExampleText().matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
}

const code = (n) => `\`${n}\``;
/** The rails table for wiki/Self-Hosting-Variables.md. */
export function railsTableText() {
  return [
    "| Rail | Set to turn it on | Also reads | Notes | Page |",
    "|---|---|---|---|---|",
    ...RAIL_SWITCHES.map((r) => `| ${r.name} | ${r.variables.map(code).join(", ")} | ${r.also.map(code).join(", ") || "none"} | ${r.setup.replace(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+(?:=[a-z]+)?)\b/g, "`$1`")} | [[${r.wiki.replace(/-/g, " ")}]] |`),
  ].join("\n");
}

const MODEL_TOOLS = "every model-backed tool: the `/v1` tiers, the report products, and the image, speech, transcription, embedding and summary tools";
/** The two tool tables for wiki/Self-Hosting.md. */
export function toolsTablesText() {
  const hosted = SWITCHED_TOOLS.filter((s) => s.hosted), other = SWITCHED_TOOLS.filter((s) => !s.hosted);
  const row = (s) => `| ${s.slugs.map(code).join(", ")} | ${s.needs.map(code).join(", ")} | ${s.remark ? s.remark.replace(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+(?:=[a-z]+)?)\b/g, "`$1`") : ""} |`;
  return [
    "**Listed, and need something of yours to run.** These stay in the catalog. Without what they need, the boot log names them, `/api/find` and `/api/route` mark them `available: false`, and the search and browser tools answer a free 503 ahead of every payment gate (no 402 is sent for them).",
    "",
    "| Tools | Need | How |",
    "|---|---|---|",
    ...TOOL_REQUIREMENTS.map((r) => `| ${r.slugs ? r.slugs.map(code).join(", ") : MODEL_TOOLS} | ${asCode(r.needs)} | ${asCode(r.remedy)} |`),
    "",
    `**Not listed until a switch or key is set.** The hosted service sets these and a bare self-host does not: the tools in the first table are the whole difference between the two catalogs.`,
    "",
    "| Tools | Set | Notes |",
    "|---|---|---|",
    ...hosted.map(row),
    "",
    "Off on the hosted service too, and listed the same way when you set them:",
    "",
    "| Tools | Set | Notes |",
    "|---|---|---|",
    ...other.map(row),
  ].join("\n");
}

/** `text` with the block between `<!-- name -->` and `<!-- /name -->` replaced. */
export function withBlock(text, name, body) {
  const open = `<!-- ${name} -->`, close = `<!-- /${name} -->`;
  const a = text.indexOf(open), b = text.indexOf(close);
  if (a < 0 || b < a) throw new Error(`the marks ${open} and ${close} are not in the page`);
  return `${text.slice(0, a + open.length)}\n${body}\n${text.slice(b)}`;
}

/** [path, text] for every generated file. */
export function generated() {
  return [
    [ENV_EXAMPLE_PATH, envExampleText()],
    [WIKI_VARIABLES_PATH, withBlock(readFileSync(WIKI_VARIABLES_PATH, "utf8"), "self-host:rails", railsTableText())],
    [WIKI_SELF_HOSTING_PATH, withBlock(readFileSync(WIKI_SELF_HOSTING_PATH, "utf8"), "self-host:tools", toolsTablesText())],
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const mode = process.argv[2] || "";
  const stale = generated().filter(([path, text]) => { let now = ""; try { now = readFileSync(path, "utf8"); } catch { /* absent */ } return now !== text; });
  if (mode === "--write") {
    for (const [path, text] of stale) { writeFileSync(path, text); console.log(`wrote ${path}`); }
    if (!stale.length) console.log("nothing to write: every file is current");
  } else if (mode === "--check") {
    for (const [path] of stale) console.error(`stale: ${path} (run node scripts/gen-self-host-docs.js --write)`);
    process.exit(stale.length ? 1 : 0);
  } else {
    for (const [path, text] of stale) console.log(`--- ${path}\n${text}`);
    if (!stale.length) console.log("every file is current");
  }
}
