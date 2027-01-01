// Boot a server with the hosted service's public defaults (the production
// origin as BASE_URL, the published receiving wallet, paid mode on Base, and
// none of the operator identity or price override settings) and read the
// public surfaces that name who runs the server. scripts/test-hosted-render-
// unchanged.js compares what this returns with the committed snapshot.
import { createHash } from "node:crypto";
import { bootPaidServer } from "./paid-boot.js";
import { rawGet } from "./raw-get.js";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

// Typed here, not imported from src/: this file is also copied into an older
// tree (--against <ref>), which has no src/operator-identity.js.
// scripts/test-operator-identity.js holds HOSTED_ORIGIN equal to the module's.
export const HOSTED_ORIGIN = "https://agent402.tools";
/** The hosted service's published Base receiving wallet (a public address). */
export const HOSTED_WALLET_ADDRESS = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";

/** Every surface the snapshot holds. A JSON surface may name the one member
 *  compared (`pick`), where the rest of the document is another suite's. */
export const HOSTED_SURFACES = [
  { path: "/" },
  { path: "/company" },
  { path: "/terms" },
  { path: "/privacy" },
  { path: "/security" },
  { path: "/trust" },
  { path: "/press" },
  { path: "/changelog" },
  { path: "/blog" },
  { path: "/pricing" },
  { path: "/status" },
  { path: "/tools/hash" },
  { path: "/llms.txt" },
  { path: "/agents.md" },
  { path: "/robots.txt" },
  { path: "/.well-known/x402" },
  { path: "/.well-known/security.txt" },
  { path: "/.well-known/agent-registration.json" },
  { path: "/.well-known/agent-card.json" },
  { path: "/.well-known/x402-services.json" },
  { path: "/openapi.json", pick: "info" },
  { path: "/api/pricing", pick: "meta" },
  { path: "/faq" },
  { path: "/support" },
  { path: "/refunds" },
  { path: "/reports" },
  { path: "/crawler" },
  { path: "/llms-full.txt" },
  { path: "/SKILL.md" },
  { path: "/.well-known/glama.json" },
  { path: "/api/reliability", pick: "guarantees" },
  { path: "/api/stats", pick: "walletName" },
  { path: "/api/hash", method: "POST", body: { text: "hello" } },
  { path: "/mcp", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "hosted-render", version: "1" } } }, headers: { accept: "application/json, text/event-stream" } },
];

/** The environment of a hosted-defaults boot. Every identity, legal-page and
 *  price override setting is blank, as on the hosted service. */
export const HOSTED_DEFAULT_ENV = {
  BASE_URL: HOSTED_ORIGIN, WALLET_ADDRESS: HOSTED_WALLET_ADDRESS,
  WALLET_ENS: "", OPERATOR_NAME: "", OPERATOR_LEGAL_ENTITY: "", OPERATOR_CONTACT_EMAIL: "", OPERATOR_SECURITY_CONTACT: "",
  OPERATOR_SITE_NAME: "", OPERATOR_TERMS_URL: "", OPERATOR_PRIVACY_URL: "", OPERATOR_REFUND_URL: "", TOOL_OVERRIDES_FILE: "", TOOL_OVERRIDES_JSON: "", OPERATOR_TOOLS_DIR: "",
  // A CI lane holds the private cost table, and one tool is listed only with it.
  UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: "",
  GIT_SHA: "0000000", RAILWAY_GIT_COMMIT_SHA: "",
  // The real signal, not the suites' seam: this boot is hosted by its origin alone.
  TEST_RENDER_AS_HOSTED: "",
};

// What moves between two boots of one tree: the footer's year, the port in a loopback URL, a
// clock reading, a per-response nonce and a challenge id.
const mask = (s) => String(s)
  .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT")
  .replace(/\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "TIME")
  .replace(/© 20\d\d(?= )/g, "© YEAR")
  .replace(/\?v=[a-z0-9]{6,10}\b/g, "?v=V")
  .replace(/nonce="[^"]+"/g, 'nonce="N"')
  .replace(/"(nonce|challenge|challengeId|id|expires|expiresAt|validUntil|generatedAt|asOf|updatedAt|uptimeSeconds|salt|issuedAt)":\s*("[^"]*"|\d+(?:\.\d+)?)/g, '"$1":"X"');

export async function readHostedSurfaces({ env = {}, label = "hosted-render", surfaces = HOSTED_SURFACES } = {}) {
  const srv = await bootPaidServer({ label, env: { ...HOSTED_DEFAULT_ENV, ...env } });
  const out = {};
  try {
    for (const s of surfaces) {
      let status; let body;
      if (s.method === "POST") {
        const r = await fetch(srv.url + s.path, { method: "POST", headers: { "content-type": "application/json", ...(s.headers || {}) }, body: JSON.stringify(s.body) });
        status = r.status; body = await r.text();
      } else {
        const r = await rawGet(srv.url + s.path, { host: new URL(HOSTED_ORIGIN).host, "x-forwarded-proto": "https" });
        status = r.status; body = r.body;
      }
      if (s.pick && status === 200) { try { body = JSON.stringify(JSON.parse(body)[s.pick] ?? null); } catch { /* compared as text */ } }
      const text = mask(body);
      out[s.pick ? `${s.path}#${s.pick}` : `${s.method === "POST" ? "POST " : ""}${s.path}`] = { status, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), text };
    }
  } finally { await srv.stop(); }
  return out;
}

// Run directly, print every surface as JSON (the --against run of
// scripts/test-hosted-render-unchanged.js starts this file inside another tree).
const real = (f) => { try { return realpathSync(f); } catch { return f; } };
if (process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1])) {
  const out = await readHostedSurfaces({ label: `hosted-render-${process.pid}` });
  process.stdout.write(JSON.stringify(out));
}
