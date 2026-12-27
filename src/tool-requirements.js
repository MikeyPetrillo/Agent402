// What a tool needs from the operator before this server can run it: a key
// for its upstream, or a program installed beside the server.
//
// A server with no search key used to list the search tools, ask a buyer to
// pay for them and then answer a 503 that named nothing. This file is
// the one table of such needs, read three ways:
//   - at boot the server logs every tool it cannot run and what each needs
//     (toolRequirementLines), and the operator's view of /api/gateway-status
//     carries the same list (toolRequirementsView). The name of a variable is
//     said to the operator only.
//   - a requirement marked `refuse` answers a call to one of its tools with a
//     free 503 ahead of every payment gate (unavailableRefusal): the public
//     words are generic and say nothing was charged. No 402 is sent for a
//     tool whose operator key is missing.
//   - /api/find marks such a tool `available: false` in its rows; it stays in
//     the catalog, since the published route list is a contract other
//     surfaces and listings read.
// A requirement without `refuse` (a model-backed tool with no model key, a
// browser tool without Chromium, a media tool without ffmpeg) is logged,
// marked and shown to the operator; its handler keeps answering its own
// uncharged 503.
//
// SWITCHED_TOOLS is the other half: tools that are not in the catalog at all
// until a switch or key is set (each kit's own rule). It is a table for the
// boot log and the self-hosting page (scripts/gen-self-host-docs.js), checked
// against a real boot by scripts/test-tool-requirements.js.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { upstreamKeyEnabled } from "./upstream-key.js";
import { NOT_CHARGED } from "./not-charged.js";

const set = (env, name) => String(env[name] || "").trim() !== "";

/** Tools that stay listed and need something of the operator's to run. */
export const TOOL_REQUIREMENTS = Object.freeze([
  {
    id: "web-search", kind: "key", refuse: true,
    needs: "BRAVE_API_KEY", remedy: "set BRAVE_API_KEY",
    slugs: ["search", "search-lite", "search-news", "search-images", "search-videos", "search-suggest", "multi-search", "llm-context"],
    // A buyer's own key (UPSTREAM_KEY=on) can stand in for the server's.
    met: (env) => set(env, "BRAVE_API_KEY") || upstreamKeyEnabled(env),
  },
  {
    id: "web-answer", kind: "key", refuse: true,
    needs: "BRAVE_ANSWERS_API_KEY or BRAVE_API_KEY", remedy: "set BRAVE_ANSWERS_API_KEY (or BRAVE_API_KEY)",
    slugs: ["answer"],
    met: (env) => set(env, "BRAVE_ANSWERS_API_KEY") || set(env, "BRAVE_API_KEY") || upstreamKeyEnabled(env),
  },
  {
    // Not refused ahead of payment: a CI lane with no Chromium reads the
    // paywall's own answer on /api/render (the proof-of-work gate check in
    // deploy.yml), so the route keeps answering as before and the handler's
    // uncharged 503 stands.
    id: "browser", kind: "program", refuse: false,
    needs: "Chromium (or RENDER_WORKER_URL and RENDER_WORKER_TOKEN)", remedy: "run `npx playwright install --with-deps chromium`, or point RENDER_WORKER_URL and RENDER_WORKER_TOKEN at a render worker",
    slugs: ["render", "screenshot", "page-speed", "html-frames", "browser-session"],
    met: (env, probes) => (set(env, "RENDER_WORKER_URL") && set(env, "RENDER_WORKER_TOKEN")) || probes.chromium !== false,
  },
  {
    id: "media", kind: "program", refuse: false,
    needs: "ffmpeg and ffprobe", remedy: "install ffmpeg from your OS package manager (the project's Dockerfile does)",
    slugs: ["media-info", "audio-convert", "audio-normalize", "video-join"],
    met: (env, probes) => (set(env, "RENDER_WORKER_URL") && set(env, "RENDER_WORKER_TOKEN")) || probes.ffmpeg !== false,
  },
  {
    id: "models", kind: "key", refuse: false,
    needs: "OPENROUTER_API_KEY", remedy: "set OPENROUTER_API_KEY (the /v1 tiers, the report products and the model-backed tools run through it)",
    // Every tool the catalog marks model-backed, read from the catalog itself.
    slugs: null, match: (def) => def?.modelBacked === true,
    met: (env) => set(env, "OPENROUTER_API_KEY") || set(env, "OPENAI_API_KEY") || upstreamKeyEnabled(env),
  },
]);

/** Tools that join the catalog only with a switch or key (each kit's own
 *  rule). `needs` are variable names; `hosted` marks the ones the hosted
 *  service lists, which is the whole difference between its catalog and a
 *  bare self-host's. */
export const SWITCHED_TOOLS = Object.freeze([
  { needs: ["COMPANIES_HOUSE_API_KEY"], slugs: ["uk-company", "uk-company-search", "uk-company-officers", "uk-company-psc", "uk-company-filings"], hosted: true },
  { needs: ["X_BEARER_TOKEN"], slugs: ["x-search-recent", "x-user", "x-user-tweets", "x-tweet", "x-users-lookup"], hosted: true },
  { needs: ["TYPESAFE_API_KEY"], slugs: ["judge", "judge-long-context", "decisions"], hosted: true, remark: "judge-long-context also needs its rate in the upstream cost table" },
  { needs: ["DECIDE_SERVICE_URL", "DECIDE_INTERNAL_TOKEN"], slugs: ["decide", "decide-execute"], hosted: true, remark: "the decide service (services/decide) runs beside the server" },
  { needs: ["BATCH_JOBS"], slugs: ["batch"], hosted: true, remark: "BATCH_JOBS=on" },
  { needs: ["COINGECKO_API_KEY"], slugs: ["coin-alert"], hosted: true, remark: "COIN_ALERTS=off turns it off again" },
  { needs: ["FORM_INBOX", "FORM_INBOX_KEY", "CREDITS_SALES"], slugs: ["form-inbox"], hosted: true, remark: "FORM_INBOX=on, paid from a credits key" },
  { needs: ["TRANSCRIBE_LONG", "OPENROUTER_API_KEY"], slugs: ["transcribe-long"], hosted: true, remark: "TRANSCRIBE_LONG=on" },
  { needs: ["OPENROUTER_TTS_ENABLED", "OPENROUTER_API_KEY"], slugs: ["v1-audio-speech"], hosted: true, remark: "OPENROUTER_TTS_ENABLED=true" },
  { needs: ["X402_UPTO_NETWORKS"], slugs: ["room-types-batch"], hosted: true, remark: "listed while a metered payment option (upto, or credits) is offered" },
  { needs: ["KALSHI_TOOLS"], slugs: ["kalshi-*"], hosted: false, remark: "KALSHI_TOOLS=on lists the prediction market tools" },
  { needs: ["STOCK_DATA_PROVIDER", "DATABENTO_API_KEY"], slugs: ["stock-*"], hosted: false, remark: "STOCK_DATA_PROVIDER names the adapter; the stock tools and packs are listed with its key" },
  { needs: ["RUGCHECK_TOOLS"], slugs: ["token-brief"], hosted: false, remark: "RUGCHECK_TOOLS=on lists the token safety tools" },
  { needs: ["HUNTER_API_KEY"], slugs: ["hunter-domain-search", "hunter-email-finder", "hunter-email-verify", "hunter-company"], hosted: false },
  { needs: ["APOLLO_API_KEY"], slugs: ["apollo-people-search", "apollo-org-enrich", "apollo-person-match"], hosted: false },
  { needs: ["CONTRACTOR_REPORT"], slugs: ["contractor-report"], hosted: false, remark: "CONTRACTOR_REPORT=on" },
]);

/** The words every public answer uses for a tool this server cannot run. The
 *  charge claim is the shared sentence (src/not-charged.js), so the refusal
 *  below can add the Tempo push exception to it for a caller whose transfer
 *  was final before the call. */
export const UNAVAILABLE_MESSAGE = `This tool is not available on this server. ${NOT_CHARGED}`;

/** Where Playwright keeps its browsers: PLAYWRIGHT_BROWSERS_PATH, else the
 *  per-user cache directory. `null` where the answer is not a plain directory
 *  (the "0" setting keeps them inside node_modules). */
export function browsersDir(env = process.env, platform = process.platform, home = homedir()) {
  const set = (env.PLAYWRIGHT_BROWSERS_PATH || "").trim();
  if (set === "0") return null;
  if (set) return set;
  if (!home) return null;
  if (platform === "darwin") return join(home, "Library", "Caches", "ms-playwright");
  if (platform === "win32") return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "ms-playwright") : null;
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "ms-playwright");
}

/** Whether Chromium and ffmpeg are installed, read once at boot from the
 *  filesystem alone: no package is loaded and no program is run, so the read
 *  costs a boot nothing. `null` means not read (treated as present): a probe
 *  that cannot tell never marks a tool. Skipped for a server that sends
 *  browser and media work to a render worker. */
export function probePrograms(env = process.env, { platform = process.platform, home = homedir(), list = readdirSync, exists = existsSync } = {}) {
  const probes = { chromium: null, ffmpeg: null };
  if (set(env, "RENDER_WORKER_URL") && set(env, "RENDER_WORKER_TOKEN")) return probes;
  try {
    const dir = browsersDir(env, platform, home);
    if (dir) {
      let names = null;
      try { names = list(dir); } catch (e) { names = e?.code === "ENOENT" ? [] : null; }
      if (names) probes.chromium = names.some((n) => /^chromium/i.test(String(n)));
    }
  } catch { probes.chromium = null; }
  try {
    const dirs = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
    if (dirs.length) {
      const exts = platform === "win32" ? [".exe", ".cmd", ""] : [""];
      const found = (bin) => dirs.some((d) => exts.some((x) => exists(join(d, bin + x))));
      probes.ffmpeg = found("ffmpeg") && found("ffprobe");
    }
  } catch { probes.ffmpeg = null; }
  return probes;
}

/** The unmet requirements with the catalog tools each one stops:
 *  [{ id, kind, refuse, needs, remedy, slugs }], only where at least one of its
 *  tools is in `catalog` ({ "METHOD /path": def }). */
export function unmetRequirements(catalog, env = process.env, probes = {}) {
  const defs = Object.values(catalog || {});
  const listed = new Set(defs.map((d) => d?.slug).filter(Boolean));
  const out = [];
  const claimed = new Set(); // a tool is named once, under the first need that stops it
  for (const r of TOOL_REQUIREMENTS) {
    let met = true;
    try { met = r.met(env, probes) === true; } catch { met = true; }
    if (met) continue;
    const slugs = (r.slugs ? r.slugs.filter((s) => listed.has(s)) : [...new Set(defs.filter((d) => r.match(d)).map((d) => d.slug))]).filter((s) => !claimed.has(s));
    for (const s of slugs) claimed.add(s);
    if (slugs.length) out.push({ id: r.id, kind: r.kind, refuse: r.refuse === true, needs: r.needs, remedy: r.remedy, slugs });
  }
  return out;
}

/** slug -> the requirement that stops it (the first that names it). */
export function unavailableBySlug(unmet) {
  const m = new Map();
  for (const r of unmet) for (const s of r.slugs) if (!m.has(s)) m.set(s, r);
  return m;
}

const few = (slugs, n = 12) => (slugs.length > n ? `${slugs.slice(0, n).join(", ")} and ${slugs.length - n} more` : slugs.join(", "));

/** The boot lines: what cannot run and what each needs, then what a switch
 *  would add. Names of variables and programs only. */
export function toolRequirementLines(unmet, env = process.env) {
  const lines = [];
  const stopped = new Set(unmet.flatMap((r) => r.slugs));
  if (!unmet.length) lines.push("[tools] every listed tool has the keys and programs it needs");
  else {
    lines.push(`[tools] ${stopped.size} listed tool(s) cannot run on this server:`);
    for (const r of unmet) lines.push(`[tools]   ${few(r.slugs)}: needs ${r.needs} (${r.remedy})${r.refuse ? "; calls answer a free 503 and no payment is asked" : ""}`);
  }
  const off = SWITCHED_TOOLS.filter((s) => s.needs.some((n) => !set(env, n)));
  if (off.length) lines.push(`[tools] not listed until switched on: ${off.map((s) => `${few(s.slugs, 3)} (${s.needs.filter((n) => !set(env, n)).join(", ")})`).join("; ")}`);
  return lines;
}

/** The operator's view (the full /api/gateway-status): each unmet requirement
 *  with its tools and what it needs. The public view reads only the count. */
export function toolRequirementsView(unmet, { operator = false } = {}) {
  const count = new Set(unmet.flatMap((r) => r.slugs)).size;
  if (!operator) return { unavailable: count };
  return { unavailable: count, requirements: unmet.map((r) => ({ id: r.id, kind: r.kind, needs: r.needs, remedy: r.remedy, refusedBeforePayment: r.refuse, tools: r.slugs })) };
}

/** Express middleware: a call to a tool whose requirement is unmet and marked
 *  `refuse` answers a free 503 here, ahead of every payment gate. `routes` is
 *  the catalog's "METHOD /path" keys by slug. Same body shape as the other
 *  not-offered refusals in src/server.js. */
export function unavailableRefusal({ unmet, catalog, baseUrl, errorCodeField = () => ({}), pushException = (_req, message) => message }) {
  const stops = unavailableBySlug(unmet.filter((r) => r.refuse));
  const byPath = new Map();
  for (const [route, def] of Object.entries(catalog || {})) {
    if (!stops.has(def?.slug)) continue;
    byPath.set(String(route.split(" ")[1] || "").toLowerCase(), def.slug);
  }
  return (req, res, next) => {
    if (!byPath.size) return next();
    const slug = byPath.get(String(req.path || "").toLowerCase().replace(/(?<!\/)\/+$/, ""));
    if (!slug) return next();
    res.set("Cache-Control", "no-store");
    return res.status(503).json({ ok: false, error: "not-offered", slug, message: pushException(req, UNAVAILABLE_MESSAGE), list: `${baseUrl}/api/pricing`, ...errorCodeField(503) });
  };
}
