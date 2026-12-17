// The MCP connector at /mcp exposes one prompt per skill pack. An MCP client
// (Claude Code, Cursor, ChatGPT custom connectors) reads `prompts/list` and
// the user picks a workflow by name; `prompts/get` then returns the rendered
// messages with the user's arguments substituted. If a skill pack silently
// drops from the prompts surface, the workflow is unreachable from any MCP
// client.
//
// This test drives /mcp end-to-end over JSON-RPC and asserts:
//
//   1. initialize advertises the prompts capability.
//   2. prompts/list returns one prompt per SKILL_PACKS pack — same count,
//      every slug present.
//   3. Every prompt has { name, title, description, arguments[] } — the
//      shape MCP clients render.
//   4. arguments[].required is a boolean (MCP schema).
//   5. prompts/get for a pack with a `substitute` arg returns messages with
//      the user's value substituted into the rendered text (not the
//      placeholder). This is the actual rendering contract — silent drop of
//      the substitution logic would still return a "valid" response but with
//      `<host>` literally in the body instead of stripe.com.
//   6. The response includes a description (top-level) so MCP clients can
//      preview the prompt before running it.
//
//   node scripts/test-mcp-prompts.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SKILL_PACKS } from "../src/skills.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

let nextId = 1;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const ct = (res.headers.get("content-type") || "").split(";")[0];
  if (ct === "text/event-stream") {
    const text = await res.text();
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
    return JSON.parse(data);
  }
  return res.json();
}

// On port 0, the port read back from the child's own listening line
// (bootServer): a fixed port is answered by whatever else already holds it.
const srv = await bootServer({ stores: false, readyPath: null, env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-mcp-prompts", version: "0.0.0" },
  });
  ok(init.result?.capabilities?.prompts != null, `initialize advertises prompts capability (got capabilities: ${JSON.stringify(Object.keys(init.result?.capabilities || {}))})`);

  const list = await rpc("prompts/list", {});
  const prompts = list.result?.prompts ?? [];
  ok(prompts.length === SKILL_PACKS.length, `prompts/list returns one prompt per skill pack (mcp=${prompts.length}, source=${SKILL_PACKS.length})`);

  // Every SKILL_PACKS slug must appear as a prompt name. Walking by-slug
  // surfaces a silent drop by the missing pack's name.
  const promptNames = new Set(prompts.map((p) => p.name));
  const missing = SKILL_PACKS.filter((p) => !promptNames.has(p.slug)).map((p) => p.slug);
  ok(missing.length === 0, `every SKILL_PACKS slug appears as a prompt (missing: ${missing.join(",") || "none"})`);

  // Shape lock — every prompt carries name/title/description/arguments.
  let shapeOk = 0;
  for (const p of prompts) {
    if (typeof p.name !== "string" || !p.name.length) { fail(`prompt missing name (got ${JSON.stringify(p)})`); break; }
    if (typeof p.title !== "string" || !p.title.length) { fail(`prompt '${p.name}' missing title`); break; }
    if (typeof p.description !== "string" || !p.description.length) { fail(`prompt '${p.name}' missing description`); break; }
    if (!Array.isArray(p.arguments)) { fail(`prompt '${p.name}' missing arguments[]`); break; }
    for (const arg of p.arguments) {
      if (typeof arg.name !== "string") { fail(`prompt '${p.name}' arg.name not string`); break; }
      if (typeof arg.description !== "string") { fail(`prompt '${p.name}' arg.description not string`); break; }
      if (typeof arg.required !== "boolean") { fail(`prompt '${p.name}' arg.required not boolean (got ${typeof arg.required})`); break; }
    }
    shapeOk++;
  }
  ok(shapeOk === prompts.length, `every prompt has full MCP shape (${shapeOk}/${prompts.length})`);

  // Substitution — pick a pack with a substitute arg. status-snapshot's `url`
  // arg substitutes via `https://example.com` in the source claudePrompt; the
  // rendered message should carry `https://stripe.com` (or whatever we pass)
  // and NOT carry the original placeholder `https://example.com`.
  const subPack = SKILL_PACKS.find(
    (p) => (p.promptArgs || []).some((a) => typeof a.substitute === "string"),
  );
  ok(subPack, `source: at least one pack has a substitute arg (got ${subPack?.slug || "none"})`);

  const subArg = subPack.promptArgs.find((a) => typeof a.substitute === "string");
  const userValue = "https://stripe-test-substitution.example";
  const get = await rpc("prompts/get", {
    name: subPack.slug,
    arguments: { [subArg.name]: userValue },
  });
  const messages = get.result?.messages ?? [];
  ok(messages.length > 0, `prompts/get for '${subPack.slug}' returns messages[] (got ${messages.length})`);
  ok(typeof get.result?.description === "string" && get.result.description.length > 0, `prompts/get returns a top-level description (preview text for MCP clients)`);

  // Walk every message; the user value should appear at least once across
  // them, and the placeholder string should NOT appear (if substitution ran).
  const allText = messages.map((m) => m.content?.text || "").join("\n");
  ok(allText.includes(userValue), `rendered messages include the user-provided value '${userValue}'`);
  ok(!allText.includes(subArg.substitute), `rendered messages do NOT contain the literal placeholder '${subArg.substitute}' (substitution ran)`);

  // 7. An argument far past what a prompt shows is refused before any of it
  //    is read (InvalidParams), and building a prompt scans only a bounded
  //    prefix of an argument: a 12 MB value cost the hidden-character scan
  //    about 450 ms of one event-loop turn when the whole value was scanned.
  // About 11.5 MB of JSON (under the connector's body limit), one hidden
  // character in every sixteen.
  const huge = ("a".repeat(15) + "\u200b").repeat(640 * 1024);
  const refused = await rpc("prompts/get", { name: subPack.slug, arguments: { [subArg.name]: huge } });
  ok(refused.error?.code === -32602 && /characters; a prompt shows the first 2000/.test(refused.error?.message || ""), `prompts/get refuses a 10-million-character argument with InvalidParams (got ${JSON.stringify(refused.error || refused.result?.messages?.length)})`);
  const after = await rpc("prompts/get", { name: subPack.slug, arguments: { [subArg.name]: userValue } });
  // Compared token by token: the value is a whole word of the rendered text.
  const hasToken = (text) => String(text || "").split(/[\s"'`<>()\[\],;]+/).some((t) => t.replace(/[.:]+$/, "") === userValue);
  ok((after.result?.messages || []).some((m) => hasToken(m.content?.text)), "CONTROL: the next prompts/get with an ordinary argument is answered");
  const mid = "b\u200b".repeat(40_000);
  const midGet = await rpc("prompts/get", { name: subPack.slug, arguments: { [subArg.name]: mid } });
  const midText = (midGet.result?.messages || []).map((m) => m.content?.text || "").join("\n");
  ok(midText.includes(`"${"b".repeat(2000)}"`) && /the first 2000 characters of 80000/.test(midText) && !midText.includes("\u200b"), "CONTROL: an 80,000-character argument under the refusal is cut to 2000 shown characters, hidden ones removed, and says so");
  const { buildPromptMessages, PROMPT_ARG_REFUSE_CHARS } = await import("../src/skills.js");
  const { quotedCallerText } = await import("../src/hidden-chars.js");
  const { timeOurs, bound } = await import("./lib/ours-clock.js");
  ok(huge.length > PROMPT_ARG_REFUSE_CHARS, "the refused argument is past the refusal bound");
  const lim = bound(40, 5);
  const built = timeOurs(() => buildPromptMessages(subPack, { [subArg.name]: huge }));
  ok(built.ms < lim.ms, `buildPromptMessages scans a bounded prefix of a 10-million-character argument (${built.ms.toFixed(0)} ms; ${lim.note})`);
  const quoted = timeOurs(() => quotedCallerText(huge, 80));
  ok(quoted.ms < lim.ms && quoted.value === JSON.stringify("a".repeat(80)), `quotedCallerText scans a bounded prefix of a 10-million-character value (${quoted.ms.toFixed(0)} ms)`);

  console.log(`\n${pass} passed (${prompts.length} prompts, substitution verified on '${subPack.slug}')`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
