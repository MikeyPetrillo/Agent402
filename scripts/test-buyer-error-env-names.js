#!/usr/bin/env node
// No buyer-facing error names one of this server's environment variables.
// A tool handler's thrown error, a route's JSON error body, a skill pack's
// step error, an MCP tool error and a 402 body are read by whoever called:
// they say what is not available ("this tool's upstream is not configured on
// this server"), never which setting holds it. The status and any error code
// stay as they were; only the words change.
//
// Read statically over src/: the text of every string literal that sits in an
// error-making statement (a throw, an Error, a bad()/badRequest()/httpError()
// helper, a .json/.send body, or an error, hint, message, detail, note, reason
// or why field), with a template's ${...} parts read as code, so a name the
// text interpolates is not counted. A log line (console.*, log(), warn()) is
// not an answer. A name counts when src/ reads it as a setting
// (scripts/lib/env-reads.js, less docs/configuration.json's notEnv) or it has
// a setting's shape (a _KEY, _TOKEN, _SECRET, _URL, _MNEMONIC or _PASSWORD name).
//
// ALLOWED is the short list of places a name stays: errors that only boot,
// an operator route, a background job or the operator's own logs read, and the
// buyer's own client settings (the npm server's AGENT_KEY and
// AGENT402_CREDITS_KEY, which the buyer sets on their own machine). Each entry
// must still match, so a fixed one is removed with it.
//
//   node scripts/test-buyer-error-env-names.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { walk, scanTree, envNames } from "./lib/env-reads.js";
import { stringLiterals } from "./lib/js-literals.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ALLOWED = [
  { file: "src/tool-overrides.js", names: ["TOOL_OVERRIDES_FILE", "TOOL_OVERRIDES_JSON", "FREE_MODE"], why: "a boot refusal, read by whoever set the overrides" },
  { file: "src/own-tools.js", names: ["OPERATOR_TOOLS_DIR"], why: "a boot refusal, read by whoever set the folder" },
  { file: "src/backup.js", names: ["BACKUP_MAX_TOTAL_GB"], why: "the nightly backup job's own refusal, read in the operator's logs" },
  { file: "src/boot-profile.js", names: ["HEAP_SAMPLING"], why: "the operator's heap sampling report" },
  { file: "src/cache.js", names: ["REDIS_URL"], why: "a boot refusal" },
  { file: "src/shared-limit.js", names: ["REDIS_URL"], why: "a boot refusal" },
  { file: "src/cashcat-accept.js", names: ["ROBINHOOD_RELAYER_KEY"], why: "the boot gate's reason, on the operator view only" },
  { file: "src/crawl-switch.js", names: ["NODE_ENV"], why: "the crawler's boot reason" },
  { file: "src/posthog.js", names: ["NODE_ENV", "POSTHOG_FORCE"], why: "the analytics client's boot reason" },
  { file: "src/payments.js", names: ["REDIS_URL", "X402_BATCH_SETTLEMENT_STORE", "CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "FACILITATOR_URL", "ROBINHOOD_FACILITATOR_URL"], why: "boot warnings for the operator" },
  { file: "src/state-db.js", names: ["STATE_DB_SCHEMA"], why: "a boot refusal" },
  { file: "src/mcp-registry-auth.js", names: ["MCP_REGISTRY_AUTH_PROOF"], why: "the proof route's boot check; the route stays off" },
  { file: "src/referral-gate.js", names: ["REFERRAL_PARITY_GRANDFATHERED"], why: "the referral gate's boot notes for the operator" },
  { file: "src/worker-client.js", names: ["RENDER_WORKER_URL", "RENDER_WORKER_TOKEN", "RENDER_WORKER_REQUIRED"], why: "a boot refusal" },
  { file: "src/receipt-signing.js", names: ["RECEIPT_SIGNING_KEY", "RECEIPT_SIGNING_KEY_ID", "RECEIPT_RETIRED_KEYS"], why: "the signing key's boot check" },
  { file: "src/receipt-post-quantum.js", names: ["RECEIPT_PQ_SIGNING_KEY", "RECEIPT_PQ_SIGNING_KEY_ID", "RECEIPT_PQ_RETIRED_KEYS"], why: "the signing key's boot check" },
  { file: "src/offer-signing.js", names: ["OFFER_PQ_SIGNING_KEY_ID", "OFFER_PQ_RETIRED_KEYS"], why: "the signing key's boot check" },
  { file: "src/tools/flights-kit.js", names: ["FLIGHT_SELLERS_JSON"], why: "a boot refusal of a malformed setting" },
  { file: "src/payment-verify.js", names: ["REFERRAL_PAY_TO", "REFERRAL_MERCHANT_ID", "REFERRAL_PAYOUT_ADDRESS"], why: "the operator's refund run" },
  { file: "src/sales-ledger.js", names: ["OWN_CREDITS_KEY_IDS"], why: "the operator's mark-own route" },
  { file: "src/seller-reputation.js", names: ["SELLER_REPUTATION_MAX_SELLERS"], why: "the operator's memory view" },
  { file: "src/subject-wallet.js", names: ["TELEMETRY_ID_SECRET"], why: "the operator's erasure report" },
  { file: "src/tempo-transfers.js", names: ["TEMPO_DATA_API_KEY"], why: "a background feed's error, logged" },
  { file: "src/wind-down.js", names: ["WIND_DOWN_FILE", "SERVICE_WIND_DOWN"], why: "the operator's wind-down route" },
  { file: "src/mcp-http.js", names: ["AGENT_KEY", "AGENT402_CREDITS_KEY"], why: "the buyer's own npm server settings, named so the buyer can set them" },
];

const SHAPE = /_(?:KEY|TOKEN|SECRET|URL|MNEMONIC|PASSWORD|KEY_ID|KEYS)$/;
const UPPER = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const ERROR_CONTEXT = /\bthrow\b|\bError\(|\b(?:bad|badRequest|badInput|httpError|fail|unavailable|refuse|reject)\w*\(|\.(?:json|send|end)\(|\b(?:error|hint|message|detail|note|reason|why|fix|how|retry)\s*:/;
const ERROR_KEY = /^(?:error|hint|message|detail|note|reason|why|fix|how|retry|errorMessage)$/;
const LOG_CALL = /console\.\w+\(|\blog\w*\(|\bwarn\(/;

/** Every env-shaped name in an error-making string literal of `src`: [{ line, name }]. */
export function errorEnvNames(src, known) {
  const { lits, code } = stringLiterals(src);
  const out = [];
  for (const L of lits) {
    const names = [...new Set([...L.text.matchAll(UPPER)].map((m) => m[0]))].filter((x) => known.has(x) || SHAPE.test(x));
    if (!names.length) continue;
    const before = code.slice(Math.max(0, L.start - 400), L.start);
    // The value of a named property is judged by its name alone: an error
    // field counts, any other field (a setting's name in a config table) does not.
    const key = /([A-Za-z_$][\w$]*)\s*:\s*$/.exec(before);
    if (key) {
      if (!ERROR_KEY.test(key[1]) || LOG_CALL.test(before.slice(Math.max(before.lastIndexOf(";"), 0)))) continue;
    }
    const cut = Math.max(before.lastIndexOf(";"), before.lastIndexOf("\n\n"));
    const statement = cut >= 0 ? before.slice(cut + 1) : before;
    if (!ERROR_CONTEXT.test(statement) || LOG_CALL.test(statement)) continue;
    const line = src.slice(0, L.start).split("\n").length;
    for (const name of names) out.push({ line, name });
  }
  return out;
}

const config = JSON.parse(readFileSync(join(ROOT, "docs/configuration.json"), "utf8"));
const known = new Set(envNames(scanTree(join(ROOT, "src"), ROOT), config));
ok(known.has("ALCHEMY_API_KEY") && known.has("OPENROUTER_API_KEY") && known.size > 300, `the setting names src/ reads are known (${known.size})`);

// Controls: what the scan finds and what it leaves.
{
  const find = (s) => errorEnvNames(s, new Set(["PLANTED_SETTING"])).map((h) => h.name);
  ok(find('if (!k) throw bad("not configured (PLANTED_API_KEY unset)", 503);').join() === "PLANTED_API_KEY", "control: a thrown helper error naming a key-shaped name is found");
  ok(find('throw Object.assign(\n  new Error(\n    "the PLANTED_SETTING switch is off"),\n  { statusCode: 503 });').join() === "PLANTED_SETTING", "control: an error split over lines naming a read setting is found");
  ok(find('return res.status(503).json({ error: "set PLANTED_TOKEN first" });').join() === "PLANTED_TOKEN", "control: a JSON error body is found");
  ok(find('const e = { hint: `needs ${x} and PLANTED_SECRET` };').join() === "PLANTED_SECRET", "control: a template's text is read");
  ok(find('console.warn(`[x] REFUSING: PLANTED_API_KEY unset`);').length === 0, "control: a log line is not an answer");
  ok(find('throw bad(`limit is ${MAX_ROWS_PER_CALL}`);').length === 0, "control: a constant the text interpolates is not counted");
  ok(find('const ROUTE = "/api/x"; const RE = /PLANTED_API_KEY/; throw bad("upstream is not configured on this server");').length === 0, "control: a name in a regular expression, and neutral words, are not counted");
  ok(find('// throw bad("PLANTED_API_KEY unset")\nconst a = 1;').length === 0, "control: a comment is not counted");
  ok(find('const T = [\n  { env: "PLANTED_SETTING", why: "a budget" },\n  { env: "OTHER_API_KEY", why: "b" },\n];').length === 0, "control: a setting's name as another field's value in a table is not counted");
  ok(find('return { ok: false, why: "the switch is off" , detail: "PLANTED_SETTING is off" };').join() === "PLANTED_SETTING", "control: an error field's value is counted");
}

const hits = [];
for (const file of walk(join(ROOT, "src"))) {
  const rel = relative(ROOT, file);
  for (const h of errorEnvNames(readFileSync(file, "utf8"), known)) hits.push({ file: rel, ...h });
}
const allowedFor = (h) => ALLOWED.find((a) => a.file === h.file && a.names.includes(h.name));
const named = hits.filter((h) => !allowedFor(h));
ok(named.length === 0, `no buyer-facing error in src/ names a setting (${named.length}${named.length ? `: ${named.slice(0, 20).map((h) => `${h.file}:${h.line} ${h.name}`).join("; ")}` : ""})`);
const stale = ALLOWED.flatMap((a) => a.names.filter((n) => !hits.some((h) => h.file === a.file && h.name === n)).map((n) => `${a.file} ${n}`));
ok(stale.length === 0, `every allowed name still occurs where it is allowed (${stale.join("; ") || "all do"})`);
// The list may only shrink: a new place that must name a setting is argued here.
// 25 since src/own-tools.js: its message only stops a boot, as tool-overrides.js's does.
ok(ALLOWED.length <= 25, `the allowed list stays short (${ALLOWED.length})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
