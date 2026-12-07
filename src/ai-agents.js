// AI agents and AI crawlers, named from the User-Agent product token each one
// publishes. Most of the site's page reads come from them: an assistant that
// fetches a page because a person asked it to, a search index that answers
// people with what it read, and crawlers that gather text for model training.
// The traffic classifier (src/traffic-classifier.js) classes a request from
// one of these as `ai-agent` or `ai-crawler` and counts each one's page reads
// per day for the operator view (/__operator/traffic.json, `aiTraffic`).
//
// One list, one place. `kind`:
//   agent    - fetches a page on a person's request (class ai-agent)
//   search   - builds an AI search index (class ai-crawler)
//   training - gathers text for model training (class ai-crawler)
// A token that exists only in robots.txt (never sent as a User-Agent) is not
// listed: nothing could match it.
//
// Matching is one pass of one alternation of literal tokens over a bounded
// prefix of the header, so a hostile User-Agent costs linear time.

export const AI_KINDS = Object.freeze(["agent", "search", "training"]);

export const AI_AGENTS = Object.freeze([
  { name: "ChatGPT-User", kind: "agent" },
  { name: "OAI-SearchBot", kind: "search" },
  { name: "GPTBot", kind: "training" },
  { name: "Claude-User", kind: "agent" },
  { name: "Claude-SearchBot", kind: "search" },
  { name: "ClaudeBot", kind: "training" },
  { name: "Claude-Web", kind: "agent" },
  { name: "anthropic-ai", kind: "training" },
  { name: "Perplexity-User", kind: "agent" },
  { name: "PerplexityBot", kind: "search" },
  { name: "MistralAI-User", kind: "agent" },
  { name: "DuckAssistBot", kind: "agent" },
  { name: "Meta-ExternalFetcher", kind: "agent" },
  { name: "Meta-ExternalAgent", kind: "training" },
  { name: "Gemini-Deep-Research", kind: "agent" },
  { name: "Google-CloudVertexBot", kind: "agent" },
  { name: "Applebot", kind: "search" },
  { name: "Amazonbot", kind: "search" },
  { name: "ExaSearchBot", kind: "search" },
  { name: "ExaBot", kind: "search" },
  { name: "LinkupBot", kind: "search" },
  { name: "YouBot", kind: "search" },
  { name: "PhindBot", kind: "search" },
  { name: "Bytespider", kind: "training" },
  { name: "CCBot", kind: "training" },
  { name: "cohere-ai", kind: "training" },
  { name: "cohere-training-data-crawler", kind: "training" },
  { name: "AI2Bot", kind: "training" },
  { name: "Diffbot", kind: "training" },
  { name: "Timpibot", kind: "training" },
].map((a) => Object.freeze(a)));

/** The traffic class of each kind. */
export const AI_CLASS_OF_KIND = Object.freeze({ agent: "ai-agent", search: "ai-crawler", training: "ai-crawler" });

/** Characters of a User-Agent read for a token; every listed agent puts its token well inside. */
export const UA_SCAN_CHARS = 512;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BY_TOKEN = new Map(AI_AGENTS.map((a) => [a.name.toLowerCase(), a]));
/** One alternation over every token, longer names first; a token ends at a non-token character. */
export const AI_UA_RE = new RegExp(`(?:^|[^A-Za-z0-9-])(${[...AI_AGENTS].sort((a, b) => b.name.length - a.name.length).map((a) => escapeRe(a.name)).join("|")})(?![A-Za-z0-9-])`, "i");

/** The listed AI agent a User-Agent names ({ name, kind }), or null. */
export function aiAgentFor(ua) {
  const s = typeof ua === "string" ? ua.slice(0, UA_SCAN_CHARS) : "";
  if (!s) return null;
  const m = AI_UA_RE.exec(s);
  return m ? BY_TOKEN.get(m[1].toLowerCase()) || null : null;
}

/** The traffic class of a User-Agent's AI agent ("ai-agent" or "ai-crawler"), or null. */
export const aiClassFor = (ua) => { const a = aiAgentFor(ua); return a ? AI_CLASS_OF_KIND[a.kind] : null; };
