// The machine documents about this server: the sample and own A2A agent cards,
// the agent registration file, and the conformance and refund terms documents.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { CONFORMANCE_PATH, conformanceDocumentCached } from "../conformance.js";
import { REFUND_TERMS_PATH, refundTermsFullDocumentCached } from "../refund-terms-doc.js";
import { a2aEnabled } from "../a2a-switch.js";
import { SERVER_VERSION } from "../server-version.js";
import { ownText } from "../own-copy.js";
import { skillMd } from "../skill-md.js";
import { AGENT_SKILLS_INDEX_PATH, AI_CATALOG_PATH, API_CATALOG_PATH, API_CATALOG_TYPE, DISCOVERY_ALIASES, agentSkillsIndex, aiCatalog, apiCatalog, apiCatalogLinkHeader } from "../well-known-indexes.js";
import { A2A_WELL_KNOWN_PATHS, SAMPLE_AGENT_CARD, buildAgentRegistration, buildOurAgentCard, erc8004AgentId } from "../tools/a2a-card.js";

export function registerAgentDocuments(app, ctx) {
const { BASE_URL, CATALOG, FREE_MODE } = ctx;
// @inline-begin
// Static SAMPLE A2A Agent Card — the self-answering example target for the
// a2a-card-fetch tool. Explicitly a sample (fictional weather agent), NOT an
// A2A descriptor for this server.
app.get("/samples/a2a-agent-card.json", (_req, res) => {
  res.set("Cache-Control", "public, max-age=3600").json(SAMPLE_AGENT_CARD);
});
// OUR OWN AgentCard, at both paths the spec's clients read, only while the A2A
// endpoint it names is served (A2A_ENDPOINT, src/a2a-switch.js); with it off
// both paths are the ordinary 404. Registered BEFORE the
// operator well-known store's catch-all so it can never be shadowed, the same
// rule x402/security.txt/glama.json already follow. The catalog count is read
// live so the description cannot go stale.
// ERC-8004 registration file. The identity registry's agentURI must resolve
// here; the agentId appears only once ERC8004_AGENT_ID is set, because the id
// does not exist until the mint lands and publishing a guess would be a false
// claim on a machine surface.
app.get("/.well-known/agent-registration.json", (_req, res) => {
  res.set("Cache-Control", "public, max-age=900").json(buildAgentRegistration({
    baseUrl: BASE_URL,
    // The same reader /company and llms.txt use: the setting, else the
    // hosted origin's id; a self-hosted copy publishes none unless it sets its own.
    agentId: erc8004AgentId(BASE_URL) ?? undefined,
    toolCount: Object.keys(CATALOG || {}).length,
  }));
});
for (const p of A2A_WELL_KNOWN_PATHS) {
  app.get(p, (_req, res, next) => {
    if (!a2aEnabled()) return next();
    res.set("Access-Control-Allow-Origin", "*").set("Cache-Control", "public, max-age=900").json(buildOurAgentCard({
      freeMode: FREE_MODE,
      baseUrl: BASE_URL,
      // package.json's version, the same one the OpenAPI document reports, so
      // the two machine surfaces never disagree about which Agent402 this is.
      version: SERVER_VERSION,
      toolCount: Object.keys(CATALOG || {}).length,
    }));
  });
}
// Per payment rail, the protocol features this server implements and the
// refund terms as data, computed at each request (src/conformance.js).
app.get(CONFORMANCE_PATH, (_req, res) => res.set("Cache-Control", "public, max-age=300").json(conformanceDocumentCached(BASE_URL, { freeMode: FREE_MODE })));
// The refund terms per rail as data, from the same cells and switches
// (src/refund-terms-doc.js).
app.get(REFUND_TERMS_PATH, (_req, res) => res.set("Cache-Control", "public, max-age=300").json(refundTermsFullDocumentCached(BASE_URL, { freeMode: FREE_MODE })));
// The APIs here as a linkset (RFC 9727), and the skill files here with the
// digest of the bytes each address answers (src/well-known-indexes.js). A
// self-hosted copy rewrites /SKILL.md as it is sent (ownCopyText), so the
// digest is taken over the same rewritten text. The index is not kept by a
// cache: a kept one could name the digest of an earlier build's file.
app.get(API_CATALOG_PATH, (_req, res) => res.set("Cache-Control", "public, max-age=3600").set("Link", apiCatalogLinkHeader()).set("Content-Type", API_CATALOG_TYPE).send(Buffer.from(JSON.stringify(apiCatalog(BASE_URL)))));
// The documents that describe this server to an agent, one entry each, built
// per request from the same switches those documents read (aiCatalog).
app.get(AI_CATALOG_PATH, (_req, res) => res.set("Cache-Control", "public, max-age=900").set("Access-Control-Allow-Origin", "*").json(aiCatalog(BASE_URL)));
// Two addresses crawlers ask for that name a document this server holds at
// another address: each answers 301 to that document, never a second copy.
//   /.well-known/mcp.json  the MCP server card (its /.well-known address, src/mcp-http.js)
//   /agents.json           the agent catalog above (the documents that describe this server to an agent)
// An address whose format this server writes no document in (the retired
// /.well-known/ai-plugin.json plugin manifest, an OpenRPC description) stays
// the ordinary 404: a redirect there would hand its reader another schema
// under that format's name. scripts/test-well-known-indexes.js.
for (const [from, to] of Object.entries(DISCOVERY_ALIASES)) app.get(from, (_req, res) => res.set("Cache-Control", "public, max-age=86400").redirect(301, to));
app.get(AGENT_SKILLS_INDEX_PATH, (_req, res) => res.set("Cache-Control", "no-cache").json(agentSkillsIndex([{ url: "/SKILL.md", text: ownText(skillMd(BASE_URL, CATALOG)) }])));
// @inline-end
}
