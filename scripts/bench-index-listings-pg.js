// The database-backed tool directory at its real size, timed by hand (never in
// CI: it takes minutes and a few hundred MB). About 13,000 sellers and 280,000
// rows go through the store a server runs (src/x402-index.js), then:
//   fill      write origins --from..--to (run it in slices)
//   restart   every origin marked as after a restart, --changed of them changed;
//             --reorder 1 hands every tool back with its keys in the order a
//             JSONB column returns them (shorter first, then by bytes), as the
//             index is loaded after a restart
//   gap       a new seller where its two neighbors leave no room
//   spread    every seller placed anew, the widest move there is
//   status    what the tables hold
// Usage: STATE_DATABASE_URL=... STATE_DB_SCHEMA=bench node scripts/bench-index-listings-pg.js <phase> [--from 0] [--to 13000] [--changed 0] [--reorder 0] [--rtt 0]
// --rtt adds that many ms to every statement, for a database that is not on
// this machine. The schema is the caller's to drop.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const phase = process.argv[2] || "status", SELLERS = 13_000, from = arg("from", 0), to = Math.min(SELLERS, arg("to", SELLERS)), changed = arg("changed", 0), rtt = arg("rtt", 0), reorder = arg("reorder", 0) === 1;
if (!process.env.STATE_DATABASE_URL || !process.env.STATE_DB_SCHEMA) { console.error("set STATE_DATABASE_URL and STATE_DB_SCHEMA"); process.exit(1); }
const DIR = mkdtempSync(join(tmpdir(), "listings-bench-"));
Object.assign(process.env, { X402_INDEX_CRAWL: "off", INDEX_CACHE_FILE: join(DIR, "c.json"), INDEX_CACHE_NDJSON_FILE: join(DIR, "c.ndjson"), REMOVED_ORIGINS_FILE: join(DIR, "r.json"), STATS_FILE: join(DIR, "s.json"), INDEX_LISTINGS_STORE: "pg" });
const sdb = await import("../src/state-db.js");
const x = await import("../src/x402-index.js");
const cache = x._cacheForTests(), S = sdb.stateDbSchema();
// Most sellers are small and a few are very large: 280,000 rows in all.
const rowsOf = (i) => (i % 1000 === 500 ? 5000 : i % 40 === 0 ? 150 : 5 + (i % 17));
const words = ["weather", "stock", "news", "price", "image", "search", "token", "translate", "ocr", "hash"];
const nameOf = (i) => `${words[(i * 7) % 10]} seller ${String((i * 7919) % SELLERS).padStart(5, "0")}`;
const stored = (t) => Object.fromEntries(Object.entries(t).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)));
const entry = (i, extra = "") => { const e = entryOf(i, extra); return reorder && phase === "restart" ? { ...e, tools: e.tools.map(stored) } : e; };
const entryOf = (i, extra = "") => ({
  manifest: { name: nameOf(i), slimmed: true }, fetchedAt: 1_700_000_000_000, error: null, history: [1, 1, 1],
  tools: Array.from({ length: rowsOf(i) }, (_, j) => ({ route: `/api/${words[j % 10]}/${j}`, method: j % 7 === 3 ? "GET" : "POST", name: `${words[j % 10]} ${words[(i + j) % 10]} ${j}`,
    description: `${words[(i + j) % 10]} ${words[(j * 3) % 10]} for ${words[i % 10]} lookups by agents${extra}`, category: "data", tags: [words[j % 10]], price: 0.001 * (1 + (j % 3)), networks: ["eip155:8453"] })),
});
let statements = 0, longest = { ms: 0, sql: "" }, transactions = 0;
{
  // Every statement counted and timed, inside a transaction or not.
  const { default: pg } = await import("pg");
  const own = pg.Client.prototype.query;
  pg.Client.prototype.query = function counted(...a) {
    const sql = String(a[0]?.text || a[0] || ""), t0 = performance.now();
    statements++; if (/^BEGIN/i.test(sql)) transactions++;
    const r = own.apply(this, a);
    if (!r?.then) return r;
    return r.then(async (v) => { const ms = performance.now() - t0; if (ms > longest.ms) longest = { ms, sql: sql.replace(/\s+/g, " ").slice(0, 70) }; if (rtt) await new Promise((k) => setTimeout(k, rtt)); return v; });
  };
}
const say = (what, t0, more = "") => console.log(`${what}: ${((performance.now() - t0) / 1000).toFixed(1)} s, ${statements} statements, ${transactions} transactions, longest ${Math.round(longest.ms)} ms (${longest.sql})${more}`);
const reset = () => { statements = 0; transactions = 0; longest = { ms: 0, sql: "" }; };
const count = async (sql) => Number((await sdb.stateQuery(sql)).rows[0].n);
try {
  x.configureListingsStore({ excludeOrigin: "https://self.example", warmLoad: false });
  const store = x._listingsStoreForTest();
  await store.ensure();
  if (phase === "fill" || phase === "restart") {
    for (let i = from; i < to; i++) cache.set(`https://s${i}.example`, entry(i, phase === "restart" && i < from + changed ? " now" : ""));
    for (let i = from; i < to; i++) store.markDirty(`https://s${i}.example`, { backfill: true });
    reset();
    const t0 = performance.now();
    let worst = 0, last = performance.now();
    const beat = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; }, 1);
    const r = await store.flush();
    clearInterval(beat);
    say(`${phase} ${from}..${to}`, t0, `, longest loop hold ${Math.round(worst)} ms, ${JSON.stringify({ ...r, ...(({ writes, skipped, renumbers }) => ({ writes, skipped, renumbers }))(store.status()) })}`);
  } else if (phase === "gap" || phase === "spread") {
    const two = (await sdb.stateQuery(`SELECT seller_key, ord FROM ${S}.index_listing_sellers ORDER BY ord OFFSET 6000 LIMIT 2`)).rows;
    // `spread`: the whole order squeezed together too, so no window has room.
    if (phase === "spread") await sdb.stateQuery(`UPDATE ${S}.index_listing_sellers k SET ord = r.n FROM (SELECT seller_key, row_number() OVER (ORDER BY ord) AS n FROM ${S}.index_listing_sellers) r WHERE r.seller_key = k.seller_key`);
    await sdb.stateQuery(`UPDATE ${S}.index_listing_sellers SET ord = (SELECT ord FROM ${S}.index_listing_sellers WHERE seller_key = $1) WHERE seller_key = $2`, [two[0].seller_key, two[1].seller_key]);
    const before = new Map((await sdb.stateQuery(`SELECT seller_key, ord FROM ${S}.index_listing_sellers`)).rows.map((k) => [k.seller_key, k.ord]));
    const added = two[0].seller_key.replace(".example", "a.example"), origin = `https://${added}`;
    cache.set(origin, entry(1));
    store.markDirty(origin);
    reset();
    const t0 = performance.now();
    let r; try { r = await store.flush(); } catch (e) { r = { error: String(e.message || e) }; }
    say(phase, t0, `, ${JSON.stringify(r)}`);
    const after = (await sdb.stateQuery(`SELECT seller_key, ord FROM ${S}.index_listing_sellers`)).rows;
    console.log(`placed: ${after.some((k) => k.seller_key === added)}, sellers moved: ${after.filter((k) => before.has(k.seller_key) && before.get(k.seller_key) !== k.ord).length}`);
    cache.delete(origin); store.markDirty(origin); await store.flush().catch(() => {});
  }
  console.log(`tables: ${await count(`SELECT count(*) AS n FROM ${S}.index_listing_origins`)} origins, ${await count(`SELECT count(*) AS n FROM ${S}.index_listing_sellers`)} sellers, ${await count(`SELECT count(*) AS n FROM ${S}.index_listings`)} rows, ${await count(`SELECT count(*) AS n FROM ${S}.index_listings l LEFT JOIN ${S}.index_listing_sellers k USING (seller_key) WHERE k.ord IS DISTINCT FROM l.seller_ord`)} rows off their seller's place`);
} finally { await sdb.closeStateDb?.(); rmSync(DIR, { recursive: true, force: true }); }
process.exit(0);
