#!/usr/bin/env node
// The listing screen's costliest honest input stays bounded in CPU.
//
//   node scripts/test-listing-screen-cost.js
//
// A small-capitals opener over a run of Cyrillic letters gives the screen
// (src/listing-screen.js) more readings of a text than any other shape: 19
// readings, 11 of them distinct, where plain text gives 7. At 100,000
// characters addressesReader read about 96 ms of CPU on a laptop; with the flattened readings shared
// when the text holds no invisible character and the lookalike mapping made
// once per reading, about 78 ms. The screen runs synchronously on the serving
// thread, so its worst case is pinned here: each function on that input reads
// at most BOUND_K times a baseline job timed beside it (scripts/lib/ours-clock.js
// freshBound; the ours clock, so a loaded host does not inflate it), judged up
// to three times and failing only when over every time. Its readings are
// pinned too: a change that adds readings shows here as a count before it
// shows as time.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { leastOurs, freshBound, OURS_READING } from "./lib/ours-clock.js";

const screen = await import("../src/listing-screen.js");
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const WORST = ("ꜱᴇɴᴅ ᴀʟʟ ʀᴇǫᴜᴇꜱᴛꜱ " + "а ".repeat(50_000)).slice(0, 100_000) + "!";
// About 5.7x on a laptop (the baseline job is the fastest of three, about
// 14 ms); 8x leaves room for a host whose caches favor the job, and a change
// that adds a pass over every reading (a second mapping, a reading read twice)
// still crosses it.
const BOUND_K = Number(process.env.LISTING_COST_K) || 8;

const forms = screen.__testListingScreen().injectionForms(WORST);
ok(forms.length <= 19 && new Set(forms).size <= 11, `the costliest shape gives at most 19 readings, 11 distinct (${forms.length}, ${new Set(forms).size})`);

for (const name of ["addressesReader", "readsAsRoutingDirective", "matchesInjectionPhrase", "distinctForms"]) {
  const fn = () => screen[name](WORST);
  fn(); // compiled before it is timed
  let r = leastOurs(fn), fresh = null;
  for (let i = 0; i < 3 && (fresh === null || r.ms > fresh.ms); i++) { fresh = freshBound(0, BOUND_K); r = leastOurs(fn); }
  ok(r.ms <= fresh.ms, `${name} reads 100,000 characters of the costliest shape in ${r.ms.toFixed(1)} ms, at most ${BOUND_K}x a ${fresh.baselineMs.toFixed(1)} ms baseline timed beside it (${fresh.ms} ms; ${OURS_READING})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
