// The seller free preview links on a REAL Postgres (src/seller-free-preview.js
// over the state database's document row): a scheduled re-check never undoes
// the owner's change made from another process. A check result is written,
// and a week-old failing link is deleted, only if the stored row still holds
// the link that was judged (the document's update re-reads the row and writes
// only on the version it read). Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-seller-free-preview-pg" });

const sdb = await import("../src/state-db.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createFreePreviewStore, RECHECK_MIN_GAP_MS, FAILING_KEEP_MS, FREE_PREVIEW_DOC } = await import("../src/seller-free-preview.js");
const { forgetRace, recheckRace } = await import("./lib/free-preview-races.js");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
try {
  await sdb.stateDb();
  ok(sdb.stateDbEnabled() === true, "the document is a row of the state database");
  // Each process holds its own handle on the one row, as two servers do.
  const handle = () => createJsonDocument({ name: FREE_PREVIEW_DOC, log: () => {} });
  const doc = handle();
  const common = { doc, createFreePreviewStore, minGapMs: RECHECK_MIN_GAP_MS };
  let r = await recheckRace({ ...common, change: "remove" });
  ok(r === true, `a link the owner removed during a re-check stays removed (${r})`);
  r = await recheckRace({ ...common, change: "replace" });
  ok(r === true, `a link the owner replaced during a re-check keeps the new address (${r})`);
  r = await forgetRace({ ...common, keepMs: FAILING_KEEP_MS });
  ok(r === true, `a link the owner named in place of a week-old failing one is not deleted by the pass that forgets the old one (${r})`);
  // two processes with their own handles: what one names the other reads, and neither drops the other's seller
  const a = createFreePreviewStore({ doc: handle(), check: async () => ({ ok: true }) }), b = createFreePreviewStore({ doc: handle(), check: async () => ({ ok: true }) });
  await Promise.all([a.set("https://one.example", "https://one.example/sample"), b.set("https://two.example", "https://two.example/sample")]);
  await a.refresh(); await b.refresh();
  ok(a.shownFor("https://two.example")?.url === "https://two.example/sample" && b.shownFor("https://one.example")?.url === "https://one.example/sample", "two servers naming links at once lose neither");
  const row = (await sdb.stateQuery(`SELECT body FROM ${sdb.stateDbSchema()}.documents WHERE name = $1`, [FREE_PREVIEW_DOC]).catch(() => ({ rows: [] }))).rows[0];
  if (row) { const text = JSON.stringify(row.body); ok(Object.values(JSON.parse(text).entries || {}).every((e) => Object.keys(e).every((k) => ["url", "namedAt", "checkedAt", "passing", "listingReadAt", "failingSince", "reason"].includes(k))), "the row holds links and their checks alone"); }
} catch (e) { ok(false, `failed: ${String(e?.stack || e).slice(0, 500)}`); } finally {
  await sdb.__dropStateSchema().catch(() => {}); await sdb.closeStateDb().catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
