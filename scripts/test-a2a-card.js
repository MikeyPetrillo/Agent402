// A2A Agent Card validator — offline unit tests. No network.
//   node scripts/test-a2a-card.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { validateAgentCard, SAMPLE_AGENT_CARD, SAMPLE_AGENT_CARD_V1, A2A_WELL_KNOWN_PATHS, buildOurAgentCard, buildAgentRegistration, ERC8004_IDENTITY_REGISTRY } from "../src/tools/a2a-card.js";
import { srcFiles } from "./lib/src-files.js";
import { a2aFindings } from "./lib/a2a-schema.js";

let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};

// the shipped sample must be VALID — it is both tools' discovery example
const sample = validateAgentCard(SAMPLE_AGENT_CARD);
ok(sample.valid && sample.errors.length === 0, `SAMPLE_AGENT_CARD is valid (errors: ${JSON.stringify(sample.errors)})`);
ok(sample.summary.name === "Sample Weather Agent" && sample.summary.skillCount === 1, "sample summary carries name + skillCount");
ok(sample.summary.preferredTransport === "JSONRPC", "sample summary reads the declared transport");

// Each card is judged against the version it is written for, and the answer names it.
{
  // Real-shaped cards: several interfaces, security, signatures, icon, two skills.
  const skills = [
    { id: "route-optimizer", name: "Route optimizer", description: "Plans a driving route around live traffic.", tags: ["maps", "routing"], examples: ["Plan a route that avoids tolls."], inputModes: ["application/json", "text/plain"], outputModes: ["application/json"] },
    { id: "map-generator", name: "Map generator", description: "Draws a custom map image.", tags: ["maps"], inputModes: ["application/json"], outputModes: ["image/png"] },
  ];
  const common = { name: "Route Planner", description: "Route planning and custom maps.", version: "1.2.0", provider: { organization: "Example Geo", url: "https://geo.example.com" }, iconUrl: "https://geo.example.com/icon.png", documentationUrl: "https://geo.example.com/docs", defaultInputModes: ["application/json", "text/plain"], defaultOutputModes: ["application/json", "image/png"], skills };
  const v1 = {
    ...common,
    supportedInterfaces: [
      { url: "https://geo.example.com/a2a/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: "geo.example.com:443", protocolBinding: "GRPC", protocolVersion: "1.0", tenant: "maps" },
      { url: "https://geo.example.com/a2a/json", protocolBinding: "HTTP+JSON", protocolVersion: "0.3" },
      { url: "wss://geo.example.com/ws", protocolBinding: "https://example.com/bindings/websocket/v1", protocolVersion: "1.0" },
    ],
    capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: true },
    securitySchemes: { google: { openIdConnectSecurityScheme: { openIdConnectUrl: "https://accounts.example.com/.well-known/openid-configuration" } } },
    securityRequirements: [{ schemes: { google: { list: ["openid"] } } }],
    signatures: [{ protected: "eyJhbGciOiJFUzI1NiJ9", signature: "QFdkNLNszlGj3z3u0YQGt_T9LixY3qtdQpZmsTdDHDe3" }],
  };
  const v03 = {
    ...common, protocolVersion: "0.3.0", url: "https://geo.example.com/a2a/v1", preferredTransport: "JSONRPC",
    additionalInterfaces: [{ url: "https://geo.example.com/a2a/v1", transport: "JSONRPC" }, { url: "https://geo.example.com/a2a/json", transport: "HTTP+JSON" }],
    capabilities: { streaming: true, pushNotifications: true, stateTransitionHistory: false },
    securitySchemes: { google: { type: "openIdConnect", openIdConnectUrl: "https://accounts.example.com/.well-known/openid-configuration" } }, security: [{ google: ["openid"] }], supportsAuthenticatedExtendedCard: true,
  };
  const without = (card, ...fields) => Object.fromEntries(Object.entries(card).filter(([k]) => !fields.includes(k)));
  const says = (r, text) => r.errors.some((e) => e.includes(text));

  const a = validateAgentCard(v1);
  ok(a.valid && a.specVersion === "1.0" && a.warnings.length === 0 && a.versionBasis, `a valid 1.0 card is valid, judged against 1.0 (${JSON.stringify([a.errors, a.warnings])})`);
  ok(a.summary.url === v1.supportedInterfaces[0].url && a.summary.preferredTransport === "JSONRPC" && a.summary.protocolVersion === "1.0" && a.summary.interfaces.length === 4 && a.summary.interfaces[1].transport === "GRPC" && a.summary.capabilities.extendedAgentCard === true, "its summary fills the existing fields from its first interface");
  const b = validateAgentCard(v03);
  ok(b.valid && b.specVersion === "0.3" && b.warnings.length === 0 && b.summary.url === v03.url && b.summary.interfaces.length === 3 && !("extendedAgentCard" in b.summary.capabilities), `a valid 0.3 card is valid, judged against 0.3 (${JSON.stringify([b.errors, b.warnings])})`);
  ok(validateAgentCard(SAMPLE_AGENT_CARD_V1).valid && validateAgentCard(SAMPLE_AGENT_CARD_V1).specVersion === "1.0" && sample.specVersion === "0.3", "each sample card is judged against its own version");

  for (const [what, card, text] of [
    ["no interface", { ...v1, supportedInterfaces: [] }, '"supportedInterfaces"'],
    ["supportedInterfaces that is no array", { ...v1, supportedInterfaces: {} }, '"supportedInterfaces"'],
    ["an interface with no binding", { ...v1, supportedInterfaces: [{ url: "https://x.example", protocolVersion: "1.0" }] }, '"protocolBinding"'],
    ["an interface with no version", { ...v1, supportedInterfaces: [{ url: "https://x.example", protocolBinding: "JSONRPC" }] }, '"protocolVersion"'],
    ["an interface that is null", { ...v1, supportedInterfaces: [null] }, "supportedInterfaces[0] must be an object"],
    ["a relative interface url", { ...v1, supportedInterfaces: [{ url: "/a2a", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }] }, "absolute http(s) URL"],
    ["no skills", { ...v1, skills: [] }, '"skills"'],
    ["a skill with no tag", { ...v1, skills: [{ ...skills[0], tags: [] }] }, "at least one tag"],
    ["a provider with no url", { ...v1, provider: { organization: "Example Geo" } }, 'provider missing required string "url"'],
    ["a capability that is no boolean", { ...v1, capabilities: { streaming: "yes" } }, "capabilities.streaming"],
    ["an empty signature", { ...v1, signatures: [{}] }, "signatures[0]"],
    ["the 0.3 shape under protocolVersion 1.0", { ...v03, protocolVersion: "1.0" }, '"supportedInterfaces"'],
  ]) {
    const r = validateAgentCard(card);
    ok(!r.valid && r.specVersion === "1.0" && says(r, text), `1.0, ${what}: invalid (${r.errors[0]})`);
  }
  for (const [what, card, text] of [
    ["no url", without(v03, "url"), '"url"'],
    ["a skill with no tags", { ...v03, skills: [without(skills[0], "tags")] }, '"tags"'],
    ["an interface with no transport", { ...v03, additionalInterfaces: [{ url: "https://x.example" }] }, "additionalInterfaces[0]"],
  ]) {
    const r = validateAgentCard(card);
    ok(!r.valid && r.specVersion === "0.3" && says(r, text), `0.3, ${what}: invalid (${r.errors[0]})`);
  }

  // Both shapes on one card, for old and new clients.
  const both = validateAgentCard({ ...v03, ...v1 });
  ok(both.valid && both.specVersion === "1.0" && both.warnings.length === 0, "a card carrying both shapes is judged against 1.0");
  const half = validateAgentCard({ ...v1, url: "not a url" });
  ok(half.valid && half.warnings.some((w) => w.includes("0.3 client would refuse")), "a leftover 0.3 field never makes a 1.0 card invalid, and is named in a warning");
  // A version that cannot be told is said, never guessed.
  for (const [what, card] of [["no version and no address", common], ["protocolVersion 2.0", { ...v03, protocolVersion: "2.0" }], ["a protocolVersion that is no version", { ...v03, protocolVersion: "latest" }], ["interfaces of a later major only", { ...v1, supportedInterfaces: [{ url: "https://x.example", protocolBinding: "JSONRPC", protocolVersion: "2.0" }] }]]) {
    const r = validateAgentCard(card);
    ok(!r.valid && r.specVersion === null && r.errors[0].startsWith("cannot tell which A2A version") && (what !== "no version and no address" || r.summary.preferredTransport === null), `${what}: the answer says it cannot tell (${r.versionBasis})`);
  }
  const unnamed = validateAgentCard(without(v03, "protocolVersion"));
  ok(unnamed.valid && unnamed.specVersion === "0.3" && /no version is named/.test(unnamed.versionBasis), "a 0.3-shaped card with no protocolVersion stays valid, and the basis says no version is named");
  ok(validateAgentCard({ ...v03, protocolVersion: "0.2.6" }).warnings.some((w) => w.includes("checked against 0.3")) && validateAgentCard({ ...v1, supportedInterfaces: [{ ...v1.supportedInterfaces[0], protocolVersion: "1.1" }] }).warnings.some((w) => w.includes("checked against 1.0")), "a nearby version is checked against the known one and says so");
  const flood = validateAgentCard({ ...v1, supportedInterfaces: Array(9000).fill({}) });
  ok(!flood.valid && flood.errors.length === 51, "a flood of bad interfaces is capped");
}

// required-field enforcement
const missing = validateAgentCard({ name: "x" });
ok(!missing.valid, "card missing core fields is invalid");
for (const f of ["description", "url", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) {
  ok(missing.errors.some((e) => e.includes(`"${f}"`)), `missing "${f}" is reported`);
}

// non-object input never throws
ok(validateAgentCard(null).valid === false, "null card → invalid, no throw");
ok(validateAgentCard("{}").valid === false, "string card → invalid, no throw");

// skill shape
const badSkill = validateAgentCard({ ...SAMPLE_AGENT_CARD, skills: [{ id: "a", name: "A", description: "d", tags: ["t"] }, { id: "a", name: "B", description: "d", tags: ["t"] }] });
ok(badSkill.errors.some((e) => e.includes("unique")), "duplicate skill ids are an error");
const noTags = validateAgentCard({ ...SAMPLE_AGENT_CARD, skills: [{ id: "a", name: "A", description: "d" }] });
ok(noTags.errors.some((e) => e.includes("tags")), "skill without tags is an error");

// url + transport rules
ok(validateAgentCard({ ...SAMPLE_AGENT_CARD, url: "ftp://x" }).errors.some((e) => e.includes("http")), "non-http url is an error");
ok(validateAgentCard({ ...SAMPLE_AGENT_CARD, url: "http://x.example" }).warnings.some((w) => w.includes("https")), "plain-http url is a warning, not an error");
ok(validateAgentCard({ ...SAMPLE_AGENT_CARD, preferredTransport: "CARRIER_PIGEON" }).warnings.some((w) => w.includes("registered transport")), "unknown transport warns");
const noTransport = validateAgentCard((({ preferredTransport, ...rest }) => rest)(SAMPLE_AGENT_CARD));
ok(noTransport.valid && noTransport.warnings.some((w) => w.includes("JSONRPC")), "absent transport is valid + assumed-JSONRPC warning");

// empty skills = warning, not error
const empty = validateAgentCard({ ...SAMPLE_AGENT_CARD, skills: [] });
ok(empty.valid && empty.warnings.some((w) => w.includes("skills is empty")), "empty skills array warns but stays valid");

// additionalInterfaces shape
const badIf = validateAgentCard({ ...SAMPLE_AGENT_CARD, additionalInterfaces: [{ url: "https://x.example" }] });
ok(badIf.errors.some((e) => e.includes("additionalInterfaces[0]")), "malformed additionalInterfaces entry is an error");

// resolution order constant (a2a-card-fetch depends on canonical-first)
ok(A2A_WELL_KNOWN_PATHS[0] === "/.well-known/agent-card.json" && A2A_WELL_KNOWN_PATHS[1] === "/.well-known/agent.json", "well-known resolution order is canonical-first");

// OUR OWN CARD (2026-09-18). We sold card validation and card fetching and
// served no card of our own. It is judged by the validator we sell, and the
// assertions below are the ones that keep it HONEST rather than merely valid:
// a card that claims a transport we do not run, or capabilities we do not
// have, is the manifest-overstatement defect wearing a different hat.
{
  const card = buildOurAgentCard({ baseUrl: "https://agent402.tools", version: "2.1.0", toolCount: 607 });
  const v = a2aFindings("AgentCard", card);
  ok(v.length === 0, `our own card is the shape A2A 1.0 defines (${JSON.stringify(v)})`);
  ok(card.supportedInterfaces.length === 1 && card.supportedInterfaces[0].protocolBinding === "JSONRPC" && card.supportedInterfaces[0].protocolVersion === "1.0", "it declares the one transport we serve, JSON-RPC at version 1.0");
  ok(card.capabilities.streaming === false, "it does not claim A2A task streaming (our SSE is on the LLM routes)");
  ok(card.capabilities.pushNotifications === false && card.capabilities.extendedAgentCard === false, "nor push notifications or an extended card");
  ok(card.provider.organization === "Havok Holdings LLC", "the provider is the operating entity, never a person");
  // Parsed origin, never a prefix: "https://agent402.tools" as a startsWith
  // also accepts https://agent402.tools.example.com, which is the whole point
  // of the rule CodeQL raises here.
  ok(new URL(card.supportedInterfaces[0].url).origin === "https://agent402.tools" && new URL(card.supportedInterfaces[0].url).pathname === "/a2a", "the interface is our own origin, matched exactly, on the A2A endpoint");
  ok(new Set(card.skills.map((s) => s.id)).size === card.skills.length && card.skills.length === 2, "the two skills are the two things the endpoint does");
  ok(card.skills.every((s) => s.tags.length > 0), "every skill carries tags an A2A client can match on");
  const stale = buildOurAgentCard({ baseUrl: "https://agent402.tools/", version: "2.1.0" });
  ok(stale.supportedInterfaces[0].url === "https://agent402.tools/a2a", "a trailing slash on the base url never doubles");
  ok(/500\+ tools/.test(stale.description), "an unreadable catalog count falls back to the evergreen claim, never to a wrong number");
  ok(/500\+ tools/.test(card.description) && !/607/.test(card.description), "the hosted catalog is counted in the one form every page uses");
  ok(/: 40 tools,/.test(buildOurAgentCard({ baseUrl: "https://copy.example", version: "2.1.0", toolCount: 40 }).description), "a smaller server names its own count, never 500+");
}

// ERC-8004 registration file. The id is the hazard: it does not exist until
// the mint lands, and a machine surface that claims one we do not hold is the
// worst place for a false claim.
{
  const reg = buildAgentRegistration({ baseUrl: "https://agent402.tools", toolCount: 607 });
  for (const f of ["type", "name", "description", "image", "services"]) {
    ok(reg[f] !== undefined, `registration carries the EIP's required field "${f}"`);
  }
  ok(reg.type === "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", "type is the EIP's own registration URI, not a schema.org class");
  ok(Array.isArray(reg.services) && reg.services.length >= 3, "it lists several ways to reach us, not just one");
  // The spec names these fields { name, endpoint }. The first cut shipped
  // { type, url }, which a conforming reader parses as zero usable services -
  // caught by reading the EIP's own example rather than a summary of it.
  ok(reg.services.every((x) => typeof x.name === "string" && typeof x.endpoint === "string"), "every service uses the spec's { name, endpoint } fields");
  ok(!reg.services.some((x) => "url" in x || "type" in x), "and none carries the wrong field names");
  const saved = process.env.A2A_ENDPOINT;
  process.env.A2A_ENDPOINT = "on";
  const on = buildAgentRegistration({ baseUrl: "https://agent402.tools" }).services.find((x) => x.name === "A2A");
  delete process.env.A2A_ENDPOINT;
  ok(reg.services.some((x) => x.name === "MCP") && on?.version === "1.0" && !buildAgentRegistration({ baseUrl: "https://agent402.tools" }).services.some((x) => x.name === "A2A"), "including MCP, and the A2A card only while the endpoint is served");
  if (saved !== undefined) process.env.A2A_ENDPOINT = saved;
  ok(reg.x402Support === true, "x402Support is declared, which is the whole point of this seller");
  ok(!("registrations" in reg), "an UNREGISTERED deployment publishes no registrations array at all");
  ok(!("supportedTrust" in reg), "and claims no trust model, so the standard is used for discovery only");
  for (const bad of [undefined, "", "0", "abc", "12x"]) {
    ok(!("registrations" in buildAgentRegistration({ baseUrl: "https://agent402.tools", agentId: bad })), `agentId ${JSON.stringify(bad)} is refused rather than published`);
  }
  const live = buildAgentRegistration({ baseUrl: "https://agent402.tools", agentId: "47" });
  ok(live.registrations[0].agentId === 47, "a real id is published as a number");
  ok(live.registrations[0].agentRegistry === `${ERC8004_IDENTITY_REGISTRY.chain}:${ERC8004_IDENTITY_REGISTRY.address}`, "with the CAIP-scoped registry it was minted in");
}


// The descriptions offer what is sold today, and the agent id is one constant.
{
  const { ERC8004_AGENT_ID } = await import("../src/tools/a2a-card.js");
  const reg = buildAgentRegistration({ baseUrl: "https://agent402.tools", toolCount: 3 });
  const card = buildOurAgentCard({ baseUrl: "https://agent402.tools", toolCount: 3 });
  for (const [n, d] of [["registration", reg.description], ["agent card", card.description]]) {
    ok(!/prepaid by card/.test(d), `the ${n} does not offer prepaid card credits`);
    ok(/USDG on Robinhood Chain/.test(d), `the ${n} names the non-USDC settlement asset from RAILS`);
  }
  const { readFileSync, readdirSync } = await import("node:fs");
  const srcDir = new URL("../src/", import.meta.url);
  const typed = srcFiles().filter((f) => f.endsWith(".js") && readFileSync(new URL(f, srcDir), "utf8").includes(ERC8004_AGENT_ID));
  ok(typed.length === 0, `the agent id is typed only in a2a-card.js (also in: ${typed.join(", ") || "none"})`);
}

// One reader decides the published id for the registration file, /company and
// llms.txt: the setting when valid, else the hosted origin's constant, else none.
{
  const { ERC8004_AGENT_ID, erc8004AgentId } = await import("../src/tools/a2a-card.js");
  const { companyPage } = await import("../src/company.js");
  const saved = process.env.ERC8004_AGENT_ID;
  delete process.env.ERC8004_AGENT_ID;
  ok(erc8004AgentId("https://agent402.tools") === ERC8004_AGENT_ID, "the hosted origin publishes the constant id");
  ok(erc8004AgentId("http://127.0.0.1:3000") === null, "a self-hosted origin publishes no id by default");
  ok(!/agent \d+<\/strong>/.test(companyPage("http://127.0.0.1:3000")) && companyPage("https://agent402.tools").includes(`agent ${ERC8004_AGENT_ID}</strong>`), "/company names the id only where the reader returns one");
  process.env.ERC8004_AGENT_ID = "47";
  ok(erc8004AgentId("http://127.0.0.1:3000") === "47" && erc8004AgentId("https://agent402.tools") === "47", "the setting wins on any origin");
  process.env.ERC8004_AGENT_ID = "0x1";
  ok(erc8004AgentId("https://agent402.tools") === null, "an invalid setting publishes no id rather than a guess");
  if (saved === undefined) delete process.env.ERC8004_AGENT_ID; else process.env.ERC8004_AGENT_ID = saved;
}

// a2a-card-fetch answers the address guard's refusal for a non-public target,
// not "no card found": the same 400 and sentence safeFetch gives everywhere.
// A local server stands in for an internal service and must see no request.
{
  const http = await import("node:http");
  const { UNRESOLVED_OR_PRIVATE } = await import("../src/tools/fetch-guard.js");
  const { NETWORK_TOOLS } = await import("../src/tools/network-kit.js");
  const fetchTool = NETWORK_TOOLS.find((t) => t.slug === "a2a-card-fetch");
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(SAMPLE_AGENT_CARD)); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://127.0.0.1:${port}/card.json`, `http://[::ffff:0:7f00:1]:${port}/`, "http://169.254.169.254/"]) {
    const e = await fetchTool.handler({ url }).then(() => null, (x) => x);
    ok(e && e.statusCode === 400 && e.message === UNRESOLVED_OR_PRIVATE, `a2a-card-fetch refuses ${url} with the guard's 400 (${e?.statusCode} ${e?.message})`);
  }
  ok(hits === 0, `the local server was never reached (${hits} hits)`);
  srv.close();
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
