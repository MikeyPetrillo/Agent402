#!/usr/bin/env node
// /openapi.json is built before anyone asks for it, off the request path: in
// short turns once the server listens (src/build-steps.js), so its first reader
// does not wait for a build and no single turn holds the event loop for it.
//
//   node scripts/test-openapi-ahead.js     (boots its own FREE_MODE server on port 0, offline)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stepsDone, stepsInTurns, jsonSteps } from "../src/build-steps.js";
import { openapiSpec, openapiSpecSteps } from "../src/pages.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

{
  let ran = 0, clock = 0, given = 0;
  const steps = function* () { for (let i = 0; i < 10; i++) { ran++; clock += 5; yield; } return "whole"; };
  ok(stepsDone(steps()) === "whole" && ran === 10, "a build is run to its end in one turn where it is needed now");
  const r = await stepsInTurns(steps(), { sliceMs: 8, now: () => clock, turn: async () => { given++; } });
  ok(r.value === "whole" && r.turns === 6 && given === 5 && r.longestMs === 10, `the same build in short turns gives the loop back between them (${JSON.stringify(r)})`);
  ran = 0;
  const s = await stepsInTurns(steps(), { sliceMs: 8, now: () => clock, turn: async () => {}, stop: () => ran >= 4 });
  ok(s.value === undefined && ran === 4, `a build no longer wanted stops between turns (${ran} steps)`);
}
{
  const text = (doc, each) => { let out = ""; stepsDone(jsonSteps(doc, "paths", { ...(each ? { each } : {}), take: (t) => { out += t; } })); return out; };
  const docs = [{}, { paths: {} }, { a: 1, paths: { "/x": { get: { d: 'q"\u2028' } }, "/none": undefined, "/z": null }, gone: undefined, b: [1, undefined] }, { paths: null }, { paths: [1] }, { a: undefined, paths: { "/x": undefined } }];
  ok(docs.every((d) => text(d) === JSON.stringify(d)), "the text written a member at a time is JSON.stringify's own");
  ok(text({ a: "x", paths: { "/x": "x" } }, (v) => JSON.parse(JSON.stringify(v).replaceAll('"x"', '"y"'))) === '{"a":"y","paths":{"/x":"y"}}', "every value is mapped before it is written");
}
{
  const catalog = Object.fromEntries(["one", "two"].map((n) => [`GET /api/${n}`, { route: `GET /api/${n}`, name: n, slug: n, category: "text", price: "$0.001", description: `${n}.`, tags: [], discovery: { input: {}, inputSchema: { type: "object", properties: {} }, output: { example: { n } } } }]));
  let n = 0; const it = openapiSpecSteps("https://example.test", catalog); let s; while (!(s = it.next()).done) n++;
  ok(n === 2 && JSON.stringify(s.value) === JSON.stringify(openapiSpec("https://example.test", catalog)), `the document pauses at every tool and is the one built at once (${n} pauses)`);
}

const srv = await bootServer({
  stores: "openapi-ahead", timeoutMs: 90_000, args: ["--import", "./scripts/lib/loopback-only-preload.js"],
  env: { FREE_MODE: "true", NODE_ENV: "test", BASE_URL: "https://agent402.tools", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", REDIS_URL: "" },
});
try {
  const ahead = () => /\[openapi\] built ahead in (\d+) turns, the longest (\d+) ms/.exec(srv.log());
  await waitUntil(() => ahead(), { deadlineMs: 30_000, stepMs: 25 }).catch(() => {});
  const m = ahead();
  ok(m && Number(m[1]) > 3, `the document is built with no reader, in several turns (${m ? m[0] : "no build before a read"})`);
  const [short, full] = await Promise.all(["/openapi.json", "/openapi-full.json"].map(async (p) => { const r = await fetch(srv.url + p); return { tag: r.headers.get("etag"), text: await r.text() }; }));
  ok(!/\[openapi\] built on a read/.test(srv.log()), "its first readers build nothing");
  const doc = JSON.parse(short.text), whole = JSON.parse(full.text);
  ok(Object.keys(doc.paths).length > 400 && Object.keys(doc.paths).length === Object.keys(whole.paths).length && short.text === JSON.stringify(doc) && full.text === JSON.stringify(whole), `both documents are whole (${Object.keys(doc.paths).length} paths)`);
  const again = await fetch(`${srv.url}/openapi.json`, { headers: { "if-none-match": short.tag } });
  ok(again.status === 304, `its ETag answers a reader that holds it (${again.status})`);
} finally { await srv.stop(); }
console.log(`\ntest-openapi-ahead: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
