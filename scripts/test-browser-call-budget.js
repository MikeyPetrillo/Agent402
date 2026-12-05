// The example sweeps give a browser-pool call (page-speed, render, screenshot,
// html-frames) at least the pool's own bound before they give up: admission
// wait plus the in-slot ceiling (src/tools/render.js browserCallBoundMs). A
// fixed 20 s client limit read a loaded runner's slow, bounded page-speed load
// as a failed example.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { browserCallBoundMs } from "../src/tools/render.js";
import { BROWSER_SLUGS, clientTimeoutMs, slugOfApiPath } from "./lib/browser-call-budget.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const bound = browserCallBoundMs();
ok(bound >= 60_000, `the pool's bound covers its admission wait and its run ceiling (${bound} ms)`);
for (const slug of BROWSER_SLUGS) ok(clientTimeoutMs(slug, 20_000) > bound && clientTimeoutMs(slug, 25_000) > bound, `${slug}: the sweeps wait past the pool's bound (${clientTimeoutMs(slug, 20_000)} ms)`);
ok(clientTimeoutMs("page-speed", 200_000) === 200_000, "a longer base limit is kept");
ok(clientTimeoutMs("hash", 20_000) === 20_000 && clientTimeoutMs(null, 25_000) === 25_000, "every other call keeps the sweep's own limit");
ok(slugOfApiPath("/api/page-speed") === "page-speed" && slugOfApiPath("/api/skill/x") === null && slugOfApiPath("/v1/chat") === null, "a task's /api/<slug> path names its slug");

// Each listed slug is a route of this server.
const src = ["src/server.js", "src/tools/browser-measure-kit.js", "src/tools/page-images.js"].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8")).join("\n");
for (const slug of BROWSER_SLUGS) ok(src.includes(`/api/${slug}"`), `${slug} is a route of this server`);

// Both sweeps read the limit from here.
const all = readFileSync(new URL("./test-all.js", import.meta.url), "utf8");
const nm = readFileSync(new URL("./test-non-metered-examples.js", import.meta.url), "utf8");
ok(/AbortSignal\.timeout\(clientTimeoutMs\(slugOfApiPath\(t\.path\), 20000\)\)/.test(all) && !/fetch\(t\.url, \{ \.\.\.init, signal: AbortSignal\.timeout\(20000\) \}\)/.test(all), "test-all gives each tool call the budget's limit");
ok(/clientTimeoutMs\(slug, TIMEOUT_MS\)/.test(nm), "the strict sweep gives each tool call the budget's limit");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
