// A2A (Agent2Agent protocol) Agent Card validation — shared by the pure-CPU
// a2a-card-validate tool (agent-kit) and the egress a2a-card-fetch tool
// (network-kit). Built for an A2A demand cluster (#461): agents keep
// asking the resolver for minimal A2A interop, and the deterministic slice of
// that is card discovery + structural validation.
//
// Validates the structural core of an A2A AgentCard against the spec version
// the card is written for, 1.0 or 0.3 (required fields, skill shape, transport
// names, capability flags), and names that version. 1.0 moved the top-level
// url, preferredTransport, additionalInterfaces and protocolVersion into
// supportedInterfaces[], which is how the two are told apart. Keywords outside
// this set are ignored, never silently "passing" something unchecked — same
// honesty rule as agent-kit's JSON-Schema validator. Deterministic, no LLM.

import { ownSiteWords } from "../own-copy.js";
import { isHostedService, operatorIdentity } from "../operator-identity.js";
import { creditsSalesEnabled, creditsPayShort, noSignupSentence } from "../credits-sales.js";
import { a2aEnabled, A2A_PATH, A2A_VERSION, A2A_X402_EXTENSION } from "../a2a-switch.js";

const KNOWN_TRANSPORTS = new Set(["JSONRPC", "GRPC", "HTTP+JSON"]);
const CAPABILITY_FLAGS = ["streaming", "pushNotifications", "stateTransitionHistory"];

const isStr = (v) => typeof v === "string" && v.length > 0;
const isArr = Array.isArray;
const isObj = (v) => typeof v === "object" && v !== null && !isArr(v);

/** The well-known paths an A2A server publishes its card at, in resolution
 *  order (v0.3 canonical path first, the older agent.json second). */
import { liveRails } from "../rails.js";

export const A2A_WELL_KNOWN_PATHS = ["/.well-known/agent-card.json", "/.well-known/agent.json"];

/**
 * ERC-8004 agent registration file (2026-09-18).
 *
 * The identity registry is an ERC-721 whose `register(agentURI)` mints an agent
 * id, and the EIP says the agentURI MUST resolve to a registration file with
 * `type`, `name`, `description`, `image` and `services`. That is a different
 * document from the A2A AgentCard: the card describes ONE protocol endpoint,
 * this lists every way to reach the agent.
 *
 * The `registrations` array carries the agentId, which does not exist until the
 * mint lands, so it is written only once `ERC8004_AGENT_ID` is set. An
 * unregistered deployment publishes the file WITHOUT that array rather than
 * with a zero or a guess - claiming an id we do not hold would be a false
 * on-chain claim on a machine surface, the worst place for one.
 *
 * `supportedTrust` is deliberately absent: the EIP makes it optional and says
 * that without it the standard is used for discovery only. Discovery is exactly
 * what we are claiming; a trust model we have not implemented is not.
 */
// The ways to pay besides a wallet, read from the switch that sells prepaid
// credits: while sales are off the description must not offer them.
const payTail = () => (creditsSalesEnabled()
  ? "free via proof of work for the pure-CPU tools, prepaid by card, and finished reports by card."
  : "free via proof of work for the pure-CPU tools, and finished reports by card.");
export const ERC8004_IDENTITY_REGISTRY = { chain: "eip155:8453", address: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" };
/** Our agent id in that registry: the one place it is written. The pages that
 *  name it and the registration file read it from here. */
export const ERC8004_AGENT_ID = "94639";
const HOSTED_ORIGIN = /^https:\/\/(www\.)?agent402\.tools\/?$/i;
/** The agent id this deployment publishes: the ERC8004_AGENT_ID setting when it
 *  holds a valid id, else the constant above on the hosted origin, else null (a
 *  self-hosted copy has no registration until it sets its own). The registration
 *  file, /company and llms.txt all read this, so they cannot disagree. */
export function erc8004AgentId(baseUrl) {
  const env = String(process.env.ERC8004_AGENT_ID || "").trim();
  if (env) return /^[1-9][0-9]*$/.test(env) ? env : null;
  return HOSTED_ORIGIN.test(String(baseUrl || "")) ? ERC8004_AGENT_ID : null;
}

// "stablecoins (USDC, or USDG on Robinhood Chain)", read from RAILS.
// Read from the live offer at the call, so the card names every token the 402 does.
const settleAssets = () => `stablecoins (USDC${liveRails().filter((r) => r.asset !== "USDC").map((r) => `, or ${r.asset} on ${r.name}`).join("")})`;

/** The catalog's size as every other page says it; a smaller server names its own count. */
const catalogSize = (n) => (Number.isFinite(n) && n > 0 && n < 500 ? String(n) : "500+");

export function buildAgentRegistration({ baseUrl, agentId, toolCount } = {}) {
  const base = String(baseUrl || "https://agent402.tools").replace(/\/+$/, "");
  const n = Number(toolCount);
  const catalog = `${catalogSize(n)} priced endpoints`;
  const id = String(agentId ?? "").trim();
  const registered = /^[0-9]+$/.test(id) && id !== "0";
  return {
    // The EIP's own type URI, not a schema.org class. The first cut used
    // https://schema.org/SoftwareApplication, which no 8004 consumer looks for.
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: isHostedService(base) ? "Agent402" : ownSiteWords(),
    description:
      `Pay-per-call web tools for autonomous agents: ${catalog} settled in ${settleAssets()} over x402 or MPP, ` +
      `${payTail()} ${noSignupSentence("No account and no API key.")}`,
    image: `${base}/logo.png`,
    // { name, endpoint }, the spec's field names. The first cut used
    // { type, url }, which parses to zero usable services.
    services: [
      { name: "web", endpoint: `${base}/` },
      { name: "MCP", endpoint: `${base}/mcp` },
      // Only while the endpoint the card names is served.
      ...(a2aEnabled() ? [{ name: "A2A", endpoint: `${base}/.well-known/agent-card.json`, version: A2A_VERSION }] : []),
      { name: "OpenAPI", endpoint: `${base}/openapi.json` },
      { name: "x402", endpoint: `${base}/.well-known/x402` },
    ],
    // The one optional field that is the whole point of this seller: every
    // endpoint above is payable over x402.
    x402Support: true,
    active: true,
    ...(registered
      ? { registrations: [{ agentId: Number(id), agentRegistry: `${ERC8004_IDENTITY_REGISTRY.chain}:${ERC8004_IDENTITY_REGISTRY.address}` }] }
      : {}),
    // supportedTrust stays absent: the EIP makes it optional and says that
    // without it the standard is used for discovery only, which is exactly and
    // only what we are claiming.
  };
}

/**
 * OUR OWN AgentCard, in the A2A 1.0 shape. Served only while the endpoint it
 * names is (A2A_ENDPOINT, src/a2a-switch.js): one interface, JSON-RPC at /a2a,
 * and only what src/a2a-http.js answers there. No streaming, no push
 * notifications and no extended card, so those capabilities are stated false.
 * The x402 extension is optional and absent where nothing is charged
 * (FREE_MODE); the credits key is named while credits are on sale. No security
 * requirement is stated, because none applies: a search and a free tool need
 * neither.
 */
export function buildOurAgentCard({ baseUrl, version, toolCount, freeMode = process.env.FREE_MODE === "true" } = {}) {
  const base = String(baseUrl || "https://agent402.tools").replace(/\/+$/, "");
  const n = Number(toolCount);
  const count = `${catalogSize(n)} tools`;
  const credits = !freeMode && creditsSalesEnabled();
  const paying = freeMode ? "Every tool here runs without a payment."
    : `Pure-CPU tools run free, with a rate limit. Every other tool names its price first and is paid per call${credits ? `: with a prepaid credits key bought by ${creditsPayShort()} at ${base}/credits, or from a wallet over x402 in ${settleAssets()}` : ` from a wallet over x402 in ${settleAssets()}`}.`;
  return {
    name: isHostedService(base) ? "Agent402" : ownSiteWords(),
    description: `Runs web, data, document and media tools for other agents: ${count}, one call each. Say what you need in plain words to get the matching tools with their price, input schema and an example, then name a tool and its input to get the result as the task's artifact. ${paying} ${noSignupSentence("No account and no API key.")} The same catalog is served over HTTP and MCP.`,
    supportedInterfaces: [{ url: `${base}${A2A_PATH}`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    // The hosted company on the hosted service; elsewhere this server's own
    // operator, or its host when the operator set no name.
    provider: { organization: isHostedService(base) ? "Havok Holdings LLC" : operatorIdentity(base).name || operatorIdentity(base).siteName || hostOf(base), url: base },
    version: String(version || "1.0.0"),
    documentationUrl: `${base}/docs/A2A`,
    iconUrl: `${base}/logo.png`,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      ...(freeMode ? {} : { extensions: [{ uri: A2A_X402_EXTENSION, description: "Pay for a priced tool inside its task, from a wallet over x402. Optional.", required: false, params: { x402Version: 2 } }] }),
    },
    ...(credits ? { securitySchemes: { credits: { httpAuthSecurityScheme: { scheme: "Bearer", description: `Optional. A prepaid credits key (a402_...), bought by ${creditsPayShort()} at ${base}/credits, pays for a priced tool: send it with the call, or with the data part {"pay": true} in a message on the task that waits for payment. No other message on that task spends it. Paying from a credits key, use a unique messageId of 16+ characters, or an Idempotency-Key. A shorter id sent again is a new paid call.` } } } } : {}),
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: [
      {
        id: "find-a-tool",
        name: "Find a tool for a task",
        description: "Send what you need as text. The answer lists the closest tools with their price, input schema, an example call and how to pay. Free; no model runs.",
        tags: ["discovery", "search", "tools", "prices"],
        examples: ["convert csv to json", "current weather in Oslo", "read a web page as text"],
        inputModes: ["text/plain"],
      },
      {
        id: "call-a-tool",
        name: "Run a named tool",
        description: "Send a data part naming the tool and its input. The result is the task's artifact. A priced tool answers with its price before anything runs or is charged.",
        tags: ["tools", "execution", "web", "data", "documents"],
        examples: ['{"tool": "csv-to-json", "input": {"csv": "a,b\\n1,2"}}', ...(credits ? ['{"pay": true}'] : [])],
        inputModes: ["application/json"],
      },
    ],
  };
}

const versionParts = (v) => {
  const m = isStr(v) ? /^(\d{1,4})(?:\.(\d{1,4}))?(?:[.-]|$)/.exec(v) : null;
  return m ? { major: Number(m[1]), minor: Number(m[2] || 0) } : null;
};
const shown = (v) => JSON.stringify(String(v).slice(0, 40));

/**
 * Which spec version a card is written for: { specVersion, versionBasis }.
 * specVersion is "1.0", "0.3", or null when the card does not say or names a
 * version this check does not know. Never a guess: versionBasis is the reason.
 */
export function agentCardVersion(card) {
  if (!isObj(card)) return { specVersion: null, versionBasis: "not a card object" };
  const declared = card.protocolVersion;
  if ("supportedInterfaces" in card) {
    const named = isArr(card.supportedInterfaces) ? card.supportedInterfaces.map((it) => versionParts(it?.protocolVersion)).filter(Boolean) : [];
    if (named.length && named.every((v) => v.major > 1)) {
      return { specVersion: null, versionBasis: "every supportedInterfaces entry names an A2A version later than 1.x, which this check does not know" };
    }
    return { specVersion: "1.0", versionBasis: "supportedInterfaces is present, the field A2A 1.0 introduced" };
  }
  if (isStr(declared)) {
    const v = versionParts(declared);
    if (v?.major === 1) return { specVersion: "1.0", versionBasis: `protocolVersion is ${shown(declared)}` };
    if (v?.major === 0) return { specVersion: "0.3", versionBasis: `protocolVersion is ${shown(declared)}` };
    return { specVersion: null, versionBasis: `protocolVersion is ${shown(declared)}, which this check does not know` };
  }
  const old = ["url", "preferredTransport", "additionalInterfaces"].filter((f) => f in card);
  if (old.length) return { specVersion: "0.3", versionBasis: `no version is named; top-level ${old.join(", ")} belongs to A2A 0.3, not 1.0` };
  return { specVersion: null, versionBasis: "no protocolVersion, no supportedInterfaces (1.0) and no top-level url (0.3)" };
}

/**
 * Structurally validate an A2A AgentCard object against its own spec version.
 * Returns { valid, specVersion, versionBasis, errors, warnings, summary }:
 * errors are spec violations, warnings are interop smells that don't make the
 * card invalid. A card whose version cannot be told is never called valid, and
 * specVersion is then null.
 */
export function validateAgentCard(card) {
  const { specVersion, versionBasis } = agentCardVersion(card);
  if (!isObj(card)) {
    return { valid: false, specVersion, versionBasis, errors: ['card must be a JSON object'], warnings: [], summary: null };
  }
  const { errors, warnings } = specVersion === "1.0" ? findingsV1(card) : specVersion === "0.3" ? findingsV03(card) : findingsUnknown(card, versionBasis);
  const valid = errors.length === 0;
  // Amplification bound: a hostile ~512KB card with thousands of malformed
  // skills would otherwise emit one error string each. Cap both lists and say
  // so — validity is judged on the FULL count above, never the capped view.
  capFindings(errors, "error");
  capFindings(warnings, "warning");
  return { valid, specVersion, versionBasis, errors, warnings, summary: summaryOf(card, specVersion) };
}

const MAX_REPORTED = 50;
function capFindings(list, word) {
  if (list.length <= MAX_REPORTED) return;
  const dropped = list.length - MAX_REPORTED;
  list.length = MAX_REPORTED;
  list.push(`… ${dropped} more ${word}(s) truncated`);
}

// A card that names no version this check knows. What both versions require
// is still reported.
function findingsUnknown(card, versionBasis) {
  const errors = [`cannot tell which A2A version to judge this card against: ${versionBasis}`];
  for (const f of ["name", "description", "version"]) if (!isStr(card[f])) errors.push(`missing or empty required string "${f}"`);
  if (!("url" in card) && !("supportedInterfaces" in card)) errors.push('missing "supportedInterfaces" (required by 1.0) or "url" (required by 0.3)');
  if (!isObj(card.capabilities)) errors.push('missing required object "capabilities"');
  for (const f of ["defaultInputModes", "defaultOutputModes"]) if (!isArr(card[f]) || card[f].length === 0) errors.push(`missing or empty required array "${f}"`);
  if (!isArr(card.skills)) errors.push('missing required array "skills"');
  return { errors, warnings: [] };
}

// A2A 1.0 (a2a.proto): a field marked REQUIRED is present and set, and a
// required array holds at least one element.
function findingsV1(card) {
  const errors = [];
  const warnings = [];
  for (const f of ["name", "description", "version"]) if (!isStr(card[f])) errors.push(`missing or empty required string "${f}"`);
  if (!isArr(card.supportedInterfaces) || card.supportedInterfaces.length === 0) errors.push('missing or empty required array "supportedInterfaces"');
  else {
    card.supportedInterfaces.forEach((it, i) => {
      const at = `supportedInterfaces[${i}]`;
      if (!isObj(it)) { errors.push(`${at} must be an object`); return; }
      for (const f of ["url", "protocolBinding", "protocolVersion"]) if (!isStr(it[f])) errors.push(`${at} missing required string "${f}"`);
      if ("tenant" in it && typeof it.tenant !== "string") errors.push(`${at}.tenant must be a string when present`);
      if (isStr(it.protocolBinding) && !KNOWN_TRANSPORTS.has(it.protocolBinding) && !/^[a-z][a-z0-9+.-]{0,30}:/i.test(it.protocolBinding)) {
        warnings.push(`${at}.protocolBinding ${shown(it.protocolBinding)} is not a core binding (JSONRPC, GRPC, HTTP+JSON), and a custom one should be a URI`);
      }
      if (isStr(it.url) && (it.protocolBinding === "JSONRPC" || it.protocolBinding === "HTTP+JSON")) {
        if (!/^https?:\/\//i.test(it.url)) errors.push(`${at}.url must be an absolute http(s) URL`);
        else if (!/^https:\/\//i.test(it.url)) warnings.push(`${at}.url is not https - 1.0 requires https in production`);
      }
    });
    const majors = card.supportedInterfaces.map((it) => versionParts(it?.protocolVersion)).filter(Boolean);
    if (majors.some((v) => v.major > 1 || (v.major === 1 && v.minor > 0))) warnings.push("an interface names an A2A version later than 1.0 - the card was checked against 1.0");
  }
  if (!isObj(card.capabilities)) errors.push('missing required object "capabilities"');
  else for (const flag of ["streaming", "pushNotifications", "extendedAgentCard"]) {
    if (flag in card.capabilities && typeof card.capabilities[flag] !== "boolean") errors.push(`capabilities.${flag} must be a boolean when present`);
  }
  for (const f of ["defaultInputModes", "defaultOutputModes"]) {
    if (!isArr(card[f]) || card[f].length === 0) errors.push(`missing or empty required array "${f}"`);
    else if (!card[f].every(isStr)) errors.push(`"${f}" entries must be non-empty strings (media types)`);
  }
  if (!isArr(card.skills) || card.skills.length === 0) errors.push('missing or empty required array "skills"');
  else {
    skillFindings(card.skills, errors);
    card.skills.forEach((s, i) => { if (isObj(s) && isArr(s.tags) && s.tags.length === 0) errors.push(`skills[${i}].tags must hold at least one tag`); });
  }
  if ("provider" in card) for (const f of ["organization", "url"]) if (!isStr(card.provider?.[f])) errors.push(`provider missing required string "${f}"`);
  if ("signatures" in card) {
    if (!isArr(card.signatures)) errors.push('"signatures" must be an array when present');
    else card.signatures.forEach((g, i) => { if (!isStr(g?.protected) || !isStr(g?.signature)) errors.push(`signatures[${i}] must hold "protected" and "signature"`); });
  }
  // A card may carry the 0.3 fields beside the 1.0 ones, for older clients.
  if ("url" in card || "preferredTransport" in card) {
    const old = findingsV03(card).errors.length;
    if (old) warnings.push(`the card also carries 0.3 fields, but a 0.3 client would refuse it (${old} problem${old === 1 ? "" : "s"} against 0.3)`);
  }
  return { errors, warnings };
}

function skillFindings(skills, errors) {
  skills.forEach((s, i) => {
    if (!isObj(s)) { errors.push(`skills[${i}] must be an object`); return; }
    for (const f of ["id", "name", "description"]) {
      if (!isStr(s[f])) errors.push(`skills[${i}] missing required string "${f}"`);
    }
    if (!isArr(s.tags) || !s.tags.every(isStr)) errors.push(`skills[${i}] missing required string array "tags"`);
  });
  const ids = skills.filter(isObj).map((s) => s.id).filter(isStr);
  if (new Set(ids).size !== ids.length) errors.push("skill ids must be unique");
}

function findingsV03(card) {
  const errors = [];
  const warnings = [];
  // --- required core (AgentCard, spec v0.3) --------------------------------
  for (const f of ["name", "description", "url", "version"]) {
    if (!isStr(card[f])) errors.push(`missing or empty required string "${f}"`);
  }
  if (isStr(card.url)) {
    if (!/^https?:\/\//i.test(card.url)) errors.push('"url" must be an http(s) URL');
    else if (!/^https:\/\//i.test(card.url)) warnings.push('"url" is not https - most A2A clients require TLS');
  }
  if (!isObj(card.capabilities)) errors.push('missing required object "capabilities"');
  else {
    for (const flag of CAPABILITY_FLAGS) {
      if (flag in card.capabilities && typeof card.capabilities[flag] !== "boolean") {
        warnings.push(`capabilities.${flag} should be a boolean`);
      }
    }
  }
  for (const f of ["defaultInputModes", "defaultOutputModes"]) {
    if (!isArr(card[f]) || card[f].length === 0) errors.push(`missing or empty required array "${f}"`);
    else if (!card[f].every(isStr)) errors.push(`"${f}" entries must be non-empty strings (media types)`);
  }
  if (!isArr(card.skills)) errors.push('missing required array "skills"');
  else {
    if (card.skills.length === 0) warnings.push("skills is empty - clients cannot discover what this agent does");
    skillFindings(card.skills, errors);
  }

  // --- interop smells (warnings) -------------------------------------------
  if (!isStr(card.protocolVersion)) warnings.push('no "protocolVersion" - clients will assume a spec version');
  else if (versionParts(card.protocolVersion)?.minor !== 3) warnings.push(`protocolVersion is ${shown(card.protocolVersion)} - the card was checked against 0.3`);
  if (isStr(card.preferredTransport)) {
    if (!KNOWN_TRANSPORTS.has(card.preferredTransport)) {
      warnings.push(`preferredTransport "${card.preferredTransport}" is not a registered transport (JSONRPC, GRPC, HTTP+JSON)`);
    }
  } else if ("preferredTransport" in card) {
    errors.push('"preferredTransport" must be a string when present');
  } else {
    warnings.push('no "preferredTransport" - clients will assume JSONRPC at "url"');
  }
  if (isArr(card.additionalInterfaces)) {
    card.additionalInterfaces.forEach((it, i) => {
      if (!isObj(it) || !isStr(it.url) || !isStr(it.transport)) {
        errors.push(`additionalInterfaces[${i}] must be { url, transport }`);
      } else if (!KNOWN_TRANSPORTS.has(it.transport)) {
        warnings.push(`additionalInterfaces[${i}].transport "${it.transport}" is not a registered transport`);
      }
    });
  }
  if (isObj(card.provider) && !isStr(card.provider.organization)) {
    warnings.push('provider present but missing "organization"');
  }

  return { errors, warnings };
}

// One summary shape for both versions. A 1.0 card's url, preferredTransport and
// protocolVersion are those of its first interface, the one it prefers.
function summaryOf(card, specVersion) {
  const v1 = specVersion === "1.0";
  const listed = v1 && isArr(card.supportedInterfaces) ? card.supportedInterfaces.filter((it) => isObj(it) && isStr(it.url)) : [];
  const first = v1 ? { url: listed[0]?.url, transport: listed[0]?.protocolBinding, protocolVersion: listed[0]?.protocolVersion }
    : { url: card.url, transport: card.preferredTransport, protocolVersion: card.protocolVersion };
  return {
    name: isStr(card.name) ? card.name : null,
    version: isStr(card.version) ? card.version : null,
    protocolVersion: isStr(first.protocolVersion) ? first.protocolVersion : null,
    url: isStr(first.url) ? first.url : null,
    // Only 0.3 has a default transport to assume.
    preferredTransport: isStr(first.transport) ? first.transport : specVersion === "0.3" ? "JSONRPC (assumed)" : null,
    provider: isObj(card.provider) && isStr(card.provider.organization) ? card.provider.organization : null,
    capabilities: isObj(card.capabilities)
      ? Object.fromEntries([...CAPABILITY_FLAGS, ...(v1 ? ["extendedAgentCard"] : [])].map((f) => [f, card.capabilities[f] === true]))
      : null,
    skillCount: isArr(card.skills) ? card.skills.length : 0,
    skills: isArr(card.skills)
      ? card.skills.filter(isObj).slice(0, 20).map((s) => ({ id: s.id ?? null, name: s.name ?? null }))
      : [],
    interfaces: v1 ? listed.slice(0, 10).map((it) => ({ url: it.url, transport: it.protocolBinding ?? null, protocolVersion: it.protocolVersion ?? null })) : [
      ...(isStr(card.url) ? [{ url: card.url, transport: isStr(card.preferredTransport) ? card.preferredTransport : "JSONRPC" }] : []),
      ...(isArr(card.additionalInterfaces) ? card.additionalInterfaces.filter((it) => isObj(it) && isStr(it.url)) : []),
    ].slice(0, 10),
  };
}

/** The same fictional agent as a VALID 1.0 card: the validate tool's example. */
export const SAMPLE_AGENT_CARD_V1 = {
  name: "Sample Weather Agent",
  description: "A sample card: a fictional weather agent, not a live endpoint.",
  supportedInterfaces: [{ url: "https://example.com/a2a/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  version: "1.0.0",
  capabilities: { streaming: true, pushNotifications: false },
  defaultInputModes: ["application/json", "text/plain"],
  defaultOutputModes: ["application/json"],
  skills: [
    {
      id: "get-forecast",
      name: "Get weather forecast",
      description: "Returns a city's 5-day forecast.",
      tags: ["weather", "forecast"],
    },
  ],
};

/** A minimal VALID 0.3 example card — the fetch tool's discovery example, the
 *  static sample served at /samples/a2a-agent-card.json (clearly a sample: it
 *  describes a fictional weather agent, not this server). */
export const SAMPLE_AGENT_CARD = {
  protocolVersion: "0.3.0",
  name: "Sample Weather Agent",
  description: "A sample card: a fictional weather agent, not a live endpoint.",
  url: "https://example.com/a2a/v1",
  preferredTransport: "JSONRPC",
  version: "1.0.0",
  provider: { organization: "Example Org", url: "https://example.com" },
  capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
  defaultInputModes: ["application/json", "text/plain"],
  defaultOutputModes: ["application/json"],
  skills: [
    {
      id: "get-forecast",
      name: "Get weather forecast",
      description: "Returns a city's 5-day forecast.",
      tags: ["weather", "forecast"],
      examples: ["What is the weather in Paris this week?"],
    },
  ],
};

function hostOf(u) { try { return new URL(u).host; } catch { return String(u || ""); } }
