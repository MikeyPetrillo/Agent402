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
import { SERVER_VERSION } from "../server-version.js";
import { A2A_WELL_KNOWN_PATHS, SAMPLE_AGENT_CARD, buildAgentRegistration, buildOurAgentCard, erc8004AgentId } from "../tools/a2a-card.js";

export function registerAgentDocuments(app, ctx) {
const { BASE_URL, CATALOG, FREE_MODE } = ctx;
// @inline-begin
// Static SAMPLE A2A Agent Card — the self-answering example target for the
// a2a-card-fetch tool. Explicitly a sample (fictional weather agent), NOT an
// A2A descriptor for this server: Agent402 speaks x402+MCP, and advertising an
// A2A endpoint we don't serve would be a false discovery surface.
app.get("/samples/a2a-agent-card.json", (_req, res) => {
  res.set("Cache-Control", "public, max-age=3600").json(SAMPLE_AGENT_CARD);
});
// OUR OWN AgentCard, at both paths the spec's clients read. We sold card
// validation and card fetching and served no card of our own, which is the
// one discovery surface an A2A client checks first. Registered BEFORE the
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
  app.get(p, (_req, res) => {
    res.set("Cache-Control", "public, max-age=900").json(buildOurAgentCard({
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
// @inline-end
}
