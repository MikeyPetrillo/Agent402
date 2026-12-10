// The "Call it directly" snippet on every pack page (/skills/<slug>,
// src/skills.js packSnippetArgs) sends arguments the pack itself accepts:
//   1. every required argument is there with its published example value, and
//      no pack has a required argument without one (the snippet would read "...");
//   2. an optional argument with no example value is left out: no "..." in a
//      boolean, a timestamp or a host list (character-sheet noText, room-types
//      polite and allowHosts, webhook-intake timestamp);
//   3. each value has its schema's type and equals the published example's,
//      the input every pack answers in the catalog sweeps;
//   4. the pack's own pre-payment check (preValidateInput: required keys and the
//      input's shape) passes it, and a boolean argument reads as a boolean.
//
//   node scripts/test-pack-snippets.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { SKILL_PACKS, packSnippetArgs, packClientSnippet } from "../src/skills.js";
import { buildSkillTools } from "../src/tools/skill-runner.js";
import { preValidateInput } from "../src/handler-input.js";
import { readNoText } from "../src/tools/no-text-option.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const defs = new Map(buildSkillTools({ getCatalog: () => ({}) }).map((d) => [d.slug, d]));
ok(defs.size >= SKILL_PACKS.length - 1, `the pack definitions build offline (${defs.size})`);

for (const pack of SKILL_PACKS) {
  const args = packSnippetArgs(pack);
  const def = defs.get(`skill-${pack.slug}`);
  const props = def?.discovery?.inputSchema?.properties || {};
  const example = def?.discovery?.input || {};
  const problems = [];
  for (const a of pack.promptArgs || []) {
    if (a.required && a.substitute === undefined) problems.push(`${a.name} is required and has no example value`);
    if (!a.required && a.substitute === undefined && Object.hasOwn(args, a.name)) problems.push(`${a.name} has no example value and is in the snippet`);
  }
  for (const [k, v] of Object.entries(args)) {
    if (v === "...") problems.push(`${k} reads "..."`);
    const type = props[k]?.type;
    if (type && typeof v !== type) problems.push(`${k} is a ${typeof v}, its schema says ${type}`);
    if (example[k] !== v) problems.push(`${k} differs from the published example`);
  }
  if (def) {
    const refusal = preValidateInput(def, { method: "POST", path: def.route.replace(/^POST /, ""), query: {}, headers: {}, body: { ...args } });
    if (refusal) problems.push(`its own check refuses it: ${refusal.body?.error}`);
  }
  for (const a of pack.promptArgs || []) {
    if (a.type === "boolean" && Object.hasOwn(args, a.name)) {
      try { readNoText({ noText: args[a.name] }); } catch (e) { problems.push(`${a.name} is not a boolean value: ${e.message}`); }
    }
  }
  const snippet = packClientSnippet(`skill-${pack.slug}`, args);
  if (!snippet.includes(JSON.stringify(args))) problems.push("the snippet does not carry its arguments");
  ok(!problems.length, `${pack.slug}: the snippet's arguments pass the pack's own checks${problems.length ? ` (${problems.join("; ")})` : ""}`);
}

// The arguments this test was written for, by name.
const named = (slug) => packSnippetArgs(SKILL_PACKS.find((p) => p.slug === slug) || {});
ok(!("noText" in named("character-sheet")), "character-sheet: noText (optional boolean, no example) is left out");
ok(!("polite" in named("room-types")) && !("allowHosts" in named("room-types")), "room-types: polite and allowHosts are left out");
ok(!("timestamp" in named("webhook-intake")) && "signature" in named("webhook-intake"), "webhook-intake: timestamp is left out, signature is kept");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
