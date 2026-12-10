// scripts/test-repeat-use-shapes.js
// A repeat-use tool (src/repeat-use-tools.js) never changes its answer's shape
// in place: a buyer's software that calls it on a schedule reads fixed field
// names and types. Each one's published example is pinned here, field by
// field (path and type), with its route, in scripts/repeat-use-shapes.json.
//
//   node scripts/test-repeat-use-shapes.js          check (CI)
//   node scripts/test-repeat-use-shapes.js --write  pin a slug newly added to
//                                                   the list; never rewrites a
//                                                   pinned entry
//
// A pinned shape that differs fails. The way to change it is a NEW route
// (for example /api/v2/<slug>) with its own entry, the old route kept as it
// is; a slug leaves the list only by an owner decision, edited in both files.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync } from "node:fs";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";

const FILE = new URL("./repeat-use-shapes.json", import.meta.url);
const WRITE = process.argv.includes("--write");

const kits = await Promise.all([
  import("../src/tools/derivatives-kit.js").then((m) => m.DERIVATIVES_TOOLS),
  import("../src/tools/signal-feed-kit.js").then((m) => m.SIGNAL_FEED_TOOLS),
  import("../src/tools/cdp-kit.js").then((m) => m.CDP_TOOLS),
  import("../src/tools/crypto-kit.js").then((m) => m.CRYPTO_TOOLS),
  import("../src/tools/crypto-markets-kit.js").then((m) => m.CRYPTO_MARKETS_TOOLS),
  import("../src/tools/solana-intel-kit.js").then((m) => m.SOLANA_INTEL_TOOLS),
  import("../src/tools/llm-gateway-kit.js").then((m) => m.LLM_GATEWAY_TOOLS),
]);
const defs = kits.flat().filter((t) => t && typeof t.slug === "string" && typeof t.route === "string");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
/** { path: type } for every field of an example, arrays read by their first item. */
export function shapeOf(v, p = "", out = {}) {
  if (p) out[p] = typeOf(v);
  if (Array.isArray(v)) { if (v.length) shapeOf(v[0], `${p}[]`, out); }
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) shapeOf(x, p ? `${p}.${k}` : k, out);
  return out;
}
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const pinned = JSON.parse(readFileSync(FILE, "utf8"));
const tools = pinned.tools || {};
const current = {};
for (const slug of REPEAT_USE_SLUGS) {
  const matches = defs.filter((t) => t.slug === slug);
  ok(matches.length === 1, `${slug}: one catalog definition (found ${matches.length})`);
  const def = matches[0];
  const ex = def?.discovery?.output?.example;
  ok(ex && typeof ex === "object" && !Array.isArray(ex), `${slug}: a published example to pin`);
  if (def && ex) current[slug] = { route: def.route, fields: sorted(shapeOf(ex)) };
}

let added = 0;
for (const slug of REPEAT_USE_SLUGS) {
  const now = current[slug];
  if (!now) continue;
  const was = tools[slug];
  if (!was) {
    if (WRITE) { tools[slug] = now; added++; console.log(`pinned ${slug}`); continue; }
    ok(false, `${slug}: not pinned yet (run node scripts/test-repeat-use-shapes.js --write)`);
    continue;
  }
  ok(was.route === now.route, `${slug}: route unchanged (${was.route})`);
  const keys = new Set([...Object.keys(was.fields), ...Object.keys(now.fields)]);
  const diff = [...keys].filter((k) => was.fields[k] !== now.fields[k]).map((k) => `${k}: ${was.fields[k] ?? "absent"} -> ${now.fields[k] ?? "absent"}`);
  ok(diff.length === 0, `${slug}: answer shape unchanged${diff.length ? ` (${diff.slice(0, 6).join("; ")}). A repeat-use route's shape changes only through a new versioned route; keep this one as it is` : ""}`);
}
for (const slug of Object.keys(tools)) ok(REPEAT_USE_SLUGS.includes(slug), `${slug}: pinned and still on the repeat-use list (a slug leaves only by an owner decision, edited in both files)`);

if (WRITE && added) {
  writeFileSync(FILE, JSON.stringify({ ...pinned, tools: Object.fromEntries(Object.entries(tools).sort(([a], [b]) => (a < b ? -1 : 1))) }, null, 2) + "\n");
  console.log(`wrote ${added} new pin(s); existing pins are never rewritten`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
