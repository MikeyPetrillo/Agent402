#!/usr/bin/env node
// What the report fact-check flags, before and after its shown-work pass
// (src/report-grounding.js operandDerivations), measured offline with no
// model call and no network.
//
//   node scripts/report-grounding-measure.js [--json] [--samples] [--file answer.json ...]
//
// Three sources, each printed as its own block:
//
//   1. FIXTURES (scripts/fixtures/report-grounding-measure.json): synthetic
//      reports whose every figure is labelled by hand (supported, derivable,
//      derivable_unshown, unsupported). The only block with ground truth: it
//      prints the share of reports flagged and, per label, how many figures
//      each check flags, so a figure cleared that should not be (a labelled
//      unsupported figure the check passes) is counted and named. A case's
//      `rewritten` text stands in for the one automatic rewrite
//      (src/report-rewrite.js): the "after a rewrite" line is what the flag
//      rate would be if the writer followed the note, not a measurement of
//      any model.
//   2. SAMPLES (--samples; assets/samples/*.json, the published sample
//      reports): real model prose, but the fixtures do not keep the material
//      the model was given, so the check reads the report's own data tables
//      in its place. Figures the model took from material outside the tables
//      (a filing excerpt, a web source) are flagged by both checks; the
//      difference between the two columns is what the new pass clears.
//   3. FILES (--file): a stored report answer ({ report, tables }), replayed
//      the same way as a sample.
//
// "before" is the check with `derivations: false` (the check as it was);
// "after" is the check as it runs.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, dirname, basename } from "node:path";
import { checkReportGrounding } from "../src/report-grounding.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURE_PATH = join(ROOT, "scripts", "fixtures", "report-grounding-measure.json");
const LABELS = ["supported", "derivable", "derivable_unshown", "unsupported"];
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

const both = (prose, material) => ({ before: checkReportGrounding(prose, material, { derivations: false }), after: checkReportGrounding(prose, material) });
const flaggedTexts = (g) => new Set((g.unsupported || []).map((u) => u.text));

/** The fixture cases through both checks: per case, per label and in all. */
export function measureFixture(fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"))) {
  const byLabel = Object.fromEntries(LABELS.map((l) => [l, { figures: 0, flaggedBefore: 0, flaggedAfter: 0 }]));
  const cases = [];
  const wrong = [];
  let rewrittenFlagged = 0, rewrites = 0;
  for (const c of fixture.cases) {
    const material = fixture.materials[c.material];
    const { before, after } = both(c.prose, material);
    const fb = flaggedTexts(before), fa = flaggedTexts(after);
    for (const [text, label] of Object.entries(c.figures)) {
      const row = byLabel[label];
      row.figures++;
      if (fb.has(text)) row.flaggedBefore++;
      if (fa.has(text)) row.flaggedAfter++;
      if (label === "unsupported" && !fa.has(text)) wrong.push({ id: c.id, figure: text, kind: fb.has(text) ? "cleared by the new pass" : "passed by both checks" });
      if (label === "supported" && fa.has(text)) wrong.push({ id: c.id, figure: text, kind: "a supported figure flagged" });
    }
    // The one rewrite, simulated: a report the check still flags ships its
    // `rewritten` text when that reads better, as the kits do.
    let final = after;
    if (after.verdict === "unsupported_numbers" && typeof c.rewritten === "string") {
      rewrites++;
      const again = checkReportGrounding(c.rewritten, material);
      if (again.unsupportedCount < after.unsupportedCount) final = again;
    }
    if (final.verdict === "unsupported_numbers") rewrittenFlagged++;
    cases.push({ id: c.id, before: before.verdict, after: after.verdict, afterRewrite: final.verdict, flaggedBefore: before.unsupportedCount, flaggedAfter: after.unsupportedCount, derivedBy: after.derivedBy || {} });
  }
  const n = cases.length;
  const flagged = (k) => cases.filter((c) => c[k] === "unsupported_numbers").length;
  const derivedBy = {};
  for (const c of cases) for (const [k, v] of Object.entries(c.derivedBy)) derivedBy[k] = (derivedBy[k] || 0) + v;
  return {
    reports: n, flaggedBefore: flagged("before"), flaggedAfter: flagged("after"), flaggedAfterRewrite: rewrittenFlagged, rewritesSimulated: rewrites,
    figures: Object.values(byLabel).reduce((a, r) => a + r.figures, 0), byLabel, derivedBy, wrong, cases,
  };
}

/** A stored report's prose and the text of its tables (the stand-in for the
 *  material it was written from). */
export function replayStored(j) {
  const report = String(j?.report || j?.dossier || "");
  // The model's prose: the code-built source list is not checked.
  const prose = report.replace(/\n## Sources\n[\s\S]*$/, "");
  const material = (Array.isArray(j?.tables) ? j.tables : []).map((t) => [`=== ${t?.label || t?.name || "table"} ===`, (t?.columns || []).join(" | "), ...(t?.rows || []).map((r) => (Array.isArray(r) ? r.join(" | ") : String(r)))].join("\n")).join("\n\n");
  const { before, after } = both(prose, material);
  return { tables: Array.isArray(j?.tables) ? j.tables.length : 0, checked: after.checked, flaggedBefore: before.unsupportedCount, flaggedAfter: after.unsupportedCount, verdictBefore: before.verdict, verdictAfter: after.verdict, derivedBy: after.derivedBy || {} };
}

export function measureSamples(dir = join(ROOT, "assets", "samples")) {
  const out = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json") && !x.startsWith("_")).sort()) {
    const r = replayStored(JSON.parse(readFileSync(join(dir, f), "utf8")));
    out.push({ file: f, ...r });
  }
  return out;
}

function printStored(title, rows) {
  console.log(`\n${title}`);
  console.log("  file                      tables  figures  flagged before  flagged after  cleared by");
  for (const r of rows) console.log(`  ${r.file.padEnd(25)} ${String(r.tables).padStart(6)}  ${String(r.checked).padStart(7)}  ${String(r.flaggedBefore).padStart(14)}  ${String(r.flaggedAfter).padStart(13)}  ${Object.entries(r.derivedBy).map(([k, v]) => `${k} ${v}`).join(", ") || "-"}`);
  const withTables = rows.filter((r) => r.tables > 0);
  const sum = (k, list = rows) => list.reduce((a, r) => a + r[k], 0);
  console.log(`  all ${rows.length} reports: ${sum("flaggedBefore")} -> ${sum("flaggedAfter")} figures flagged of ${sum("checked")} checked (${pct(sum("flaggedBefore"), sum("checked"))} -> ${pct(sum("flaggedAfter"), sum("checked"))}); reports flagged ${rows.filter((r) => r.verdictBefore === "unsupported_numbers").length} -> ${rows.filter((r) => r.verdictAfter === "unsupported_numbers").length}`);
  if (withTables.length && withTables.length < rows.length) console.log(`  the ${withTables.length} with data tables: ${sum("flaggedBefore", withTables)} -> ${sum("flaggedAfter", withTables)} figures flagged of ${sum("checked", withTables)} checked (${pct(sum("flaggedBefore", withTables), sum("checked", withTables))} -> ${pct(sum("flaggedAfter", withTables), sum("checked", withTables))})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const args = process.argv.slice(2);
  const files = args.flatMap((a, i) => (a === "--file" && args[i + 1] ? [args[i + 1]] : []));
  const fx = measureFixture();
  const samples = args.includes("--samples") ? measureSamples() : null;
  const stored = files.map((f) => ({ file: basename(f), ...replayStored(JSON.parse(readFileSync(f, "utf8"))) }));
  if (args.includes("--json")) {
    console.log(JSON.stringify({ fixture: fx, ...(samples ? { samples } : {}), ...(stored.length ? { files: stored } : {}) }, null, 2));
  } else {
    console.log(`FIXTURES (${fx.reports} synthetic reports, ${fx.figures} labelled figures)`);
    console.log(`  reports flagged: before ${fx.flaggedBefore}/${fx.reports} (${pct(fx.flaggedBefore, fx.reports)}), after ${fx.flaggedAfter}/${fx.reports} (${pct(fx.flaggedAfter, fx.reports)}), after a rewrite that follows the note ${fx.flaggedAfterRewrite}/${fx.reports} (${pct(fx.flaggedAfterRewrite, fx.reports)}; ${fx.rewritesSimulated} rewrites simulated from the fixture)`);
    console.log("  figures flagged, by what each figure is:");
    for (const l of LABELS) { const r = fx.byLabel[l]; console.log(`    ${l.padEnd(18)} ${String(r.figures).padStart(3)} figures: before ${r.flaggedBefore} (${pct(r.flaggedBefore, r.figures)}), after ${r.flaggedAfter} (${pct(r.flaggedAfter, r.figures)})`); }
    console.log(`  cleared by derivation: ${Object.entries(fx.derivedBy).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
    console.log(`  wrong calls: ${fx.wrong.length ? fx.wrong.map((w) => `${w.id} ${w.figure} (${w.kind})`).join("; ") : "none"}`);
    if (samples) printStored("SAMPLES (assets/samples, each report's prose against its own data tables; see the header)", samples);
    if (stored.length) printStored("FILES (each stored answer's prose against its own data tables)", stored);
  }
}
