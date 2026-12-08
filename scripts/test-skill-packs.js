// Skill-pack invariants — guards against the silent failure mode where a pack
// references a tool slug that's been renamed or removed from the catalog. When
// that happens the HTML page shows "tool not currently in catalog" and the MCP
// prompt instructs the agent to call_tool a slug that 404s — neither of which
// breaks at boot time. This test catches the drift in CI.
//
// Boots a FREE_MODE server (same pattern as scripts/test-all.js), pulls
// /api/pricing for the live slug truth, then asserts every pack's toolSlugs
// resolve, required fields are present, substitution actually substitutes,
// and prompt rendering succeeds end-to-end.
//
//   node scripts/test-skill-packs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SKILL_PACKS, buildPromptMessages, STOCK_TRIMMED_PACK_SLUGS, packServedInFull } from "../src/skills.js";
import { PACK_STEPS, __test as runnerTest } from "../src/tools/skill-runner.js";
const { getStepConfig } = runnerTest;
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const fail = (m) => { console.error("FAIL:", m); proc.kill("SIGKILL"); process.exit(1); };
let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Port 0, read back (scripts/lib/boot-server.js): a fixed port collides with
// another suite's when lanes run side by side (scripts/test-port-hygiene.js).
const srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  // 1. Live catalog slug truth.
  const pricing = await fetch(`${BASE}/api/pricing`).then((r) => r.json());
  const catalogSlugs = new Set((pricing.endpoints || []).map((e) => e.slug));
  ok(catalogSlugs.size > 100, `catalog has >100 slugs (got ${catalogSlugs.size})`);

  // 2. Every pack has the required public shape.
  for (const pack of SKILL_PACKS) {
    ok(typeof pack.slug === "string" && /^[a-z0-9-]+$/.test(pack.slug), `${pack.slug}: slug is kebab-case`);
    ok(pack.title && pack.tagline && pack.useCase, `${pack.slug}: title/tagline/useCase present`);
    // A pack listed without its stock step (src/skills.js STOCK_TRIMMED_PACK_SLUGS,
    // not served in full here) may run two tools, and so may a chain whose answer
    // is read from a required step (character-sheet: the sheet, then a page drawn
    // from it); every other pack runs three or more.
    const requiredChain = PACK_STEPS[pack.slug]?.mode === "chain" && PACK_STEPS[pack.slug].steps.some((st) => st.required === true);
    const minTools = (STOCK_TRIMMED_PACK_SLUGS.has(pack.slug) && !packServedInFull(pack.slug)) || requiredChain ? 2 : 3;
    ok(Array.isArray(pack.toolSlugs) && pack.toolSlugs.length >= minTools, `${pack.slug}: >=${minTools} toolSlugs`);
    ok(Array.isArray(pack.workflow) && pack.workflow.length >= 3, `${pack.slug}: >=3 workflow steps`);
    ok(typeof pack.claudePrompt === "string" && pack.claudePrompt.length > 50, `${pack.slug}: claudePrompt non-trivial`);
    ok(Array.isArray(pack.promptArgs), `${pack.slug}: promptArgs is an array (possibly empty)`);
  }

  // 3. Every toolSlug must resolve in the live catalog — the bug class this test
  // exists to catch. A rename or deletion would make a pack silently degrade.
  for (const pack of SKILL_PACKS) {
    const missing = pack.toolSlugs.filter((s) => !catalogSlugs.has(s));
    ok(missing.length === 0, `${pack.slug}: every tool slug resolves in catalog (missing: ${missing.join(", ") || "none"})`);
  }

  // 4. Substitute strings must actually appear in the prompt body, otherwise the
  // arg passes silently with no effect — a worse UX than failing loudly. The
  // crypto-research pack hit this exact class of bug pre-commit (the substitute
  // string "BTC" appeared in a metric name "BTC dominance" that shouldn't have
  // been substituted) — assert at minimum the substitution touches *something*.
  for (const pack of SKILL_PACKS) {
    for (const arg of pack.promptArgs || []) {
      if (!arg.substitute) continue;
      ok(
        pack.claudePrompt.includes(arg.substitute) || pack.useCase.includes(arg.substitute),
        `${pack.slug}.${arg.name}: substitute "${arg.substitute}" appears in claudePrompt or useCase`
      );
    }
  }

  // 5. buildPromptMessages renders without throwing for every pack (with no
  // freeSlugs context — same path the HTTP /api/skill-packs/<slug>/prompt route
  // takes when no per-session freeSlugs filter is available).
  for (const pack of SKILL_PACKS) {
    let rendered;
    try { rendered = buildPromptMessages(pack, {}, {}); }
    catch (e) { fail(`${pack.slug}: buildPromptMessages threw — ${e.message}`); }
    ok(rendered?.messages?.[0]?.content?.text?.length > 100, `${pack.slug}: renders a non-trivial prompt`);
  }

  // 6. End-to-end: hit /api/skill-packs/<slug>/prompt with the first required
  // arg to confirm substitution flows through the HTTP path the SDK + MCP both
  // use. Pick one canonical example value per arg so the test is deterministic.
  const examples = { domain: "stripe.com", ticker: "AAPL", coin: "ETH", urls: "https://example.com", url: "https://example.com" };
  for (const pack of SKILL_PACKS) {
    const required = (pack.promptArgs || []).filter((a) => a.required !== false);
    if (!required.length) continue; // packs without args (macro-economics) skip this assertion
    const qs = new URLSearchParams(required.map((a) => [a.name, examples[a.name] || "test"])).toString();
    const r = await fetch(`${BASE}/api/skill-packs/${pack.slug}/prompt?${qs}`);
    ok(r.ok, `${pack.slug}: HTTP /prompt returns 200 with ${qs}`);
    const j = await r.json();
    const text = j.messages?.[0]?.content?.text || "";
    // Each required arg's value should appear in the rendered text — proves the
    // substitution chain (route → buildPromptMessages → response) is intact.
    for (const a of required) {
      const v = examples[a.name] || "test";
      ok(text.includes(v), `${pack.slug}: rendered text includes ${a.name}=${v}`);
    }
  }

  // Revenue-leak invariant: the skill runner calls member handlers in-process,
  // BYPASSING each tool's own paywall — so any pack that composes a wallet-only
  // tool must itself be wallet-only, or a single PoW puzzle hands out N paid
  // upstream calls for free (this exact leak shipped with skill-price-monitor
  // and skill-weather-brief).
  //
  // Key on the ACTUAL tools the runner executes (PACK_STEPS[slug].steps[].slug),
  // NOT just the pack's DECLARED toolSlugs — the runner dispatches the steps, so
  // a step calling a wallet-only tool that isn't in the declared list would still
  // leak. We union both sources so drift in either one is caught.
  for (const pack of SKILL_PACKS) {
    const declared = pack.toolSlugs || [];
    const executed = (getStepConfig(pack.slug)?.steps || []).map((st) => st.slug);
    const members = [...new Set([...declared, ...executed])];
    const walletMembers = members.filter((s2) => WALLET_ONLY_SLUGS.has(s2));
    if (walletMembers.length) {
      ok(
        WALLET_ONLY_SLUGS.has(`skill-${pack.slug}`),
        `skill-${pack.slug} is wallet-only (composes wallet-only: ${walletMembers.join(", ")})`
      );
    }
    // A declared member that the runner never executes, or vice-versa, is itself
    // drift worth surfacing (the leak check is only as good as the two lists
    // agreeing on what the pack actually calls).
    if (PACK_STEPS[pack.slug]) {
      const onlyDeclared = declared.filter((s2) => !executed.includes(s2));
      const onlyExecuted = executed.filter((s2) => !declared.includes(s2));
      ok(
        onlyExecuted.length === 0,
        `skill-${pack.slug}: every executed step is in declared toolSlugs (undeclared executed: ${onlyExecuted.join(", ") || "none"})`
      );
      if (onlyDeclared.length) {
        console.log(`  note - ${pack.slug}: declared-but-not-executed: ${onlyDeclared.join(", ")}`);
      }
    }
  }

  // The buy box's payment sentence matches the pack's proof-of-work
  // eligibility as /api/pricing (and the gate) computes it, and the hub
  // states the exact derived pack count without a "+".
  const bySlug = new Map((pricing.endpoints || []).map((e) => [e.slug, e]));
  for (const pack of SKILL_PACKS) {
    const ep = bySlug.get(`skill-${pack.slug}`);
    if (!ep) continue;
    const html = await fetch(`${BASE}/skills/${pack.slug}`).then((r) => r.text());
    const note = (html.match(/<p class="sk-buy-note">([\s\S]*?)<\/p>/) || [])[1] || "";
    ok(ep.computePayable ? /Free with proof-of-work/.test(note) : /no proof-of-work tier/.test(note) && !/Free with/.test(note),
      `${pack.slug}: buy box free-tier wording matches computePayable=${!!ep.computePayable}`);
  }
  const hub = await fetch(`${BASE}/skills`).then((r) => r.text());
  ok(hub.includes(`${SKILL_PACKS.length} packs,`) && !/\d\+ (skill )?packs/.test(hub) && !/\d\+ multi-tool/.test(hub), "skills hub states the exact derived pack count");
  const freePacks = SKILL_PACKS.filter((p) => bySlug.get(`skill-${p.slug}`)?.computePayable).length;
  ok(hub.includes(`${freePacks} of the ${SKILL_PACKS.length} packs are on the free tier`), `skills FAQ free-pack count matches /api/pricing (${freePacks})`);

  console.log(`\n${pass} passed`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
