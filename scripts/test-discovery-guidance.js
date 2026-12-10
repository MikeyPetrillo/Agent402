// The discovery guidance an agent reads first, and the ownership proofs.
//
//   1. The task table (src/task-table.js): every price is the catalog entry's
//      own (a price changed in the catalog changes the table), a route quoted
//      per request says so, a slug the catalog does not serve is left out,
//      and the free search row comes last.
//   2. /.well-known/x402 carries `description` (the owner's lead, word for
//      word) and `instructions` (how to pay, the table with /api/pricing's
//      prices, the settlement rule with its settle-first sentence).
//   3. /llms.txt and /llms-full.txt carry the table right under the lead.
//   4. The hosted connector's initialize instructions carry it under the lead
//      (flagships by tool name, the rest by catalog.call).
//   5. Ownership proofs (src/ownership-proofs.js): a signature of this
//      server's origin by a receiving address is served on both
//      /.well-known/x402 `ownershipProofs` and /openapi.json
//      `x-discovery.ownershipProofs`; one over another origin, one by another
//      key and a malformed value are not, and unset serves nothing.
//
//   node scripts/test-discovery-guidance.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { privateKeyToAccount } from "viem/accounts";
import { bootServer } from "./lib/boot-server.js";

const { TASK_ROWS, taskTableRows, taskTableMarkdown, taskTableLines, taskPriceText } = await import("../src/task-table.js");
const { parseOwnershipProofs, verifyOwnershipProofs, originOf, initOwnershipProofs, ownershipProofsServed } = await import("../src/ownership-proofs.js");
const { connectorTaskLines } = await import("../src/mcp-flagship.js");
const { frontDoorLead } = await import("../src/front-door-copy.js");
const { SETTLE_FIRST_SENTENCE } = await import("../src/settle-first-copy.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- 1. the table, offline ----
{
  const cat = {
    "POST /v1/metered/chat/completions": { slug: "v1-chat-metered", price: "$0.004", quoteRange: { minUsd: 0.004, maxUsd: 2 } },
    "GET /api/search": { slug: "search", price: "$0.007" },
    "GET /api/weather-current": { slug: "weather-current", price: "$0.002" },
  };
  const rows = taskTableRows(cat);
  ok(rows.map((r) => r.slug).join(",") === "v1-chat-metered,search,weather-current", `only the rows the catalog serves, in table order (${rows.map((r) => r.slug).join(",")})`);
  ok(rows[0].price === "from $0.004, quoted per request" && rows[0].call === "POST /v1/metered/chat/completions", `a route quoted per request says so with its catalog price (${rows[0].price})`);
  ok(rows[1].price === "$0.007", `a fixed price is the catalog's own (${rows[1].price})`);
  cat["GET /api/search"].price = "$0.011";
  ok(taskTableRows(cat)[1].price === "$0.011", "a price changed in the catalog changes the table");
  const md = taskTableMarkdown(cat).split("\n");
  ok(md[0] === "| I need to | Call | Price |" && md.at(-1) === "| find any other tool | `GET /api/find?q=<task>` | free |", "markdown: header first, the free search row last");
  ok(taskTableMarkdown({}) === "" && taskTableLines({}).length === 0, "a catalog serving none of the rows prints no table");
  ok(taskPriceText({ price: "$0.003", quote: () => 0.003 }) === "from $0.003, quoted per request" && taskPriceText({}) === "see /api/pricing", "price words: a quote function is per request; no price points at /api/pricing");
  ok(TASK_ROWS.find((r) => r.slug === "v1-chat-metered").task.includes("model-backed"), "the model row says model-backed");
  const lines = connectorTaskLines(taskTableRows({ ...cat, "GET /api/weather-current": { slug: "weather-current", price: "$0.002" } }));
  ok(lines.includes("- get the current weather: weather.current ($0.002)") && lines.some((l) => l.startsWith("- search the web: catalog.call search (")) && lines.at(-1) === "- find any other tool: catalog.find (free)", `connector lines: a flagship by its tool name, the rest by catalog.call (${lines.join(" | ")})`);
}

// ---- 5a. ownership proofs, offline ----
const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const other = privateKeyToAccount(`0x${"22".repeat(32)}`);
const ORIGIN = "https://agent402.example";
const good = await account.signMessage({ message: ORIGIN });
const otherOrigin = await account.signMessage({ message: "https://elsewhere.example" });
const otherKey = await other.signMessage({ message: ORIGIN });
{
  const p = parseOwnershipProofs(`${good}, ${good.toUpperCase().replace("0X", "0x")} nonsense,0x1234`);
  ok(p.proofs.length === 1 && p.malformed === 2, `parse: one well-formed proof kept once, two malformed counted (${p.proofs.length}/${p.malformed})`);
  ok(originOf("https://agent402.example/") === ORIGIN && originOf("not a url") === "", "the origin is scheme and host, no trailing slash");
  const v = await verifyOwnershipProofs({ proofs: [good, otherOrigin, otherKey], origin: ORIGIN, payTos: [account.address] });
  ok(v.verified.length === 1 && v.verified[0] === good && v.unmatched === 2, `verify keeps only the receiving address's signature over this origin (${v.verified.length} kept, ${v.unmatched} not)`);
  const none = await verifyOwnershipProofs({ proofs: [good], origin: ORIGIN, payTos: [] });
  ok(none.verified.length === 0, "with no EVM receiving address nothing verifies");
  const logs = [];
  await initOwnershipProofs({ baseUrl: ORIGIN, payTos: [account.address], env: {}, log: { warn: (m) => logs.push(m) } });
  ok(ownershipProofsServed().length === 0 && logs.length === 0, "unset serves nothing and logs nothing");
  await initOwnershipProofs({ baseUrl: ORIGIN, payTos: [account.address], env: { X402_OWNERSHIP_PROOFS: `${otherKey},zz` }, log: { warn: (m) => logs.push(m) } });
  ok(ownershipProofsServed().length === 0 && logs.length === 1 && !logs[0].includes(otherKey.slice(2, 20)), `no matching proof serves nothing; the log names counts, never the value (${logs[0]})`);
}

// ---- 2-5. one boot ----
const srv = await bootServer({
  env: {
    FREE_MODE: "true", BASE_URL: ORIGIN, WALLET_ADDRESS: account.address,
    X402_OWNERSHIP_PROOFS: `${good},${otherOrigin},${otherKey},malformed`,
    AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
  },
  stores: "discovery-guidance",
});
try {
  const B = srv.url;
  const pricing = await (await fetch(`${B}/api/pricing`)).json();
  const priceOf = new Map(pricing.endpoints.map((e) => [e.slug, e.price]));
  const manifest = await (await fetch(`${B}/.well-known/x402`)).json();
  ok(manifest.description === frontDoorLead({ mpp: Boolean(manifest.mpp?.enabled) }), "manifest description is the owner's lead, word for word");
  const ins = String(manifest.instructions || "");
  for (const row of TASK_ROWS) {
    if (!priceOf.has(row.slug)) continue;
    ok(ins.includes(`I need to ${row.task}: `) && ins.includes(priceOf.get(row.slug)), `instructions: "${row.task}" at its /api/pricing price ${priceOf.get(row.slug)}`);
  }
  ok(ins.includes("On x402 a payment settles only on a response under 400 (exceptions in /terms).") && (!SETTLE_FIRST_SENTENCE || ins.includes(SETTLE_FIRST_SENTENCE)), "instructions: the settlement rule with its settle-first sentence");
  ok(Array.isArray(manifest.ownershipProofs) && manifest.ownershipProofs.length === 1 && manifest.ownershipProofs[0] === good.toLowerCase(), `manifest ownershipProofs: the one valid proof only (${JSON.stringify(manifest.ownershipProofs)?.slice(0, 40)})`);
  ok(manifest.version === 1 && Array.isArray(manifest.resources) && manifest.resources.length > 400, "the fan-out fields the discovery readers need are unchanged (version 1, resources)");
  const spec = await (await fetch(`${B}/openapi.json`)).json();
  ok(JSON.stringify(spec["x-discovery"]) === JSON.stringify({ ownershipProofs: [good.toLowerCase()] }), "openapi x-discovery.ownershipProofs: the same one proof");
  const llms = await (await fetch(`${B}/llms.txt`)).text();
  const lines = llms.split("\n");
  const lead = lines.findIndex((l) => l.startsWith("> "));
  ok(lead > 0 && lines[lead + 1] === "" && lines[lead + 2] === "| I need to | Call | Price |", "llms.txt: the table sits right under the lead");
  for (const row of taskTableRows(Object.fromEntries(pricing.endpoints.map((e) => [`${e.method} ${e.path}`, { slug: e.slug, price: e.price }])))) {
    ok(llms.includes(`| ${row.task} | \`${row.call}\` |`), `llms.txt row: ${row.task}`);
  }
  const full = await (await fetch(`${B}/llms-full.txt`)).text();
  const fl = full.split("\n");
  const flead = fl.findIndex((l) => l.startsWith("> "));
  ok(fl[flead + 2] === "| I need to | Call | Price |", "llms-full.txt: the table sits right under the lead");
  const init = await fetch(`${B}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "guidance-test", version: "0" } } }) });
  const text = await init.text();
  const json = JSON.parse(text.includes("data:") ? text.split("\n").find((l) => l.startsWith("data:")).slice(5) : text);
  const mi = String(json.result?.instructions || "").split("\n");
  const at = mi.indexOf("I need to:");
  ok(at === 1, `connector instructions: "I need to:" follows the lead line (line ${at})`);
  ok(priceOf.has("weather-current") && mi.includes(`- get the current weather: weather.current (${priceOf.get("weather-current")})`), "connector: weather by its flagship name at the catalog price");
  ok(mi.some((l) => l.startsWith("- search the web: catalog.call search (")), "connector: a non-flagship row by catalog.call");
} finally {
  await srv.stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
