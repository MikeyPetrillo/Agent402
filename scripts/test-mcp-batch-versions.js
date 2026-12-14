// JSON-RPC batches on /mcp by protocol revision (src/mcp-http.js,
// batchProtocolRefusal). MCP 2025-06-18 removed batching: a batch whose
// revision is 2025-06-18 or later (the MCP-Protocol-Version header, else the
// protocolVersion an initialize in the batch asks for) is refused whole with
// the transport's invalid-request error (400, -32600, id null) before any of
// its messages runs. A 2025-03-26 batch, and one naming no revision (what the
// spec has a server assume with no header), is served as before; a single
// message on any revision is unchanged.
//
// The attack: a batch of tools/call messages under a 2025-06-18 (or later)
// header. Before the fix every message ran.
//
// The server is booted on port 0 with its own stores (scripts/lib/boot-server.js)
// and must answer /health with the build id this run gave it.
//
//   node scripts/test-mcp-batch-versions.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { batchProtocolRefusal, BATCH_REFUSED_MESSAGE, LAST_BATCH_PROTOCOL_VERSION } from "../src/mcp-http.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { cond ? pass++ : fail++; console.log(`${cond ? "ok" : "FAIL"} - ${msg}`); };
const BUILD = randomBytes(4).toString("hex").slice(0, 7);

// ---- the rule, offline -------------------------------------------------------
{
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const init = (v) => ({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const refused = (headers, body) => batchProtocolRefusal({ headers, body });
  ok(LAST_BATCH_PROTOCOL_VERSION === "2025-03-26", "the last revision with batching is 2025-03-26");
  for (const v of ["2025-06-18", "2025-11-25", "2026-07-28", "2099-01-01", "not-a-version"]) {
    const r = refused({ "mcp-protocol-version": v }, [list, list]);
    ok(r?.error?.code === -32600 && r.id === null && r.error.message === BATCH_REFUSED_MESSAGE, `a batch under MCP-Protocol-Version ${v} is the invalid-request error, in a fixed message`);
  }
  ok(refused({}, [init("2025-06-18")])?.error?.code === -32600, "a batch whose initialize asks for 2025-06-18 (no header) is refused");
  ok(refused({}, [init("1999-01-01")])?.error?.code === -32600, "a batch whose initialize asks for an unserved version (negotiated to a later one) is refused");
  // Controls: the revisions that have batching, no revision named, and single messages.
  for (const v of ["2025-03-26", "2024-11-05", " 2025-03-26 "]) ok(refused({ "mcp-protocol-version": v }, [list, list]) === null, `control: a batch under ${JSON.stringify(v)} is served`);
  ok(refused({}, [list, list]) === null, "control: a batch naming no revision is read as 2025-03-26 and served");
  ok(refused({}, [init("2024-11-05")]) === null, "control: a batch whose initialize asks for 2024-11-05 is served");
  ok(refused({ "mcp-protocol-version": "2025-06-18" }, list) === null && refused({ "mcp-protocol-version": "2026-07-28" }, list) === null, "control: a single message on any revision is not a batch");
}

// ---- the wire, on a booted server ------------------------------------------------
let srv = null;
try {
  srv = await bootServer({
    env: {
      FREE_MODE: "true",
      X402_SYNC_ON_START: "false",
      X402_INDEX_CRAWL: "off",
      MPP_INDEX_CRAWL: "off",
      MONITOR_SCHEDULER: "off",
      REDIS_URL: "",
      GIT_COMMIT_SHA: BUILD,
      RAILWAY_GIT_COMMIT_SHA: "",
      AGENT402_MCP_REQ_PER_MIN: "1000",
      AGENT402_MCP_REQ_PER_HOUR: "100000",
      AGENT402_MCP_MAX_PER_MIN: "1000",
      AGENT402_MCP_MAX_PER_HOUR: "100000",
    },
    timeoutMs: 180_000,
  });
} catch (e) {
  ok(false, `server booted on port 0 (${String(e?.message || e).slice(-1500)})`);
}

if (srv) {
  try {
    const health = await (await fetch(`${srv.url}/health`)).json().catch(() => null);
    ok((health?.meta?.build ?? health?.build) === BUILD && !srv.exited(), "the server answering is the one this test booted");
    const post = async (body, version) => {
      const r = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(version ? { "mcp-protocol-version": version } : {}) },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5).trim())); }
      return { status: r.status, json };
    };
    const calls = (n, tag) => Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "hash", params: { text: `${tag}${i}`, algorithm: "sha256" } } } }));
    const served = (j) => (Array.isArray(j) ? j : [j]).filter((m) => m?.result && !m.result.isError).length;

    // The attack: a batch of tool calls under a revision with no batching.
    for (const v of ["2025-06-18", "2025-11-25", "2026-07-28"]) {
      const r = await post(calls(5, v), v);
      ok(r.status === 400 && !Array.isArray(r.json) && r.json?.error?.code === -32600 && r.json.id === null && r.json.error.message === BATCH_REFUSED_MESSAGE, `a batch of tool calls under ${v} is refused whole, 400 -32600 (${r.status} ${JSON.stringify(r.json).slice(0, 140)})`);
      ok(served(r.json) === 0, `under ${v} no message of the batch ran`);
    }
    {
      const init = { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "batch-test", version: "1" } } };
      const r = await post([init]);
      ok(r.status === 400 && r.json?.error?.code === -32600, `a batched initialize asking for 2025-06-18 is refused (${r.status})`);
    }
    // Controls: a 2025-03-26 batch and a batch naming no revision run every message.
    {
      const r = await post(calls(3, "old"), "2025-03-26");
      ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 3 && served(r.json) === 3, `control: a 2025-03-26 batch of tool calls is served, every message (${r.status} ${served(r.json)})`);
      const n = await post([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, ...calls(1, "none").map((m) => ({ ...m, id: 2 }))]);
      ok(n.status === 200 && Array.isArray(n.json) && n.json.length === 2 && n.json.every((m) => m.result), `control: a batch with no MCP-Protocol-Version header is read as 2025-03-26 and served (${n.status})`);
      const init = { jsonrpc: "2.0", id: 8, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "batch-test", version: "1" } } };
      const i = await post([init]);
      ok(i.status === 200 && (Array.isArray(i.json) ? i.json[0] : i.json)?.result?.protocolVersion === "2025-03-26", `control: a batched initialize asking for 2025-03-26 is served (${i.status})`);
    }
    // Control: one message on 2025-06-18 (no batch) is served as before.
    {
      const r = await post(calls(1, "single")[0], "2025-06-18");
      ok(r.status === 200 && served(r.json) === 1, `control: a single tool call under 2025-06-18 is served (${r.status})`);
    }
  } finally {
    await srv.stop();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
