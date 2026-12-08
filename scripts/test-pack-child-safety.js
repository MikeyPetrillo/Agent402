// A skill pack's step whose provider refusal names minors writes one private
// child-safety row (src/child-safety-events.js), as the route's own refusal
// does, whether the pack is then refused (its required step) or answers in
// part (a later step); an ordinary refusal through the same pack writes none
// (the live control). The pack's own error carries only the step's message, so
// the row is written from the step's failed attempt (src/tools/skill-runner.js
// onStepError, wired in src/server.js).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serverSource } from "./lib/server-source.js";

const DIR = mkdtempSync(join(tmpdir(), "pack-child-safety-"));
process.env.CHILD_SAFETY_EVENTS_FILE = join(DIR, "events.json");

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const C = await import("../src/child-safety-events.js");
const { withProviderRefusal } = await import("../src/tools/content-filter.js");
const { buildSkillTools } = await import("../src/tools/skill-runner.js");

const filtered = (body) => withProviderRefusal(Object.assign(new Error("The model's content check refused this prompt."), { statusCode: 422, contentFiltered: true }), body);
const MINORS = () => filtered('{"error":{"message":"Your request was rejected by the safety system. safety_violations=[sexual_minors].","code":"moderation_blocked"}}');
const VIOLENCE = () => filtered('{"error":{"message":"Your request was rejected by the safety system. safety_violations=[violence].","code":"moderation_blocked"}}');
const SHEET = { created: 1, data: [{ b64_json: "iVBORw0KGgo=", media_type: "image/png" }] };

// The same hook server.js hands the runner (read back from its source below).
const req = { method: "POST", path: "/api/skill/character-sheet", ip: "203.0.113.9", headers: {} };
const onStepError = (r, { slug, input, err }) => {
  void C.recordStepMinorsRefusal(err, { route: `${r.method} ${r.path}`, slug, payer: null, clientIp: r.ip, input })?.catch?.(() => {});
};
function packWith(handlers) {
  const catalog = {
    "/v1/pro/images/generations": { slug: "v1-images-pro", route: "/v1/pro/images/generations", handler: handlers.sheet },
    "/v1/pro/images/edits": { slug: "v1-images-edit-pro", route: "/v1/pro/images/edits", handler: handlers.page },
  };
  const tools = buildSkillTools({ getCatalog: () => catalog, onStepError });
  return tools.find((t) => t.slug === "skill-character-sheet");
}
const ARGS = { character: "a small fox in a red scarf", scene: "the fox reads a book under a tree" };
const rows = async () => (await C.childSafetyOperatorView()).rows;
const settle = () => new Promise((r) => setTimeout(r, 50));

ok(!!packWith({ sheet: async () => SHEET, page: async () => SHEET }), "the character-sheet pack is built");

// 1. The required sheet step is refused for minors: the pack is refused, one row.
{
  const pack = packWith({ sheet: async () => { throw MINORS(); }, page: async () => SHEET });
  let err = null;
  try { await pack.handler(ARGS, req); } catch (e) { err = e; }
  await settle();
  const r = await rows();
  ok(err?.pack === "character-sheet", `the pack is refused when its required step is (${err?.statusCode})`);
  ok(!C.refusalNamesMinors(err), "the pack's own error carries no refusal (the dispatcher's catch cannot see it)");
  ok(r.length === 1 && r[0].kind === "provider-refusal-minors" && r[0].slug === "v1-images-pro" && r[0].route === "POST /api/skill/character-sheet" && r[0].category === "sexual_minors" && r[0].clientIp === "203.0.113.9", `exactly one row, for the step, the pack's route and the category (${r.length}: ${r.map((x) => `${x.slug} ${x.category}`).join(", ")})`);
  ok(typeof r[0]?.input?.prompt === "string" && r[0].input.prompt.includes("small fox"), "the row keeps the step's prompt");
}

// 2. The page step is refused for minors: the pack is refused, one row, for the page.
{
  C.__resetChildSafetyForTests();
  rmSync(process.env.CHILD_SAFETY_EVENTS_FILE, { force: true });
  const pack = packWith({ sheet: async () => SHEET, page: async () => { throw MINORS(); } });
  let err = null;
  try { await pack.handler(ARGS, req); } catch (e) { err = e; }
  await settle();
  const r = await rows();
  ok(err?.pack === "character-sheet" && r.length === 1 && r[0].slug === "v1-images-edit-pro" && r[0].category === "sexual_minors", `a page refused for minors refuses the pack and records exactly one row (${r.length})`);
  ok(!JSON.stringify(r[0]?.input || {}).includes("iVBORw0KGgo"), "the sheet passed as the page's reference is not kept");
}

// 2b. A pack that answers in part (an optional step refused for minors) still records one row.
{
  C.__resetChildSafetyForTests();
  rmSync(process.env.CHILD_SAFETY_EVENTS_FILE, { force: true });
  const catalog = {
    a: { slug: "country-info", handler: async () => ({ country: { code2: "US", timezones: ["America/New_York"] } }) },
    b: { slug: "public-holidays", handler: async () => { throw MINORS(); } },
    c: { slug: "business-days", handler: async () => ({ days: 5 }) },
    d: { slug: "timezone-convert", handler: async () => ({ converted: "x" }) },
  };
  const tools = buildSkillTools({ getCatalog: () => catalog, onStepError });
  const pack = tools.find((t) => t.slug === "skill-locale-brief");
  const out = await pack.handler({ country: "United States" }, { ...req, path: "/api/skill/locale-brief" });
  await settle();
  const r = await rows();
  ok(out?.steps?.some((st) => st.slug === "public-holidays" && st.ok === false) && out.steps.some((st) => st.ok === true), "the pack answers in part");
  ok(r.length === 1 && r[0].slug === "public-holidays" && r[0].route === "POST /api/skill/locale-brief", `a partial answer still records exactly one row (${r.length})`);
}

// 3. Control: an ordinary refusal through the same pack writes nothing.
{
  C.__resetChildSafetyForTests();
  rmSync(process.env.CHILD_SAFETY_EVENTS_FILE, { force: true });
  for (const handlers of [{ sheet: async () => { throw VIOLENCE(); }, page: async () => SHEET }, { sheet: async () => SHEET, page: async () => { throw VIOLENCE(); } }, { sheet: async () => SHEET, page: async () => { throw Object.assign(new Error("upstream down"), { statusCode: 502 }); } }]) {
    try { await packWith(handlers).handler(ARGS, req); } catch { /* refused */ }
  }
  await settle();
  ok((await rows()).length === 0, "a violence refusal, at either step, and an upstream failure write no row");
}

// 4. The wiring: server.js hands the runner the hook that records the step's refusal.
{
  const server = serverSource();
  const at = server.indexOf("const SKILL_TOOLS = buildSkillTools({");
  const block = at >= 0 ? server.slice(at, server.indexOf("});", at)) : "";
  ok(/onStepError: \(req, \{ slug, input, err \}\) => \{\s*void recordStepMinorsRefusal\(err, \{ route: req \? `\$\{req\.method\} \$\{req\.path\}` : null, slug, payer: req \? \(payerFromRequest\(req\) \|\| req\.creditsKeyId \|\| null\)/.test(block), "server.js records a pack step's minors refusal with the pack's route and payer");
}

try { rmSync(DIR, { recursive: true, force: true }); } catch { /* cleanup */ }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
