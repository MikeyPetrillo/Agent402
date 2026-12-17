// Regression lock for the tool correctness fixes found in the 2026-07 review.
// The "answers its own example" gate (test-all.js) only checks each tool's ONE
// example input; these bugs were wrong on OTHER inputs, so they need their own
// assertions or a future edit could silently revert them. Boots a free-mode
// server under TZ=UTC (the date tools assume a UTC host, as prod is).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

// On port 0, the port read back from the child's own listening line
// (bootServer): a fixed port is answered by whatever else already holds it.
const srv = await bootServer({ stores: false, readyPath: null, env: { FREE_MODE: "true", TZ: "UTC" } });
const proc = srv.child;
const B = srv.url;
let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const post = async (p, b) => (await fetch(`${B}/api/${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })).json();
const postRaw = (p, b) => fetch(`${B}/api/${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
const get = async (p, q) => (await fetch(`${B}/api/${p}?${new URLSearchParams(q)}`)).json();

try {
  await waitUntil(async () => { try { return (await fetch(`${B}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  ok((await post("duration", { value: "500ms" })).seconds === 0.5, "duration: 500ms -> 0.5s (ms no longer dead regex branch)");
  ok((await get("timezone-convert", { datetime: "2026-01-15T09:00:00", from: "Europe/London", to: "America/New_York" })).utc === "2026-01-15T09:00:00.000Z", "timezone-convert: naive datetime read in the from-zone");
  const fh = await post("forecast-holt", { values: [10, 13, 12, 17, 19, 18, 24, 23, 29, 31], horizon: 3, alpha: 0.5, beta: 0.3 });
  const hw = fh.forecast[0].point - fh.forecast[0].lower95;
  ok(Math.abs(hw - 4.8) < 0.1, `forecast-holt: h=1 interval half-width ~= sigma (got ${hw.toFixed(3)}, not sigma*alpha)`);
  ok((await post("age", { birthdate: "2000-01-31", asOf: "2000-03-01" })).days >= 0, "age: never returns negative days");
  ok((await postRaw("roman", { value: "IIII" })).status === 400 && (await post("roman", { value: "XIV" })).result === 14, "roman: rejects malformed, accepts canonical");
  ok((await post("token-count", { text: "\u{1F600}\u{1F600}" })).characters === 2, "token-count: counts code points, not UTF-16 units");
  const chk = await post("text-chunk", { text: "a\u{1F600}\u{1F600}\u{1F600}b", size: 2, unit: "chars" });
  ok(!chk.chunks.some((c) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(c)), "text-chunk: never splits a surrogate pair");
  ok((await post("text-chunk", { text: "0123456789", size: 8, overlap: 6, unit: "chars" })).count === 2, "text-chunk: no redundant tail chunks");
  ok((await post("unit-convert", { value: 1, from: "mbit", to: "b" })).result === 125000, "unit-convert: 1 Mbit = 125000 bytes (decimal bits)");
  ok((await post("readability-score", { text: "100 200 300 400 500 600." })).fleschReadingEase <= 122, "readability: numeric tokens count as syllables (Flesch in range)");

  console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
  proc.kill("SIGKILL");
  process.exit(failed ? 1 : 0);
} catch (e) {
  console.error("ERROR:", e.message);
  proc.kill("SIGKILL");
  process.exit(1);
}

