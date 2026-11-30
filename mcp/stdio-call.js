// A small MCP client over stdio (newline-delimited JSON-RPC), used by
// `npx agent402-mcp init` to prove a setup with one free call through this
// package's own server. It speaks only what that needs: initialize,
// tools/list and tools/call. A request the server sends is answered
// "method not found"; notifications are ignored.
import { spawn } from "node:child_process";

export const STDIO_PROTOCOL_VERSION = "2025-06-18";

/**
 * Start `command args` and return a session.
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: object, timeoutMs?: number, clientName?: string, clientVersion?: string }} o
 */
export function openStdioSession(command, args, { env = process.env, timeoutMs = 60_000, clientName = "agent402-mcp-init", clientVersion = "0.0.0" } = {}) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const pending = new Map();
  let nextId = 1;
  let gone = null;
  let buf = "";
  const settleAll = (err) => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); } pending.clear(); };
  const send = (msg) => { try { child.stdin.write(`${JSON.stringify(msg)}\n`); } catch { /* the exit handler reports it */ } };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.method && msg.id != null) { send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }); continue; }
      const p = msg && msg.id != null ? pending.get(msg.id) : null;
      if (!p) continue;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(String(msg.error.message || "error")), { rpc: msg.error }));
      else p.resolve(msg.result);
    }
  });
  // The server logs to stderr; it is drained, never echoed.
  child.stderr.resume();
  child.stdin.on("error", () => { /* a closed pipe ends in the exit handler */ });
  child.on("error", (e) => { gone = gone || e; settleAll(new Error(`could not start the server (${e.code || e.message})`)); });
  child.on("exit", (code, signal) => { gone = gone || new Error(`the server exited (${signal || code})`); settleAll(gone); });

  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (gone) return reject(gone);
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`no answer to ${method} within ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    send({ jsonrpc: "2.0", id, method, params });
  });
  return {
    request,
    async initialize() {
      const r = await request("initialize", { protocolVersion: STDIO_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: clientVersion } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return r;
    },
    listTools: () => request("tools/list", {}),
    callTool: (name, args) => request("tools/call", { name, arguments: args }),
    close() {
      try { child.stdin.end(); } catch { /* already closed */ }
      if (!gone) { try { child.kill(); } catch { /* already gone */ } }
    },
  };
}

/** The text blocks of a tool result, joined. */
export function resultText(r) {
  return Array.isArray(r?.content) ? r.content.filter((c) => c && c.type === "text").map((c) => c.text).join("\n") : "";
}
