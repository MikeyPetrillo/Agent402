// The operator token a script sends: its own actor's token
// (OPERATOR_TOKEN_<ACTOR>, the actor name in upper case, hyphens as
// underscores; docs/operator-actors.md), else the shared one
// (AGENT402_OPERATOR_TOKEN), the order the workflows read their secrets in.
// The value is returned, never printed.
export const operatorTokenEnvName = (actor) => `OPERATOR_TOKEN_${String(actor).toUpperCase().replace(/-/g, "_")}`;
export function operatorTokenFor(actor, env = process.env) {
  return String(env[operatorTokenEnvName(actor)] || env.AGENT402_OPERATOR_TOKEN || "").trim();
}
