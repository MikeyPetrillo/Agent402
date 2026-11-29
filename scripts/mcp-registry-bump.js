#!/usr/bin/env node
// A push that changes the tools the MCP Registry entry records
// (mcp/server.json, scripts/mcp-registry-tools.js) must also change the
// version, or the publish-registry job, which publishes only a version the
// registry does not hold, would never send the new record.
//
//   node scripts/mcp-registry-bump.js <base-commit> <head-commit>
//
// Reads mcp/server.json at both commits with git alone (no install). Exit 0:
// the record is unchanged, the version moved with it, or the base carries no
// record yet. Exit 1: the record changed and the version did not. Exit 2: a
// commit or its server.json cannot be read.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PUBLISHER_META = "io.modelcontextprotocol.registry/publisher-provided";

/** The fields the check compares, from a server.json document. */
export function bumpFields(doc) {
  const r = doc?._meta?.[PUBLISHER_META];
  return {
    version: doc?.version ?? null,
    packageVersion: doc?.packages?.[0]?.version ?? null,
    record: r && typeof r === "object" ? JSON.stringify({ tools: r.tools ?? null, toolsDigest: r.toolsDigest ?? null }) : null,
  };
}

/** { ok, reason } for a base and head server.json document. */
export function bumpVerdict(base, head) {
  const b = bumpFields(base), h = bumpFields(head);
  if (b.record == null) return { ok: true, reason: "the base carries no tools record yet" };
  if (h.record == null) return { ok: false, reason: "the head dropped the tools record from mcp/server.json" };
  if (b.record === h.record) return { ok: true, reason: "the tools record is unchanged" };
  if (h.version !== b.version && h.packageVersion !== b.packageVersion) return { ok: true, reason: `the tools record changed with the version (${b.version} to ${h.version})` };
  return { ok: false, reason: `the tools record in mcp/server.json changed but the version did not (${h.version}): bump mcp/package.json and server.json so the MCP Registry is published again` };
}

function serverJsonAt(ref, cwd) {
  return JSON.parse(execFileSync("git", ["show", `${ref}:mcp/server.json`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) { console.error("usage: node scripts/mcp-registry-bump.js <base-commit> <head-commit>"); process.exit(2); }
  let b, h;
  try { h = serverJsonAt(head, process.cwd()); } catch { console.error(`::error::mcp/server.json cannot be read at ${head}`); process.exit(2); }
  try { execFileSync("git", ["cat-file", "-e", `${base}^{commit}`], { stdio: "ignore" }); } catch { console.error(`::error::the base commit ${base} cannot be read`); process.exit(2); }
  try { b = serverJsonAt(base, process.cwd()); } catch { console.log(`mcp/server.json is not at ${base}: nothing to compare`); process.exit(0); }
  const v = bumpVerdict(b, h);
  if (!v.ok) { console.error(`::error::${v.reason}`); process.exit(1); }
  console.log(`MCP Registry record: ${v.reason}`);
}
