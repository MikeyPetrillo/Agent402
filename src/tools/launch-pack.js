// launch-pack: the skill pack that runs launch-check, page-speed, meta (the
// SEO tags) and http-headers (the security headers) on one public URL, then
// answers ONE fix list read from their four answers (`finish` in
// src/tools/skill-runner.js). Pure: it reads the steps' answers and reaches
// nothing.
//
// Each fix names the check that found it, what was found and what to change.
// Fixes that name the same thing (a missing title flagged by launch-check and
// by meta) are one fix, at the higher severity, with the other check in
// alsoFlaggedBy. Fixes are ranked high, then medium, then low, in step order
// inside a severity. A check that could not be made is listed in notChecked,
// never as a fix; a step that failed is listed there too.
//
// `found` quotes what the page says (its title, a header value): text the
// site's owner wrote, so the answer carries untrustedContent.
import { partialFields } from "../partial-answer.js";

export const LAUNCH_PACK_LIMITS = Object.freeze({ maxFixes: 50, maxWhere: 5, foundMax: 200 });
/** Fixed text on every answer: what the fix list is, and what it is not. */
export const LAUNCH_PACK_NOTICE = "The fix list comes from automated checks of one public URL and its site at one moment. It is not a legal or security clearance.";
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
const STEP_ORDER = ["launch-check", "page-speed", "meta", "http-headers"];

const short = (v) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > LAUNCH_PACK_LIMITS.foundMax ? `${s.slice(0, LAUNCH_PACK_LIMITS.foundMax)}...` : s;
};
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The page URL every step reads: https:// assumed when left out. */
export function launchPackUrl(args) {
  const raw = typeof args?.url === "string" ? args.url.trim() : "";
  if (!raw) throw Object.assign(new Error('"url" is required: the public page to check, e.g. "https://example.com"'), { statusCode: 400 });
  if (raw.length > 2048) throw Object.assign(new Error('"url" is at most 2048 characters'), { statusCode: 400 });
  let at;
  try { at = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { at = null; }
  if (!at || !["http:", "https:"].includes(at.protocol)) throw Object.assign(new Error('"url" must be a public http(s) address, e.g. "https://example.com"'), { statusCode: 400 });
  at.hash = "";
  return at.href;
}

// launch-check: its own checks, ranked by whether they block a launch.
function launchCheckFixes(lc, add, notChecked) {
  for (const c of Array.isArray(lc?.checks) ? lc.checks : []) {
    if (!isObj(c) || typeof c.id !== "string") continue;
    if (c.result === "not-checked") { notChecked.push({ check: `launch-check: ${c.id}`, found: short(c.found) }); continue; }
    if (c.result !== "fail" && c.result !== "warn") continue;
    const severity = c.result === "fail" ? (c.blocksLaunch ? "high" : "medium") : (c.blocksLaunch ? "medium" : "low");
    add({ topic: c.id, severity, check: `launch-check: ${c.id}`, found: short(c.found), fix: short(c.fix || "See the check's finding.") });
  }
}

// page-speed: Web Vitals against the published good / poor lines, then the
// opportunities, one fix per kind with the places it was measured.
const VITALS = [
  { key: "lcpMs", topic: "largest-contentful-paint", poor: 4000, needs: 2500, unit: "ms", name: "Largest contentful paint", fix: "Make the largest element paint sooner: serve it early, load it eagerly and keep scripts from blocking it." },
  { key: "cls", topic: "cumulative-layout-shift", poor: 0.25, needs: 0.1, unit: "", name: "Cumulative layout shift", fix: "Reserve space for images, embeds and late content so the page does not move while it loads." },
  { key: "totalBlockingTimeMs", topic: "total-blocking-time", poor: 600, needs: 200, unit: "ms", name: "Total blocking time", fix: "Break up long scripts and defer what the first view does not need, so the main thread stays free." },
];
const OPPORTUNITY_FIX = {
  "render-blocking-script": ["low", "Add defer to scripts in the head, or async when their order does not matter."],
  "render-blocking-stylesheet": ["low", "Inline the CSS the first view needs and load the rest without blocking the first paint."],
  "image-missing-dimensions": ["low", "Give each image width and height attributes so the layout does not shift."],
  "image-oversized": ["low", "Serve each image at the size it is shown."],
  "font-display-missing": ["low", "Add font-display: swap to each @font-face rule."],
  "large-resource": ["low", "Shrink, compress or split resources over 100 KB."],
  "uncompressed-response": ["low", "Serve text responses with gzip or brotli."],
  "missing-cache-headers": ["low", "Send Cache-Control on static assets."],
  "short-cache-lifetime": ["low", "Give static assets a long max-age and change their URL when they change."],
  "third-party-host": ["low", "Drop requests to other hosts the page does not need, and preconnect to the ones it does."],
  "long-task": ["low", "Break up long scripts so the main thread stays free."],
  "layout-shift": ["low", "Reserve space for the element that moves."],
  "lcp-image-lazy-loaded": ["medium", "Load the largest image eagerly (remove loading=lazy) and give it fetchpriority=high."],
  "lcp-text-behind-web-font": ["low", "Preload the web font, or use font-display: swap, so the text paints without waiting for it."],
  "console-error": ["medium", "Fix the errors the page logs to the console."],
};
// Facts, not fixes: the LCP element and the bytes by type are read above.
const OPPORTUNITY_INFO = new Set(["lcp-element", "transfer-by-type"]);

function pageSpeedFixes(ps, add) {
  const vitals = isObj(ps?.webVitals) ? ps.webVitals : {};
  for (const v of VITALS) {
    const n = Number(vitals[v.key]);
    if (!Number.isFinite(n) || n <= v.needs) continue;
    add({ topic: v.topic, severity: n > v.poor ? "high" : "medium", check: `page-speed: ${v.topic}`, found: `${v.name} ${v.unit === "ms" ? `${Math.round(n)} ms` : n} (good is ${v.needs}${v.unit === "ms" ? " ms" : ""} or less)`, fix: v.fix });
  }
  const byId = new Map();
  for (const o of Array.isArray(ps?.opportunities) ? ps.opportunities : []) {
    if (!isObj(o) || typeof o.id !== "string" || OPPORTUNITY_INFO.has(o.id)) continue;
    if (!byId.has(o.id)) byId.set(o.id, []);
    byId.get(o.id).push(o);
  }
  for (const [id, list] of byId) {
    const [severity, fix] = OPPORTUNITY_FIX[id] || ["low", short(list[0].detail || id)];
    const where = [...new Set(list.map((o) => o.element || o.url).filter((w) => typeof w === "string" && w))];
    add({
      topic: `page-speed:${id}`, severity, check: `page-speed: ${id}`, found: short(`${list.length > 1 ? `${list.length} found; first: ` : ""}${list[0].detail || id}`), fix,
      ...(where.length ? { where: where.slice(0, LAUNCH_PACK_LIMITS.maxWhere), wherePartial: partialFields(where.length, Math.min(where.length, LAUNCH_PACK_LIMITS.maxWhere)) } : {}),
    });
  }
}

// meta: the tags search results and shared links show.
function metaFixes(m, add) {
  if (!isObj(m)) return;
  const title = typeof m.title === "string" ? m.title.trim() : "";
  const desc = typeof m.description === "string" ? m.description.trim() : "";
  const og = isObj(m.og) ? m.og : {};
  const tw = isObj(m.twitter) ? m.twitter : {};
  if (!title) add({ topic: "title", severity: "medium", check: "meta: title", found: "none", fix: "Add a title that says what the page is." });
  else if (title.length > 60) add({ topic: "title-length", severity: "low", check: "meta: title-length", found: `${title.length} characters: ${short(title)}`, fix: "Keep the title at 60 characters or fewer so search results show it whole." });
  if (!desc) add({ topic: "description", severity: "medium", check: "meta: description", found: "none", fix: "Add a meta description." });
  else if (desc.length > 160 || desc.length < 50) add({ topic: "description-length", severity: "low", check: "meta: description-length", found: `${desc.length} characters`, fix: "Write a meta description of 50 to 160 characters." });
  if (!og.image || !og.title) add({ topic: "share-card", severity: "low", check: "meta: share-card", found: `${og.title ? "" : "no og:title"}${!og.title && !og.image ? ", " : ""}${og.image ? "" : "no og:image"}`, fix: "Add og:title and og:image so a shared link shows a card." });
  if (!tw.card) add({ topic: "twitter-card", severity: "low", check: "meta: twitter-card", found: "none", fix: "Add a twitter:card meta tag so a shared link shows a preview." });
  if (!m.canonical) add({ topic: "canonical", severity: "low", check: "meta: canonical", found: "none", fix: "Add a canonical link to the page's own address." });
}

// http-headers: the scored security headers it reports missing, and its warnings.
const HEADER_FIX = {
  HSTS: ["medium", "Send Strict-Transport-Security with a max-age of at least 180 days."],
  CSP: ["medium", "Add a Content-Security-Policy; start in report-only mode, then enforce it."],
  XFO: ["low", "Send X-Frame-Options: DENY, or a CSP frame-ancestors rule."],
  XCTO: ["low", "Send X-Content-Type-Options: nosniff."],
  RP: ["low", "Send a Referrer-Policy such as strict-origin-when-cross-origin."],
  PP: ["low", "Send a Permissions-Policy that turns off the browser features the site does not use."],
};
const WARNING_FIX = [
  [/^CSP is present but/, "medium", "csp-weak", "Replace 'unsafe-inline' and wildcard script sources with nonces or hashes."],
  [/^CSP is report-only/, "low", "csp-report-only", "Switch the report-only policy to an enforced Content-Security-Policy once its reports are clean."],
  [/^HSTS max-age is below/, "low", "hsts-short", "Raise the HSTS max-age to at least 180 days."],
  [/^HSTS does not includeSubDomains/, "low", "hsts-subdomains", "Add includeSubDomains to HSTS once every subdomain serves https."],
  [/^X-Powered-By/, "low", "x-powered-by", "Remove the X-Powered-By header in the app."],
];

function headerFixes(h, add) {
  const sec = isObj(h?.security) ? h.security : null;
  if (!sec) return;
  const headers = isObj(h.headers) ? h.headers : {};
  const frameAncestors = /frame-ancestors/i.test(String(headers["content-security-policy"] || ""));
  for (const f of Array.isArray(sec.findings) ? sec.findings : []) {
    if (!isObj(f) || f.present !== false || f.advisory || !HEADER_FIX[f.header]) continue;
    if (f.header === "XFO" && frameAncestors) continue;
    const [severity, fix] = HEADER_FIX[f.header];
    add({ topic: `header:${f.header}`, severity, check: `http-headers: ${f.header}`, found: "missing", fix });
  }
  for (const w of Array.isArray(sec.warnings) ? sec.warnings : []) {
    if (typeof w !== "string" || /^info:/i.test(w)) continue;
    const known = WARNING_FIX.find(([re]) => re.test(w));
    const [, severity, id, fix] = known || [null, "low", "warning", w];
    add({ topic: `header-warning:${id}:${known ? "" : w}`, severity, check: `http-headers: ${id}`, found: short(w), fix: short(fix) });
  }
}

/** The pack's own fields, from its steps' answers (`prior`, keyed by slug). */
export function launchPackAnswer(_args, prior = {}) {
  const fixes = [];
  const byTopic = new Map();
  const notChecked = [];
  let order = 0;
  const add = (f) => {
    const seen = byTopic.get(f.topic);
    if (!seen) { const row = { ...f, order: order++ }; byTopic.set(f.topic, row); fixes.push(row); return; }
    // The same thing found twice: one fix, the higher severity, both checks named.
    (seen.alsoFlaggedBy ||= []).push(f.check);
    if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[seen.severity]) Object.assign(seen, { severity: f.severity });
  };
  for (const slug of STEP_ORDER) if (!isObj(prior[slug])) notChecked.push({ check: slug, found: "this step did not answer; its checks were not made" });
  launchCheckFixes(prior["launch-check"], add, notChecked);
  pageSpeedFixes(prior["page-speed"], add);
  metaFixes(prior.meta, add);
  headerFixes(prior["http-headers"], add);
  fixes.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.order - b.order);
  const kept = fixes.slice(0, LAUNCH_PACK_LIMITS.maxFixes).map(({ topic: _t, order: _o, ...f }) => f);
  const count = (s) => fixes.filter((f) => f.severity === s).length;
  const lc = prior["launch-check"];
  return {
    ready: isObj(lc) && (lc.ready === true || lc.ready === false) ? lc.ready : null,
    fixCount: { high: count("high"), medium: count("medium"), low: count("low") },
    fixes: kept,
    fixesPartial: partialFields(fixes.length, kept.length),
    notChecked,
    notice: LAUNCH_PACK_NOTICE,
    untrustedContent: true,
  };
}
