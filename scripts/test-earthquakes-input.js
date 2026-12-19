// earthquakes: the feed bucket a numeric minimum reads, the limit, and the
// total and truncated fields (offline: pure helpers over fixture features).
//
//   node scripts/test-earthquakes-input.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import dnsPromises from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { stubGuardResolver, oneV4 } from "./lib/guard-resolver-stub.js";
import { readEarthquakesInput, pickQuakes, quakeBucketFor, QUAKE_DEFAULT_LIMIT, QUAKE_MAX_LIMIT, QUAKE_FEED_MAX_BYTES, GOV_TOOLS } from "../src/tools/gov-kit.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const status = (fn) => { try { fn(); return 200; } catch (e) { return e.statusCode; } };

{
  const d = readEarthquakesInput({});
  ok(d.mag === "4.5" && d.period === "day" && d.minMagnitude === null && d.limit === QUAKE_DEFAULT_LIMIT && QUAKE_DEFAULT_LIMIT === 20, "no input reads the 4.5 day feed, 20 rows, no extra filter (unchanged default)");
  ok(readEarthquakesInput({ minMag: "significant" }).mag === "significant", "a named bucket still reads");
  const five = readEarthquakesInput({ minMag: "5", period: "week" });
  ok(five.mag === "4.5" && five.minMagnitude === 5, "minMag 5 reads the 4.5 feed and keeps 5 and up");
  const m3 = readEarthquakesInput({ minMagnitude: 3 });
  ok(m3.mag === "2.5" && m3.minMagnitude === 3, "minMagnitude 3 widens the default 4.5 feed to 2.5 so no quake is missed");
  ok(readEarthquakesInput({ minMag: "4.5", minMagnitude: 6 }).mag === "4.5", "minMagnitude above the bucket keeps the bucket");
  ok(quakeBucketFor(0.5) === "all" && quakeBucketFor(1) === "1.0" && quakeBucketFor(2.5) === "2.5" && quakeBucketFor(7) === "4.5", "bucket per minimum");
  ok(readEarthquakesInput({ limit: 500 }).limit === QUAKE_MAX_LIMIT && QUAKE_MAX_LIMIT === 100, "limit is capped at 100");
  ok(status(() => readEarthquakesInput({ minMag: "big" })) === 400, "a word that is no bucket is a 400");
  ok(status(() => readEarthquakesInput({ minMagnitude: "x" })) === 400, "a non-number minMagnitude is a 400");
  ok(status(() => readEarthquakesInput({ limit: 0 })) === 400, "limit 0 is a 400");
}

{
  const feat = (mag, i) => ({ properties: { mag, place: `p${i}`, time: Date.UTC(2026, 11, 18, 0, i), url: `u${i}` }, geometry: { coordinates: [1, 2, 10] } });
  const features = Array.from({ length: 30 }, (_, i) => feat(4.5 + (i % 10) / 10, i));
  const all = pickQuakes(features);
  ok(all.count === 20 && all.total === 30 && all.truncated === true, "the default answer lists 20 and says 30 matched (truncated)");
  const big = pickQuakes(features, { minMagnitude: 5, limit: 100 });
  ok(big.quakes.every((q) => q.mag >= 5) && big.total === 15 && big.truncated === false, "minMagnitude 5 keeps only 5 and up, nothing cut");
  ok(pickQuakes([feat(null, 1)], { minMagnitude: 1 }).total === 0, "a row with no magnitude is not counted as meeting a minimum");
  ok(JSON.stringify(Object.keys(all.quakes[0])) === JSON.stringify(["mag", "place", "time", "depthKm", "lon", "lat", "url"]), "row fields unchanged");
}

{
  const t = GOV_TOOLS.find((x) => x.slug === "earthquakes");
  const props = t.discovery.inputSchema.properties;
  ok(props.minMagnitude?.type === "number" && props.limit?.type === "number", "the schema lists minMagnitude and limit");
  ok("total" in t.discovery.output.example && "truncated" in t.discovery.output.example, "the example shows total and truncated");
}

// A month of small quakes is a feed past getJson's 5 MiB default (6 to 8 MB):
// it is read, not refused, and the shared partial-list fields say what was cut.
{
  dnsPromises.lookup = async () => ({ address: "1.1.1.1", family: 4 });
  stubGuardResolver(oneV4("1.1.1.1"));
  syncBuiltinESMExports();
  const row = (i) => ({ properties: { mag: 2 + (i % 3), place: "x".repeat(700), time: 1_797_000_000_000 + i, url: "https://earthquake.usgs.gov/x" }, geometry: { coordinates: [1, 2, 3] } });
  const body = JSON.stringify({ features: Array.from({ length: 9000 }, (_, i) => row(i)) });
  let asked = "";
  globalThis.fetch = async (u) => { asked = String(u); return new Response(body, { status: 200, headers: { "content-type": "application/json" } }); };
  const t = GOV_TOOLS.find((x) => x.slug === "earthquakes");
  let r = null, err = null;
  try { r = await t.handler({ minMagnitude: 2, period: "month", limit: 5 }); } catch (e) { err = e; }
  ok(body.length > 5 * 1024 * 1024 && body.length < QUAKE_FEED_MAX_BYTES, `setup: the feed is past 5 MiB (${body.length} bytes)`);
  ok(/1\.0_month/.test(asked) && r?.total === 9000 && r.quakes.length === 5, `a month from magnitude 2 reads (${err?.message || "ok"})`);
  ok(r?.returned === 5 && r.matched === 9000 && r.complete === false && r.truncated === true, "the shared partial-list fields ride along");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
