// The notices outside owners ask for beside their marks, with our independence
// stated in the same line. One place, so every page prints the same words.
//
// AWS's trademark guidelines ask for this notice beside the first or most
// prominent use of its marks: every page that names AWS or AgentCore in its
// title prints it under the H1, and while the site names the AWS Marketplace
// listing (src/aws-presence.js) the shared footer prints it on every page.
export const AWS_MARK_NOTICE = "Amazon Web Services, AWS, AWS Marketplace and Amazon Bedrock AgentCore are trademarks of Amazon.com, Inc. or its affiliates. Agent402 is not affiliated with or endorsed by AWS.";
// EDGAR is the SEC's registered mark: the SEC filing tool pages and the report
// pages built from filings print this under their title or in their note.
export const EDGAR_MARK_NOTICE = "EDGAR is a registered trademark of the U.S. Securities and Exchange Commission. Agent402 is not affiliated with or approved by the SEC.";
/** True for a tool whose page carries the EDGAR notice: the SEC filing tools. */
export const namesEdgar = (tool) => /^edgar-/.test(String(tool?.slug || ""));
// Anthropic's guidelines bar implied sponsorship: the Claude Managed Agents
// page prints this under its H1.
export const CLAUDE_MARK_NOTICE = "Claude and Claude Managed Agents are trademarks of Anthropic, PBC. Agent402 is not affiliated with or endorsed by Anthropic.";
// A page that names Claude (not Managed Agents) in its address and title, such
// as /sec-filings-and-crypto-stats-for-claude, prints this in its sources.
export const CLAUDE_NAME_NOTICE = "Claude is a trademark of Anthropic, PBC. Agent402 is not affiliated with or endorsed by Anthropic.";
// The coding-agent setup pages (src/coding-harness-pages.js) print their
// agent's notice under the H1: the agent is named as what the proxy works with.
export const CLAUDE_CODE_MARK_NOTICE = "Claude and Claude Code are trademarks of Anthropic, PBC. Agent402 is not affiliated with or endorsed by Anthropic.";
export const CODEX_MARK_NOTICE = "OpenAI and Codex are trademarks of OpenAI. Agent402 is not affiliated with or endorsed by OpenAI.";
export const AIDER_NAME_NOTICE = "Aider is its project's name, used here to say what the proxy works with. Agent402 is not affiliated with or endorsed by the Aider project.";
// The Cursor page (src/cursor-page.js) names Cursor as the editor the MCP
// connector and package work with, with this notice under its H1. The owner
// is the one Cursor names: "Anysphere, Inc. ... makers of the Cursor software
// platform" (https://cursor.com/terms-of-service) and "(c) 2026 Anysphere,
// Inc." on https://cursor.com/brand, which asks only that it be called
// "Cursor" (not "Cursor AI" or "Cursor Code") and publishes no notice wording
// of its own (both read 2026-12-15), so the notice is ours, in the form above.
export const CURSOR_MARK_NOTICE = "Cursor is a trademark of Anysphere, Inc. Agent402 is not affiliated with or endorsed by Anysphere.";
export const OPENCODE_NAME_NOTICE = "OpenCode is its project's name, used here to say what the proxy works with. Agent402 is not affiliated with or endorsed by the OpenCode project.";
