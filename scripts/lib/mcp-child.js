// agent402-mcp as a child process, spoken to over stdio, for the tests of what it
// keeps on disk. `settleMs`: how long after a reply `call` returns, so the file
// already says what the reply ended.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export async function mcpChild({ url, dir, env = {}, settleMs = 40 }) {
  const c = spawn(process.execPath, [join(ROOT, "mcp", "index.js")], { env: { PATH: process.env.PATH, HOME: dir, AGENT402_URL: url, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: join(dir, "cfg"), AGENT402_MAX_USD_PER_DAY: "50", ...env }, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "", id = 0; const waiting = new Map();
  c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch { /* not a message */ } } });
  const rpc = (method, params) => new Promise((r) => { const n = ++id; waiting.set(n, r); c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return { call: async (q) => { const r = (await rpc("tools/call", { name: "catalog.call", arguments: { slug: "paid-tool", params: { q } } })).result; await new Promise((ok) => setTimeout(ok, settleMs)); return { err: Boolean(r?.isError), text: (r?.content || []).map((x) => x.text).join("\n"), run: r?.structuredContent?.result?.run }; }, c, send: (o) => c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`), last: () => id, stop: () => new Promise((r) => { if (c.exitCode !== null || c.signalCode) return r(); c.once("exit", r); c.kill(); }) };
}
