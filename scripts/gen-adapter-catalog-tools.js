#!/usr/bin/env node
// Writes each catalog-listing adapter's catalog-tools.js (the default tool
// set: three catalog tools and the connector's flagships) from its template,
// scripts/lib/adapter-catalog-tools.template.js, and the one flagship list,
// src/mcp-flagship.js FLAGSHIP_SLUGS. A published package cannot import from
// src/, so each carries a generated copy; the list is never typed per adapter.
//   node scripts/gen-adapter-catalog-tools.js           # exit 1 when a copy is stale
//   node scripts/gen-adapter-catalog-tools.js --write   # rewrite the copies
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FLAGSHIP_SLUGS } from "../src/mcp-flagship.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(ROOT, "scripts/lib/adapter-catalog-tools.template.js");
const MARKER = "export const FLAGSHIP_SLUGS = Object.freeze([]); // @generated FLAGSHIP_SLUGS";

/** The adapters that list catalog tools one per slug, so each needs a default set. */
export const CATALOG_ADAPTERS = Object.freeze(["anthropic-tools", "openai-tools", "strands", "llamaindex"]);

export function generated(slugs = FLAGSHIP_SLUGS) {
  const text = readFileSync(TEMPLATE, "utf8");
  if (text.split(MARKER).length !== 2) throw new Error(`the template must hold the marker line once: ${MARKER}`);
  const list = `export const FLAGSHIP_SLUGS = Object.freeze([\n${slugs.map((s) => `  ${JSON.stringify(s)},`).join("\n")}\n]);`;
  return text.replace(MARKER, list);
}

export function copyPath(adapter) {
  return join(ROOT, "adapters", adapter, "catalog-tools.js");
}

/** Each adapter whose copy differs from the generated text. */
export function staleCopies() {
  const want = generated();
  return CATALOG_ADAPTERS.filter((a) => !existsSync(copyPath(a)) || readFileSync(copyPath(a), "utf8") !== want);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--write")) {
    const want = generated();
    for (const a of CATALOG_ADAPTERS) writeFileSync(copyPath(a), want);
    console.log(`wrote catalog-tools.js in ${CATALOG_ADAPTERS.length} adapters (${FLAGSHIP_SLUGS.length} flagship slugs)`);
  } else {
    const stale = staleCopies();
    if (stale.length) {
      console.error(`stale catalog-tools.js in: ${stale.map((a) => `adapters/${a}`).join(", ")}; run node scripts/gen-adapter-catalog-tools.js --write`);
      process.exit(1);
    }
    console.log(`ok - catalog-tools.js is current in ${CATALOG_ADAPTERS.length} adapters`);
  }
}
