#!/usr/bin/env node
// The buyer-journey workflow's paging decision (.github/workflows/buyer-journey.yml).
//
// Reads this run's result from the journey job's outputs (RESULT_FAILED, a
// comma list of step names, and RESULT_PAYMENT, one word) and the previous
// run's saved result (PREVIOUS_FILE, the JSON the previous run kept as an
// artifact), decides close / warn / page (scripts/lib/buyer-journey-result.js),
// and writes `decision=<word>` to GITHUB_OUTPUT when that is set and one JSON
// line to stdout. No dependencies: the page job runs it with no install.
import { readFileSync, appendFileSync } from "node:fs";
import { readResult, previousResult, pageDecision } from "./lib/buyer-journey-result.js";

const now = Number(process.env.BUYER_JOURNEY_NOW) || Date.now();
let state = null;
try { state = JSON.parse(readFileSync(process.env.PREVIOUS_FILE || "prev/buyer-journey-result.json", "utf8")); } catch { state = null; }
const previous = previousResult(state, { now });
const current = readResult({ failed: process.env.RESULT_FAILED, payment: process.env.RESULT_PAYMENT });
const decision = pageDecision({ current, previous });
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `decision=${decision}\n`);
console.log(JSON.stringify({ decision, current, previous }));
