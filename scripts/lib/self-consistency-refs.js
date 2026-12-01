// The reference extractors and the route check of
// scripts/test-mcp-self-consistency.js, kept here so an offline suite
// (scripts/test-self-consistency-refs.js) drives the same code the live
// check runs.

// "Call request_tool", "run catalog.search", "the find_tool tool", `web.search`
// in backticks. Accepts snake_case AND Smithery dotted names (domain.action).
const TOOL_NAME = "[a-z][a-z0-9]*(?:[._][a-z0-9]+)+";
export function referencedToolNames(text) {
  const out = new Set();
  const patterns = [
    new RegExp(`\\b(?:call|calls|calling|run|runs|running|invoke|use)\\s+\`?(${TOOL_NAME})\`?`, "gi"),
    new RegExp(`\`(${TOOL_NAME})\`\\s+tool\\b`, "gi"),
    new RegExp(`\\b(${TOOL_NAME})\\s+tool\\b`, "gi"),
    new RegExp(`\\bname:\\s*['"](${TOOL_NAME})['"]`, "gi"),
    // The service manifest advertises capabilities as mcpTool: "x". This is the
    // exact field that promised top_x402_sellers while tools/list did not offer
    // it - a third-party integrator reads the manifest, not our source.
    new RegExp(`"?mcpTool"?:\\s*['"](${TOOL_NAME})['"]`, "gi"),
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) out.add(m[1]);
  return out;
}

// call_tool { slug: 'unit-convert' } / "slug: \"x\"" - a slug named in prose
// must be a real catalog entry, or the worked example we hand an agent is dead.
export function referencedSlugs(text) {
  const out = new Set();
  for (const m of text.matchAll(/\bslug:\s*['"]([a-z0-9][a-z0-9-]*)['"]/gi)) out.add(m[1]);
  return out;
}

// Absolute URLs on our own host, plus bare paths.
//
// Bare paths are restricted to the families we unambiguously own. /.well-known
// is deliberately NOT among them: it is a shared standard namespace, and our
// own tool descriptions legitimately name OTHER sites' well-known paths (the
// A2A card fetcher documents /.well-known/agent-card.json on the site it is
// pointed at, not on us). Our own well-known routes still get checked whenever
// they appear as a full URL.
//
// Both forms go through one cleaner. A path may hold a colon (a route
// parameter, /api/x/:id), so the token pattern admits one; sentence
// punctuation that FOLLOWS a path (".", ",", ":", ";", "!", "?", a closing
// paren, bracket or quote) is never part of it and is stripped from the end
// before anything else is judged: "instead of /mcp: the app" names /mcp.
// A dot ends a path unless it begins a real file extension, so prose like
// "/api/extract.body" yields /api/extract rather than a route that never was.
const PATH_FAMILIES = "api|v1|mcp|tools|skills";
const EXT = "txt|json|xml|html|md|ico|csv|yaml|js";
const TRAILING_PUNCT = /[.,:;!?)\]'"`]+$/;
export function cleanPath(p) {
  let clean = String(p).split(/[?#]/)[0].replace(TRAILING_PUNCT, "");
  const dot = clean.indexOf(".");
  if (dot > 0 && !new RegExp(`\\.(?:${EXT})$`, "i").test(clean)) clean = clean.slice(0, dot);
  clean = clean.replace(TRAILING_PUNCT, "").replace(/\/$/, "");
  return clean && clean.startsWith("/") ? clean : "";
}
export function referencedPaths(text, baseUrl) {
  const out = new Set();
  const add = (p) => { const clean = cleanPath(p); if (clean) out.add(clean); };
  const host = baseUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const esc = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const m of text.matchAll(new RegExp(`https?://${esc}(/[\\w\\-./:*{}]*)`, "gi"))) add(m[1]);
  for (const m of text.matchAll(new RegExp(`(?:^|[\\s(\`"'])(/(?:${PATH_FAMILIES})[\\w\\-./:*]*)`, "gi"))) add(m[1]);
  return out;
}

// One result per route a surface names: the message says what was found, so a
// failure line never claims the opposite of its verdict.
export async function checkSurfaceRoutes(surface, text, baseUrl, routeExists) {
  const results = [];
  for (const path of [...referencedPaths(text, baseUrl)].sort()) {
    const ok = Boolean(await routeExists(path));
    results.push({
      ok,
      path,
      message: ok
        ? `${surface} names route "${path}", which is registered`
        : `${surface} names route "${path}", which is not registered (no source route, mount or catalog path covers it, and a live probe outside /api and /v1 answered 404 or could not be made)`,
    });
  }
  return results;
}
