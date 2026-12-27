#!/usr/bin/env node
// The free tier's limit is stated with its numbers, read from the limiter's
// own constants (src/rate-limit.js): on /faq and /how-to-pay, and in the body
// of the 429 a call past it gets (limit, window, retryAfterSeconds beside the
// Retry-After header). A paid call is not held to it: a run of paid calls
// past the free limit is served, and the pages that say a paid call to an
// HTTP route meets no general request rate limit, with the hosted connector's
// request counts beside it, read the transport's own constants.
//
// Boots THIS tree in paid mode on port 0 with a small limit set through the
// limiter's own variables, so a page that typed the default figures instead
// of reading them fails here.
//   node scripts/test-free-limit-copy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PER_MIN = 3, PER_HOUR = 50;
process.env.AGENT402_MCP_MAX_PER_MIN = String(PER_MIN);
process.env.AGENT402_MCP_MAX_PER_HOUR = String(PER_HOUR);
// The connector's refused-payment count, set to figures no page would type.
const PAID_MCP_MIN = 77, PAID_MCP_HOUR = 1234;
process.env.AGENT402_MCP_PAID_REQ_PER_MIN = String(PAID_MCP_MIN);
process.env.AGENT402_MCP_PAID_REQ_PER_HOUR = String(PAID_MCP_HOUR);
const { FREE_TIER_LIMITS, FREE_TIER_LIMITS_WORDS, rateLimitFields, MAX_CALLS_PER_BURST, MAX_CALLS_PER_WINDOW } = await import("../src/rate-limit.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`NOT OK - ${m}`); } };

ok(FREE_TIER_LIMITS.perMinute === MAX_CALLS_PER_BURST && FREE_TIER_LIMITS.perHour === MAX_CALLS_PER_WINDOW && FREE_TIER_LIMITS.per === "address", "the stated limit is the limiter's own constants");
ok(FREE_TIER_LIMITS_WORDS === `${PER_MIN} calls a minute and ${PER_HOUR} an hour from one address`, `the words follow the constants (${FREE_TIER_LIMITS_WORDS})`);
{
  const f = rateLimitFields({ perMinute: 20, perHour: 120 }, 12.2);
  ok(f.limit.perMinute === 20 && f.limit.perHour === 120 && f.limit.per === "address" && typeof f.window === "string" && f.retryAfterSeconds === 13, "a 429's fields: the limit, its windows and the wait in whole seconds");
  ok(rateLimitFields({ perMinute: 1, perHour: 2 }, undefined).retryAfterSeconds === 60 && rateLimitFields({ perMinute: 1, perHour: 2 }, 0, 30).retryAfterSeconds === 30, "a limiter that names no wait gets the fallback");
}

const QUIET = {
  CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "",
  MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", OPENROUTER_API_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
  REDIS_URL: "", STATE_DATABASE_URL: "", DATABASE_URL: "", ANALYTICS_DATABASE_URL: "", BROWSER_WORKER_URL: "",
  FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off",
  FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true", NODE_ENV: "test", RATE_LIMIT_REPLICAS: "1",
};
const leadingZeroBits = (buf) => { let bits = 0; for (const b of buf) { if (b === 0) { bits += 8; continue; } bits += Math.clz32(b) - 24; break; } return bits; };
const solve = (challenge, difficulty) => { for (let n = 0; n < 5_000_000; n++) if (leadingZeroBits(createHash("sha256").update(`${challenge}:${n}`).digest()) >= difficulty) return n; throw new Error("no nonce"); };
const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
let srv = null, facilitator = null;
try {
  facilitator = createServer((req, res) => {
    let sent = ""; req.on("data", (c) => (sent += c)); req.on("end", () => {
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      // A well-formed payment verifies and settles, so the paid calls below are real paid calls.
      let auth = null; try { auth = JSON.parse(sent)?.paymentPayload?.payload?.authorization || null; } catch { /* not a payment */ }
      if (req.url === "/verify") return reply(200, auth ? { isValid: true, payer: auth.from } : { isValid: false, invalidReason: "malformed authorization" });
      if (req.url === "/settle") return reply(200, auth ? { success: true, transaction: "0x" + createHash("sha256").update(String(auth.nonce)).digest("hex"), network: "eip155:8453", payer: auth.from } : { success: false, errorReason: "malformed authorization", transaction: "", network: "eip155:8453" });
      if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
      if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
      return reply(404, {});
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const STUB = `http://127.0.0.1:${facilitator.address().port}`;
  srv = await bootServer({ stores: "free-limit-copy", args: ["--import", "./scripts/lib/loopback-only-preload.js"], env: { ...QUIET, FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base", FACILITATOR_URL: STUB, AGENT402_BASE_RPC: `${STUB}/rpc`, PAYMENT_SETTLE_FALLBACK: "", POW_SECRET: "test-free-limit-copy", POW_DIFFICULTY: "10", AGENT402_MCP_MAX_PER_MIN: String(PER_MIN), AGENT402_MCP_MAX_PER_HOUR: String(PER_HOUR) } });
  const B = srv.url;

  for (const path of ["/faq", "/how-to-pay"]) {
    const page = text(await (await fetch(`${B}${path}`)).text());
    ok(page.includes(FREE_TIER_LIMITS_WORDS), `${path} states the free limit with its numbers (${FREE_TIER_LIMITS_WORDS})`);
    ok(!/\(rate-limited\)/.test(page), `${path} no longer says "(rate-limited)" with no number`);
  }

  // PER_MIN solved calls are served; the next reads the 429 with the fields.
  const paidCall = async () => {
    const ch = await (await fetch(`${B}/api/pow/challenge?slug=hash`)).json();
    const res = await fetch(`${B}/api/hash`, { method: "POST", headers: { "content-type": "application/json", "x-pow-solution": `${ch.token}:${solve(ch.challenge, ch.difficulty)}` }, body: JSON.stringify({ text: "a" }) });
    return { status: res.status, json: await res.json().catch(() => null), retryAfter: res.headers.get("retry-after"), limits: res.headers.get("x-pow-limits") };
  };
  const served = [];
  for (let i = 0; i < PER_MIN; i++) served.push((await paidCall()).status);
  ok(served.every((s) => s === 200), `the first ${PER_MIN} solved calls in a minute are served (${served.join(", ")})`);
  const over = await paidCall();
  ok(over.status === 429 && Number(over.retryAfter) >= 1, `the next answers 429 with Retry-After (${over.status}, ${over.retryAfter})`);
  ok(over.json?.limit?.perMinute === PER_MIN && over.json.limit.perHour === PER_HOUR && over.json.limit.per === "address" && typeof over.json.window === "string", `its body carries the limit and its windows (${JSON.stringify(over.json?.limit)}, "${over.json?.window}")`);
  ok(over.json?.retryAfterSeconds === Number(over.retryAfter), `retryAfterSeconds is the Retry-After header's number (${over.json?.retryAfterSeconds} / ${over.retryAfter})`);
  ok(typeof over.json?.error === "string" && over.json.limits === `${PER_MIN}/min, ${PER_HOUR}/hour per client` && over.limits === over.json.limits && typeof over.json.docs === "string", "and keeps the fields it carried before (error, limits, docs)");

  // A PAID call to the same route from the same address, right after that
  // 429: it is served, and so is every one of a run several times the free
  // limit. The pages say a paid call to an HTTP route meets no general
  // request rate limit; this is the behavior they describe.
  {
    const first = await fetch(`${B}/api/hash`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "a" }) });
    const offer = JSON.parse(Buffer.from(first.headers.get("payment-required") || "", "base64").toString("utf8") || "{}");
    const accept = (offer.accepts || []).find((a) => a.network === "eip155:8453");
    ok(first.status === 402 && accept, `an unpaid call reads the offer (${first.status})`);
    const RUN = PER_MIN * 4;
    const statuses = [], receipts = [];
    for (let i = 0; i < RUN; i++) {
      const cred = Buffer.from(JSON.stringify({ x402Version: 2, resource: accept.resource, accepted: accept,
        payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x00000000000000000000000000000000000000a1", to: accept.payTo, value: accept.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (i + 1).toString(16).padStart(64, "0") } } })).toString("base64");
      const r = await fetch(`${B}/api/hash`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": cred }, body: JSON.stringify({ text: `a${i}` }) });
      statuses.push(r.status); receipts.push(Boolean(r.headers.get("payment-response"))); await r.arrayBuffer();
    }
    ok(statuses.every((x) => x === 200) && receipts.every(Boolean), `${RUN} paid calls in a row from the address the free tier just refused are each served and settled (${[...new Set(statuses)].join(", ")}; free limit ${PER_MIN} a minute)`);
    const again = await paidCall();
    ok(again.status === 429, `control: the free tier is still at its limit for that address (${again.status})`);
  }

  // The copy that says so, and the connector's figures beside it, read from
  // the constants the transport enforces (src/mcp-request-limits.js).
  {
    const { MCP_REQ_PER_MIN, MCP_REQ_PER_HOUR, MCP_REFUSED_PAY_PER_MIN, MCP_REFUSED_PAY_PER_HOUR, MCP_REQ_WORDS, MCP_REFUSED_PAY_WORDS } = await import("../src/mcp-request-limits.js");
    ok(MCP_REFUSED_PAY_PER_MIN === PAID_MCP_MIN && MCP_REFUSED_PAY_PER_HOUR === PAID_MCP_HOUR && MCP_REQ_PER_MIN === Math.max(60, PER_MIN * 3) && MCP_REQ_PER_HOUR === Math.max(600, PER_HOUR * 3), `the connector's request figures follow their variables (${MCP_REQ_WORDS}; refused payments ${MCP_REFUSED_PAY_WORDS})`);
    ok(MCP_REFUSED_PAY_WORDS === `${PAID_MCP_MIN} a minute and ${PAID_MCP_HOUR.toLocaleString("en-US")} an hour`, "and the words follow the figures");
    const NO_GENERAL = "paid call to an HTTP route meets no general request rate limit";
    const guide = (await (await fetch(`${B}/guides/buying-at-volume.md`)).text()).replace(/\s+/g, " ");
    ok(guide.includes(NO_GENERAL), "the volume guide says a paid call to an HTTP route meets no general request rate limit");
    ok(guide.includes(MCP_REFUSED_PAY_WORDS) && guide.includes(MCP_REQ_WORDS) && /Requests to the hosted connector \(`\/mcp`\)/.test(guide), `and lists the connector's request counts with the served figures (${MCP_REQ_WORDS}; refused payments ${MCP_REFUSED_PAY_WORDS})`);
    const PAID_TOOL_CALL = "nor does a paid tool call on the hosted";
    const connectorRow = guide.split("|").find((c) => c.includes(MCP_REQ_WORDS)) || "";
    ok(guide.includes(PAID_TOOL_CALL) && /A tool call that is paid .* is not counted/.test(connectorRow) && connectorRow.indexOf(MCP_REFUSED_PAY_WORDS) > connectorRow.indexOf("whose payment is refused") && !/counted apart/.test(connectorRow), "and says a paid tool call on the connector is not counted, with the refused-payment figure on refused payments only");
    ok(/A tool can also answer a paid call 429 or 503 on its own account/.test(guide), "and names what else can answer a paid call 429 or 503");
    const spec = await (await fetch(`${B}/openapi.json?tool=hash`)).json();
    const d429 = Object.values(Object.values(spec.paths)[0])[0].responses[429].description;
    const guidance = spec.info?.["x-guidance"] || "";
    ok(guidance.includes(NO_GENERAL) && guidance.includes("/guides/buying-at-volume") && (await fetch(`${B}/guides/buying-at-volume`)).status === 200, "the OpenAPI guidance says the same, once, and names the page that lists each limit, which is served");
    ok(d429.includes("info.x-guidance") && !d429.includes(NO_GENERAL), "each operation's 429 points at that guidance and does not repeat it");
    // The wiki pages type their figures: they are the defaults, read from a
    // process that sets none of the variables.
    const defaults = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", 'import("./src/mcp-request-limits.js").then((m) => console.log(JSON.stringify([m.MCP_REQ_WORDS, m.MCP_REFUSED_PAY_WORDS, m.MCP_REQ_PER_MIN, m.MCP_REQ_PER_HOUR, m.MCP_REFUSED_PAY_PER_MIN, m.MCP_REFUSED_PAY_PER_HOUR])))'],
      { cwd: ROOT, encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^AGENT402_MCP_/.test(k))) }));
    const vol = readFileSync(join(ROOT, "wiki/Buying-at-Volume.md"), "utf8");
    const api = readFileSync(join(ROOT, "wiki/API-Reference.md"), "utf8");
    const row = vol.split("\n").find((l) => l.startsWith("| Requests to the hosted connector")) || "";
    ok(vol.includes(NO_GENERAL) && vol.includes(PAID_TOOL_CALL) && row.includes(defaults[0]) && /A tool call that is paid .* is not counted/.test(row) && row.indexOf(defaults[1]) > row.indexOf("whose payment is refused"), `wiki/Buying-at-Volume.md says the same and types the default figures (${defaults[0]}; refused payments ${defaults[1]})`);
    const n = (v) => v.toLocaleString("en-US");
    const apiRow = api.split("\n").find((l) => l.startsWith("| MCP connector (`/mcp`), requests")) || "";
    ok(api.includes(NO_GENERAL) && api.includes("Paid calls to an HTTP route, and paid tool calls on the MCP connector | No general request rate limit") && apiRow.includes(`${n(defaults[2])}/min, ${n(defaults[3])}/hr`) && /A paid tool call is not counted; one whose payment is refused is counted on its own/.test(apiRow) && apiRow.includes(`${n(defaults[4])}/min, ${n(defaults[5])}/hr`), "wiki/API-Reference.md says the same and types the same defaults");
    ok(guidance.includes("nor does a paid tool call on the hosted MCP connector"), "the OpenAPI guidance says it of the connector too");
  }
} catch (e) {
  failed++; console.error(`NOT OK - the suite threw: ${e?.stack || e}`);
} finally {
  await srv?.stop().catch(() => {});
  facilitator?.close();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
