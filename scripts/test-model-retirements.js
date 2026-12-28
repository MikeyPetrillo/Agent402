// Upstream model retirements, checked against our code. A quoted model id
// that appears in live code after its retirement date fails the build; before
// the date the guard only reports how many days are left. Comments are not
// matched: only quoted strings, which is where a request would name the model.
// A retirement-table key ("id": { until: ... }) is not a use: it is what keeps
// a caller naming the retired id served by its successor, so it stays.
//
//   node scripts/test-model-retirements.js
//   MODEL_RETIREMENTS_NOW=2026-12-12 node scripts/test-model-retirements.js
// The second form reads the code as of that day (an ISO date or time), so a
// change can prove it passes after a retirement date before the date comes.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const RETIRING = [
  { vendor: "OpenAI", ids: ["gpt-image-1", "openai/gpt-image-1", "gpt-4o-2024-05-13", "gpt-4.1-nano-2025-04-14"], retires: "2026-10-23" },
  { vendor: "OpenAI", ids: ["gpt-image-1-mini", "openai/gpt-image-1-mini", "gpt-image-1.5", "openai/gpt-image-1.5"], retires: "2026-12-01" },
  { vendor: "OpenAI", ids: ["gpt-5", "openai/gpt-5", "gpt-5-mini", "openai/gpt-5-mini", "gpt-5-nano", "openai/gpt-5-nano", "gpt-5-pro", "openai/gpt-5-pro", "o3", "openai/o3", "o3-pro", "openai/o3-pro"], retires: "2026-12-11" },
  { vendor: "OpenAI", ids: ["tts-1", "tts-1-hd", "gpt-4o-mini-tts"], retires: "2027-01-06" },
  { vendor: "Anthropic", ids: ["claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-4-5-20250929", "claude-sonnet-4-5", "anthropic/claude-sonnet-4.5"], retires: "2026-11-30" },
  { vendor: "Anthropic", ids: ["claude-opus-4-5-20251101", "anthropic/claude-opus-4-5-20251101", "claude-opus-4-5", "anthropic/claude-opus-4.5"], retires: "2027-01-22" },
  { vendor: "OpenAI", ids: ["gpt-image-2", "openai/gpt-image-2", "gpt-image-2-2026-04-21"], retires: "2027-02-10" },
  { vendor: "Google", ids: ["gemini-4-argon", "google/gemini-4-argon"], retires: "2026-12-15" },
  { vendor: "Google", ids: ["gemini-3.6-flash", "google/gemini-3.6-flash"], retires: "2027-01-28" },
  { vendor: "Google", ids: ["gemini-3.1-flash-lite-preview", "google/gemini-3.1-flash-lite-preview"], retires: "2026-12-28" },
  { vendor: "Mistral", ids: ["codestral-2508", "mistralai/codestral-2508"], retires: "2026-12-31" },
  { vendor: "Anthropic", ids: ["claude-opus-4-1-20250805", "anthropic/claude-opus-4-1-20250805", "claude-opus-4-1", "anthropic/claude-opus-4.1"], retires: "2027-01-08" },
  { vendor: "Qwen", ids: ["qwen3.8-2.4t-a95b", "qwen/qwen3.8-2.4t-a95b"], retires: "2027-01-19" },
];

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}
// The changelog is a record of what shipped: an entry naming a retired id
// (often the entry that announced its successor) stays true after the date
// and is no request, so src/changelog.js is not read.
const files = sources(fileURLToPath(new URL("../src", import.meta.url))).filter((f) => !f.endsWith("/src/changelog.js"));
if (!files.some((f) => f.endsWith("/src/tools/llm-gateway-kit.js"))) { console.log("FAIL the scan does not read src/tools/llm-gateway-kit.js"); process.exit(1); }
const RETIREMENT_KEY = /(["'`])[^"'`\n]+\1:\s*\{\s*until:/g;
// An air-quality pollutant code ("o3" is ozone) is a contract value, not a
// model id: a quoted value under a `pollutant` key is not read.
const POLLUTANT_VALUE = /\bpollutant:\s*(["'`])[^"'`\n]+\1/g;
// The same codes as an air-quality form field's `key`, or as a quoted list made
// only of pollutant codes (src/free-tool-pages.js's AQI calculator), are not read.
const POLLUTANT_CODES = ["pm25", "pm10", "o3", "co", "so2", "no2", "nh3", "pb"];
const POLLUTANT_KEY = new RegExp(`\\bkey:\\s*(["'\`])(?:${POLLUTANT_CODES.join("|")})\\1`, "g");
const POLLUTANT_LIST = new RegExp(`\\[\\s*(?:(["'\`])(?:${POLLUTANT_CODES.join("|")})\\1\\s*,?\\s*)+\\]`, "g");
const text = new Map(files.map((f) => [f, readFileSync(f, "utf8").replace(RETIREMENT_KEY, "").replace(POLLUTANT_VALUE, "").replace(POLLUTANT_KEY, "").replace(POLLUTANT_LIST, "")]));
const NOW_OVERRIDE = process.env.MODEL_RETIREMENTS_NOW;
const now = NOW_OVERRIDE ? Date.parse(NOW_OVERRIDE) : Date.now();
if (!Number.isFinite(now)) { console.log(`FAIL MODEL_RETIREMENTS_NOW is not a date: ${NOW_OVERRIDE}`); process.exit(1); }
if (NOW_OVERRIDE) console.log(`reading as of ${new Date(now).toISOString()}`);
let fail = 0, pass = 0;
for (const r of RETIRING) {
  const days = Math.ceil((Date.parse(r.retires) - now) / 86_400_000);
  const hits = [];
  for (const id of r.ids) {
    const needles = [`"${id}"`, `'${id}'`, `\`${id}\``];
    for (const [f, src] of text) if (needles.some((n) => src.includes(n))) hits.push(`${id} in ${f.replace(/^.*\/src\//, "src/")}`);
  }
  if (!hits.length) { pass++; continue; }
  if (days <= 0) { fail++; console.log(`FAIL ${r.vendor} retired ${r.retires}, still in code:\n  ${hits.join("\n  ")}`); }
  else console.log(`warn ${r.vendor} retires ${r.retires} (${days} days${days <= 14 ? ", within 14" : ""}): still referenced in ${hits.length} place(s)${days <= 14 ? `:\n  ${hits.join("\n  ")}` : ""}`);
}
// OpenAI's 2026-06-11 notice removes these ids from the API on 2026-12-11;
// its deprecations page (developers.openai.com/api/docs/deprecations, read
// 2026-11-25) names each replacement (pro mode for the -pro ids is the -pro
// listing). The scan group above and the gateway's RETIRING_MODELS must both
// carry that date and successor, so moving one date (or one successor) fails
// here instead of drifting.
const NOTICE_2026_12_11 = {
  "openai/gpt-5": "openai/gpt-6.1-sol",
  "openai/gpt-5-mini": "openai/gpt-6.1-terra",
  "openai/gpt-5-nano": "openai/gpt-6-luna",
  "openai/gpt-5-pro": "openai/gpt-6.1-sol-pro",
  "openai/o3": "openai/gpt-6.1-sol",
  "openai/o3-pro": "openai/gpt-6.1-sol-pro",
};
{
  const { RETIRING_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  for (const [id, use] of Object.entries(NOTICE_2026_12_11)) {
    const group = RETIRING.find((r) => r.ids.includes(id));
    const e = RETIRING_MODELS[id];
    const okDate = group?.retires === "2026-12-11" && group.ids.includes(id.replace(/^openai\//, ""));
    const okTable = e?.until === "2026-12-11" && e.use === use && e.asItselfUntil === true;
    if (okDate && okTable) pass++;
    else { fail++; console.log(`FAIL ${id}: scan group ${group?.retires ?? "missing"}, RETIRING_MODELS ${e ? `${e.until} -> ${e.use}` : "missing"} (notice: 2026-12-11 -> ${use})`); }
  }
  // The /api/llm-premium proxy (llm-kit.js) serves o3 and o3-pro by the same
  // named replacement from the same day.
  const { RETIRING: PROXY_RETIRING } = await import("../src/tools/llm-kit.js");
  for (const id of ["o3", "o3-pro"]) {
    const e = PROXY_RETIRING[id], use = NOTICE_2026_12_11[`openai/${id}`].replace(/^openai\//, "").replace(/-pro$/, "");
    if (e?.until === "2026-12-11" && e.use === use) pass++;
    else { fail++; console.log(`FAIL llm-kit RETIRING ${id}: ${e ? `${e.until} -> ${e.use}` : "missing"} (notice: 2026-12-11 -> ${use})`); }
  }
  // Anthropic's model deprecations page (platform.claude.com/docs/en/about-claude/model-deprecations,
  // read 2026-11-25): each retirement with the replacement it names.
  const ANTHROPIC_NOTICES = {
    "anthropic/claude-sonnet-4.5": ["2026-11-30", "anthropic/claude-sonnet-5.5"],
    "anthropic/claude-opus-4.5": ["2027-01-22", "anthropic/claude-opus-5.5"],
  };
  for (const [id, [until, use]] of Object.entries(ANTHROPIC_NOTICES)) {
    const e = RETIRING_MODELS[id];
    if (e?.until === until && e.use === use && e.asItselfUntil === true) pass++;
    else { fail++; console.log(`FAIL ${id}: RETIRING_MODELS ${e ? `${e.until} -> ${e.use}` : "missing"} (notice: ${until} -> ${use})`); }
  }
  // Google's model deprecations page (ai.google.dev, read 2026-12-08):
  // gemini-4-argon retires 2026-12-15; gemini-4-neon is the named fast
  // replacement. Served as itself until that day, and the entry keeps it
  // admitted on every tier that listed it.
  {
    const e = RETIRING_MODELS["google/gemini-4-argon"];
    const keeps = ["v1-chat-pro", "v1-chat-premium", "v1-chat-metered"].every((t) => e?.keepOn?.includes(t));
    if (e?.until === "2026-12-15" && e.use === "google/gemini-4-neon" && e.asItselfUntil === true && keeps) pass++;
    else { fail++; console.log(`FAIL google/gemini-4-argon: RETIRING_MODELS ${e ? `${e.until} -> ${e.use}` : "missing"} (notice: 2026-12-15 -> google/gemini-4-neon, kept on pro, premium, metered)`); }
  }
  // gemini-3.6-flash: the upstream catalog's expiration date 2027-01-28 (read
  // 2026-12-15); gemini-3.8-flash serves it from that day, kept on pro and
  // metered, and nothing that serves a caller who names no model is it.
  {
    const e = RETIRING_MODELS["google/gemini-3.6-flash"];
    const keeps = ["v1-chat-pro", "v1-chat-metered"].every((t) => e?.keepOn?.includes(t));
    if (e?.until === "2027-01-28" && e.use === "google/gemini-3.8-flash" && e.asItselfUntil === true && keeps) pass++;
    else { fail++; console.log(`FAIL google/gemini-3.6-flash: RETIRING_MODELS ${e ? `${e.until} -> ${e.use}` : "missing"} (upstream date: 2027-01-28 -> google/gemini-3.8-flash, kept on pro and metered)`); }
  }
  // The upstream catalog's expiration dates (openrouter.ai/api/v1/models,
  // read 2026-12-25) for four ids a family prefix admits: each is scheduled
  // on that date with the successor below, which is not itself retiring, and
  // the scan group above carries the same date.
  const CATALOG_DATES_2026_12_25 = {
    "google/gemini-3.1-flash-lite-preview": ["2026-12-28", "google/gemini-3.1-flash-lite"],
    "mistralai/codestral-2508": ["2026-12-31", "mistralai/mistral-small-2603"],
    "anthropic/claude-opus-4.1": ["2027-01-08", "anthropic/claude-opus-5.5"],
    "qwen/qwen3.8-2.4t-a95b": ["2027-01-19", "qwen/qwen4-max"],
  };
  for (const [id, [until, use]] of Object.entries(CATALOG_DATES_2026_12_25)) {
    const e = RETIRING_MODELS[id];
    const group = RETIRING.find((r) => r.ids.includes(id));
    if (e?.until === until && e.use === use && e.asItselfUntil === true && !Object.hasOwn(RETIRING_MODELS, use) && group?.retires === until) pass++;
    else { fail++; console.log(`FAIL ${id}: scan group ${group?.retires ?? "missing"}, RETIRING_MODELS ${e ? `${e.until} -> ${e.use}` : "missing"} (upstream date: ${until} -> ${use})`); }
  }
  // Every scan id that is also a RETIRING_MODELS key carries the same date.
  for (const r of RETIRING) for (const id of r.ids) {
    const e = RETIRING_MODELS[id];
    if (!e) continue;
    if (e.until === r.retires) pass++;
    else { fail++; console.log(`FAIL ${id}: scan date ${r.retires}, RETIRING_MODELS ${e.until}`); }
  }
}
// Scheduled chat retirements (RETIRING_MODELS asItselfUntil entries, such as
// gpt-4o and gpt-4o-mini on 2027-01-14) as of the same day: no tier default,
// compat default, fallback or auto rung names an id retired by then, every
// such id is still admitted on a tier and served there by a successor that is
// itself not retired, and the OpenAI proxy's defaults are not retired either.
{
  const K = await import("../src/tools/llm-gateway-kit.js");
  const P = await import("../src/tools/llm-kit.js");
  const { TIERS: IMG, RETIRED_IMAGE_MODELS } = await import("../src/tools/image-gen-kit.js");
  const named = [];
  for (const [slug, t] of Object.entries(K.TIERS)) {
    for (const m of [t.defaultModel, t.defaultModelCompat, ...(t.fallbacks || [])]) if (m) named.push([`${slug} ${m}`, m]);
  }
  for (const [q, b] of Object.entries(K.AUTO_RANKINGS)) for (const [c, list] of Object.entries(b)) for (const m of list) named.push([`auto ${q}/${c} ${m}`, m]);
  const due = (until) => now >= Date.parse(`${until}T00:00:00Z`);
  for (const [where, m] of named) {
    const r = K.RETIRING_MODELS[m];
    if (r && due(r.until)) { fail++; console.log(`FAIL ${where}: retired ${r.until}, still named`); } else pass++;
  }
  // Picks with no failover behind them never name a retiring id, before its
  // date as after: OpenClaw's preferred primaries (written into a user's
  // config), each tier's defaultsElsewhere, the Gemini wire's defaults and the
  // report kits' grounding model.
  {
    const { PRIMARY_PREFERENCE } = await import("../openclaw/models.js");
    const { GEMINI_DEFAULT_MODEL_BY_TIER } = await import("../src/tools/llm-gemini-kit.js");
    const { REPORT_GROUND_MODEL } = await import("../src/report-synth-model.js");
    const picks = [
      ...PRIMARY_PREFERENCE.map((m) => [`OpenClaw PRIMARY_PREFERENCE ${m}`, m]),
      ...Object.entries(K.TIERS).flatMap(([slug, t]) => (t.defaultsElsewhere || []).map((m) => [`${slug} defaultsElsewhere ${m}`, m])),
      ...Object.entries(GEMINI_DEFAULT_MODEL_BY_TIER).map(([slug, m]) => [`Gemini wire ${slug} default ${m}`, m]),
      ["report grounding model", REPORT_GROUND_MODEL],
    ];
    const bad = picks.filter(([, m]) => Object.hasOwn(K.RETIRING_MODELS, m));
    if (picks.length >= 10 && !bad.length) pass++;
    else { fail++; console.log(`FAIL a pick with no failover names a retiring id: ${bad.map(([w]) => w).join("; ") || `only ${picks.length} picks read`}`); }
    if (Object.hasOwn(K.RETIRING_MODELS, "openai/gpt-4.1-mini")) pass++; else { fail++; console.log("FAIL control: openai/gpt-4.1-mini is a retiring id"); }
  }
  // A tier list (metered's is the union of the flat lists) that names a
  // retiring id by itself drops it on its date: /v1/models stops printing it
  // then (advertisedPrefixes), and the entry would only be dead config.
  for (const [slug, t] of Object.entries(K.TIERS)) {
    for (const p of t.prefixes || []) {
      const r = Object.hasOwn(K.RETIRING_MODELS, p) ? K.RETIRING_MODELS[p] : null;
      if (!r) continue;
      if (due(r.until)) { fail++; console.log(`FAIL ${slug} lists ${p} by name, retired ${r.until}: drop it from the list`); }
      else console.log(`warn ${slug} lists ${p} by name; it retires ${r.until}: drop it from the list that day`);
    }
  }
  // On the date of every retirement (and today), /v1/models and each tier's
  // advertised list (what the live-catalog guard grades) name no id retired
  // by then: an id the gateway serves as its successor is never advertised.
  {
    const retiredAt = (at) => Object.entries(K.RETIRING_MODELS).filter(([, r]) => !r.asItselfUntil || at >= Date.parse(`${r.until}T00:00:00Z`)).map(([id]) => id);
    const days = [...new Set([...Object.values(K.RETIRING_MODELS).map((r) => Date.parse(`${r.until}T00:00:00Z`)), now])].sort((a, b) => a - b);
    for (const at of days) {
      K.setRetiringClockForTest(() => at);
      try {
        const gone = new Set(retiredAt(at));
        const day = `${at === now ? "today, " : ""}${new Date(at).toISOString().slice(0, 10)}`;
        const printed = K.modelsList().data.map((m) => m.id).filter((id) => gone.has(id));
        const advertised = typeof K.advertisedPrefixes === "function"
          ? Object.keys(K.TIERS).flatMap((s) => K.advertisedPrefixes(s).filter((p) => gone.has(p)).map((p) => `${s}:${p}`))
          : ["advertisedPrefixes is not exported"];
        if (!printed.length && !advertised.length) pass++;
        else { fail++; console.log(`FAIL as of ${day}: retired ids still advertised (/v1/models: ${printed.join(", ") || "none"}; tier lists: ${advertised.join(", ") || "none"})`); }
      } finally { K.setRetiringClockForTest(null); }
    }
  }
  K.setRetiringClockForTest(() => now);
  try {
    for (const [id, r] of Object.entries(K.RETIRING_MODELS)) {
      if (!r.asItselfUntil || !due(r.until)) continue;
      const homes = Object.keys(K.TIERS).filter((s) => K.tierAllows(s, K.canonicalModel(id), id));
      const succ = K.RETIRING_MODELS[r.use];
      if (homes.length && !(succ && due(succ.until))) pass++;
      else { fail++; console.log(`FAIL ${id}: retired ${r.until}; served on [${homes.join(", ")}] by ${r.use}${succ ? ` (itself retired ${succ.until})` : ""}`); }
    }
  } finally { K.setRetiringClockForTest(null); }
  for (const slug of ["llm", "llm-pro", "llm-premium"]) {
    const d = P.proxyDefaultModel(slug);
    if (d && !P.retiredSuccessor(d, now)) pass++; else { fail++; console.log(`FAIL ${slug}: default ${d} is retired as of this day`); }
  }
  for (const [slug, t] of Object.entries(IMG)) {
    const r = RETIRED_IMAGE_MODELS[t.model];
    if (r && due(r.until)) { fail++; console.log(`FAIL ${slug}: renders on ${t.model}, retired ${r.until}`); } else pass++;
  }
}
// The wiki and docs: a sentence that says "From <date> a call naming `<id>`"
// names the date RETIRING_MODELS holds for that id. The dated wording is the
// day a mapping starts, so it is true on either side of that day; the
// self-expiring forms ("served as itself until <date>") are refused by
// scripts/test-retirement-copy.js.
{
  const { RETIRING_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  const { RETIRING: PROXY } = await import("../src/tools/llm-kit.js");
  const { execFileSync } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const root = new URL("..", import.meta.url);
  const files = execFileSync("git", ["ls-files", "wiki/*.md", "docs/*.md", "*.md"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => f && f !== "CHANGELOG.md" && f !== "CHANGELOG-archive.md");
  let seen = 0;
  for (const f of [...new Set(files)]) {
    const text = readFileSync(new URL(f, root), "utf8").replace(/\s+/g, " ");
    for (const m of text.matchAll(/From (\d{4}-\d{2}-\d{2}) a call naming `([\w.\/:-]+)` is served by `([\w.\/:-]+)`/g)) {
      seen++;
      // The proxy page names the proxy tiers' ids, whose dates and successors are llm-kit's own table.
      const r = f === "wiki/LLM-Proxy.md" ? PROXY[m[2]] : RETIRING_MODELS[m[2]];
      if (!r) { fail++; console.log(`FAIL ${f}: "From ${m[1]} a call naming ${m[2]}" but RETIRING_MODELS has no entry`); }
      else if (r.until !== m[1] || r.use !== m[3]) { fail++; console.log(`FAIL ${f}: ${m[2]} from ${m[1]} by ${m[3]}, RETIRING_MODELS ${r.until} by ${r.use}`); }
      else pass++;
    }
  }
  console.log(`markdown "From <date> a call naming" sentences read: ${seen}`);
}
// A proxy tool's text (its description, its page summary and its `model`
// field's description) ties each retired id it still accepts to that id's
// OWN successor in llm-kit's RETIRING table. Every clause that says "<ids>
// ... served by <names>" is read: each id before "served by" must be a
// RETIRING id the tool's tier keeps, and each name after it must be exactly
// that id's successor (a successor of another id, a digitless word or any
// other model fails). Every id the tier keeps must be named this way in the
// description and in the model field.
const MODEL_TOKEN = /(?<![\w.-])(o\d(?:[\w.-]*\w)?|gpt-[\w.-]*\w)(?![\w-]|\.\w)/g;
const GENERIC_RULE = /^A retired id of this tier is served by the model that replaces it, named in agent402_model_substituted$/;
/** The "served by" clauses of one text: [{ ids, names }]. */
function servedByClauses(text) {
  const out = [];
  for (const clause of String(text || "").split(/;|\(|\)|\.\s|\.$/)) {
    const at = clause.search(/\bserved by\b/);
    if (at < 0) continue;
    const ids = [...clause.slice(0, at).matchAll(MODEL_TOKEN)].map((m) => m[1]);
    const tail = clause.slice(at + "served by".length).split(/,/)[0];
    const names = tail.split(/\s+(?:and|or)\s+/).map((x) => x.trim().split(/\s+/)[0].replace(/\.$/, "")).filter(Boolean);
    out.push({ ids, names, clause: clause.trim() });
  }
  return out;
}
{
  const P = await import("../src/tools/llm-kit.js");
  let clausesRead = 0;
  for (const t of P.LLM_TOOLS) {
    const kept = P.keptRetiredIds(t.slug);
    const texts = [["description", t.description], ["pageSummary", t.pageSummary], ["model field", t.discovery?.inputSchema?.properties?.model?.description]].filter(([, v]) => typeof v === "string");
    for (const [where, text] of texts) {
      const named = new Set();
      for (const { ids, names, clause } of servedByClauses(text)) {
        clausesRead++;
        // The tier's rule with no id named ("A retired id of this tier is served by the model that replaces it"): true only
        // of a tier that keeps no id outside its list, whose list holds retiring ids, each with a successor of that tier.
        if (GENERIC_RULE.test(clause)) {
          const own = Object.keys(P.RETIRING).filter((id) => P.tierAdmits(id, t.slug));
          const bad = own.filter((id) => !P.tierAdmits(P.RETIRING[id].use, t.slug) || P.retiredSuccessor(id, Date.parse(`${P.RETIRING[id].until}T00:00:00Z`)) !== P.RETIRING[id].use);
          if (!kept.length && own.length && !bad.length) pass++;
          else { fail++; console.log(`FAIL ${t.slug} ${where}: says a retired id of its tier is served by its replacement, which does not hold (kept: ${kept.join(", ") || "none"}; in its list: ${own.join(", ") || "none"}; no successor on the tier: ${bad.join(", ") || "none"})`); }
          continue;
        }
        if (!ids.length || !names.length) { fail++; console.log(`FAIL ${t.slug} ${where}: a "served by" clause names no retired id or no successor: "${clause}"`); continue; }
        for (const id of ids) {
          const e = Object.hasOwn(P.RETIRING, id) ? P.RETIRING[id] : null;
          if (!e || !kept.includes(id)) { fail++; console.log(`FAIL ${t.slug} ${where}: says ${id} is served by a successor, but ${t.slug} keeps no RETIRING entry for it`); continue; }
          named.add(id);
          for (const n of names) {
            if (n === e.use) pass++;
            else { fail++; console.log(`FAIL ${t.slug} ${where}: says ${id} is served by ${n}; llm-kit RETIRING serves it by ${e.use}`); }
          }
        }
      }
      if (where === "pageSummary") continue;
      const missing = kept.filter((id) => !named.has(id));
      if (missing.length) { fail++; console.log(`FAIL ${t.slug} ${where}: does not say which successor serves ${missing.join(", ")}`); }
      else pass++;
    }
  }
  if (clausesRead >= 2) pass++; else { fail++; console.log(`FAIL the proxy text check read ${clausesRead} "served by" clause(s): the reader is blind`); }
  // Controls on the reader itself: a wrong successor, a digitless name and a
  // clause with the ids on the far side are each read as they are written.
  const c1 = servedByClauses("the retired o3 and o3-pro ids are still accepted and are served by gpt-6.1-sol; o3-mini is served by terra.");
  const c2 = servedByClauses("Model ID: gpt-5.6-terra (the default). o4-mini is served by gpt-5.6-terra.");
  if (JSON.stringify(c1.map((c) => [c.ids, c.names])) === JSON.stringify([[["o3", "o3-pro"], ["gpt-6.1-sol"]], [["o3-mini"], ["terra"]]])
    && JSON.stringify(c2.map((c) => [c.ids, c.names])) === JSON.stringify([[["o4-mini"], ["gpt-5.6-terra"]]])) pass++;
  else { fail++; console.log(`FAIL the "served by" reader misreads its controls: ${JSON.stringify([c1, c2])}`); }
}
// A retired id a tier keeps (keepOn) is admitted by its exact name, a dated
// snapshot of it, or (on the gateway) a routing variant of either; never as a
// family prefix, which admitted every id that starts with it
// (openai/o3-deep-research, gpt-4o-search-preview) and sent it upstream as
// itself at the tier's fixed price. Controls: each kept id is admitted, either
// side of its date, exactly as before.
{
  const K = await import("../src/tools/llm-gateway-kit.js");
  const P = await import("../src/tools/llm-kit.js");
  const ownPrefix = (slug, id) => (K.TIERS[slug].prefixes || []).some((p) => (p.endsWith("/") ? id.startsWith(p) : id === p || id.startsWith(p + "-") || id.startsWith(p + ":")));
  const probes = (key) => [`${key}-deep-research`, `${key}-x9`, `${key}-search-preview`, `${key}-2025-06-26-x`];
  for (const [key, e] of Object.entries(K.RETIRING_MODELS)) {
    if (!e.keepOn) continue;
    const at = Date.parse(`${e.until}T00:00:00Z`);
    for (const when of [at - 1, at, now]) {
      K.setRetiringClockForTest(() => when);
      try {
        for (const slug of e.keepOn) {
          const kept = [key, `${key}-2025-04-16`, `${key}:nitro`].filter((id) => !K.tierAllows(slug, id, id));
          if (kept.length) { fail++; console.log(`FAIL ${slug} no longer admits ${kept.join(", ")} (kept by RETIRING_MODELS ${key}) as of ${new Date(when).toISOString()}`); } else pass++;
          const leaked = probes(key).filter((id) => !ownPrefix(slug, id) && !K.retiredKeyOf(id) && K.tierAllows(slug, id, id));
          if (leaked.length) { fail++; console.log(`FAIL ${slug} admits ${leaked.join(", ")} through ${key}'s keepOn (a family prefix, not the exact id)`); } else pass++;
        }
      } finally { K.setRetiringClockForTest(null); }
    }
  }
  // The named ids of the report that found the class.
  const named = [["v1-chat-premium", "openai/o3-deep-research"], ["v1-chat-premium", "openai/o3-pro-x"], ["v1-chat-metered", "openai/o3-deep-research"], ["v1-chat-pro", "openai/gpt-4o-search-preview"], ["v1-chat", "openai/gpt-4o-mini-search-preview"], ["v1-chat-pro", "google/gemini-4-argon-lite"]];
  for (const [slug, id] of named) { if (!K.tierAllows(slug, id, id)) pass++; else { fail++; console.log(`FAIL ${slug} admits ${id}, which no tier lists`); } }
  K.setRetiringClockForTest(() => Date.parse("2026-12-11T00:00:00Z"));
  try {
    const okPro = K.tierAllows("v1-chat-premium", "openai/o3-pro", "openai/o3-pro") && K.canonicalModel("openai/o3-pro") === "openai/gpt-6.1-sol-pro";
    if (okPro) pass++; else { fail++; console.log("FAIL control: premium no longer serves openai/o3-pro by gpt-6.1-sol-pro"); }
  } finally { K.setRetiringClockForTest(null); }
  for (const [key, e] of Object.entries(P.RETIRING)) {
    if (!e.keepOn) continue;
    const kept = [key, `${key}-2025-04-16`].filter((id) => !P.tierAdmits(id, e.keepOn));
    if (kept.length) { fail++; console.log(`FAIL llm-kit ${e.keepOn} no longer admits ${kept.join(", ")}`); } else pass++;
    const own = (id) => P.admittedFamilies(e.keepOn).filter((f) => !Object.hasOwn(P.RETIRING, f)).some((f) => id === f || id.startsWith(f + "-"));
    const leaked = probes(key).filter((id) => !own(id) && P.tierAdmits(id, e.keepOn));
    if (leaked.length) { fail++; console.log(`FAIL llm-kit ${e.keepOn} admits ${leaked.join(", ")} through ${key}'s keepOn`); } else pass++;
  }
}
console.log(`${pass} retirement checks clean, ${fail} failing`);
process.exit(fail ? 1 : 0);
