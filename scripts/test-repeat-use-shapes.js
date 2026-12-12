// scripts/test-repeat-use-shapes.js
// A repeat-use tool (src/repeat-use-tools.js) never changes its answer's shape
// in place: a buyer's software that calls it on a schedule reads fixed field
// names and types. Each one's published example is pinned here, field by
// field (path and type), with its route, in scripts/repeat-use-shapes.json.
//
//   node scripts/test-repeat-use-shapes.js          check (CI)
//   node scripts/test-repeat-use-shapes.js --write  pin a slug newly added to
//                                                   the list; never rewrites a
//                                                   pinned entry
//
// A pinned shape that differs fails. The way to change it is a NEW route
// (for example /api/v2/<slug>) with its own entry, the old route kept as it
// is; a slug leaves the list only by an owner decision, edited in both files.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync } from "node:fs";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";

const FILE = new URL("./repeat-use-shapes.json", import.meta.url);
const WRITE = process.argv.includes("--write");

const kits = await Promise.all([
  import("../src/tools/derivatives-kit.js").then((m) => m.DERIVATIVES_TOOLS),
  import("../src/tools/signal-feed-kit.js").then((m) => m.SIGNAL_FEED_TOOLS),
  import("../src/tools/cdp-kit.js").then((m) => m.CDP_TOOLS),
  import("../src/tools/crypto-kit.js").then((m) => m.CRYPTO_TOOLS),
  import("../src/tools/crypto-markets-kit.js").then((m) => m.CRYPTO_MARKETS_TOOLS),
  import("../src/tools/solana-intel-kit.js").then((m) => m.SOLANA_INTEL_TOOLS),
  import("../src/tools/llm-gateway-kit.js").then((m) => m.LLM_GATEWAY_TOOLS),
]);
const defs = kits.flat().filter((t) => t && typeof t.slug === "string" && typeof t.route === "string");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
/** { path: type } for every field of an example, arrays read by their first item. */
export function shapeOf(v, p = "", out = {}) {
  if (p) out[p] = typeOf(v);
  if (Array.isArray(v)) { if (v.length) shapeOf(v[0], `${p}[]`, out); }
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) shapeOf(x, p ? `${p}.${k}` : k, out);
  return out;
}
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const pinned = JSON.parse(readFileSync(FILE, "utf8"));
const tools = pinned.tools || {};
const current = {};
for (const slug of REPEAT_USE_SLUGS) {
  const matches = defs.filter((t) => t.slug === slug);
  ok(matches.length === 1, `${slug}: one catalog definition (found ${matches.length})`);
  const def = matches[0];
  const ex = def?.discovery?.output?.example;
  ok(ex && typeof ex === "object" && !Array.isArray(ex), `${slug}: a published example to pin`);
  if (def && ex) current[slug] = { route: def.route, fields: sorted(shapeOf(ex)) };
}

let added = 0;
for (const slug of REPEAT_USE_SLUGS) {
  const now = current[slug];
  if (!now) continue;
  const was = tools[slug];
  if (!was) {
    if (WRITE) { tools[slug] = now; added++; console.log(`pinned ${slug}`); continue; }
    ok(false, `${slug}: not pinned yet (run node scripts/test-repeat-use-shapes.js --write)`);
    continue;
  }
  ok(was.route === now.route, `${slug}: route unchanged (${was.route})`);
  const keys = new Set([...Object.keys(was.fields), ...Object.keys(now.fields)]);
  const diff = [...keys].filter((k) => was.fields[k] !== now.fields[k]).map((k) => `${k}: ${was.fields[k] ?? "absent"} -> ${now.fields[k] ?? "absent"}`);
  ok(diff.length === 0, `${slug}: answer shape unchanged${diff.length ? ` (${diff.slice(0, 6).join("; ")}). A repeat-use route's shape changes only through a new versioned route; keep this one as it is` : ""}`);
}
for (const slug of Object.keys(tools)) ok(REPEAT_USE_SLUGS.includes(slug), `${slug}: pinned and still on the repeat-use list (a slug leaves only by an owner decision, edited in both files)`);

// The handlers, not only the examples: the perp tools, perp-signal and the
// two SQL routes run offline on fixture reads, and each answer must carry
// every pinned field with its pinned type (a field pinned null may hold any).
// The other repeat-use routes read keyed sources; the daily paid check reads
// their live answers against the same examples.
{
  const HL_INFO = "https://api.hyperliquid.xyz/info";
  const NOW = Date.now();
  const META = { universe: [{ szDecimals: 5, name: "BTC", maxLeverage: 40 }, { szDecimals: 4, name: "ETH", maxLeverage: 25 }] };
  const CTXS = [
    { funding: "0.0000125", openInterest: "36000", prevDayPx: "76968.0", dayNtlVlm: "4679441788.67", premium: "0.00038842", oraclePx: "77236.0", markPx: "77267.0", midPx: "77266.5", impactPxs: ["77266", "77267"] },
    { funding: "-0.00005", openInterest: "754447", prevDayPx: "2380.3", dayNtlVlm: "3396726206.45", premium: "-0.0002", oraclePx: "2428.77", markPx: "2429.3", midPx: "2429.35", impactPxs: ["2429", "2430"] },
  ];
  const J = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const { generateKeyPairSync } = await import("node:crypto");
  process.env.CDP_API_KEY_ID = "organizations/test/apiKeys/test";
  process.env.CDP_API_KEY_SECRET = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === HL_INFO) {
      const b = JSON.parse(init.body);
      switch (b.type) {
        case "metaAndAssetCtxs": return J(200, [META, CTXS]);
        case "meta": return J(200, META);
        case "fundingHistory": return J(200, Array.from({ length: 30 }, (_, k) => ({ coin: b.coin, fundingRate: "0.0000125", premium: "0.0001", time: NOW - (30 - k) * 3_600_000 })).filter((f) => f.time >= b.startTime));
        case "candleSnapshot": return J(200, Array.from({ length: 24 }, (_, k) => ({ t: NOW - (24 - k) * 3_600_000, o: "77000", c: "77100", h: "77400", l: "76900", v: "10", n: 100 })));
        case "l2Book": return J(200, { coin: b.coin, time: NOW, levels: [[{ px: "77279.0", sz: "3.0", n: 10 }], [{ px: "77280.0", sz: "1.0", n: 4 }]] });
        case "predictedFundings": return J(200, [["BTC", [["HlPerp", { fundingRate: "0.0000125", nextFundingTime: NOW + 600_000, fundingIntervalHours: 1 }]]], ["ETH", [["HlPerp", { fundingRate: "-0.00005", nextFundingTime: NOW + 600_000, fundingIntervalHours: 1 }]]]]);
        default: return J(422, "bad type");
      }
    }
    // The query service's own form: a 64-bit count as JSON text, typed in
    // schema.columns (a number here hid the text form that broke the v1 pins).
    if (u.includes("/platform/v2/data/query/run")) return J(200, { result: [{ txs: "123456" }], schema: { columns: [{ name: "txs", type: "UInt64" }] } });
    throw new Error(`unexpected egress in test: ${u}`);
  };
  const cdp = await import("../src/tools/cdp-kit.js");
  cdp._resetSqlPacerForTest(0);
  const offline = ["perp-markets", "perp-funding", "perp-funding-screener", "perp-open-interest", "perp-klines", "perp-orderbook", "perp-basis", "perp-signal", "onchain-sql", "onchain-sql-lean", "onchain-sql-v2", "onchain-sql-lean-v2"];
  for (const slug of offline) {
    const def = defs.find((t) => t.slug === slug);
    const pin = tools[slug];
    if (!def || !pin) continue;
    let answer = null;
    try { answer = await def.handler(def.discovery.input); } catch (e) { answer = { error: String(e?.message || e) }; }
    const got = shapeOf(answer);
    const off = Object.entries(pin.fields).filter(([k, t]) => t !== "null" && got[k] !== t).map(([k, t]) => `${k}: ${got[k] ?? "absent"} (pinned ${t})`);
    ok(off.length === 0, `${slug}: its handler's answer carries every pinned field and type${off.length ? ` (${off.slice(0, 5).join("; ")})` : ""}`);
  }
  globalThis.fetch = realFetch;
}

if (WRITE && added) {
  writeFileSync(FILE, JSON.stringify({ ...pinned, tools: Object.fromEntries(Object.entries(tools).sort(([a], [b]) => (a < b ? -1 : 1))) }, null, 2) + "\n");
  console.log(`wrote ${added} new pin(s); existing pins are never rewritten`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
