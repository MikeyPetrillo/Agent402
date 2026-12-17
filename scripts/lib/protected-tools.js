// Protected tools: changed only by a new version beside the old route.
//
// A protected tool keeps its route, its price (it may fall), every field of its
// sample output with its type, every input it takes with no new required one,
// and when it takes the money. The list is private and never committed: JSON
// (raw or base64) in PROTECTED_TOOLS_JSON, or the file PROTECTED_TOOLS_FILE
// names. Shape:
//   { "slugs": ["tool-a"],
//     "exceptions": [{ "slug", "kind": one of KINDS, "what", "date": "YYYY-MM-DD", "reason" }] }
// An exception excuses one exact change: `what` is the line a local run of
// scripts/test-protected-tools.js prints for it.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findToolDefs, shapeOf } from "./repeat-use-defs.js";

export const KINDS = Object.freeze(["gone", "route", "price", "output", "input", "charging"]);
export const MIN_REASON_CHARS = 30;

const TOOLS_DIR = fileURLToPath(new URL("../../src/tools/", import.meta.url));
/** The catalog definitions of `slug` in the tools folder `dir` of a tree. The
 *  router's tiers are built at boot, so they are built here the same way. */
export async function protectedDefs(slug, { dir = TOOLS_DIR } = {}) {
  if (/^route-execute(-|$)/.test(slug)) {
    const { EXEC_TIERS, buildRouteExecuteTool } = await import(pathToFileURL(`${dir}route-execute.js`).href);
    return EXEC_TIERS.filter((t) => t.slug === slug).map((tier) => buildRouteExecuteTool({ getCatalog: () => ({}), tier }));
  }
  return findToolDefs(slug, { dir });
}

/** What the guard reads of one catalog definition. */
export function recordOf(def, { settlesFirst = false } = {}) {
  const schema = def.discovery?.inputSchema || {};
  return {
    route: def.route,
    priceUsd: Number(String(def.price ?? "").replace(/^\$/, "")),
    output: shapeOf(def.discovery?.output?.example ?? null),
    inputs: Object.keys(schema.properties || {}),
    required: Array.isArray(schema.required) ? schema.required : [],
    settlesFirst,
  };
}

/** What `now` breaks of what `then` promised: [{ kind, what }]. */
export function brokenPromises(then, now) {
  if (!then) return [];
  if (!now) return [{ kind: "gone", what: "the tool is no longer in the catalog" }];
  const out = [];
  if (then.route !== now.route) out.push({ kind: "route", what: `route ${then.route} -> ${now.route}` });
  if (Number.isFinite(then.priceUsd) && !(now.priceUsd <= then.priceUsd + 1e-12)) out.push({ kind: "price", what: `price ${then.priceUsd} -> ${now.priceUsd} USD` });
  // A field the base sample held as null may take any type.
  const lost = Object.keys(then.output).filter((k) => !(k in now.output) || (then.output[k] !== "null" && now.output[k] !== then.output[k]));
  if (lost.length) out.push({ kind: "output", what: `sample output lost or retyped ${lost.slice(0, 8).join(", ")}` });
  const gone = then.inputs.filter((k) => !now.inputs.includes(k));
  const must = now.required.filter((k) => !then.required.includes(k));
  if (gone.length) out.push({ kind: "input", what: `input ${gone.join(", ")} no longer taken` });
  if (must.length) out.push({ kind: "input", what: `input ${must.join(", ")} now required` });
  if (!then.settlesFirst && now.settlesFirst) out.push({ kind: "charging", what: "may now settle the payment before its work" });
  return out;
}

/** The private list, or null when neither setting names one. Throws when it cannot be read. */
export function readList(env = process.env) {
  const text = (env.PROTECTED_TOOLS_JSON || (env.PROTECTED_TOOLS_FILE ? readFileSync(env.PROTECTED_TOOLS_FILE, "utf8") : "")).trim();
  if (!text) return null;
  return JSON.parse(text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8"));
}

/** Why a list cannot be used, [] when it can. Names an entry by position only. */
export function listFaults(list) {
  const faults = [];
  if (Object.keys(list || {}).sort().join() !== "exceptions,slugs") faults.push("the fields are not exceptions and slugs");
  const slugs = Array.isArray(list?.slugs) ? list.slugs : [];
  if (!slugs.length || slugs.some((s) => typeof s !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(s))) faults.push("slugs is not a list of slugs");
  for (const [i, e] of (Array.isArray(list?.exceptions) ? list.exceptions : [null]).entries()) {
    if (!e || Object.keys(e).sort().join() !== "date,kind,reason,slug,what" || !KINDS.includes(e.kind) || typeof e.what !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e.date) || typeof e.reason !== "string" || e.reason.trim().length < MIN_REASON_CHARS) faults.push(`exception ${i + 1} needs slug, kind, what, date and a reason of ${MIN_REASON_CHARS} characters or more`);
  }
  return faults;
}

/** Every break of a listed tool no exception names exactly. */
export function findings({ list, then, now }) {
  const excused = new Set((list.exceptions || []).map((e) => `${e.slug}|${e.kind}|${e.what}`));
  return [...new Set(list.slugs)].sort().flatMap((slug) => brokenPromises(then[slug], now[slug]).filter((b) => !excused.has(`${slug}|${b.kind}|${b.what}`)).map((b) => ({ slug, ...b })));
}

/** What a run may print of its findings: in CI, whose logs are public, a count only. */
export function reportLines(found, { publicLog }) {
  if (!found.length) return [];
  return publicLog ? [`${found.length} change(s) to protected tools: run it locally to see which`] : found.map((f) => `${f.slug} [${f.kind}]: ${f.what}`);
}
