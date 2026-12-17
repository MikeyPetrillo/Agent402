// The report products' synthesis model is one decision (src/report-synth-model.js):
// the newer model while the cost table carries a row of that exact id, the
// prior model otherwise. Offline; every table here is FAKE (placeholder
// numbers only), and no rate is typed.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
delete process.env.UPSTREAM_COSTS_JSON;
delete process.env.UPSTREAM_COSTS_FILE;

const U = await import("../src/upstream-costs.js");
const { reportSynthModel, hasOwnCostRow, REPORT_SYNTH_MODEL, REPORT_SYNTH_PRIOR_MODEL, REPORT_SYNTH_MODELS, REPORT_GROUND_MODEL } = await import("../src/report-synth-model.js");
const { makeLinkedInHandler, LINKEDIN_MODELS } = await import("../src/tools/linkedin-article-kit.js");
const { Jimp } = await import("jimp");
const { runImageOp } = await import("../src/tools/image-ops.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Placeholder rows come from the format example; no number is typed here.
const EXAMPLE = JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"));
const ROW = EXAMPLE.models.find(([p]) => p === "openai/")[1];
const WITH_ROW = { models: [["anthropic/", ROW], [REPORT_SYNTH_PRIOR_MODEL, ROW], [REPORT_SYNTH_MODEL, ROW]] };
// The prior model's row is a PREFIX of the newer id: the longest-prefix lookup
// answers for the newer id from it, so only a row of the exact name may count.
const PRIOR_ROW_ONLY = { models: [["anthropic/", ROW], [REPORT_SYNTH_PRIOR_MODEL, ROW]] };

ok(REPORT_SYNTH_MODEL !== REPORT_SYNTH_PRIOR_MODEL && REPORT_SYNTH_MODEL.startsWith(REPORT_SYNTH_PRIOR_MODEL), "control: the prior id is a prefix of the newer one, so a prefix lookup cannot be the gate");
ok(REPORT_SYNTH_MODELS.length === 2 && REPORT_SYNTH_MODELS.includes(REPORT_SYNTH_MODEL) && REPORT_SYNTH_MODELS.includes(REPORT_SYNTH_PRIOR_MODEL), "both ids are exported for the live-catalog guard");

// ---- the gate ----
U.setUpstreamCostsForTest(null);
ok(reportSynthModel() === REPORT_SYNTH_PRIOR_MODEL, "no table: the prior model");
U.setUpstreamCostsForTest(PRIOR_ROW_ONLY);
ok(!hasOwnCostRow(REPORT_SYNTH_MODEL) && reportSynthModel() === REPORT_SYNTH_PRIOR_MODEL, "a table with only the prior model's row (a prefix of the newer id): the prior model");
ok(U.upstreamCostsGaps().includes(`models[${REPORT_SYNTH_MODEL}]`), "that table reads a gap naming the newer model's row");
U.setUpstreamCostsForTest({ models: [["anthropic/", ROW], [REPORT_SYNTH_MODEL, { ...ROW, prompt: 0 }]] });
ok(reportSynthModel() === REPORT_SYNTH_PRIOR_MODEL, "a row that did not parse (a zero rate) is no row: the prior model");
U.setUpstreamCostsForTest(WITH_ROW);
ok(hasOwnCostRow(REPORT_SYNTH_MODEL) && reportSynthModel() === REPORT_SYNTH_MODEL, "a table with the newer model's own row: the newer model");
ok(!U.upstreamCostsGaps().includes(`models[${REPORT_SYNTH_MODEL}]`), "and the gap is gone");

// ---- the example table carries the row ----
ok(EXAMPLE.models.some(([p]) => p === REPORT_SYNTH_MODEL), "docs/example-upstream-costs.json carries the newer model's row");

// ---- every report kit takes the decision from the one module ----
const KITS = ["research-deep-kit", "dossier-kit", "domain-audit-kit", "filing-watch-kit", "fund-report-kit", "insider-flow-kit", "token-risk-kit", "ticker-pack-kit", "recall-report-kit", "token-brief-kit", "linkedin-article-kit", "contractor-report-kit"];
for (const kit of KITS) {
  const src = readFileSync(new URL(`../src/tools/${kit}.js`, import.meta.url), "utf8");
  const calls = (src.match(/reportSynthModel\(\)/g) || []).length;
  // The research kit reads it once, through the getter both its synthesis call and its answer use.
  ok(calls >= (kit === "research-deep-kit" ? 1 : 2), `${kit}: the synthesis call and the answer's model field read reportSynthModel() (${calls})`);
  ok(!src.includes(`"${REPORT_SYNTH_PRIOR_MODEL}"`), `${kit}: the prior id is not typed in the kit`);
  ok(!/\bmodel:\s*"anthropic\/claude-opus/.test(src.replace(/packSynthesis: \{ ok: true, model: "[^"]+" \}/g, "")), `${kit}: no synthesis call names a literal model`);
  ok(/REPORT_SYNTH_MODELS/.test(src.match(/export const \w+_MODELS = \[[^\]]*\]/)?.[0] || ""), `${kit}: its exported model list holds both ids`);
}
ok(REPORT_SYNTH_MODELS.every((id) => LINKEDIN_MODELS.includes(id)), "control: a kit's exported list really contains both ids");

// ---- the grounding call: one id for the four kits that search the web ----
// gemini-3.6-flash carries an upstream expiration date (2027-01-28), and a
// report runs one fixed model per stage with no failover, so the grounding id
// is one constant, never a retiring id, and each kit's exported list (the
// live-catalog guard's input) names it.
{
  const { RETIRING_MODELS, REQUIRED_MODEL_ROWS } = { ...(await import("../src/tools/llm-gateway-kit.js")), ...(await import("../src/upstream-costs.js")) };
  ok(REPORT_GROUND_MODEL === "google/gemini-3.8-flash" && !Object.hasOwn(RETIRING_MODELS, REPORT_GROUND_MODEL) && REQUIRED_MODEL_ROWS.includes(REPORT_GROUND_MODEL), `the grounding model (${REPORT_GROUND_MODEL}) is no retiring id and has a required row of its own`);
  ok(Object.hasOwn(RETIRING_MODELS, "google/gemini-3.6-flash"), "control: gemini-3.6-flash is a retiring id");
  const lists = {
    "fund-report-kit": (await import("../src/tools/fund-report-kit.js")).FUND_MODELS,
    "dossier-kit": (await import("../src/tools/dossier-kit.js")).DOSSIER_MODELS,
    "token-risk-kit": (await import("../src/tools/token-risk-kit.js")).TOKEN_RISK_MODELS,
    "research-deep-kit": (await import("../src/tools/research-deep-kit.js")).RESEARCH_MODELS,
  };
  for (const [kit, list] of Object.entries(lists)) {
    const src = readFileSync(new URL(`../src/tools/${kit}.js`, import.meta.url), "utf8");
    ok(list.includes(REPORT_GROUND_MODEL) && !list.some((id) => Object.hasOwn(RETIRING_MODELS, id)), `${kit}: its model list names the grounding model and no retiring id`);
    ok(/REPORT_GROUND_MODEL/.test(src) && !/"google\/gemini-[^"]*"/.test(src.replace(/plan: "google\/gemini-3\.1-flash-lite"/, "")), `${kit}: the grounding call reads REPORT_GROUND_MODEL, no literal Gemini id`);
  }
  // The Google ADK integration page's example names the same current model
  // (Google's own id), so a page example never names a retiring Gemini id.
  const { integrationBySlug } = await import("../src/integration-pages.js");
  const adk = integrationBySlug("google-adk")?.example || "";
  const named = adk.match(/model: "([^"]+)"/)?.[1];
  ok(named === REPORT_GROUND_MODEL.replace(/^google\//, "") && !Object.hasOwn(RETIRING_MODELS, `google/${named}`), `the Google ADK page example names the grounding model (${named})`);
  ok(!/"gemini-\d/.test(readFileSync(new URL("../src/integration-pages.js", import.meta.url), "utf8")), "the integration pages type no Gemini id");
}

// ---- the caller path: a kit sends its synthesis to the gated model and says so ----
{
  const img = await new Jimp({ width: 1024, height: 1024, color: 0x3366ffff }).getBuffer("image/jpeg", { quality: 90 });
  const body = "Agents will pay for services one small transaction at a time.\n\n## Why now\n\n" + "Settlement is fast and cheap, and the buyer needs no account [1]. ".repeat(40);
  const SYNTH_JSON = {
    headlines: ["A headline about agent payments", "A second headline", "A third headline"], subtitle: "One small payment at a time",
    body_markdown: body, key_takeaways: ["Agents pay per call."], post_caption: "Agents pay per call.\n\n#AI", hashtags: ["AI"],
    image_briefs: [{ slot: "cover", prompt: "An illustration of coins on network lines, no text", alt: "Coins on network lines" }], sources_used: [1],
  };
  const run = async () => {
    const sent = [];
    const reasoning = [];
    const deps = {
      research: async () => ({ report: "Agents pay per call [1].", sources: [1, 2, 3].map((n) => ({ n, title: `Source ${n}`, url: `https://example.com/${n}`, snippet: "Agents pay per call.", fullText: true })), meta: { searches_run: 1, sources_cited: 3 } }),
      synthesize: async (b) => { sent.push(b.model); reasoning.push(JSON.stringify(b.reasoning)); return { choices: [{ message: { content: JSON.stringify(SYNTH_JSON) } }], usage: { cost: 0 } }; },
      generateImage: async () => ({ model: "stub/image", data: [{ b64_json: img.toString("base64"), media_type: "image/jpeg" }], usage: { cost: 0 } }),
      resize: (buffer, params) => runImageOp({ op: "cover", buffer, params }),
    };
    const out = await makeLinkedInHandler("linkedin-article")({ topic: "Why agents pay per call", images: { inline: 0 } }, { headers: {} }, deps);
    return { sent, reasoning, meta: out.meta.synthesis_model };
  };
  U.setUpstreamCostsForTest(WITH_ROW);
  const a = await run();
  ok(a.sent.length === 1 && a.sent[0] === REPORT_SYNTH_MODEL && a.meta === REPORT_SYNTH_MODEL, `with the row, the kit's one synthesis goes to the newer model and the answer names it (${a.sent.join(",")}; ${a.meta})`);
  ok(a.reasoning[0] === JSON.stringify({ effort: "low" }), `the newer model (reasoning mandatory) is asked for its lowest effort, never enabled:false (${a.reasoning[0]})`);
  U.setUpstreamCostsForTest(PRIOR_ROW_ONLY);
  const b = await run();
  ok(b.reasoning[0] === JSON.stringify({ enabled: false }), `the prior model (reasoning can be switched off) keeps enabled:false (${b.reasoning[0]})`);
  ok(b.sent.length === 1 && b.sent[0] === REPORT_SYNTH_PRIOR_MODEL && b.meta === REPORT_SYNTH_PRIOR_MODEL, `without it, the same kit keeps serving on the prior model (${b.sent.join(",")}; ${b.meta})`);
}

U.setUpstreamCostsForTest(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
