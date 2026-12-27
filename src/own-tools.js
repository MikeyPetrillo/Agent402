// An operator's own tools, from one folder on this machine.
//
//   OPERATOR_TOOLS_DIR=./my-tools
//
// Each .js or .mjs file in the folder has one tool, or a list of tools, as its
// default export: the same object a kit in src/tools/ holds (wiki/Self-Hosting,
// "Your own tools and upgrades"; examples/own-tools/ is a working one). They
// join the catalog at boot, so the 402, /api/pricing, the tool pages,
// /openapi.json and the MCP listing carry them like any other tool.
//
// Only files in the folder itself are read: no address, no folder below it. A
// file is code the operator runs with the server's own access. Routes sit under
// /api/own/, so a tool never takes an address this server or a later release
// uses, and only the fields listed here are taken: the ones that change how a
// call is paid for stay with the source. A mistake stops the boot with the file
// and the tool named. Unset (the hosted service), nothing is read.
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigError } from "./config-error.js";
import { MAX_OVERRIDE_PRICE_USD } from "./tool-overrides.js";

const FIELDS = new Set(["route", "name", "slug", "category", "price", "description", "tags", "aliases", "discovery", "validateInput", "mimeType", "handler"]);
const MIN_PRICE_USD = 0.001;
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";

/** What is wrong with one tool, or null. */
export function ownToolProblem(t, { categories = null } = {}) {
  if (!isObject(t)) return "is not an object with route, name, slug, category, price, description, discovery and handler";
  for (const k of Object.keys(t)) if (!FIELDS.has(k)) return `has a field "${k}" that is not one of ${[...FIELDS].join(", ")}`;
  if (!isText(t.slug) || t.slug.length > 60 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t.slug)) return 'needs a "slug" of lowercase letters, digits and single hyphens, for example "reverse-text"';
  if (t.route !== `GET /api/own/${t.slug}` && t.route !== `POST /api/own/${t.slug}`) return `needs "route" to be "POST /api/own/${t.slug}" or "GET /api/own/${t.slug}"`;
  for (const k of ["name", "description"]) if (!isText(t[k])) return `needs a "${k}"`;
  if (!isText(t.category) || (categories && !categories.includes(t.category))) return `needs a "category"${categories ? ` that is one of ${categories.join(", ")}` : ""}`;
  const usd = typeof t.price === "string" && /^\$\d{1,6}(?:\.\d{1,6})?$/.test(t.price) ? Number(t.price.slice(1)) : NaN;
  if (!(usd >= MIN_PRICE_USD && usd <= MAX_OVERRIDE_PRICE_USD)) return `needs a "price" written like "$0.002", from $${MIN_PRICE_USD} to $${MAX_OVERRIDE_PRICE_USD}`;
  for (const k of ["tags", "aliases"]) if (t[k] !== undefined && !(Array.isArray(t[k]) && t[k].every(isText))) return `needs "${k}" to be a list of words`;
  if (t.mimeType !== undefined && !isText(t.mimeType)) return 'needs "mimeType" to be a content type, for example "image/png"';
  for (const k of ["handler", ...(t.validateInput === undefined ? [] : ["validateInput"])]) if (typeof t[k] !== "function") return `needs "${k}" to be a function`;
  const d = t.discovery;
  if (!isObject(d) || !isObject(d.input) || !isObject(d.inputSchema) || !isObject(d.inputSchema.properties)) return 'needs "discovery" with an example "input" and an "inputSchema" that has "properties"';
  if (t.route.startsWith("POST ") !== (d.bodyType === "json")) return t.route.startsWith("POST ") ? 'takes a POST, so "discovery" needs bodyType: "json"' : 'takes a GET, so "discovery" must not have a bodyType';
  if (d.inputSchema.required !== undefined && !Array.isArray(d.inputSchema.required)) return 'needs "required" in its inputSchema to be a list of input names';
  for (const k of d.inputSchema.required || []) if (!Object.hasOwn(d.input, k)) return `requires "${k}", which its example input leaves out`;
  if (!isObject(d.output) || d.output.example === undefined) return 'needs "discovery.output.example", the answer to its example input';
  return null;
}

/** The tools of OPERATOR_TOOLS_DIR, checked; [] when it is unset. */
export async function loadOwnTools(env = process.env, { categories = null } = {}) {
  const set = String(env.OPERATOR_TOOLS_DIR || "").trim();
  if (!set) return [];
  const fail = (msg) => { throw new ConfigError(`OPERATOR_TOOLS_DIR (${set}): ${msg}`); };
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(set)) fail("must be a folder on this machine, not an address");
  const dir = resolve(set);
  let names = [];
  try {
    if (!statSync(dir).isDirectory()) fail("is not a folder");
    names = readdirSync(dir).filter((n) => /\.m?js$/.test(n) && !n.startsWith(".")).sort();
  } catch (e) { if (e instanceof ConfigError) throw e; fail(`cannot be read (${e?.code || e?.message || e})`); }
  if (!names.length) fail("has no .js or .mjs file in it");
  const out = [];
  for (const n of names) {
    let mod;
    try { mod = await import(pathToFileURL(join(dir, n)).href); } catch (e) { fail(`${n} does not load: ${e?.message || e}`); }
    const list = Array.isArray(mod.default) ? mod.default : [mod.default];
    if (mod.default === undefined || !list.length) fail(`${n} has no default export; it needs one tool, or a list of tools`);
    list.forEach((t, i) => {
      const wrong = ownToolProblem(t, { categories });
      if (wrong) fail(`${n}, ${isText(t?.slug) ? `tool "${t.slug}"` : `tool ${i + 1}`} ${wrong}`);
      out.push({ file: n, tool: { ...t } });
    });
  }
  return out;
}

/** Add them to the catalog in place; the tools added. A slug already taken,
 *  by this server's catalog or by another file, stops the boot. */
export function addOwnTools(catalog, loaded, { taken = () => false } = {}) {
  const slugs = new Set(Object.values(catalog).map((d) => d?.slug));
  for (const { file, tool } of loaded) {
    if (slugs.has(tool.slug) || catalog[tool.route] || taken(tool.slug)) throw new ConfigError(`OPERATOR_TOOLS_DIR: ${file}, tool "${tool.slug}" has the slug of another tool on this server; give yours another one`);
    slugs.add(tool.slug);
    catalog[tool.route] = tool;
  }
  return loaded.map((l) => l.tool);
}
