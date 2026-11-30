#!/usr/bin/env node
// The model-drift workflow's paging decision (.github/workflows/model-drift.yml).
//
// Reads this run's guard exit code (RESULT) and the previous run's saved
// result (MODEL_DRIFT_STATE, a JSON file the Actions cache carries between
// runs), decides close / warn / page (scripts/lib/model-drift-result.js), then
// writes this run's result to the same file for the next run. The decision
// goes to GITHUB_OUTPUT as `decision=<word>` when that is set, and to stdout
// as one JSON line. No id, rate or count from the guard is read or written.
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { resultWord, previousWord, pageDecision } from "./lib/model-drift-result.js";

const file = process.env.MODEL_DRIFT_STATE || ".model-drift-result.json";
const now = Number(process.env.MODEL_DRIFT_NOW) || Date.now();
let state = null;
try { state = JSON.parse(readFileSync(file, "utf8")); } catch { state = null; }
const previous = previousWord(state, { now });
const result = resultWord(process.env.RESULT);
const decision = pageDecision({ exit: process.env.RESULT, previous });
writeFileSync(file, `${JSON.stringify({ result, at: now })}\n`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `decision=${decision}\n`);
console.log(JSON.stringify({ decision, result, previous }));
