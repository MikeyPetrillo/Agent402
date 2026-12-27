#!/usr/bin/env node
// The MCP Registry entry (mcp/server.json) records the tools the connector
// describes, so the registry is published again whenever they change:
//
//   _meta["io.modelcontextprotocol.registry/publisher-provided"] = {
//     tools:       every listed tool name, stdio package and hosted connector,
//     toolsDigest: sha256 over what both describe (below)
//   }
//
// What is digested: the stdio package's own tools/list (names, titles,
// descriptions, schemas, annotations), read from mcp/index.js booted over
// stdio against a fixed local catalog stub (port 0; nothing leaves this
// machine), the hosted connector's listed names (src/mcp-flagship.js) and both
// server descriptions. The registry keeps one entry per version and the
// publish-registry job publishes only a version it does not hold, so a changed
// record needs a new version: scripts/mcp-registry-bump.js holds a push to
// that, and mcp/test.js fails while the record is stale.
//
//   node scripts/mcp-registry-tools.js            print the record
//   node scripts/mcp-registry-tools.js --check    exit 1 when server.json's record is stale
//   node scripts/mcp-registry-tools.js --write    write the record into server.json
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The record describes the hosted connector, so it is read with the hosted
// service's own text whatever the caller's environment (CI sets this too).
process.env.TEST_RENDER_AS_HOSTED = "1";

export const PUBLISHER_META = "io.modelcontextprotocol.registry/publisher-provided";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SERVER_JSON = join(ROOT, "mcp", "server.json");

/** JSON with every object's keys sorted, so a digest never depends on key order. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** The stdio package's tools/list against a fixed catalog stub. */
export async function stdioListing() {
  const stdio = await import("../mcp/output-schemas.js");
  const hosted = await import("../src/mcp-flagship.js");
  const { openStdioSession } = await import("../mcp/stdio-call.js");
  // Every slug either connector can list first-class; each is answered with
  // the same fixed row, so only the package's own text varies the listing.
  const slugs = [...new Set([...stdio.FLAGSHIP_SLUGS, ...Object.keys(stdio.FLAGSHIP_MCP_NAMES), ...hosted.FLAGSHIP_SLUGS, ...Object.keys(hosted.FLAGSHIP_MCP_NAMES)])].sort();
  const pricing = { endpoints: slugs.map((slug) => ({ slug, method: "POST", path: `/api/${slug}`, price: "$0.01", description: "Fixed row.", category: "fixed" })) };
  const stub = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const body = path === "/api/pricing" ? pricing : path === "/openapi.json" ? { paths: {} } : path === "/api/skill-packs.json" ? { packs: [] } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body || { error: "not found" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const cfg = mkdtempSync(join(tmpdir(), "a402-registry-tools-"));
  const env = { PATH: process.env.PATH, HOME: cfg, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: cfg, AGENT402_OUTPUT_DIR: cfg };
  const s = openStdioSession(process.execPath, [join(ROOT, "mcp", "index.js")], { env, timeoutMs: 60_000, clientName: "registry-tools" });
  try {
    await s.initialize();
    const { tools } = await s.listTools();
    if (!Array.isArray(tools) || !tools.length) throw new Error("the stdio server listed no tools");
    return tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations })).sort((a, b) => a.name.localeCompare(b.name));
  } finally { s.close(); stub.close(); rmSync(cfg, { recursive: true, force: true }); }
}

/** The record server.json should carry now. */
export async function describedTools() {
  const stdio = await import("../mcp/output-schemas.js");
  const hosted = await import("../src/mcp-flagship.js");
  const listing = await stdioListing();
  const hostedNames = [...hosted.FLAGSHIP_SLUGS.map((s) => hosted.FLAGSHIP_MCP_NAMES[s]).filter(Boolean), ...Object.values(hosted.META_MCP_NAMES)];
  const described = {
    stdio: { tools: listing, description: stdio.MCP_SERVER_DESCRIPTION },
    hosted: { names: [...new Set(hostedNames)].sort(), description: hosted.MCP_SERVER_DESCRIPTION },
  };
  const tools = [...new Set([...listing.map((t) => t.name), ...described.hosted.names])].sort();
  return { tools, toolsDigest: `sha256:${createHash("sha256").update(canonical(described)).digest("hex")}` };
}

/** The record a server.json document carries, or null. */
export function recordOf(serverJson) {
  const r = serverJson?._meta?.[PUBLISHER_META];
  return r && typeof r === "object" ? { tools: r.tools, toolsDigest: r.toolsDigest } : null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2] || "";
  const want = await describedTools();
  const doc = JSON.parse(readFileSync(SERVER_JSON, "utf8"));
  const have = recordOf(doc);
  const fresh = have && have.toolsDigest === want.toolsDigest && canonical(have.tools) === canonical(want.tools);
  if (mode === "--write") {
    doc._meta = { ...(doc._meta || {}), [PUBLISHER_META]: { ...(doc._meta?.[PUBLISHER_META] || {}), tools: want.tools, toolsDigest: want.toolsDigest } };
    writeFileSync(SERVER_JSON, `${JSON.stringify(doc, null, 2)}\n`);
    console.log(fresh ? "mcp/server.json: the tools record was already current" : `mcp/server.json: tools record written (${want.toolsDigest.slice(0, 19)}...). Bump the version in mcp/package.json and server.json so the registry publishes it.`);
  } else if (mode === "--check") {
    if (!fresh) {
      console.error("::error::mcp/server.json's tools record does not match what the connector describes. Run `node scripts/mcp-registry-tools.js --write` and bump the agent402-mcp version, so the MCP Registry is published again.");
      process.exit(1);
    }
    console.log(`mcp/server.json tools record is current (${want.tools.length} tools)`);
  } else {
    console.log(JSON.stringify(want, null, 2));
  }
}
