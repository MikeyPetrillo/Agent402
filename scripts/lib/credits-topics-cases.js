// "May not buy" on a tool that runs other tools (src/credits-categories.js
// creditsTopicsOf, src/credits.js authorizeOn): a skill pack, a bundle or a
// batch is bought with the topics of every tool it runs, so a ticked topic
// refuses it too. The cases both stores must pass, read against the real
// catalog definitions: scripts/test-credits-approvals.js runs them on the
// file store, scripts/test-credits-approvals-pg.js on a real Postgres.
import { EventEmitter } from "node:events";
import { readdir } from "node:fs/promises";
import { waitUntil } from "./wait-until.js";
import { serverSource } from "./server-source.js";
import { serverToolCatalogSlugs } from "../../src/tools/llm-gateway-kit.js";

const fakeRes = () => { const r = new EventEmitter(); r.statusCode = 200; r.headersSent = false; r.end = () => r; r.headers = {}; r.setHeader = (k, v) => { r.headers[k] = v; }; r.getHeader = (k) => r.headers[k]; r.status = (c) => { r.statusCode = c; return r; }; return r; };

/** Every tool definition the kits export, the packs built from them, and the
 *  runs server.js registers, as the credits gate reads them there. */
async function realCatalog() {
  const { buildSkillTools } = await import("../../src/tools/skill-runner.js");
  const { SKILL_PACKS } = await import("../../src/skills.js");
  const { BUNDLE_LEGS } = await import("../../src/tools/bundle-kit.js");
  const { PERP_SIGNAL_LEGS } = await import("../../src/tools/signal-feed-kit.js");
  const { CATEGORIES } = await import("../../src/pages.js");
  const topics = await import("../../src/credits-categories.js");
  const tools = new Map();
  for (const file of (await readdir(new URL("../../src/tools/", import.meta.url))).filter((f) => f.endsWith(".js") && !/-worker\.js$/.test(f)).sort()) {
    const mod = await import(new URL(`../../src/tools/${file}`, import.meta.url));
    for (const v of Object.values(mod)) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && typeof t.slug === "string" && typeof t.route === "string" && !tools.has(t.slug)) tools.set(t.slug, t);
  }
  const catalog = Object.fromEntries([...tools.values()].map((t) => [t.route, t]));
  for (const d of buildSkillTools({ getCatalog: () => catalog })) if (!tools.has(d.slug)) tools.set(d.slug, d);
  topics.registerCreditsRuns([...SKILL_PACKS.map((p) => [`skill-${p.slug}`, p.toolSlugs || []]), ...Object.entries(BUNDLE_LEGS), ["perp-signal", PERP_SIGNAL_LEGS]]);
  return { tools, SKILL_PACKS, BUNDLE_LEGS, PERP_SIGNAL_LEGS, CATEGORIES, ...topics };
}

export async function topicCases({ cr, buy, ok }) {
  const { tools, SKILL_PACKS, BUNDLE_LEGS, PERP_SIGNAL_LEGS, CATEGORIES, creditsTopicsOf, creditsRunsOf, ALSO_COUNTS_UNDER, registerCreditsRuns } = await realCatalog();
  const defOf = (slug) => tools.get(slug) || null;
  const label = (id) => CATEGORIES[id]?.label;
  // The gate's reading of a call, as server.js builds it: the tool at /api/<slug>, and for a batch the tool its body names.
  const priceFor = (_m, path, req) => {
    const def = defOf(path.slice(5));
    return def ? { priceUsd: 0.003, slug: def.slug, route: `POST ${path}`, ...creditsTopicsOf(def, CATEGORIES, defOf, [def.slug === "batch" ? req?.body?.slug : null, ...serverToolCatalogSlugs(def.slug, req?.body).map((slug) => ({ slug, sometimes: true }))]) } : null;
  };
  const gate = cr.gate(priceFor);
  // `inside`: what the bought tool's handler does, run where the gate runs it; its answer or its error comes back.
  const call = (K, slug, body = { q: "one" }, inside = null) => new Promise((resolve) => {
    const res = fakeRes();
    let done = false;
    const fin = (went, more = {}) => { if (!done) { done = true; resolve({ went, status: res.statusCode, body: res.body, res, ...more }); } };
    res.json = (j) => { res.body = j; fin(false); return res; };
    const next = async () => { if (!inside) return fin(true); try { fin(true, { answer: await inside() }); } catch (e) { fin(true, { threw: e }); } };
    Promise.resolve().then(() => gate({ query: {}, method: "POST", path: `/api/${slug}`, ip: "10.0.0.7", headers: { authorization: `Bearer ${K.key}` }, body }, res, next)).catch(() => fin(false));
  });
  const bal = async (K) => cr.balance(K.key);
  const end = async (K, r) => { r.res.statusCode = 502; r.res.emit("finish"); await waitUntil(async () => (await bal(K)).heldUsd === 0, { deadlineMs: 10_000 }); };
  const tick = (K, ids) => cr.setLimits(K.keyId, K.email, { blockedCategories: ids });
  const NOT_CHARGED = " Nothing was charged for this call.";
  const runsText = (tool, id, optional = false) => `This tool ${optional ? "can use" : "uses"} ${tool} or its data, which is in the topic "${label(id)}", and the "May not buy" list on this balance blocks that topic. Change the list on the balance page.${NOT_CHARGED}`;
  const ownText = (id) => `This tool is in the topic "${label(id)}", which the "May not buy" list on this balance blocks. Change the list on the balance page.${NOT_CHARGED}`;
  const refused = (r, id) => !r.went && r.status === 402 && r.body.reason === "category_blocked" && r.body.charged === false && r.body.category === id && r.body.categoryLabel === label(id) && r.res.headers["X-Credits-Error"] === "category_blocked";

  // ---- every pack carries every step's topic ------------------------------------------
  let steps = 0;
  const short = [];
  for (const p of SKILL_PACKS) {
    const def = defOf(`skill-${p.slug}`);
    if (!def) continue;
    const got = new Set((creditsTopicsOf(def, CATEGORIES, defOf).categories || []).map((c) => c.id));
    const ran = new Set(creditsRunsOf(def.slug));
    for (const s of p.toolSlugs || []) {
      steps++;
      const c = defOf(s)?.category;
      if (!ran.has(s) || (c && !got.has(c))) short.push(`${p.slug}:${s}`);
    }
    if (!got.has("skill-pack")) short.push(`${p.slug}:own`);
  }
  ok(SKILL_PACKS.length >= 60 && steps >= 150 && short.length === 0, `every pack is bought with its own topic and the topic of every tool it runs (${SKILL_PACKS.length} packs, ${steps} tools${short.length ? `; short: ${short.slice(0, 6).join(", ")}` : ""})`);

  const K = await buy();
  const before = await bal(K);

  // ---- a pack that runs a tool in a ticked topic --------------------------------------
  const TIME = defOf("time-convert").category;
  {
    const open = await call(K, "skill-timezone-planner");
    ok(open.went, "with nothing ticked a pack runs as before");
    await end(K, open);
    await tick(K, [TIME]);
    const own = await call(K, "time-convert"), pack = await call(K, "skill-timezone-planner");
    ok(refused(own, TIME) && own.body.error === ownText(TIME) && !("blockedTool" in own.body), `the ticked topic refuses its own tool (${own.body?.error})`);
    ok(TIME !== "skill-pack" && refused(pack, TIME) && pack.body.blockedTool === "time-convert" && pack.body.error === runsText("time-convert", TIME) && !/wallet/i.test(pack.body.error), `and the pack that runs that tool, naming the tool and the topic (${pack.body?.error})`);
    const after = await bal(K);
    ok(after.balanceUsd === before.balanceUsd && after.heldUsd === 0 && after.calls === before.calls, "the refused pack holds and takes nothing");
  }
  {
    const pack = SKILL_PACKS.find((p) => p.slug === "number-crunch");
    const step = pack.toolSlugs.find((s) => defOf(s)?.category === "data");
    await tick(K, ["data"]);
    const r = await call(K, "skill-number-crunch"), other = await call(K, "skill-timezone-planner");
    ok(Boolean(step) && refused(r, "data") && r.body.error === runsText(r.body.blockedTool, "data", r.body.blockedToolOptional === true) && defOf(r.body.blockedTool)?.category === "data" && pack.toolSlugs.includes(r.body.blockedTool), `a pack with a tool in "Live public data" is refused once that topic is ticked (${r.body?.blockedTool})`);
    ok(other.went, "and a pack that runs no tool in it still runs");
    await end(K, other);
  }
  {
    await tick(K, ["skill-pack"]);
    const r = await call(K, "skill-timezone-planner"), tool = await call(K, "time-convert");
    ok(refused(r, "skill-pack") && r.body.error === ownText("skill-pack") && !("blockedTool" in r.body) && tool.went, "a pack's own topic refuses the pack and leaves its tools for sale one by one");
    await end(K, tool);
  }

  // ---- bundles, the signal feed and a batch --------------------------------------------
  {
    const rows = [...Object.entries(BUNDLE_LEGS), ["perp-signal", PERP_SIGNAL_LEGS]];
    let read = 0;
    const wrong = [];
    for (const [slug, legs] of rows) {
      const def = defOf(slug);
      if (!def) { wrong.push(`${slug}: no definition`); continue; }
      for (const leg of legs) {
        const c = defOf(leg)?.category;
        if (!c) { wrong.push(`${slug}: ${leg} has no topic`); continue; }
        read++;
        await tick(K, [c]);
        const r = await call(K, slug);
        if (!refused(r, c) || (c === def.category ? "blockedTool" in r.body : r.body.blockedTool !== leg && defOf(r.body.blockedTool)?.category !== c)) wrong.push(`${slug} with ${leg} (${c}) ticked: ${JSON.stringify(r.body).slice(0, 160)}`);
        if (r.went) await end(K, r);
      }
    }
    ok(rows.length >= 4 && read >= 10 && wrong.length === 0, `a bundle is refused when the topic of any tool it runs is ticked (${rows.length} bundles, ${read} tools${wrong.length ? `; ${wrong.slice(0, 3).join(" | ")}` : ""})`);
  }
  {
    const batch = { slug: "batch", category: "agent", route: "POST /api/batch" };
    tools.set("batch", batch);
    await tick(K, [TIME]);
    const direct = await call(K, "batch", { slug: "time-convert", inputs: [{}] }), viaPack = await call(K, "batch", { slug: "skill-timezone-planner", inputs: [{}] }), other = await call(K, "batch", { slug: "hash", inputs: [{}] });
    ok(refused(direct, TIME) && direct.body.blockedTool === "time-convert" && refused(viaPack, TIME) && viaPack.body.blockedTool === "time-convert" && defOf("hash").category !== TIME && other.went, "a batch is refused for the tool its body names, and for a tool that one runs; a batch of another tool runs");
    await end(K, other);
    const src = serverSource();
    ok(/\.\.\.creditsTopicsOf\(def, CATEGORIES, creditsDefOfSlug, \[quoteBasisOf\(def, req\)\?\.tool, \.\.\.creditsServerToolsOf\(def, req\)\]\)/.test(src) && /if \(!TIERS\[def\.slug\]\?\.serverTools\) return \[\];\n[^\n]*\n\s*try \{ return serverToolCatalogSlugs\(def\.slug, handlerInputOf\(req, def\)\)\.map\(\(slug\) => \(\{ slug, sometimes: true \}\)\); \} catch \{ return \[\]; \}/.test(src) && /registerCreditsRuns\(\[\.\.\.SKILL_PACKS\.map\(\(p\) => \[`skill-\$\{p\.slug\}`, p\.toolSlugs \|\| \[\]\]\), \.\.\.Object\.entries\(BUNDLE_LEGS\), \["perp-signal", PERP_SIGNAL_LEGS\]\]\)/.test(src) && !/creditsCategoryOf\(/.test(src),
      "the server's one credits gate reads every call through the same rule: the packs, the bundles, the signal feed and a batch's named tool");
    tools.delete("batch");
  }
  // ---- a tool that also counts under a second topic -----------------------------------
  {
    const alsoText = (id) => `For the "May not buy" list, this tool also counts as "${label(id)}", a topic this balance blocks. Change the list on the balance page.${NOT_CHARGED}`;
    const usesAlsoText = (tool, id, optional = false) => `This tool ${optional ? "can use" : "uses"} ${tool} or its data, which for the "May not buy" list also counts as "${label(id)}", a topic this balance blocks. Change the list on the balance page.${NOT_CHARGED}`;
    const wrong = [], b0 = await bal(K);
    let read = 0;
    for (const [slug, extra] of Object.entries(ALSO_COUNTS_UNDER)) for (const id of extra) {
      const d = defOf(slug);
      if (!d || !label(id) || d.category === id) { wrong.push(`${slug}: no such tool or topic, or already filed under ${id}`); continue; }
      read++;
      await tick(K, [id]);
      const viaExtra = await call(K, slug);
      if (!(refused(viaExtra, id) && viaExtra.body.error === alsoText(id) && viaExtra.body.categoryAlso === true && !("blockedTool" in viaExtra.body))) wrong.push(`${slug} with ${id} ticked: ${viaExtra.went ? "ran" : JSON.stringify(viaExtra.body).slice(0, 160)}`);
      if (viaExtra.went) await end(K, viaExtra);
    }
    // The filed topic still refuses it in the plain sentence, and neither ticked lets it run.
    await tick(K, [defOf("crypto-price").category]);
    const filed = await call(K, "crypto-price");
    await tick(K, [TIME]);
    const free = await call(K, "crypto-price");
    if (free.went) await end(K, free);
    // A tool that runs one inherits the second topic: a batch that names it, and a declared runner.
    tools.set("batch", { slug: "batch", category: "agent", route: "POST /api/batch" });
    tools.set("coin-report", { slug: "coin-report", category: "llm", route: "POST /api/coin-report" });
    registerCreditsRuns([["coin-report", [{ slug: "crypto-price", sometimes: true }, "loan-payment"]]]);
    await tick(K, ["crypto"]);
    const viaBatch = await call(K, "batch", { slug: "crypto-price", inputs: [{}] }), viaRunner = await call(K, "coin-report");
    await tick(K, ["math"]);
    const viaAlways = await call(K, "coin-report");
    tools.delete("batch"); tools.delete("coin-report");
    const b1 = await bal(K);
    ok(read >= 40 && wrong.length === 0 && refused(filed, defOf("crypto-price").category) && filed.body.error === ownText(defOf("crypto-price").category) && !("categoryAlso" in filed.body) && free.went
      && refused(viaBatch, "crypto") && viaBatch.body.blockedTool === "crypto-price" && viaBatch.body.error === usesAlsoText("crypto-price", "crypto") && viaBatch.body.categoryAlso === true
      && refused(viaRunner, "crypto") && viaRunner.body.error === usesAlsoText("crypto-price", "crypto", true) && viaRunner.body.blockedToolOptional === true
      && refused(viaAlways, "math") && viaAlways.body.error === usesAlsoText("loan-payment", "math")
      && b1.balanceUsd === b0.balanceUsd && b1.heldUsd === 0 && b1.calls === b0.calls,
      `a tool that also counts under a second topic is refused when either is ticked, in a sentence true of each, and a tool that runs it inherits the second topic (${read} read${wrong.length ? `; ${wrong.slice(0, 3).join(" | ")}` : ""})`);
    await tick(K, []);
  }
  // ---- the second topics added in 2.29.22: one tool of each kind -----------------------
  {
    const alsoText = (id) => `For the "May not buy" list, this tool also counts as "${label(id)}", a topic this balance blocks. Change the list on the balance page.${NOT_CHARGED}`;
    // [tool, the topic it is filed under, the topic it also counts under]
    const rows = [["embed", "ai", "llm"], ["research", "llm", "ai"], ["time-convert", "time", "date-time"], ["iso-week", "date-time", "time"], ["onramp-link", "wallet", "crypto"], ["x402-quote", "payments", "crypto"], ["wallet-balance", "crypto", "wallet"]];
    const wrong = [], b0 = await bal(K);
    for (const [slug, filed, second] of rows) {
      if (defOf(slug)?.category !== filed) { wrong.push(`${slug} is not filed under ${filed}`); continue; }
      // Neither tick lets it run: the filed topic refuses it as before, the second one refuses it too.
      await tick(K, [filed]);
      const a1 = await call(K, slug);
      await tick(K, [second]);
      const a2 = await call(K, slug);
      await tick(K, [filed, second]);
      const both = await call(K, slug);
      if (!(refused(a1, filed) && a1.body.error === ownText(filed) && !("categoryAlso" in a1.body))) wrong.push(`${slug} with ${filed} ticked: ${a1.went ? "ran" : JSON.stringify(a1.body).slice(0, 160)}`);
      if (!(refused(a2, second) && a2.body.error === alsoText(second) && a2.body.categoryAlso === true && !("blockedTool" in a2.body))) wrong.push(`${slug} with ${second} ticked: ${a2.went ? "ran" : JSON.stringify(a2.body).slice(0, 160)}`);
      if (!(refused(both, filed) && both.body.error === ownText(filed))) wrong.push(`${slug} with both ticked: ${both.went ? "ran" : JSON.stringify(both.body).slice(0, 160)}`);
      for (const r of [a1, a2, both]) if (r.went) await end(K, r);
    }
    // A pack that runs one of them is refused for the second topic too, naming the tool.
    await tick(K, ["date-time"]);
    const pack = await call(K, "skill-timezone-planner");
    if (pack.went) await end(K, pack);
    const b1 = await bal(K);
    ok(wrong.length === 0 && refused(pack, "date-time") && pack.body.categoryAlso === true && (ALSO_COUNTS_UNDER[pack.body.blockedTool] || []).includes("date-time") && b1.balanceUsd === b0.balanceUsd && b1.heldUsd === 0 && b1.calls === b0.calls,
      `one tool of each kind added in 2.29.22 is refused under its filed topic as before and under its second topic too, with nothing held or charged, and a pack that runs one is refused with it${wrong.length ? ` - ${wrong.join(" | ")}` : ` (${rows.length} tools; pack: ${pack.body?.error})`}`);
    await tick(K, []);
  }
  // ---- a chat call that asks for a web search or a page read ---------------------------
  {
    const web = defOf("search").category, chat = defOf("v1-chat-pro").category;
    const say = { messages: [{ role: "user", content: "hi" }] };
    // The page reader is defined beside the server's catalog (src/server.js), in the web topic.
    const hadExtract = tools.has("extract");
    if (!hadExtract) tools.set("extract", { slug: "extract", category: web, route: "POST /api/extract" });
    await tick(K, [web]);
    const b0 = await bal(K), wrong = [];
    for (const slug of ["v1-chat-pro", "v1-chat-premium"]) {
      const s1 = await call(K, slug, { ...say, tools: [{ type: "agent402:web_search" }] }), f1 = await call(K, slug, { ...say, tools: [{ type: "agent402:web_fetch" }] });
      const plain = await call(K, slug, say), fn = await call(K, slug, { ...say, tools: [{ type: "function", function: { name: "f" } }, { type: "agent402:datetime" }] });
      if (!(refused(s1, web) && s1.body.blockedTool === "search" && s1.body.error === runsText("search", web, true) && s1.body.blockedToolOptional === true)) wrong.push(`${slug} with a web search: ${s1.went ? "ran" : JSON.stringify(s1.body).slice(0, 160)}`);
      if (!(refused(f1, web) && f1.body.blockedTool === "extract" && f1.body.error === runsText("extract", web, true))) wrong.push(`${slug} with a page read: ${f1.went ? "ran" : JSON.stringify(f1.body).slice(0, 160)}`);
      if (!plain.went || !fn.went) wrong.push(`${slug} with no search was refused`);
      if (plain.went) await end(K, plain);
      if (fn.went) await end(K, fn);
    }
    const lower = await call(K, "v1-chat", { ...say, tools: [{ type: "agent402:web_search" }] });
    if (!lower.went) wrong.push("a tier that sells no server tool was refused for one"); else await end(K, lower);
    const b1 = await bal(K);
    ok(chat !== web && wrong.length === 0 && b1.balanceUsd === b0.balanceUsd && b1.heldUsd === 0 && b1.calls === b0.calls,
      `with the web topic ticked, a chat call that asks for a web search or a page read is refused with nothing held or charged, and the same tier without one runs${wrong.length ? ` - ${wrong.join(" | ")}` : ""}`);
    if (!hadExtract) tools.delete("extract");
    await tick(K, []);
  }
  // ---- every other tool that runs tools: a report, a summary, a check -------------------
  {
    const rows = [["dossier", "edgar-filings"], ["dossier-max", "stock-quote"], ["pdf-summarize", "v1-chat"], ["summarize", "v1-chat"], ["launch-check", "tls-cert"], ["recall-report", "drug-recalls", true], ["domain-audit", "whois"], ["token-brief", "sol-price"], ["climate-risk-report", "flood-outlook"], ["dub", "tts"], ["redact-chat", "redact"], ["fund-report", "edgar-13f-holdings"], ["fund-report-max", "edgar-13f-holdings"], ["insider-report", "edgar-insider-trades"], ["filing-report", "edgar-filings"], ["contractor-report", "federal-awards"], ["token-risk", "token-safety"], ["token-risk-pro", "token-safety"], ["research", "search"], ["research-pro", "search"], ["research-max", "search"], ["market-brief", "search"], ["v1-chat-grounded", "search"], ["fund-report", "search"], ["token-risk-pro", "search"], ["linkedin-article", "search"],
      // A tool used only for some inputs: refused as early, in a sentence that stays true of a call that would not reach it.
      ["video-join", "tts-lite", true], ["recall-report", "food-recalls", true], ["skill-room-types", "image-describe", true]];
    const wrong = [];
    const b0 = await bal(K);
    for (const [outer, inner, optional] of rows) {
      const o = defOf(outer), c = defOf(inner)?.category;
      if (!o || !c) { wrong.push(`${outer}/${inner}: no definition or topic`); continue; }
      await tick(K, [c]);
      const r = await call(K, outer);
      const named = c === o.category ? !("blockedTool" in r.body) : defOf(r.body?.blockedTool)?.category === c && r.body.error === runsText(r.body.blockedTool, c, optional === true) && (r.body.blockedToolOptional === true) === (optional === true);
      if (!refused(r, c) || !named) wrong.push(`${outer} with ${inner} (${c}) ticked: ${r.went ? "ran" : JSON.stringify(r.body).slice(0, 200)}`);
      if (r.went) await end(K, r);
    }
    const b1 = await bal(K);
    ok(wrong.length === 0 && b1.balanceUsd === b0.balanceUsd && b1.heldUsd === 0 && b1.calls === b0.calls, `a report, a summary or a check is refused, with nothing held or charged, when the topic of a tool it runs is ticked (${rows.length} read)${wrong.length ? ` - ${wrong.join(" | ")}` : ""}`);
    await tick(K, ["data"]);
    const d = await call(K, "dossier"), p = await call(K, "pdf-summarize");
    ok(defOf("dossier").category === "llm" && refused(d, "data") && d.body.error === runsText(d.body.blockedTool, "data", d.body.blockedToolOptional === true) && defOf(d.body.blockedTool).category === "data" && p.went, `the dossier, sold under another topic, is refused once "Live public data" is ticked; a tool that reads none of it runs (${d.body?.error})`);
    await end(K, p);
    await tick(K, [defOf("v1-chat").category]);
    const s2 = await call(K, "pdf-summarize");
    ok(defOf("pdf-summarize").category !== defOf("v1-chat").category && refused(s2, defOf("v1-chat").category) && s2.body.blockedTool === "v1-chat", "the PDF summary is refused once the topic of the model tool it runs is ticked");
  }

  // ---- the net: a tool that runs one it did not declare ---------------------------------
  {
    const { innerTool } = await import("../../src/inner-tool.js");
    tools.set("quiet-composite", { slug: "quiet-composite", category: "agent", route: "POST /api/quiet-composite" });
    let ran = 0;
    const inner = innerTool(defOf("time-convert"), async () => { ran++; return "converted"; });
    const other = innerTool(defOf("hash"), async () => "hashed");
    await tick(K, [TIME]);
    const b0 = await bal(K);
    const r = await call(K, "quiet-composite", { q: "net" }, async () => { const first = await other(); await inner(); return first; });
    // The handler caught nothing: the call ends as a failure.
    r.res.statusCode = 403; r.res.emit("finish");
    await waitUntil(async () => (await bal(K)).heldUsd === 0, { deadlineMs: 10_000 });
    const b1 = await bal(K);
    ok(r.went && ran === 0 && r.threw?.statusCode === 403 && r.threw.blockedTool === "time-convert" && b1.balanceUsd === b0.balanceUsd && b1.calls === b0.calls, `an inner tool in a ticked topic that was never declared is not run, and the call that fails is not charged (${r.threw?.message})`);
    // A tool that swallows the stop and answers 200 all the same is not charged either.
    const swallowed = await call(K, "quiet-composite", { q: "net two" }, async () => { try { await inner(); } catch { /* the tool goes on */ } return "partial"; });
    swallowed.res.statusCode = 200; swallowed.res.emit("finish");
    await waitUntil(async () => (await bal(K)).heldUsd === 0, { deadlineMs: 10_000 });
    const b2 = await bal(K);
    ok(swallowed.answer === "partial" && ran === 0 && b2.balanceUsd === b0.balanceUsd && b2.calls === b0.calls, "and one that answers 200 after the stop is not charged either: a stopped run is never debited");
    // An inner tool in a topic that is not ticked, and any call with nothing ticked, run and are charged as before.
    const fine = await call(K, "quiet-composite", { q: "net three" }, () => other());
    fine.res.statusCode = 200; fine.res.emit("finish");
    await waitUntil(async () => (await bal(K)).heldUsd === 0, { deadlineMs: 10_000 });
    const b3 = await bal(K);
    await tick(K, []);
    const free = await call(K, "quiet-composite", { q: "net four" }, () => inner());
    free.res.statusCode = 200; free.res.emit("finish");
    await waitUntil(async () => (await bal(K)).heldUsd === 0 && (await bal(K)).calls === b3.calls + 1, { deadlineMs: 10_000 });
    const b4 = await bal(K);
    ok(fine.answer === "hashed" && b3.calls === b0.calls + 1 && b3.balanceUsd < b0.balanceUsd && free.answer === "converted" && ran === 1 && b4.balanceUsd < b3.balanceUsd, "an inner tool in a topic that is not ticked runs and the call is charged, and with nothing ticked every inner tool runs as before");
    tools.delete("quiet-composite");
  }
  await tick(K, []);
  const freed = await call(K, "skill-timezone-planner");
  ok(freed.went, "clearing the list lets the pack run again");
  await end(K, freed);
}
