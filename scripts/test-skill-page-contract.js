// /skills/<slug> renders a pack's full workflow contract: title, its page lead,
// when-to-use line and every workflow step (packPageCopy: the page's short copy,
// else the pack's tagline, useCase and workflow), every tool in the pack (each
// linked to its /tools/<slug> page with name + price + route), the installable
// npx command, and the copy-paste claudePrompt. This is the page an agent maintainer lands
// on after `/api/find` recommends a pack — if any section is silently dropped
// in a future refactor (template change, conditional that filters by some
// flag, accidental slice), the pack becomes unusable from the browser even
// though /api/skill-packs.json still serves it.
//
// This test boots FREE_MODE, walks every SKILL_PACKS entry, fetches
// /skills/<slug>, and asserts the rendered HTML carries:
//
//   1. Title + page lead + when-to-use strings.
//   2. Every page workflow step text appears (escaped). A future refactor that
//      truncates the workflow list (e.g. only renders the first 3 steps)
//      shows here as a missing step.
//   3. Every toolSlug appears linked to /tools/<slug>.
//   4. The install command + claudePrompt copy box are present (the actionable
//      payoff of the page).
//   5. JSON-LD HowTo block is present — search/LLM crawlers consume it.
//
// We also assert a negative: /skills/<unknown-slug> returns 404, so a future
// refactor that always-renders an empty pack page also fails here.
//
//   node scripts/test-skill-page-contract.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SKILL_PACKS, packPageCopy } from "../src/skills.js";
import { attributionTailOf } from "../src/data-attribution.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Mirror src/skills.js esc() (src/ledger-chrome.js): escape &, <, >, " and '.
// Re-implemented here (instead of imported) so the test stays self-contained,
// and so a future divergence in escape behavior surfaces as a test failure on
// the first pack that has any of these characters in a rendered string.
const esc = (s) =>
  String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Port 0, read back (scripts/lib/boot-server.js): a fixed port collides with
// another suite's when lanes run side by side (scripts/test-port-hygiene.js).
const srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  ok(SKILL_PACKS.length > 0, `source: SKILL_PACKS is non-empty (${SKILL_PACKS.length} packs)`);

  // Walk every pack — render contract should hold for all of them. If one
  // breaks (e.g. a missing field or a bad esc on some specific string), it
  // surfaces by name.
  // The attribution run each pack's own catalog text ends with (the sources
  // its tools serve; test-bazaar-descriptions derives it from the tools).
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const packTail = new Map((pricing.endpoints || []).filter((e) => e.category === "skill-pack").map((e) => [e.slug.replace(/^skill-/, ""), attributionTailOf(e.description || "")]));
  let attributedPages = 0;
  let perPackPass = 0;
  for (const pack of SKILL_PACKS) {
    const res = await fetch(`${BASE}/skills/${pack.slug}`);
    if (res.status !== 200) { fail(`/skills/${pack.slug} → ${res.status}`); break; }
    const html = await res.text();

    if (!html.includes(esc(pack.title))) { fail(`/skills/${pack.slug} missing title (${pack.title})`); break; }
    const copy = packPageCopy(pack);
    if (!html.includes(esc(copy.lead))) { fail(`/skills/${pack.slug} missing its lead`); break; }
    if (!html.includes(esc(copy.use))) { fail(`/skills/${pack.slug} missing its when-to-use line`); break; }

    // Every page workflow step must appear (esc-encoded). The renderer iterates
    // the steps into <li> entries; a future slice/filter regression surfaces here.
    for (const step of copy.steps) {
      if (!html.includes(esc(step))) { fail(`/skills/${pack.slug} missing workflow step: ${step.slice(0, 80)}`); break; }
    }

    // Every tool the pack lists must be linked to its tool page.
    for (const slug of pack.toolSlugs) {
      if (!html.includes(`href="/tools/${esc(slug)}"`)) { fail(`/skills/${pack.slug} missing tool link to /tools/${slug}`); break; }
    }

    // Route labels must resolve. A catalog value missing `.route` used to
    // stringify as the literal "undefined" next to extract/meta/render.
    if (html.includes('class="route">undefined<')) {
      fail(`/skills/${pack.slug} renders literal "undefined" as a tool route`);
      break;
    }

    if (!html.includes("claude mcp add agent402")) { fail(`/skills/${pack.slug} missing install command`); break; }
    if (!html.includes(esc(pack.claudePrompt))) { fail(`/skills/${pack.slug} missing claudePrompt copy box`); break; }
    if (!html.includes("application/ld+json") || !html.includes('"HowTo"')) { fail(`/skills/${pack.slug} missing JSON-LD HowTo`); break; }

    // The pack's attribution sentences, under its tool list.
    const tail = packTail.get(pack.slug);
    if (tail) {
      if (!html.includes(`>${esc(tail)}</p>`)) { fail(`/skills/${pack.slug} missing the attribution its sources require: ${tail}`); break; }
      attributedPages++;
    }

    perPackPass++;
  }
  ok(attributedPages >= 10, `every pack whose tools need an attribution shows it (${attributedPages} packs)`);
  ok(perPackPass === SKILL_PACKS.length, `every skill pack renders the full contract (${perPackPass}/${SKILL_PACKS.length})`);

  // Negative: an unknown slug must 404, not render an empty pack. A regression
  // that defaults to rendering the first pack (or an empty shell) would
  // silently degrade the page; this guards it.
  const unknown = await fetch(`${BASE}/skills/this-pack-does-not-exist-zzz`);
  ok(unknown.status === 404, `/skills/<unknown> → 404 (got ${unknown.status})`);

  console.log(`\n${pass} passed (walked ${SKILL_PACKS.length} packs)`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
