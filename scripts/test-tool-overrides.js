// An operator's own prices and off switches (src/tool-overrides.js).
//
// Offline: the settings file is shape-checked, and applied to a catalog with
// every mistake named (an unknown slug, a bad price, a tool priced per
// request, an unknown category). Booted: a paid server with one price set and
// one tool switched off shows the new price on the 402, /api/pricing,
// /llms.txt, /openapi.json, the tool page and the connector, the disabled
// tool answers 404 `tool_disabled` and is in no listing, and a server with a
// bad file exits with the message alone. With neither variable set the
// catalog is untouched (the hosted service: scripts/test-hosted-render-unchanged.js).
import "./lib/offline-stores.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootPaidServer } from "./lib/paid-boot.js";
import { ownStoreEnv } from "./lib/own-stores.js";
import { addOwnTools, loadOwnTools, ownToolProblem } from "../src/own-tools.js";
import { loadToolOverrides, applyToolOverrides, toolOverrideLines, disabledToolAnswer, priceLabel } from "../src/tool-overrides.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const throwsConfig = (fn, re, msg) => {
  let e = null;
  try { fn(); } catch (x) { e = x; }
  ok(e && e.expectedConfig === true && re.test(e.message), `${msg}${e ? "" : " (nothing thrown)"}${e && !re.test(e.message) ? ` (said: ${e.message})` : ""}`);
};
const catalog = () => ({
  "POST /api/hash": { slug: "hash", category: "encoding", price: "$0.001" },
  "GET /api/uuid": { slug: "uuid", category: "encoding", price: "$0.001" },
  "POST /api/extract": { slug: "extract", category: "web", price: "$0.002" },
  "POST /api/chat": { slug: "chat", category: "models", price: "$0.01", quote: () => 1 },
  "POST /api/skills/ids": { slug: "skill-ids", category: "skill", price: "$0.002" },
});
const load = (doc) => loadToolOverrides({ TOOL_OVERRIDES_JSON: typeof doc === "string" ? doc : JSON.stringify(doc) });

// The example the docs print is one a server accepts: its slugs and categories
// are read from the kits, and a boot below loads it as it stands.
const DOC_EXAMPLE = (readFileSync(join(ROOT, "wiki/Self-Hosting.md"), "utf8").match(/TOOL_OVERRIDES_JSON[\s\S]*?```json\n([\s\S]*?)```/) || [])[1] || "";
ok(DOC_EXAMPLE && load(DOC_EXAMPLE).disabledCategories.length > 0, "the self-hosting page's example is a valid settings document");
{
  const comment = readFileSync(join(ROOT, "src/tool-overrides.js"), "utf8").match(/"disabledCategories": (\[.*\])/)?.[1];
  ok(comment === JSON.stringify(JSON.parse(DOC_EXAMPLE).disabledCategories), "the module's own comment shows the same category");
}

// --- Loading -----------------------------------------------------------------
ok(loadToolOverrides({}) === null && loadToolOverrides({ TOOL_OVERRIDES_FILE: " ", TOOL_OVERRIDES_JSON: "" }) === null, "with neither variable set there are no overrides");
{
  const o = load({ prices: { hash: 0.002, extract: "$0.01" }, disabled: ["uuid"], disabledCategories: [] });
  ok(o.prices.get("hash") === 0.002 && o.prices.get("extract") === 0.01 && o.disabled[0] === "uuid", "prices read as dollars, as a number or a string");
  ok(loadToolOverrides({ TOOL_OVERRIDES_FILE: "/x/o.json" }, { readFile: () => '{"disabled":["uuid"]}' }).disabled[0] === "uuid", "the file form reads the same document");
}
throwsConfig(() => loadToolOverrides({ TOOL_OVERRIDES_FILE: "/x", TOOL_OVERRIDES_JSON: "{}" }), /one of them, not both/, "both variables at once are refused");
throwsConfig(() => loadToolOverrides({ TOOL_OVERRIDES_FILE: "/nope/o.json" }), /TOOL_OVERRIDES_FILE \(\/nope\/o\.json\): cannot be read/, "a file that cannot be read is named");
throwsConfig(() => load("{not json"), /not valid JSON/, "text that is not JSON is refused");
throwsConfig(() => load([1]), /must be a JSON object/, "a list is refused");
throwsConfig(() => load({ price: { hash: 1 } }), /unknown key "price"/, "a misspelled key is named");
throwsConfig(() => load({ disabled: "uuid" }), /"disabled" must be a list/, "a name where a list belongs is refused");
for (const [bad, re] of [[0, /between/], [-1, /not a dollar amount/], ["free", /not a dollar amount/], [5000, /between/], [0.0000001, /between|not a dollar amount/], ["0.0000001", /between/], [0.0000015, /finer than one millionth/], [null, /not a dollar amount/], ["1e-3", /not a dollar amount/]]) {
  throwsConfig(() => load({ prices: { hash: bad } }), new RegExp(`"hash".*${re.source}|${re.source}.*"hash"`), `a price of ${JSON.stringify(bad)} is refused with the slug named`);
}
ok(priceLabel(0.002) === "$0.002" && priceLabel(1) === "$1" && priceLabel(0.000001) === "$0.000001" && priceLabel(0.05) === "$0.05", "a price is written as the catalog writes it");

// --- Applying ----------------------------------------------------------------
{
  const c = catalog();
  const r = applyToolOverrides(c, null);
  ok(r.repriced.length === 0 && r.disabled.size === 0 && Object.keys(c).length === 5 && c["POST /api/hash"].price === "$0.001", "no overrides: the catalog is untouched");
}
{
  const c = catalog();
  const o = load({ prices: { hash: 0.007 }, disabled: ["uuid"] });
  const r = applyToolOverrides(c, o, { packTools: new Map([["skill-ids", ["uuid", "hash"]]]) });
  ok(c["POST /api/hash"].price === "$0.007" && r.repriced[0].from === "$0.001" && r.repriced[0].to === "$0.007", "a price is replaced on the definition every surface reads");
  ok(!c["GET /api/uuid"] && r.disabled.get("GET /api/uuid").slug === "uuid", "a disabled tool leaves the catalog");
  ok(!c["POST /api/skills/ids"] && /runs the switched-off tool uuid/.test(r.disabled.get("POST /api/skills/ids").reason), "a skill pack that runs it goes off with it");
  const lines = toolOverrideLines(r, o).join("\n");
  ok(/1 price\(s\) set, 1 tool\(s\) switched off/.test(lines) && /hash: \$0\.001 -> \$0\.007/.test(lines) && /off: uuid/.test(lines) && /skill pack skill-ids/.test(lines), "the boot lines say what changed");
  const a = disabledToolAnswer(r.disabled.get("GET /api/uuid"));
  ok(a.status === 404 && a.body.error === "tool_disabled" && a.body.slug === "uuid" && /switched off on this server by its operator/.test(a.body.message), "a disabled tool's route answers 404 tool_disabled");
}
{
  const c = catalog();
  const r = applyToolOverrides(c, load({ disabledCategories: ["encoding"] }));
  ok(r.disabled.size === 2 && !c["POST /api/hash"] && !c["GET /api/uuid"] && c["POST /api/extract"], "a category switches off every tool in it and no other");
}
throwsConfig(() => applyToolOverrides(catalog(), load({ prices: { hsah: 0.002 } })), /"hsah" in prices is not a tool this server lists/, "an unknown slug in prices stops the boot and is named");
throwsConfig(() => applyToolOverrides(catalog(), load({ prices: { has: 0.002 } })), /Did you mean "hash"\?/, "a near miss is offered the slug it resembles");
throwsConfig(() => applyToolOverrides(catalog(), load({ disabled: ["nope"] })), /"nope" in disabled is not a tool/, "an unknown slug in disabled is named");
throwsConfig(() => applyToolOverrides(catalog(), load({ disabledCategories: ["nope"] })), /"nope" in disabledCategories is not a category.*encoding, models, skill, web/, "an unknown category is named, with the categories listed");
throwsConfig(() => applyToolOverrides(catalog(), load({ prices: { chat: 0.5 } })), /"chat" in prices is priced per request/, "a tool priced per request cannot be repriced");
throwsConfig(() => applyToolOverrides(catalog(), load({ prices: { hash: 0.5 }, disabled: ["hash"] })), /"hash" is both repriced and disabled/, "a tool both repriced and disabled is refused");
throwsConfig(() => applyToolOverrides(catalog(), load({ disabledCategories: ["encoding", "web", "models", "skill"] })), /every tool is disabled/, "disabling everything is refused");

// --- An operator's own tools (src/own-tools.js) --------------------------------
{
  const categories = ["text", "web"];
  const { default: good } = await import("../examples/own-tools/reverse-text.js");
  const wrongs = [
    [{ route: "POST /api/reverse-text" }, /"route" to be "POST \/api\/own\/reverse-text"/], [{ slug: "Reverse Text" }, /"slug"/], [{ name: "" }, /"name"/], [{ category: "nope" }, /one of text, web/],
    [{ price: 0.001 }, /"price"/], [{ price: "$0" }, /"price"/], [{ price: "$5000" }, /"price"/], [{ handler: "x" }, /"handler" to be a function/], [{ priceFor: () => 1 }, /field "priceFor"/], [{ tags: "a" }, /"tags"/],
    [{ discovery: { ...good.discovery, bodyType: undefined } }, /bodyType: "json"/], [{ discovery: { ...good.discovery, input: {} } }, /requires "text"/], [{ discovery: { ...good.discovery, output: {} } }, /output\.example/], [{ discovery: null }, /"discovery"/],
  ];
  ok(ownToolProblem(good, { categories }) === null, "the example tool is a good one");
  for (const [change, re] of wrongs) { const p = ownToolProblem({ ...good, ...change }, { categories }); ok(re.test(p || ""), `a tool with ${Object.keys(change)[0]} ${String(JSON.stringify(Object.values(change)[0])).slice(0, 40)} is refused (${String(p).slice(0, 80)})`); }
  const at = mkdtempSync(join(tmpdir(), "own-tools-"));
  const thrown = async (env) => { try { await loadOwnTools(env, { categories }); return null; } catch (e) { return e.expectedConfig === true ? e.message : `not a config error: ${e.message}`; } };
  try {
    ok((await loadOwnTools({})).length === 0, "unset, nothing is read");
    ok(/not an address/.test(await thrown({ OPERATOR_TOOLS_DIR: "https://example.org/tools" })) && /ENOENT/.test(await thrown({ OPERATOR_TOOLS_DIR: join(at, "none") })) && /no \.js or \.mjs/.test(await thrown({ OPERATOR_TOOLS_DIR: at })), "an address, a missing folder and an empty one are each named");
    writeFileSync(join(at, "a.mjs"), "export default {");
    ok(/a\.mjs does not load/.test(await thrown({ OPERATOR_TOOLS_DIR: at })), "a file that does not load is named");
    writeFileSync(join(at, "b.mjs"), "export const x = 1;");
    rmSync(join(at, "a.mjs"));
    ok(/b\.mjs has no default export/.test(await thrown({ OPERATOR_TOOLS_DIR: at })), "a file with no tool is named");
  } finally { rmSync(at, { recursive: true, force: true }); }
  const loaded = [{ file: "a.js", tool: { ...good } }], c = catalog();
  ok(addOwnTools(c, loaded)[0].slug === "reverse-text" && c[good.route].price === "$0.001", "a good tool joins the catalog");
  throwsConfig(() => addOwnTools(c, loaded), /a\.js, tool "reverse-text" has the slug of another tool/, "a slug already taken stops the boot");
  throwsConfig(() => addOwnTools(catalog(), [{ file: "a.js", tool: { ...good, slug: "hash" } }]), /tool "hash" has the slug/, "a slug of the server's own catalog too");
}

// --- Booted ------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "tool-overrides-"));
try {
  const file = join(dir, "overrides.json");
  writeFileSync(file, JSON.stringify({ prices: { hash: 0.007 }, disabled: ["uuid"] }));
  const srv = await bootPaidServer({ label: "tool-overrides", env: { TOOL_OVERRIDES_FILE: file, TOOL_OVERRIDES_JSON: "" } });
  try {
    ok(/\[overrides\] TOOL_OVERRIDES_FILE .*: 1 price\(s\) set, 1 tool\(s\) switched off/.test(srv.log()) && /\[overrides\] {3}hash: \$0\.001 -> \$0\.007/.test(srv.log()), "the boot log names the file and each change");
    const get = async (p, init) => { const r = await fetch(srv.url + p, init); return { status: r.status, body: await r.text(), headers: r.headers }; };
    const post = (p, body) => get(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const quote = await post("/api/hash", { text: "hello" });
    const accepts = JSON.parse(quote.body).accepts || [];
    ok(quote.status === 402 && accepts.length > 0 && accepts.every((a) => String(a.amount ?? a.maxAmountRequired) === "7000"), `the 402 asks the new price on every accept (${accepts.map((a) => a.amount ?? a.maxAmountRequired).join(",")})`);
    const pricing = JSON.parse((await get("/api/pricing")).body);
    const rows = pricing.tools || pricing.endpoints || [];
    const bySlug = new Map(rows.map((t) => [t.slug, t]));
    ok(bySlug.get("hash")?.price === "$0.007" && !bySlug.has("uuid") && bySlug.has("extract"), "/api/pricing lists the new price and not the disabled tool");
    const llms = (await get("/llms-full.txt")).body;
    ok(/`POST \/api\/hash` \(\$0\.007\)/.test(llms) && !/\/api\/uuid\b(?!-)/.test(llms), "/llms-full.txt carries the new price and not the disabled route");
    const api = JSON.parse((await get("/openapi.json")).body);
    ok(api.paths["/api/hash"]?.post?.["x-payment-info"]?.price?.amount === "0.007" && !api.paths["/api/uuid"], "/openapi.json carries the new price and not the disabled path");
    const page = (await get("/tools/hash")).body;
    ok(page.includes("$0.007") && !page.includes("$0.001/call"), "the tool page shows the new price");
    ok((await get("/tools/uuid")).status === 404, "the disabled tool has no page");
    const off = await get("/api/uuid");
    const offPost = await post("/api/uuid", {});
    ok(off.status === 404 && JSON.parse(off.body).error === "tool_disabled" && offPost.status === 404 && JSON.parse(offPost.body).error === "tool_disabled" && !off.headers.get("payment-required") && !off.headers.get("www-authenticate"), "the disabled tool's route answers 404 tool_disabled on either method, with no price");
    const find = JSON.parse((await get("/api/find?q=uuid")).body);
    ok(!JSON.stringify(find).includes('"slug":"uuid"'), "/api/find does not return the disabled tool, nor a skill pack that runs it");
    ok(/\[overrides\] {3}off with it: skill pack skill-[a-z-]+ \(runs the switched-off tool uuid\)/.test(srv.log()), "the boot log names the skill packs that went off with it");
    ok(!bySlug.has("skill-user-onboarding") && (await get("/skills/user-onboarding")).status !== 200, "a pack that runs the disabled tool is in no listing and has no page");
    const mcp = await get("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_tool", arguments: { query: "sha256 hash of a text" } } }) });
    ok(mcp.status === 200 && /0\.007/.test(mcp.body), "the connector quotes the new price");
    const man = JSON.parse((await get("/.well-known/x402")).body);
    ok(!JSON.stringify(man).includes("/api/uuid\""), "the payment manifest does not list the disabled route");
  } finally { await srv.stop(); }

  // A bad file: the message alone, exit 1, no stack trace.
  writeFileSync(file, JSON.stringify({ prices: { "no-such-tool": 0.01 } }));
  const r = spawnSync(process.execPath, ["src/server.js"], { cwd: ROOT, encoding: "utf8", timeout: 120_000, env: { ...process.env, ...ownStoreEnv("tool-overrides-bad"), PORT: "0", FREE_MODE: "true", TOOL_OVERRIDES_FILE: file, TOOL_OVERRIDES_JSON: "", REDIS_URL: "", STATE_DATABASE_URL: "" } });
  const out = `${r.stdout}\n${r.stderr}`;
  ok(r.status === 1 && /ERROR: TOOL_OVERRIDES_FILE .*"no-such-tool" in prices is not a tool this server lists/.test(out), `a slug the catalog does not have stops the boot with the slug named (exit ${r.status})`);
  ok(!/^\s+at .*\(?file:\/\//m.test(out) && !/Node\.js v\d/.test(out), "and prints no stack trace");

  // The missing facilitator: the same plain message.
  const f = spawnSync(process.execPath, ["src/server.js"], { cwd: ROOT, encoding: "utf8", timeout: 120_000, env: { ...process.env, ...ownStoreEnv("tool-overrides-fac"), PORT: "0", FREE_MODE: "", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", FACILITATOR_URL: "", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", TOOL_OVERRIDES_FILE: "", TOOL_OVERRIDES_JSON: "", REDIS_URL: "", STATE_DATABASE_URL: "", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off" } });
  const fout = `${f.stdout}\n${f.stderr}`;
  ok(f.status === 1 && /ERROR: Network is "base" but no facilitator is configured/.test(fout) && !/^\s+at .*\(?file:\/\//m.test(fout) && !/Node\.js v\d/.test(fout), `a missing facilitator prints its message with no stack trace (exit ${f.status})`);
} finally { rmSync(dir, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
