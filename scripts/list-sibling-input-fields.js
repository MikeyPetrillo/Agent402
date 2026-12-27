// Lists sibling tools whose MAIN input field is named differently.
//
// A caller that has used csv-to-json (`csv`) reaches for the same name on
// csv-lint (`text`): the same kind of content under two names inside one
// family. This prints, for every family of tools, the main input field of each
// member (the first required string field of its published input schema, or
// its first string field when none is required), and marks the members a
// sibling's name does not already reach through the accepted names in
// src/input-aliases.js. Read it when adding a tool to a family, and before
// adding a name to PARAM_ALIASES.
//
//   node scripts/list-sibling-input-fields.js            every family with two names or more
//   node scripts/list-sibling-input-fields.js --open     only the members a sibling's name does not reach
//   TARGET_URL=http://localhost:4321 node scripts/list-sibling-input-fields.js   a server already running
//
//   node scripts/list-sibling-input-fields.js --category  also group by catalog category ([encoding], [text])
//
// Families: tools sharing a slug's first word (csv-*, json-*, html-*), and
// tools sharing its last word (*-to-json, *-validate). Reads /openapi.json
// from a booted free-mode server (the real catalog); a report, never a gate.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

const OPEN_ONLY = process.argv.includes("--open");
const BY_CATEGORY = process.argv.includes("--category");
const target = process.env.TARGET_URL || "";
const srv = target ? null : await bootServer({ stores: "sibling-input-fields", env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", X402_SYNC_ON_START: "false" } });
let doc;
try {
  doc = await (await fetch(`${target || srv.url}/openapi.json`)).json();
} finally {
  if (srv) await srv.stop();
}

// One row per tool: its slug, its main field and the other names accepted for it.
const tools = new Map();
for (const [path, ops] of Object.entries(doc.paths || {})) {
  const m = /^\/api\/([a-z0-9-]+)$/.exec(path);
  if (!m) continue;
  for (const op of Object.values(ops)) {
    if (!op || typeof op !== "object") continue;
    const body = op.requestBody?.content?.["application/json"]?.schema;
    const props = body?.properties || Object.fromEntries((op.parameters || []).filter((p) => p.in === "query").map((p) => [p.name, p.schema || {}]));
    const required = body ? (body.required || []) : (op.parameters || []).filter((p) => p.in === "query" && p.required).map((p) => p.name);
    const isString = (k) => (props[k]?.type ?? "string") === "string";
    const main = required.find(isString) || Object.keys(props).find(isString);
    if (!main || tools.has(m[1])) continue;
    tools.set(m[1], { slug: m[1], category: op.tags?.[0] || "", main, required: required.includes(main), declared: new Set(Object.keys(props)), accepts: new Set(op["x-agent402-input-aliases"]?.[main] || []) });
  }
}

const families = new Map();
const join = (key, t) => { if (!families.has(key)) families.set(key, []); families.get(key).push(t); };
for (const t of tools.values()) {
  const words = t.slug.split("-");
  if (BY_CATEGORY && t.category) join(`[${t.category}]`, t);
  if (words.length < 2) continue;
  join(`${words[0]}-*`, t);
  join(`*-${words[words.length - 1]}`, t);
}

let groups = 0, open = 0;
for (const [family, members] of [...families].sort((a, b) => a[0].localeCompare(b[0]))) {
  const names = new Set(members.map((t) => t.main));
  if (members.length < 2 || names.size < 2) continue;
  // A member is open when a sibling's main name is neither its own, nor
  // accepted for it, nor a field it declares for something else.
  const rows = members.map((t) => ({ ...t, missing: [...names].filter((n) => n !== t.main && !t.accepts.has(n) && !t.declared.has(n)) }));
  const anyOpen = rows.some((r) => r.missing.length);
  if (OPEN_ONLY && !anyOpen) continue;
  groups++;
  console.log(`\n${family}  (${[...names].join(", ")})`);
  for (const r of rows.sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (OPEN_ONLY && !r.missing.length) continue;
    if (r.missing.length) open++;
    console.log(`  ${r.slug.padEnd(34)} ${r.main}${r.required ? "" : " (optional)"}${r.missing.length ? `   not reached by: ${r.missing.join(", ")}` : ""}`);
  }
}
console.log(`\n${groups} families with two names or more for the main field; ${open} members a sibling's name does not reach.`);
