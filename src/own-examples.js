// The published example of a tool, on a self-hosted copy.
//
// Many examples read a page or a file of the hosted service, and an agent that
// copies one would call it. A copy's examples read the copy itself, which
// serves the same pages and sample files. Where the copy's own address cannot
// be fetched (a local or private one: the fetch tools refuse those), a sample
// file is read from the project's repository and a page is example.com.
//
// Called once at boot over the served catalog and skill packs (src/server.js),
// never on the hosted service.
import { isHostedService } from "./operator-identity.js";
import { REPO_SLUG } from "./repo-link.js";

const LOCAL_HOST = /^(?:localhost|.*\.(?:localhost|local|internal|lan|home|test)|0\.0\.0\.0|127\.[\d.]+|10\.[\d.]+|192\.168\.[\d.]+|169\.254\.[\d.]+|172\.(?:1[6-9]|2\d|3[01])\.[\d.]+|\[.*\]|[^.]+)$/i;
const parsed = (base) => { try { return new URL(base); } catch { return null; } };
/** Whether a tool on the internet can read this address. */
export const publicBase = (base) => { const u = parsed(base); return !!u && /^https?:$/.test(u.protocol) && !LOCAL_HOST.test(u.hostname); };

const RAW = `https://raw.githubusercontent.com/${REPO_SLUG}/main/assets`;
/** Where the sample files (/fixtures) are read from. */
export const fixtureBase = (base) => (publicBase(base) ? `${base}/fixtures` : `${RAW}/fixtures`);

// The release notes feed is the hosted service's own, so a copy's examples
// read a public one whose robots.txt allows it, and its sitemap on a local copy.
const FEED = "https://www.rfc-editor.org/rfcrss.xml";
const SITEMAP = "https://www.rfc-editor.org/sitemap.xml";
const HOSTED_URL = /https:\/\/(?:www\.)?agent402\.tools(\/[^\s"'<>`)\],}]*)?/g;
const HOSTED_NAME = /(?<![\w@./-])agent402\.tools(?![\w/-]|\.\w)/g;

/** `text` with each hosted address read from this copy. `keepPath`: an address
 *  in an answer keeps its path on example.com; one to call does not. */
function example(text, base, { host, keepPath = false }) {
  const open = publicBase(base);
  return text.replace(HOSTED_URL, (_m, rest = "") => {
    const stop = /(?<![.,;:])[.,;:]+$/.exec(rest)?.[0] || "";
    const path = stop ? rest.slice(0, -stop.length) : rest;
    if (path === "/changelog.xml") return FEED + stop;
    if (path.startsWith("/fixtures/")) return fixtureBase(base) + path.slice("/fixtures".length) + stop;
    if (open) return base + path + stop;
    if (path === "/sitemap.xml" && !keepPath) return SITEMAP + stop;
    if (path === "/health") return `${RAW}/fixtures/sample-openapi.json${stop}`;
    return `https://example.com${keepPath ? path : path ? "/" : ""}${stop}`;
  }).replace(HOSTED_NAME, () => host);
}

function deep(value, f) {
  if (typeof value === "string") return f(value);
  if (Array.isArray(value)) return value.map((x) => deep(x, f));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, deep(x, f)]));
  return value;
}
const mentions = (value) => { try { return JSON.stringify(value)?.includes("agent402.tools") === true; } catch { return false; } };
// An example that names a site by its address names it the same way by its
// name; one that only names a domain (a DNS or certificate read) reads
// example.com, which has every record a lookup asks for.
const siteName = (value, base) => (publicBase(base) && JSON.stringify(value).includes("https://agent402.tools") ? new URL(base).host : "example.com");

/** One tool definition's `discovery`, as this server publishes it. */
export function ownDiscovery(def, base) {
  const d = def?.discovery;
  if (!d || !mentions(d)) return d;
  // A lookup of a seller reads one the index can hold: this server.
  const host = publicBase(base) && /seller/.test(def.slug || "") ? new URL(base).host : siteName(d, base);
  const out = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, deep(v, (s) => example(s, base, { host, keepPath: k === "output" }))]));
  // The one example whose point is a redirect: an address that has one.
  if (def.slug === "unshorten-url") {
    const turn = (s) => s.replaceAll(/https:\/\/www\.agent402\.tools\//g, "http://github.com/").replaceAll("https://agent402.tools/", "https://github.com/");
    return deep(d, turn);
  }
  return out;
}

/** The served catalog and skill packs, changed in place. */
export function applyOwnExamples(catalog, packs, base, env = process.env) {
  if (isHostedService(env.BASE_URL, env) || !base) return;
  for (const def of Object.values(catalog)) if (def?.discovery) {
    def.discovery = ownDiscovery(def, base);
    if (def.fromInput) def.fromInput = ownDiscovery({ slug: def.slug, discovery: def.fromInput }, base);
  }
  for (const pack of packs) {
    if (!mentions(pack)) continue;
    const host = siteName(pack, base);
    for (const k of Object.keys(pack)) pack[k] = deep(pack[k], (s) => example(s, base, { host }));
  }
}
