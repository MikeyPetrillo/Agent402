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
// The Grok Build page (src/grok-build-page.js) names Grok Build, and Cursor as
// its former name, as the editor the MCP connector and package work with, with
// this notice under its H1. Each mark's owner is the one its own site names
// (all read 2026-12-15): SpaceXSI's brand guidelines
// (https://spacexsi.com/legal/brand-guidelines) say "SpaceXSI, the developer
// of Grok, owns trademark rights" in its names, ask that its marks be used
// "only to accurately refer to us or our services" and never to "imply our
// endorsement, approval, or sponsorship", and its terms
// (https://spacexsi.com/legal/terms-of-service) name the company "SpaceX Super
// Intelligence LLC". Cursor's terms (https://cursor.com/terms-of-service) name
// "Anysphere, Inc. ... makers of the Cursor software platform", and
// https://cursor.com/brand ("(c) 2026 Anysphere, Inc.") asks only that it be
// called "Cursor". Neither publishes notice wording of its own, so the notice
// is ours, in the form above.
export const GROK_BUILD_MARK_NOTICE = "Grok Build is a trademark of SpaceX Super Intelligence LLC, and Cursor is a trademark of Anysphere, Inc. Agent402 is not affiliated with, endorsed by or sponsored by either company.";
export const OPENCODE_NAME_NOTICE = "OpenCode is its project's name, used here to say what the proxy works with. Agent402 is not affiliated with or endorsed by the OpenCode project.";
