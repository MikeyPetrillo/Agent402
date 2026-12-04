// MCP_SKILLS=on (any case, spaces trimmed) turns on the hosted connector's
// skills (src/mcp-skills.js): each skill pack served as an Agent Skill over
// the MCP Skills extension. Unset (the default) or any other value: the
// connector advertises no skills, skills/* and resources/* are
// method-not-found, and no listing, server.describe answer or changelog line
// offers them.
//
// Kept apart from src/mcp-skills.js so the changelog can read the switch
// without importing the skill packs.
export function mcpSkillsEnabled() {
  return String(process.env.MCP_SKILLS || "").trim().toLowerCase() === "on";
}
