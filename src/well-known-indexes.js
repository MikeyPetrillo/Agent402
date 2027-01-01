// Two well-known lists an agent that knows only this origin can start from,
// each naming only what this server answers:
//   /.well-known/api-catalog              the APIs here, as a linkset (RFC 9727, RFC 9264)
//   /.well-known/agent-skills/index.json  the Agent Skill files here, each with
//                                         the digest of its bytes (discovery format 0.2.0)
//   /.well-known/ai-catalog.json          the documents that describe this server to an
//                                         agent, one entry each (aiCatalog)
// scripts/test-well-known-indexes.js.
import { createHash } from "node:crypto";
import { a2aEnabled, A2A_PATH } from "./a2a-switch.js";
import { leadForSurface } from "./positioning.js";
import { serviceName } from "./own-copy.js";

export const API_CATALOG_PATH = "/.well-known/api-catalog";
export const API_CATALOG_PROFILE = "https://www.rfc-editor.org/info/rfc9727";
export const API_CATALOG_TYPE = `application/linkset+json; profile="${API_CATALOG_PROFILE}"`;
export const AGENT_SKILLS_INDEX_PATH = "/.well-known/agent-skills/index.json";
export const AGENT_SKILLS_SCHEMA = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
/** The format's bound on a skill's description, in characters. */
export const SKILL_DESCRIPTION_MAX = 1024;

/** The catalog: the tools' HTTP API, the MCP connector and, while it is
 *  served (A2A_ENDPOINT), the A2A endpoint, each with the documents that
 *  describe it. */
export function apiCatalog(baseUrl) {
  const b = String(baseUrl).replace(/\/+$/, "");
  const json = "application/json";
  const status = [{ href: `${b}/api/status`, type: json }];
  return {
    linkset: [
      { anchor: `${b}${API_CATALOG_PATH}`, item: [{ href: `${b}/api`, title: "Tools over HTTP" }, { href: `${b}/mcp`, title: "MCP connector" }, ...(a2aEnabled() ? [{ href: `${b}${A2A_PATH}`, title: "A2A endpoint" }] : [])] },
      {
        anchor: `${b}/api`,
        "service-desc": [{ href: `${b}/openapi.json`, type: json }],
        "service-doc": [{ href: `${b}/docs/api`, type: "text/html" }],
        "service-meta": [{ href: `${b}/.well-known/x402`, type: json }, { href: `${b}/api/pricing`, type: json }],
        status,
      },
      {
        anchor: `${b}/mcp`,
        "service-desc": [{ href: `${b}/mcp/server-card`, type: "application/mcp-server-card+json" }],
        "service-doc": [{ href: `${b}/docs/MCP-Connector`, type: "text/html" }],
        status,
      },
      ...(a2aEnabled() ? [{
        anchor: `${b}${A2A_PATH}`,
        "service-desc": [{ href: `${b}/.well-known/agent-card.json`, type: json }],
        "service-doc": [{ href: `${b}/docs/A2A`, type: "text/html" }],
        status,
      }] : []),
    ],
  };
}

export const AI_CATALOG_PATH = "/.well-known/ai-catalog.json";
/** The catalog format's version this document is written to. No schema for the
 *  format ships with a library this server installs, so the document keeps to
 *  the plain fields a reader of such a catalog looks for: who hosts it, then one
 *  entry per document with an identifier, a name, a description, the media
 *  type the address answers and the address. */
export const AI_CATALOG_SPEC_VERSION = "1.0";

/** The agent catalog: the documents that describe this server to an agent,
 *  each one a document this origin serves. The name and the description are
 *  the homepage's own (src/positioning.js), the MCP and A2A entries are the
 *  ones the API catalog above names, and an entry is listed only while its
 *  document is served. `mediaType` is the type the address answers. */
export function aiCatalog(baseUrl) {
  const b = String(baseUrl).replace(/\/+$/, "");
  const json = "application/json";
  const entry = (path, displayName, description, mediaType) => ({ identifier: `${b}${path}`, displayName, description, mediaType, url: `${b}${path}` });
  return {
    specVersion: AI_CATALOG_SPEC_VERSION,
    host: { displayName: serviceName(), identifier: b, description: leadForSurface().sentences.slice(0, 2).join(" "), documentationUrl: `${b}/docs` },
    entries: [
      entry("/mcp/server-card", "MCP server card", `The MCP connector at ${b}/mcp: its name, version and streamable HTTP endpoint.`, "application/mcp-server-card+json"),
      entry("/openapi.json", "OpenAPI document", "The tools over HTTP: each route with its input, its price and how it is paid.", json),
      ...(a2aEnabled() ? [entry("/.well-known/agent-card.json", "A2A agent card", `The A2A endpoint at ${b}${A2A_PATH}: its skills and how a task is sent.`, json)] : []),
      entry("/llms.txt", "llms.txt", "The index for a language model: what this server sells, how to find a tool and how to pay.", "text/plain"),
      entry(API_CATALOG_PATH, "API catalog", "The APIs here as a linkset (RFC 9727), each with the documents that describe it.", "application/linkset+json"),
    ],
  };
}

/** The MCP server card's address under /.well-known (src/mcp-http.js serves it there). */
export const MCP_SERVER_CARD_WELL_KNOWN = "/.well-known/mcp/server-card.json";
/** Addresses crawlers ask for, each with the document here that answers the
 *  same question; the address answers 301 to it (src/server/agent-documents.js). */
export const DISCOVERY_ALIASES = Object.freeze({
  "/.well-known/mcp.json": MCP_SERVER_CARD_WELL_KNOWN,
  "/agents.json": AI_CATALOG_PATH,
});

/** The Link header RFC 9727 asks of a HEAD request. */
export const apiCatalogLinkHeader = () => `<${API_CATALOG_PATH}>; rel="api-catalog"; type="application/linkset+json"`;

/** `name` and `description` of a skill file's frontmatter (a plain scalar, or
 *  a folded block whose lines join with a space). */
export function skillFrontmatter(text) {
  const lines = String(text).split("\n");
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) return null;
  const out = {};
  let folded = null;
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z][a-z-]*):(.*)$/.exec(line);
    if (m) {
      const value = m[2].trim();
      folded = value === ">" ? m[1] : null;
      out[m[1]] = folded ? "" : value;
    } else if (folded) out[folded] = `${out[folded]} ${line.trim()}`.trim();
  }
  return out.name && out.description ? { name: out.name, description: out.description } : null;
}

/** The index of the skill files served here. `files`: [{ url, text }], `text`
 *  being exactly what `url` answers. */
export function agentSkillsIndex(files) {
  return {
    $schema: AGENT_SKILLS_SCHEMA,
    skills: files.map(({ url, text }) => {
      const meta = skillFrontmatter(text);
      if (!meta) throw new Error(`well-known-indexes: ${url} has no name and description`);
      return { name: meta.name, type: "skill-md", description: meta.description, url, digest: `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}` };
    }),
  };
}
