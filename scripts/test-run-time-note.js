// Every slow route tells the buyer how long it can take. The sentence comes
// from EVM_RUN_SECONDS (the run budget the payment window is sized to), so a
// new long-running product carries it automatically and the stated time can
// never drift from the window the server enforces. A route that also credits
// a data source keeps the credit last: the note sits before it. Boots a
// FREE_MODE server (RUGCHECK_TOOLS=on, so the one slow route with a source
// credit, the token brief, is listed) and reads /api/pricing, the surface
// agents and the MCP packages read.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { EVM_RUN_SECONDS, runTimeNote } from "../src/evm-validity.js";
import { settleFirstSlugs } from "../src/settle-first-tools.js";
import { SETTLE_FIRST_SENTENCE } from "../src/settle-first-copy.js";
import { ATTRIBUTIONS, attributionTailOf, beforeAttributions } from "../src/data-attribution.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
ok(runTimeNote(180).startsWith("Takes up to 3 minutes") && runTimeNote(75).startsWith("Takes up to 75 seconds") && runTimeNote(240).includes("at least 270 seconds"), "the note states the run budget and a timeout above it");

ok(beforeAttributions("What it does. ", "Takes a while.") === "What it does. Takes a while.", "a note is added at the end of a text with no source credit");
ok(beforeAttributions(`What it does. ${ATTRIBUTIONS.coingecko}`, "Takes a while.") === `What it does. Takes a while. ${ATTRIBUTIONS.coingecko}`, "a note is added before a source credit, which stays last");
ok(beforeAttributions(`What it does. ${ATTRIBUTIONS.nvd} ${ATTRIBUTIONS.coingecko}`, "Takes a while.") === `What it does. Takes a while. ${ATTRIBUTIONS.nvd} ${ATTRIBUTIONS.coingecko}`, "a run of two credits stays whole after the note");

// On port 0, the port read back from the child's own listening line
// (bootServer): a fixed port is answered by whatever else already holds it.
const srv = await bootServer({ stores: false, readyPath: null, env: { FREE_MODE: "true", RUGCHECK_TOOLS: "on", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off" } });
const proc = srv.child;
try {
  const B = srv.url;
  await waitUntil(async () => { try { return (await fetch(`${B}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });
  const j = await (await fetch(`${B}/api/pricing`)).json();
  const eps = j.endpoints || j;
  const bySlug = new Map(eps.map((e) => [e.slug, e]));
  let checked = 0, sfChecked = 0, credited = 0;
  const SETTLE_FIRST = settleFirstSlugs([]);
  for (const [slug, s] of Object.entries(EVM_RUN_SECONDS)) {
    const e = bySlug.get(slug);
    if (!e) continue;
    checked++;
    // A source credit is the last thing in the text; the note ends what is before it.
    const whole = String(e.description || "");
    const credit = attributionTailOf(whole);
    const d = credit ? whole.slice(0, whole.length - credit.length).trimEnd() : whole;
    if (credit) { credited++; ok(whole.endsWith(credit) && !d.includes(credit), `${slug}: its source credit is the last sentence, after the run-time note`); }
    // A route that may be paid before it runs (no /v1 wire is slow here) ends
    // with the settle-first sentence after its job claim.
    const settlesFirst = SETTLE_FIRST.has(slug);
    ok(d.endsWith(runTimeNote(s, { settlesFirst })), `${slug}: description ends with its run-time note (${s} s)`);
    if (settlesFirst) { sfChecked++; ok(d.endsWith(SETTLE_FIRST_SENTENCE), `${slug}: settles first, so its run-time note ends with the settle-first sentence`); }
    ok(d.split("keep the connection open").length === 2, `${slug}: the note appears once`);
  }
  // No slow route credits a source today (the token brief reads the chain since
  // its source changed); each one that does is checked above, and the ordering
  // rule itself is held by the beforeAttributions checks at the top.
  ok(credited === [...bySlug.values()].filter((e) => Object.hasOwn(EVM_RUN_SECONDS, e.slug) && attributionTailOf(String(e.description || ""))).length, `every slow route that credits a source is checked (${credited})`);
  ok(checked >= 15, `the slow routes are in the catalog (${checked} checked)`);
  ok(sfChecked >= 1, `a slow route that settles first is checked (${sfChecked})`);
  const fast = bySlug.get("uuid");
  ok(fast && !/keep the connection open/.test(fast.description || ""), "a fast route carries no run-time note");
} finally {
  proc.kill("SIGKILL");
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
