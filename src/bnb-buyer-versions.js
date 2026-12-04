// The buyer packages whose last release cannot price BNB Chain's tokens
// (known-assets.js gained them after these versions). Beside a payment fetch
// it does not guard, such a release refuses a call when its 402 holds any
// option it cannot price, so one BNB Chain accept would stop a buyer who pays
// on another chain. Each package names itself and its version in its
// User-Agent; a 402 for one of these, or an older release, leaves the BNB
// Chain accepts out. Everyone else's 402 is unchanged.
//
// scripts/test-bnb-rail.js holds the list to every package that ships the table.
// Dependency-free.
export const LAST_VERSION_WITHOUT_BNB = Object.freeze({
  "agent402-client": "0.13.1",
  "agent402-mcp": "0.20.0",
  "agent402-model-provider": "0.8.0",
  "agent402-structured-tools": "0.4.1",
  "agent402-stream-tools": "0.4.1",
  "agent402-dev-kit-tools": "0.3.1",
  "agent402-runner-tools": "0.3.1",
  // Earlier names, which get no further releases (scripts/lib/package-renames.js).
  "agent402-openclaw": "999.0.0",
  "agent402-langchain": "999.0.0",
  "agent402-ai-sdk": "999.0.0",
  "agent402-google-adk": "999.0.0",
  "agent402-openai-agents": "999.0.0",
});
const parts = (v) => v.split(".").map(Number);
const atMost = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return true; };

/** True when a User-Agent names a buyer package too old to price BNB Chain. */
export function dropsBnbAccepts(userAgent) {
  if (typeof userAgent !== "string" || !userAgent.includes("agent402-")) return false;
  for (const m of userAgent.slice(0, 512).matchAll(/\b(agent402-[a-z0-9-]{1,40})\/(\d{1,6}\.\d{1,6}\.\d{1,6})/g)) {
    if (Object.hasOwn(LAST_VERSION_WITHOUT_BNB, m[1]) && atMost(m[2], LAST_VERSION_WITHOUT_BNB[m[1]])) return true;
  }
  return false;
}
