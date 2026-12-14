// named-entities (src/tools/named-entities-kit.js), offline: the rules that
// type each name, the published example, the type filter, the input checks,
// and a bounded run on long hostile text (it is a proof-of-work tool).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { isDeepStrictEqual } from "node:util";
import { NAMED_ENTITY_TOOLS, extractNamedEntities, TEXT_MAX_CHARS, ENTITY_MAX, SPAN_MAX_TOKENS, CPU_BUDGET_MS } from "../src/tools/named-entities-kit.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };
const tool = NAMED_ENTITY_TOOLS[0];
const typeOf = (r, text) => r.entities.find((e) => e.text === text)?.type ?? null;

ok(tool.slug === "named-entities" && tool.route === "POST /api/named-entities" && !tool.modelBacked, "one POST tool, rule-based, not model-backed");
ok(FREE_TIER_SLUGS.has("named-entities") && !WALLET_ONLY_SLUGS.has("named-entities"), "pure CPU: on the proof-of-work tier");
ok(!tool.upstreamHosts, "declares no upstream host");

// The published example answers exactly what the listing shows.
{
  const r = tool.handler(tool.discovery.input);
  const want = { ...tool.discovery.output.example };
  const got = { ...r };
  delete want.database; delete got.database;
  ok(isDeepStrictEqual(got, want), "the published example's answer is the listed output");
  ok(/countries\.json$/.test(r.database) && /ODbL/.test(r.license), "a place matched to a country carries the world-countries ODbL notice and the database address");
}

const NEWS = "Apple Inc. reported record revenue on Thursday, Tim Cook told analysts. Shares of Nvidia rose 3% in New York. The Federal Reserve held rates steady, Jerome Powell said in Washington. Dr. Jane Smith of Stanford University and Goldman Sachs Group Inc. analysts expect Germany and Japan to follow. Cook added that sales were strong in China. Officials at NATO met in Brussels with the Ministry of Defence. Mayor Eric Adams of New York City welcomed them.";
{
  const r = extractNamedEntities(NEWS);
  const expect = {
    "Apple Inc.": "company", "Tim Cook": "person", "Nvidia": "company", "New York": "place", "Federal Reserve": "organization",
    "Jerome Powell": "person", "Washington": "place", "Jane Smith": "person", "Stanford University": "organization",
    "Goldman Sachs Group Inc.": "company", "Germany": "place", "Japan": "place", "China": "place", "NATO": "organization",
    "Brussels": "place", "Ministry of Defence": "organization", "Eric Adams": "person", "New York City": "place",
  };
  for (const [text, type] of Object.entries(expect)) ok(typeOf(r, text) === type, `${text} -> ${type} (got ${typeOf(r, text)}, rule ${r.entities.find((e) => e.text === text)?.rule})`);
  ok(r.entities.find((e) => e.text === "Tim Cook").count === 2, "a later surname alone counts toward the person");
  ok(!r.entities.some((e) => /^(The|Shares|Officials|Cook)$/.test(e.text) || /\.\s/.test(e.text)), "sentence-initial common words and cross-sentence runs are never names");
  ok(r.entities.find((e) => e.text === "Germany").country === "DE" && r.entities.find((e) => e.text === "Brussels").country === "BE", "places carry the ISO code of the country they match");
  ok(r.entities.find((e) => e.text === "Jane Smith").confidence === "high" && r.entities.find((e) => e.text === "Jerome Powell").confidence === "medium", "a title is high confidence, a given name medium");
  ok(r.counts.person === 4 && r.matched === r.entities.length && r.complete === true, "counts per type and the list fields");
}
{
  const r = extractNamedEntities("The weather was cold. However, nothing happened. Yesterday it rained in Oslo.");
  ok(r.entities.length === 1 && r.entities[0].text === "Oslo" && r.unclassified.length === 0, "a text with no names but one place: only the place");
  const u = extractNamedEntities("We met Zorblax Quintavo at the plaza and Zorblax Quintavo left.");
  ok(u.entities.length === 0 && u.unclassified[0]?.text === "Zorblax Quintavo" && u.unclassified[0].count === 2, "a name no rule types is listed apart as unclassified, never guessed");
}
{
  const r = tool.handler({ text: NEWS, types: ["place"] });
  ok(r.entities.length > 0 && r.entities.every((e) => e.type === "place") && Object.keys(r.counts).join() === "place", "the types filter keeps only the asked types");
}

// Input checks.
for (const [input, why] of [[{}, "missing text"], [{ text: "  " }, "blank text"], [{ text: 5 }, "a number"], [{ text: { toString: 1 } }, "an object"], [{ text: "x".repeat(TEXT_MAX_CHARS + 1) }, "too long"], [{ text: "Paris", types: ["event"] }, "an unknown type"], [{ text: "Paris", types: "person,person,place,company,organization" }, "too many types"]]) {
  let e = null; try { tool.handler(input); } catch (x) { e = x; }
  ok(e && e.statusCode === 400, `400 on ${why} (${e?.message})`);
}

// Bounded on long hostile text: one linear pass.
{
  const shapes = [
    "A".repeat(TEXT_MAX_CHARS),
    "Ab ".repeat(TEXT_MAX_CHARS / 3),
    "Ab of ".repeat(TEXT_MAX_CHARS / 6),
    "A.".repeat(TEXT_MAX_CHARS / 2),
    "Mr ".repeat(TEXT_MAX_CHARS / 3),
    ("Maria Lopez said. " + "Northwind Corp. ").repeat(TEXT_MAX_CHARS / 40),
    "x'".repeat(TEXT_MAX_CHARS / 2),
    // A chain of "<given name> of" ending in an institution word: the person
    // and institution split reads a bounded window, never the whole chain.
    "John of ".repeat(12498) + "University",
    "Jo of ".repeat(16665) + "University",
    "Dr John of ".repeat(9000) + "Acme Inc.",
    // Many distinct typed names, then many single-word mentions: the short-form lookup stays linear.
    Array.from({ length: 4000 }, (_, i) => `Dr Q${i.toString(36)} met Zed${i.toString(36)}.`).join(" "),
  ];
  for (const s of shapes) {
    const t0 = oursMs();
    const r = tool.handler({ text: s.slice(0, TEXT_MAX_CHARS) });
    const ms = oursMs() - t0;
    ok(ms < 250 && r.entities.length <= ENTITY_MAX && r.unclassified.length <= 50 && JSON.stringify(r).length < 200_000, `hostile shape ${JSON.stringify(s.slice(0, 12))}: ${ms.toFixed(0)} ms, bounded answer`);
  }
}

// A candidate span is a bounded window: no entity is longer than SPAN_MAX_TOKENS words.
{
  const r = extractNamedEntities("Ab ".repeat(200) + "said.");
  const longest = maxOf([...r.entities, ...r.unclassified].map((e) => e.text.split(" ").length));
  ok(SPAN_MAX_TOKENS >= 8 && longest <= SPAN_MAX_TOKENS, `a 200-word capitalized run is read in windows of at most ${SPAN_MAX_TOKENS} words (longest ${longest})`);
  // Control: a person with an institution still splits inside one window.
  const s = extractNamedEntities("We met Dr. Jane Smith of Stanford University and John Brown of Acme Inc. today.");
  ok(typeOf(s, "Jane Smith") === "person" && typeOf(s, "Stanford University") === "organization" && typeOf(s, "John Brown") === "person" && typeOf(s, "Acme Inc.") === "company", "control: the person and institution split still types each half");
}
// The CPU budget: past it the call answers 400 and runs nothing more.
{
  let e = null; try { extractNamedEntities("Maria Lopez said. ".repeat(4000), { budgetMs: -1 }); } catch (x) { e = x; }
  ok(e && e.statusCode === 400 && /more work/.test(e.message), `past the CPU budget the call answers 400 (${e?.message})`);
  ok(CPU_BUDGET_MS > 0 && CPU_BUDGET_MS < 250, "the CPU budget sits under the free tier's event-loop bound");
  const r = tool.handler({ text: ("Maria Lopez, chief executive of Northwind Corp., met President Elena Varga in Paris. ").repeat(Math.floor(TEXT_MAX_CHARS / 90)) });
  ok(r.matched > 0, "control: a full-length ordinary text answers inside the budget");
}

console.log(`\n${pass} checks passed`);
process.exit(0);
