// agent402-mcp refuses a call missing a required field before it pays
// (mcp/required-fields.js). It must never refuse a call this server serves:
// every tool's published example and every corpus case that expects an
// answer (scripts/corpus/*.json, status below 400) is run through the
// package's own check against a FREE_MODE boot's /api/pricing and
// /openapi.json, and none may be refused. Controls: an empty call to a tool
// with a required field is still refused, a required field sent under a name
// the server accepts (x-agent402-input-aliases) is not, and time-convert,
// whose handler reads no value as now, lists no required field.
import "./lib/offline-stores.js";
import { readdirSync, readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";
import { missingRequired, inputAliasesOf, inputSchemaOf } from "../mcp/required-fields.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({ env: { FREE_MODE: "true" }, stores: "mcp-required" });
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const openapi = await (await fetch(`${srv.url}/openapi.json`)).json();
  const tools = new Map();
  for (const e of pricing.endpoints || []) {
    const slug = e.slug ?? e.docs?.split("/tools/").pop();
    if (!slug) continue;
    const op = openapi.paths?.[e.path]?.[String(e.method).toLowerCase()];
    // The package builds its catalog entry from these same three reads (mcp/index.js loadCatalog).
    const tool = { slug, method: e.method, inputSchema: inputSchemaOf(e.method, op), inputAliases: inputAliasesOf(op) };
    let example = null;
    if (e.method === "GET") example = Object.fromEntries((op?.parameters || []).filter((p) => p.in === "query" && p.example !== undefined).map((p) => [p.name, p.example]));
    else example = op?.requestBody?.content?.["application/json"]?.example ?? null;
    tools.set(slug, { tool, example });
  }
  ok(tools.size >= 400, `the catalog read from the boot (${tools.size} tools)`);

  const refused = [];
  let examples = 0, cases = 0;
  for (const [slug, { tool, example }] of tools) {
    if (!example || typeof example !== "object") continue;
    examples++;
    const m = missingRequired(tool, example);
    if (m.length) refused.push(`example ${slug}: ${m.join(",")}`);
  }
  const dir = new URL("./corpus/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    for (const c of JSON.parse(readFileSync(new URL(f, dir), "utf8")).cases || []) {
      if (Number(c.expect?.status || 200) >= 400) continue;
      const t = tools.get(c.slug);
      if (!t) continue;
      cases++;
      const m = missingRequired(t.tool, c.input);
      if (m.length) refused.push(`corpus ${f} ${c.slug} "${c.name || ""}": ${m.join(",")}`);
    }
  }
  ok(examples >= 400 && cases >= 300 && refused.length === 0, `no published example (${examples}) or served corpus case (${cases}) is refused by the package's pre-payment check (${refused.slice(0, 10).join("; ") || "none"})`);

  // Controls.
  const site = tools.get("site-map")?.tool, search = tools.get("search")?.tool, wb = tools.get("wallet-balance")?.tool;
  ok(!!wb && missingRequired(wb, {}).length > 0, `control: an empty call to wallet-balance is still refused (${wb ? missingRequired(wb, {}).join(",") : "no tool"})`);
  ok(!!site && missingRequired(site, {}).includes("url") && missingRequired(site, { urls: ["https://example.com/"] }).length === 0, "site-map: urls stands in for url, and an empty call is still refused");
  ok(!!search && missingRequired(search, { query: "x" }).length === 0 && missingRequired(search, {}).length > 0, "search: query stands in for q, and an empty call is still refused");
  const tc = tools.get("time-convert")?.tool;
  ok(!!tc && !(tc.inputSchema.required || []).includes("value") && missingRequired(tc, {}).length === 0, "time-convert lists no required value (its handler reads none as now)");
  const r = await fetch(`${srv.url}/api/time-convert`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ number: 1781172000 }) });
  const b = await r.json().catch(() => ({}));
  ok(r.status === 200 && b.epochSeconds === 1781172000, `time-convert still fills value from a synonym (${r.status} ${b.epochSeconds})`);
  const now = await fetch(`${srv.url}/api/time-convert`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const nb = await now.json().catch(() => ({}));
  ok(now.status === 200 && Math.abs(nb.epochSeconds - Date.now() / 1000) < 120, `time-convert with no value answers the current time (${now.status})`);
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
