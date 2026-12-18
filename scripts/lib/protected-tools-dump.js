// The records scripts/lib/protected-tools.js compares, read from the catalog
// definitions of the tree at argv[2] (this one or a checkout of main), for the
// slugs in the JSON file argv[3], written as JSON to the file argv[4]. Its
// own process, so two trees' modules never mix.
import "./offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { protectedDefs, recordOf } from "./protected-tools.js";

const [, , tree, slugs, out] = process.argv;
const { settleFirstSlugs, SETTLE_FIRST_GATEWAY_TOOLS } = await import(pathToFileURL(join(tree, "src", "settle-first-tools.js")).href);
const first = new Set(settleFirstSlugs(SETTLE_FIRST_GATEWAY_TOOLS));
const records = {};
for (const slug of JSON.parse(readFileSync(slugs, "utf8"))) {
  const defs = await protectedDefs(slug, { dir: join(tree, "src", "tools") + "/" });
  if (defs.length === 1) records[slug] = recordOf(defs[0], { settlesFirst: first.has(slug) });
}
writeFileSync(out, JSON.stringify(records));
process.exit(0);
