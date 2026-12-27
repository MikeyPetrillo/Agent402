// Sibling tools take each other's name for the same kind of content.
//
// csv-to-json and csv-aggregate read `csv` and csv-lint reads `text`; the JSON
// tools read `json` and json-validate reads `data`; dns reads `name` and
// dns-lookup reads `host`. A caller that has used one tool of a family sends
// its field name to the next and met a 400 on the name alone. The sibling
// names (SIBLING_ALIASES, src/input-aliases.js) are accepted under the alias
// layer's three rules, and after its general table, so no call that was
// served before is read differently.
//
// For every row: the tool is in its kit, the published schema still names the
// primary field and does not declare the sibling name, the sibling name is
// published as accepted (x-agent402-input-aliases reads the same function),
// and the handler is called both ways through the real input path
// (handlerInputOf) with equal answers. Both names sent: the primary wins.
// Neither sent, or a sibling name of the wrong type: the tool's own 400,
// never another error. A tool that reads the network is not called here: its
// handler is shown to be handed the same input either way.
//
//   node scripts/test-input-field-aliases.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { isDeepStrictEqual } from "node:util";
import { applyInputAliases, requiredFieldAliasesOf, SIBLING_ALIASES, PARAM_ALIASES } from "../src/input-aliases.js";
import { handlerInputOf } from "../src/handler-input.js";
import { KIT } from "../src/tools/kit.js";
import { KIT2 } from "../src/tools/kit2.js";
import { VALIDATION_TOOLS } from "../src/tools/validation-kit.js";
import { PARSE_TOOLS } from "../src/tools/parse-kit.js";
import { AGENT_TOOLS } from "../src/tools/agent-kit.js";
import { DATE_TIME_TOOLS } from "../src/tools/date-time-kit.js";
import { NETWORK_TOOLS } from "../src/tools/network-kit.js";
import { CRYPTO_TOOLS } from "../src/tools/crypto-kit.js";
import { CRYPTO_MARKETS_TOOLS } from "../src/tools/crypto-markets-kit.js";
import { CRYPTO_SIGNALS_TOOLS } from "../src/tools/crypto-signals-kit.js";
import { GOV_TOOLS } from "../src/tools/gov-kit.js";
import { OFFICE_TOOLS } from "../src/tools/office-kit.js";
import { VALIDATE_MORE_TOOLS } from "../src/tools/validate-more-kit.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const bySlug = new Map();
for (const kit of [KIT, KIT2, VALIDATION_TOOLS, PARSE_TOOLS, AGENT_TOOLS, DATE_TIME_TOOLS, NETWORK_TOOLS, CRYPTO_TOOLS, CRYPTO_MARKETS_TOOLS, CRYPTO_SIGNALS_TOOLS, GOV_TOOLS, OFFICE_TOOLS, VALIDATE_MORE_TOOLS]) {
  for (const t of kit) if (t?.slug && !bySlug.has(t.slug)) bySlug.set(t.slug, t);
}

// The rest of a call for the tools that need more than the one field, and the
// value the field itself takes. Every other tool is called with its own
// documented example.
const CSV = "name,age\nAda,36\nLin,41\n";
const SAMPLE = {
  "csv-lint": { text: CSV },
  "csv-to-json": { csv: CSV },
  "csv-aggregate": { csv: CSV },
  "csv-to-md": { csv: CSV },
  "json-validate": { data: { a: 1 }, schema: { type: "object", required: ["a"] } },
  "time-convert": { value: "2026-01-02T03:04:05Z" },
  "date-format": { datetime: "2026-01-02T03:04:05Z" },
  "timezone-convert": { datetime: "2026-01-02T03:04:05Z", from: "UTC", to: "Asia/Tokyo" },
  "relative-time": { time: "2026-01-02T03:04:05Z", from: "2026-01-03T03:04:05Z" },
};
// Handlers that read the network or return a file built with the clock: the
// input they are handed is compared, not their answer.
const NOT_CALLED = new Set(["dns", "dns-lookup", "dns-propagation", "crypto-price", "crypto-history", "crypto-indicators", "coin-history", "coin-ohlc", "coin-profile", "coin-market-chart-range", "drug-adverse-events", "docx-create"]);

const reqOf = (def, input) => (String(def.route || "").startsWith("GET ") ? { query: { ...input }, body: undefined } : { query: {}, body: { ...input } });
const call = async (def, input) => {
  try { return { answer: await def.handler(handlerInputOf(reqOf(def, input), def)) }; }
  catch (e) { return { error: e?.statusCode ?? e?.status ?? "thrown", message: String(e?.message || e) }; }
};
// An answer as a caller reads it, with what differs from call to call left out.
const shown = (r) => JSON.parse(JSON.stringify(r, (k, v) => (Buffer.isBuffer(v) ? `bytes:${v.length}` : v)));

let rows = 0, called = 0;
for (const entry of SIBLING_ALIASES) {
  for (const slug of entry.slugs) {
    const def = bySlug.get(slug);
    ok(!!def && typeof def.handler === "function", `${slug} is a tool with a handler`);
    if (!def) continue;
    const schema = def.discovery?.inputSchema || {};
    const declared = Object.keys(schema.properties || {});
    const targets = [...(schema.required || []), ...(def.discovery?.aliasOptional || [])];
    for (const [name, alts] of Object.entries(entry.fill)) {
      ok(declared.includes(name) && targets.includes(name), `${slug}: the schema still names "${name}" (required, or read as a default when absent)`);
      const base = SAMPLE[slug] || def.discovery?.input || def.discovery?.example || {};
      ok(base[name] !== undefined && base[name] !== "", `${slug}: the sample call carries "${name}"`);
      for (const alt of alts) {
        rows++;
        ok(!declared.includes(alt), `${slug}: "${alt}" is not a field of its own on this tool`);
        ok(!(PARAM_ALIASES[name] || []).includes(alt), `${slug}: "${alt}" for "${name}" is a sibling name, not already a general one`);
        if ((schema.required || []).includes(name)) ok((requiredFieldAliasesOf(def)[name] || []).includes(alt), `${slug}: "${alt}" is published as an accepted name for "${name}"`);
        const { [name]: value, ...rest } = base;
        const viaAlias = { ...rest, [alt]: value };
        // What the handler is handed.
        const a = handlerInputOf(reqOf(def, base), def), b = handlerInputOf(reqOf(def, viaAlias), def);
        ok(isDeepStrictEqual(a[name], b[name]), `${slug}: "${alt}" fills "${name}" with the value sent`);
        // Both names: the primary is read, whatever the sibling name carries.
        const both = handlerInputOf(reqOf(def, { ...base, [alt]: "decoy-value" }), def);
        ok(isDeepStrictEqual(both[name], a[name]), `${slug}: with both names sent, "${name}" is the one read`);
        // The general table still comes first: a name it accepts is used, the sibling one is not.
        const general = (PARAM_ALIASES[name] || []).find((g) => !declared.includes(g) && g !== alt);
        if (general) {
          const mixed = handlerInputOf(reqOf(def, { ...rest, [general]: value, [alt]: "decoy-value" }), def);
          ok(isDeepStrictEqual(mixed[name], value), `${slug}: "${general}" is still read before "${alt}"`);
        }
        if (NOT_CALLED.has(slug)) continue;
        called++;
        const r1 = await call(def, base), r2 = await call(def, viaAlias), r3 = await call(def, { ...base, [alt]: "decoy-value" });
        ok(r1.answer !== undefined, `${slug}: the sample call is answered (${r1.message || "ok"})`);
        ok(isDeepStrictEqual(shown(r1), shown(r2)), `${slug}: the answer is the same by "${name}" and by "${alt}"`);
        ok(isDeepStrictEqual(shown(r1), shown(r3)), `${slug}: the answer is unchanged when "${alt}" is sent beside "${name}"`);
        // Neither name, and the sibling name carrying a value of another type: the tool's 400.
        const none = await call(def, rest);
        if ((schema.required || []).includes(name)) ok(none.error === 400, `${slug}: a call with neither name is a 400 (${none.error ?? "answered"})`);
        for (const wrong of [12345, { a: 1 }, ["x"], true]) {
          const w = await call(def, { ...rest, [alt]: wrong });
          ok(w.answer !== undefined || (Number.isInteger(w.error) && w.error >= 400 && w.error < 500), `${slug}: "${alt}" sent as ${JSON.stringify(wrong)} is answered or refused as a 4xx (${w.error ?? "answered"}${w.message ? `: ${w.message.slice(0, 60)}` : ""})`);
        }
      }
    }
  }
}
ok(rows >= 30 && called >= 20, `${rows} sibling names read, ${called} of them through a handler called both ways`);

// The two names of the report: csv-lint by `csv`, the other CSV tools by `text`.
{
  const lint = bySlug.get("csv-lint"), toJson = bySlug.get("csv-to-json"), agg = bySlug.get("csv-aggregate");
  const a = await call(lint, { csv: CSV }), b = await call(toJson, { text: CSV }), c = await call(agg, { text: CSV });
  ok(a.answer?.valid === true && a.answer?.rows >= 2, "csv-lint reads `csv`");
  ok(b.answer?.count === 2, "csv-to-json reads `text`");
  ok(c.answer !== undefined, "csv-aggregate reads `text`");
}
// Scoped: a sibling name is read only on the tools that list it.
{
  const stats = bySlug.get("text-stats");
  const i = { csv: "a,b" };
  applyInputAliases(i, stats);
  ok(i.text === undefined, "`csv` is not read as `text` on a tool outside the CSV family");
  const plain = { discovery: { inputSchema: { required: ["name"], properties: { name: { type: "string" } } } }, slug: "college-lookup" };
  const j = { domain: "example.com" };
  applyInputAliases(j, plain);
  ok(j.name === undefined, "`domain` is not read as `name` on a tool that is not the DNS one");
}
// Two sibling names at once is ambiguity: nothing is filled, the 400 names the field.
{
  const dns = bySlug.get("dns");
  const i = { domain: "a.example", host: "b.example" };
  applyInputAliases(i, dns);
  ok(i.name === undefined, "two sibling names sent together fill nothing");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
