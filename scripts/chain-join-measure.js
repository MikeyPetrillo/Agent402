#!/usr/bin/env node
// How many origins the router's chain join credits at each row limit, from a
// saved copy of its two inputs. Offline: reads one file, calls nothing.
//
//   node scripts/chain-join-measure.js <fixture.json> [--steps 12,50,100,250,500]
//
// The fixture is the answer of the operator read
// `/__operator/chain-join.json?fixture=1` ({ merchants, sellers }), saved to a
// file outside the repository. Prints counts only: for each limit, the origins
// credited and those that clear the router's gate, and what the rows past the
// published twelve add. The rules are the server's own
// (src/settlement-proof.js chainJoinEffect).
import { readFileSync } from "node:fs";
import { chainJoinEffect } from "../src/settlement-proof.js";
import { pathToFileURL } from "node:url";

export function measureFixture(fixture, steps) {
  if (!fixture || !Array.isArray(fixture.merchants) || !Array.isArray(fixture.sellers)) throw new Error("the fixture needs a merchants array and a sellers array");
  return chainJoinEffect({ sellers: fixture.sellers, merchants: fixture.merchants, ...(steps ? { steps } : {}) });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file || file.startsWith("--")) { console.error("usage: node scripts/chain-join-measure.js <fixture.json> [--steps 12,50,100]"); process.exit(2); }
  const at = process.argv.indexOf("--steps");
  const steps = at > 0 ? String(process.argv[at + 1] || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
  let fixture;
  try { fixture = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error(`could not read the fixture: ${e.message}`); process.exit(2); }
  try { console.log(JSON.stringify(measureFixture(fixture, steps?.length ? steps : null), null, 2)); } catch (e) { console.error(e.message); process.exit(2); }
}
