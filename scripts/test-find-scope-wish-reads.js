// The outside-seller read behind a part not offered (src/find-scope.js): after
// a served /api/find answer, the server reads whether an indexed seller sells
// the part before it records it as a need. That read is bounded: none while
// the seller index is not ready (no wish is recorded then anyway), and one in
// flight per need however many searches ask at once (src/server.js
// needServedElsewhere). A booted server per state, port 0, its own stores; a
// preload counts every route query it starts (scripts/lib/count-route-queries.js).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownStoreEnv } from "./lib/own-stores.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const NEED = "accessibility (WCAG) check of a web page";

async function burst(label, extra) {
  // The crawl is switched on only to hold the index not ready: its first run
  // is deferred past the test, and no request leaves loopback.
  const child = spawn(process.execPath, ["--import", join(ROOT, "scripts", "lib", "loopback-only-preload.js"), "--import", join(ROOT, "scripts", "lib", "count-route-queries.js"), join(ROOT, "src", "server.js")], {
    env: { ...process.env, ...ownStoreEnv(`find-scope-wish-${label}`), FREE_MODE: "true", PORT: "0", CI: "1", ROUTER_WORKERS: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", MPP_INDEX_CRAWL: "off", ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const qs = [];
  child.stdout.on("data", (d) => { out += d; for (const l of String(d).split("\n")) if (l.startsWith("ROUTEQ ")) qs.push(JSON.parse(l.slice(7))); });
  child.stderr.on("data", (d) => { out += d; });
  try {
    const port = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`no port\n${out.slice(-2000)}`)), 90_000);
      const iv = setInterval(() => { const m = out.match(/listening on :(\d+)/); if (m) { clearInterval(iv); clearTimeout(t); res(m[1]); } }, 100);
    });
    const base = `http://127.0.0.1:${port}`;
    const state = await (await fetch(`${base}/api/find?q=hello`)).json();
    qs.length = 0;
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => fetch(`${base}/api/find?q=${encodeURIComponent(`website review before launch: accessibility, seo, page speed v${i}`)}`).then((r) => r.json())));
    await new Promise((r) => setTimeout(r, 1500));
    return { indexing: state.indexing === true, answers, needReads: qs.filter((x) => x.q === NEED).length };
  } finally {
    child.kill("SIGTERM");
  }
}

const notReady = await burst("notready", { X402_INDEX_CRAWL: "on", INDEX_FIRST_CRAWL_DELAY_MS: "999999999" });
ok(notReady.indexing, "the first server's seller index is not ready");
ok(notReady.answers.every((a) => a.notOffered?.[0]?.aspect === "accessibility" && !a.weakMatches), "every answer is served with the accessibility note");
ok(notReady.needReads === 0, `no outside-seller read for the need while the index is not ready (${notReady.needReads} of 12)`);

const ready = await burst("ready", { X402_INDEX_CRAWL: "off" });
ok(!ready.indexing, "the second server's seller index is ready");
ok(ready.needReads <= 1, `one read at most for the need across 12 concurrent searches (${ready.needReads})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
