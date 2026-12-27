// Platform pages under /integrations/<slug> that are not package pages
// (src/integration-pages.js lists those). One list, no imports, feeds the
// integrations index, the sitemap and /llms.txt, so a page is linked from all
// three or none.
//
// An entry with `listedWith` names the switch that lists it: until that
// variable reads `on`, the page is still served (with noindex) but no listing
// surface links it (listedPlatformIntegrations below). The Claude Managed
// Agents page waits on MANAGED_AGENTS_PAGE=on, the owner's switch (a live
// session through production passed on 2026-12-13).
//
// `mark` names the notice in src/mark-notices.js that the platform's owner
// asks for beside its mark: the entry's own page prints it under its H1, and
// the integrations index prints the notice of every row it lists.
export const PLATFORM_INTEGRATIONS = Object.freeze([
  Object.freeze({
    slug: "agentcore",
    mark: "AWS_MARK_NOTICE",
    name: "Amazon Bedrock AgentCore",
    line: "Catalog tools through an AgentCore Gateway target, paid through AgentCore Payments.",
    surface: "openapi.json · /mcp",
    llms: "set up an AgentCore Gateway target from openapi.json or the hosted MCP connector, and pay per call through AgentCore Payments over x402",
  }),
  Object.freeze({
    slug: "claude-managed-agents",
    mark: "CLAUDE_MARK_NOTICE",
    name: "Claude Managed Agents",
    line: "The hosted MCP connector on a managed agent: free tools in the session, paid calls through a host-side custom tool.",
    surface: "/mcp",
    llms: "attach the hosted MCP connector to a Claude Managed Agents agent definition, run the free tools in a session, and pay for the rest through a host-side custom tool that pays from your wallet",
    listedWith: "MANAGED_AGENTS_PAGE",
  }),
  // An editor that reads MCP servers from its mcp.json (src/grok-build-page.js):
  // the hosted connector, or the agent402-mcp package paying from a wallet.
  // Cursor is now Grok Build; the name carries both, so a reader searching
  // either finds the page, and /integrations/cursor answers 301 to it.
  Object.freeze({
    slug: "grok-build",
    mark: "GROK_BUILD_MARK_NOTICE",
    name: "Grok Build (formerly Cursor)",
    line: "The hosted MCP connector in Grok Build's mcp.json, or the agent402-mcp package to pay with a credits key or from your own wallet.",
    surface: "/mcp · agent402-mcp",
    llms: "add the hosted MCP connector to the mcp.json Grok Build (formerly Cursor) reads, or the agent402-mcp package to pay with a credits key (AGENT402_CREDITS_KEY) or from your own wallet (AGENT_KEY)",
  }),
  // Coding agents that take a custom model base URL (src/coding-harness-pages.js):
  // each points at the agent402-model-provider proxy, which pays per call from
  // a local spending wallet.
  Object.freeze({
    slug: "claude-code",
    mark: "CLAUDE_CODE_MARK_NOTICE",
    name: "Claude Code",
    line: "Claude Code on Agent402's metered Messages route through a local proxy that pays each call from a capped spending wallet.",
    surface: "agent402-model-provider · /v1/metered/messages",
    llms: "point Claude Code's ANTHROPIC_BASE_URL at the agent402-model-provider proxy on your machine, which pays each model call over x402 from a spending wallet it creates, under a per-call and a daily cap",
  }),
  Object.freeze({
    slug: "codex-cli",
    mark: "CODEX_MARK_NOTICE",
    name: "Codex CLI",
    line: "Codex CLI on Agent402's Responses routes through a local proxy that pays each call from a capped spending wallet.",
    surface: "agent402-model-provider · /v1/metered/responses",
    llms: "add the agent402-model-provider proxy as a Codex CLI model provider (Responses wire), which pays each model call over x402 from a spending wallet it creates, under a per-call and a daily cap",
  }),
  Object.freeze({
    slug: "aider",
    mark: "AIDER_NAME_NOTICE",
    name: "Aider",
    line: "Aider on Agent402's chat completions routes through a local proxy that pays each call from a capped spending wallet.",
    surface: "agent402-model-provider · /v1/metered/chat/completions",
    llms: "point Aider's OpenAI compatible endpoint at the agent402-model-provider proxy, which pays each model call over x402 from a spending wallet it creates, under a per-call and a daily cap",
  }),
  Object.freeze({
    slug: "opencode",
    mark: "OPENCODE_NAME_NOTICE",
    name: "OpenCode",
    line: "OpenCode on Agent402's chat completions routes through a local proxy that pays each call from a capped spending wallet.",
    surface: "agent402-model-provider · /v1/metered/chat/completions",
    llms: "add the agent402-model-provider proxy as an OpenCode provider on its OpenAI compatible runtime, which pays each model call over x402 from a spending wallet it creates, under a per-call and a daily cap",
  }),
]);

/** True when the entry is listed: it names no switch, or its switch reads
 *  `on` (trimmed, any case). Read at call time. */
export function platformListed(p, env = process.env) {
  if (!p || !p.listedWith) return !!p;
  return String(env[p.listedWith] || "").trim().toLowerCase() === "on";
}

/** The entries every listing surface links (integrations index, sitemaps,
 *  /llms.txt, /llms-full.txt). */
export function listedPlatformIntegrations(env = process.env) {
  return PLATFORM_INTEGRATIONS.filter((p) => platformListed(p, env));
}
