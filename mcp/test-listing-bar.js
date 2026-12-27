// The bar every listed MCP tool meets, on the stdio package and the hosted
// connector alike: a title a person can read (never the slug), a description
// that says when to use the tool ("Use when ..."), and all four annotation
// hints as booleans, with readOnlyHint true only on a tool that never charges
// and never writes. Exported for ./test-surface.js (the stdio listing) and
// ./test.js (the hosted connector's listing); run alone it checks itself.
//
//   node mcp/test-listing-bar.js
import { fileURLToPath } from "node:url";

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const SLUG_LIKE = /^[a-z0-9]+([-_.][a-z0-9]+)*$/;
/** The listed names that may be read-only: they never charge and never write. */
export const READ_ONLY_TOOLS = new Set(["catalog.search", "catalog.find", "payment.info", "server.describe", "sellers.list", "pay.receipts", "credits.balance"]);

/** Every way `tools` (a tools/list answer's array) falls short of the bar: [] when it meets it. */
export function listingProblems(tools, { maxDescription = 400 } = {}) {
  const problems = [];
  if (!Array.isArray(tools) || !tools.length) return ["the listing is empty"];
  for (const t of tools) {
    const at = t?.name || "(unnamed)";
    const dotted = String(at).replace(/_/g, ".");
    if (typeof t.title !== "string" || !t.title.trim()) problems.push(`${at}: no title`);
    else if (SLUG_LIKE.test(t.title) || t.title === t.name) problems.push(`${at}: its title is a slug (${t.title})`);
    if (typeof t.description !== "string" || !/\bUse when \S/.test(t.description)) problems.push(`${at}: its description has no "Use when" line`);
    else if (t.description.length > maxDescription) problems.push(`${at}: its description is ${t.description.length} characters (most ${maxDescription})`);
    const a = t.annotations;
    if (!a || typeof a !== "object") { problems.push(`${at}: no annotations`); continue; }
    if (a.title !== t.title) problems.push(`${at}: annotations.title differs from its title`);
    for (const h of HINTS) if (typeof a[h] !== "boolean") problems.push(`${at}: ${h} is not set`);
    if (a.readOnlyHint === true && !READ_ONLY_TOOLS.has(dotted)) problems.push(`${at}: marked read-only, but it can charge or write`);
    if (a.readOnlyHint === false && READ_ONLY_TOOLS.has(dotted)) problems.push(`${at}: never charges or writes, but is not marked read-only`);
    if (a.readOnlyHint === true && a.destructiveHint === true) problems.push(`${at}: read-only and destructive at once`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
  const good = { name: "catalog.search", title: "Search the catalog", description: "Use when you want to browse.", annotations: { title: "Search the catalog", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
  if (listingProblems([good]).length) fail(`a tool that meets the bar passes (${listingProblems([good])})`);
  const bad = [
    [{ ...good, title: "unit-convert", annotations: { ...good.annotations, title: "unit-convert" } }, /slug/],
    [{ ...good, description: "Searches." }, /Use when/],
    [{ ...good, description: `Use when ${"x".repeat(500)}` }, /characters/],
    [{ ...good, annotations: undefined }, /no annotations/],
    [{ ...good, annotations: { ...good.annotations, openWorldHint: undefined } }, /openWorldHint/],
    [{ ...good, name: "catalog.call" }, /read-only/],
    [{ ...good, annotations: { ...good.annotations, readOnlyHint: false } }, /not marked read-only/],
  ];
  for (const [tool, want] of bad) if (!listingProblems([tool]).some((p) => want.test(p))) fail(`control: a listing short of the bar is named (${want})`);
  if (!listingProblems([]).length) fail("control: an empty listing is a problem");
  console.log("mcp listing bar: its controls pass");
}
