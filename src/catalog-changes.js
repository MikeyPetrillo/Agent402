// GET /api/catalog-changes: a free, dated list of catalog changes (tools and
// skill packs added, retired and repriced), so an agent knows when to re-run
// its own fixtures. Built only from records the repo already keeps; nothing is
// typed here and no date is guessed:
//
//   added     src/generated/catalog-added.json (scripts/gen-catalog-added.js):
//             the day a live tool's route segment, or a live pack, first
//             appeared in scripts/published-slugs.json. Routes already there
//             in that file's first commit were published on or before that
//             day: they get no row of their own and are counted in
//             `addedOnOrBefore`. A live route outside /api/<segment> and
//             /api/skill/<pack> (the /v1 model routes) is counted in
//             `undatedLiveTools`, never given a day.
//   retired   src/retired-tools.js (RETIRED_TOOLS, RETIRED_PACKS): the
//             retirement day and the named replacement, as the 410 answers say.
//   repriced  a changelog item (src/changelog.js, the groups the page shows
//             now) that starts "Pricing:" and names a live slug, in backticks
//             or as a bare word (those items are lists of slugs). The price is
//             today's list price from the catalog, never typed.
//
// The rows are computed once per catalog (the catalog is fixed once the server
// listens) and filtered per request. The list is newest first and capped; the
// answer carries the partial-answer fields (src/partial-answer.js).
import { readFileSync } from "node:fs";
import { CHANGELOG_ENTRIES } from "./changelog.js";
import { RETIRED_TOOLS, RETIRED_PACKS } from "./retired-tools.js";
import { partialFields } from "./partial-answer.js";

export const CATALOG_CHANGES_PATH = "/api/catalog-changes";
export const CATALOG_CHANGES_KINDS = Object.freeze(["added", "retired", "repriced"]);
export const CATALOG_CHANGES_DEFAULT_LIMIT = 200;
export const CATALOG_CHANGES_MAX_LIMIT = 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readAddedTable() {
  try {
    const j = JSON.parse(readFileSync(new URL("./generated/catalog-added.json", import.meta.url), "utf8"));
    return { baseline: DATE_RE.test(j.baseline) ? j.baseline : null, tools: j.tools || {}, packs: j.packs || {} };
  } catch { return { baseline: null, tools: {}, packs: {} }; }
}

function shownEntries() {
  return CHANGELOG_ENTRIES.filter((e) => typeof e.shownWhen !== "function" || e.shownWhen());
}

/** The live slugs an item names. A slug with a hyphen or digit counts as any
 *  whole token (case kept: "DNS" is not `dns`); a one-word slug is also an
 *  English word, so it counts only backticked or as an entry of the item's
 *  list (after ", ", ": " or "and ", or before a comma): "402 answer and the
 *  OpenAPI document" names no tool. */
function slugsNamed(text, slugs) {
  const tokens = new Set(text.split(/[^a-z0-9-]+/).filter(Boolean));
  return slugs.filter((s) => {
    if (!tokens.has(s) && !text.includes(`\`${s}\``)) return false;
    if (/[-0-9]/.test(s) || text.includes(`\`${s}\``)) return true;
    return new RegExp(`(?:(?:, |: |\\band )${s}(?![a-z0-9-]))|(?:(?<![a-z0-9-])${s},)`).test(text);
  });
}

/** Where a live definition is published: { kind: "tools"|"packs", key } or null. */
function publishedKey(def) {
  const path = String(def.route || "").split(" ").pop();
  let m = /^\/api\/skill\/([a-z0-9-]+)$/.exec(path);
  if (m) return { kind: "packs", key: m[1] };
  m = /^\/api\/([a-z0-9-]+)$/.exec(path);
  return m ? { kind: "tools", key: m[1] } : null;
}

/** Every change row, newest first. `catalog`: route -> definition. */
export function buildCatalogChanges(catalog, { added = readAddedTable(), entries = shownEntries() } = {}) {
  const defs = Object.values(catalog || {}).filter((d) => d && typeof d.slug === "string");
  const live = new Map(defs.map((d) => [d.slug, d]));
  const slugs = [...live.keys()];
  const rows = [];
  let onOrBefore = 0, undated = 0;
  for (const d of defs) {
    const at = publishedKey(d);
    const day = at && added[at.kind][at.key];
    if (day && DATE_RE.test(day)) rows.push({ date: day, kind: "added", slug: d.slug, route: d.route, price: d.price ?? null, source: "published-slugs" });
    else if (at && added.baseline) onOrBefore++;
    else undated++;
  }
  for (const e of entries) {
    if (!DATE_RE.test(String(e.date))) continue;
    for (const item of e.items || []) {
      const text = String(item);
      if (!/^\s*Pricing:/.test(text)) continue;
      for (const s of slugsNamed(text, slugs)) {
        const d = live.get(s);
        rows.push({ date: e.date, kind: "repriced", slug: s, route: d.route, price: d.price ?? null, source: "changelog", text });
      }
    }
  }
  const retiredRow = (slug, e, route) => {
    const rep = e.replacement && live.get(e.replacement);
    return { date: e.retiredAt, kind: "retired", slug, route, replacement: rep ? { slug: rep.slug, route: rep.route } : null, ...(e.note ? { note: e.note } : {}), source: "retired-tools" };
  };
  for (const [slug, e] of Object.entries(RETIRED_TOOLS)) if (DATE_RE.test(String(e.retiredAt))) rows.push(retiredRow(slug, e, e.route || `/api/${slug}`));
  for (const [slug, e] of Object.entries(RETIRED_PACKS)) if (DATE_RE.test(String(e.retiredAt))) rows.push(retiredRow(`skill-${slug}`, e, `/api/skill/${slug}`));
  const kindOrder = { retired: 0, added: 1, repriced: 2 };
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (kindOrder[a.kind] - kindOrder[b.kind]) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)));
  return { rows, baseline: added.baseline, onOrBefore, undated, liveTools: slugs.length };
}

/** Reads the query: { since, kind, slug, limit } or { error }. */
export function parseCatalogChangesQuery(q = {}) {
  const one = (v) => (Array.isArray(v) ? v[0] : v);
  const since = one(q.since);
  const kind = one(q.kind);
  const slug = one(q.slug);
  const limitRaw = one(q.limit);
  if (since !== undefined && (typeof since !== "string" || !DATE_RE.test(since))) return { error: "since must be a date, YYYY-MM-DD." };
  if (kind !== undefined && !CATALOG_CHANGES_KINDS.includes(kind)) return { error: `kind must be one of ${CATALOG_CHANGES_KINDS.join(", ")}.` };
  if (slug !== undefined && (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,119}$/.test(slug))) return { error: "slug must be a catalog slug." };
  let limit = CATALOG_CHANGES_DEFAULT_LIMIT;
  if (limitRaw !== undefined) {
    if (typeof limitRaw !== "string" || !/^\d{1,4}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > CATALOG_CHANGES_MAX_LIMIT) return { error: `limit must be 1 to ${CATALOG_CHANGES_MAX_LIMIT}.` };
    limit = Number(limitRaw);
  }
  return { since, kind, slug, limit };
}

/** The answer for one request, from rows built once. */
export function catalogChangesAnswer(built, { since, kind, slug, limit = CATALOG_CHANGES_DEFAULT_LIMIT } = {}, baseUrl = "") {
  const matched = built.rows.filter((r) => (!since || r.date >= since) && (!kind || r.kind === kind) && (!slug || r.slug === slug));
  const changes = matched.slice(0, limit);
  return {
    document: "agent402-catalog-changes",
    url: `${baseUrl}${CATALOG_CHANGES_PATH}`,
    filters: { since: since ?? null, kind: kind ?? null, slug: slug ?? null, limit },
    sources: {
      added: "The day the route was first published (the published-routes record in the repository).",
      retired: "The retirement registry: the day and replacement each retired route's 410 answer names.",
      repriced: "Changelog items under Pricing that name the tool; price is today's list price.",
    },
    addedOnOrBefore: built.baseline ? { date: built.baseline, liveTools: built.onOrBefore } : null,
    undatedLiveTools: built.undated,
    liveTools: built.liveTools,
    changelog: `${baseUrl}/changelog`,
    fingerprints: `${baseUrl}/api/tool-fingerprints`,
    ...partialFields(matched.length, changes.length),
    changes,
  };
}
