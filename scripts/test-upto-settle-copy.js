#!/usr/bin/env node
// Public copy says what an `upto` payment settles: actual usage plus the
// per-request fixed part the quote carries (src/gateway-meter.js: an on-chain
// upto settle is itself one settlement, so meteredUsd({ settles: true }) adds
// METER_FLOOR_USD to the marked-up usage, by the quote's own rule). A credits
// key is debited usage alone and is not held to the sentence.
//
// The scan reads every tracked public surface (the markdown trees, the page and
// tool modules, the 402 descriptions, the published packages' READMEs and CLI
// text) sentence by sentence, comments aside: a sentence that names upto or
// Permit2 and says it settles or pays actual usage (or "what the call used")
// must name the fixed part. Offline.
//
//   node scripts/test-upto-settle-copy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the fact the copy states ------------------------------------------------
process.env.UPSTREAM_COSTS_JSON = "";
process.env.UPSTREAM_COSTS_FILE = fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url));
const { meteredUsd, meterMarkup, METER_FLOOR_USD } = await import("../src/gateway-meter.js");
{
  const up = 0.01, ceilingUsd = 1;
  const usage = up * meterMarkup();
  const upto = meteredUsd({ upstreamUsd: up, ceilingUsd, settles: true });
  const credits = meteredUsd({ upstreamUsd: up, ceilingUsd, settles: false });
  ok(Math.abs(upto - (usage + METER_FLOOR_USD)) < 1e-9, `an upto settle is the marked-up usage plus the fixed part (${upto} = ${usage} + ${METER_FLOOR_USD})`);
  ok(Math.abs(credits - usage) < 1e-9, `a credits debit is the marked-up usage alone (${credits})`);
}

// ---- the scan ----------------------------------------------------------------
const SURFACE = /^(README\.md|llms-install\.md|wiki\/.*\.md|docs\/.*\.md|skills\/.*\.md|(?:mcp|client|tollbooth|openclaw)\/README\.md|tollbooth\/REFERENCE\.md|adapters\/[^/]+\/README\.md|openclaw\/(?:cli|index)\.js|src\/(?!changelog\.js)[\w/-]+\.js)$/;
const UPTO = /\b(upto|permit2)\b/i;
const USAGE = /\b(actual usage|actual use|what (?:the|your) (?:call|answer|request) (?:actually )?used)\b/i;
const FIXED = /\bfixed part\b/i;
const flat = (s) => s.replace(/\\n/g, " ").replace(/\s+/g, " ");
const sentences = (text) => flat(text.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")).split(/(?<=[.!?])\s+(?=[A-Z`*<(\[])|<\/?p>|\n/);
export function unscopedUptoUsage(text) {
  return sentences(text).filter((s) => s.length < 1200 && UPTO.test(s) && USAGE.test(s) && /\b(settl|pay|debit)/i.test(s) && !FIXED.test(s)).map((s) => s.trim().slice(0, 200));
}
ok(unscopedUptoUsage("With a Permit2 approval the call settles at actual usage. Fine.").length === 1, "control: an upto sentence that settles actual usage alone is read");
ok(unscopedUptoUsage("An upto payment settles actual usage plus the per-request fixed part the quote carries.").length === 0
  && unscopedUptoUsage("A credits key is debited actual usage.").length === 0, "control: the scoped sentence and a credits-only one pass");

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((f) => SURFACE.test(f));
ok(tracked.length > 100, `the public surfaces are read (${tracked.length} files)`);
const found = [];
for (const f of tracked) for (const s of unscopedUptoUsage(readFileSync(join(ROOT, f), "utf8"))) found.push(`${f}: ${s}`);
ok(found.length === 0, `every upto settlement sentence names the per-request fixed part${found.length ? `:\n  ${found.join("\n  ")}` : ""}`);

// ---- the served 402 text says it too -----------------------------------------
const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
const metered = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-metered");
ok(!!metered && FIXED.test(metered.description), "the metered route's description names the fixed part an upto settle carries");

console.log(`\ntest-upto-settle-copy: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
