#!/usr/bin/env node
// "What is missing" in the paid demand report (src/demand-missing.js) stays
// true of our own catalog. Every tool this server can list, those behind a key
// or a switch included, that uses a topic's key words must have been read
// against the topic's line and named in `read`. A new tool that matches fails
// here until someone reads the line again.
//   node scripts/test-demand-missing.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { WHAT_IS_MISSING, missingLine, unreadFor } from "../src/demand-missing.js";
import { TOPICS, topicOf } from "../src/demand-topics.js";
import { envGatedTools } from "./published-slugs.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({ env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off" } });
let listed;
try { listed = (await (await fetch(`${srv.url}/api/pricing`)).json()).endpoints; } finally { await srv.stop(); }
const all = [...new Map([...(await envGatedTools()), ...listed].map((t) => [t.slug, t])).values()];
const slugs = new Set(all.map((t) => t.slug));
ok(all.length > 650 && ["x-user", "stock-history", "flight-search", "kalshi-markets", "batch", "webhook-verify", "skill-trip-planner"].every((s) => slugs.has(s)), `the catalog read here holds the switched tools and the packs too (${all.length})`);

for (const [id, m] of Object.entries(WHAT_IS_MISSING)) {
  const unread = unreadFor(id, all);
  ok(unread.length === 0, `${id}: every tool that uses its key words was read against the line${unread.length ? `; read the line again beside ${unread.join(", ")}, then name each in read or drop the line (src/demand-missing.js)` : ""}`);
  const gone = [...m.read].filter((s) => !slugs.has(s));
  ok(gone.length === 0, `${id}: every tool it names exists${gone.length ? ` (not ${gone.join(", ")})` : ""}`);
  // The report titles a line by its own need: a topic covers more than one, so
  // its label ("Audio and video") can name what this need has nothing of.
  ok(typeof m.need === "string" && m.need.length > 10 && m.need.length <= 60 && !TOPICS.some((t) => t.label === m.need), `${id}: the line carries its own name for the need (${m.need})`);
  ok(topicOf([m.need, m.text]) === id || m.need.split(" ").some((w) => w.length > 4 && m.text.toLowerCase().includes(w.toLowerCase())), `${id}: and that name is about the line`);
  ok(missingLine(id, all) === m.text, `${id}: the line shows beside every tool there is`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
