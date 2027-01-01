// The plain-text files crawlers and agents read: robots.txt, the IndexNow key,
// the sitemap, llms.txt, agents.md and SKILL.md.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { AGENTS_MD_PATH, agentsMd } from "../front-door.js";
import { programmaticThinReady } from "../programmatic-pages.js";
import { llmsFullTxt, llmsTxt, robotsTxt, sitemapXml } from "../seo.js";
import { skillMd } from "../skill-md.js";

export function registerTextSurfaces(app, ctx) {
const { BASE_URL, CATALOG } = ctx;
// @inline-begin
app.get("/robots.txt", (_req, res) => res.type("text/plain").set("Cache-Control", "public, max-age=3600").send(robotsTxt(BASE_URL)));
// IndexNow ownership key file (env-gated no-op like the other integrations).
// The protocol verifies a submitted key by fetching /{key}.txt from the host;
// scripts/indexnow-submit.js does the actual URL pings (Bing/Copilot/DDG/Yahoo
// share the index). Key is an opaque self-generated hex string, not a secret.
if (process.env.INDEXNOW_KEY) {
  app.get(`/${process.env.INDEXNOW_KEY}.txt`, (_req, res) =>
    res.type("text/plain").set("Cache-Control", "public, max-age=86400").send(process.env.INDEXNOW_KEY));
}
app.get("/sitemap.xml", async (_req, res) => (await programmaticThinReady(), res).type("application/xml").set("Cache-Control", "public, max-age=3600").send(sitemapXml(BASE_URL, CATALOG)));
// A crawler that asks for the compressed sitemap is sent to the one sitemap
// served; the response is compressed in transit like any other.
app.get("/sitemap.xml.gz", (_req, res) => res.set("Cache-Control", "public, max-age=86400").redirect(301, "/sitemap.xml"));
app.get("/llms.txt", (_req, res) => res.type("text/plain").set("Cache-Control", "public, max-age=3600").send(llmsTxt(BASE_URL, CATALOG)));
app.get("/llms-full.txt", (_req, res) => res.type("text/plain").set("Cache-Control", "public, max-age=3600").send(llmsFullTxt(BASE_URL, CATALOG)));
// /SKILL.md - agent-onboarding sheet ("Read <url>/SKILL.md and set up X" is
// the prompt agent runtimes use for paid services). Lowercase alias too.
const serveSkillMd = (_req, res) => res.type("text/markdown; charset=utf-8").set("Cache-Control", "public, max-age=3600").send(skillMd(BASE_URL, CATALOG));
// /agents.md - the front door for an agent (src/front-door.js): the first
// call and its price, access, when to use it, the recovery contract, then
// how to connect and pay. Free, like every discovery surface.
app.get(AGENTS_MD_PATH, (_req, res) => res.type("text/markdown; charset=utf-8").set("Cache-Control", "public, max-age=3600").send(agentsMd(BASE_URL, CATALOG)));
app.get("/SKILL.md", serveSkillMd);
app.get("/skill.md", serveSkillMd);
// @inline-end
}
