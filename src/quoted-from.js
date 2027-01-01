// The "from" price of a route quoted per request: the smallest amount its 402
// can ask. One reading for every surface that prints it (/api/pricing,
// /openapi.json, llms-full.txt, the tool pages): the published range's floor
// (def.quoteRange.minUsd, set in server.js from the tool's own quoteMinUsd or,
// for a tool that declares none, its list price). A tool whose list price is
// not its cheapest quote (decide lists its default depth; the quick depth
// costs less) therefore reads the same floor everywhere. The floor is a 402
// amount, and a 402 can ask an amount no served request pays: tts and tts-hd
// quote an empty text at their floor and then refuse it. Such a row publishes
// the quote of its smallest real body beside the floor (fromInputQuoteUsd,
// server.js), and every printed "from" label reads that figure
// (leastServedUsdOf), so no page, listing or document prints a price nobody
// can pay; the machine field fromUsd stays the 402's floor, with
// fromInputQuoteUsd beside it (scripts/test-price-comparisons.js holds the
// label to the least quote over every allowed length). mcp/ ships a
// byte-identical copy (the stdio connector prints the same labels;
// scripts/test-quoted-from-price.js).

const listUsd = (tool) => Number(String(tool?.price ?? "").replace(/[^0-9.]/g, "")) || 0;

/** The floor of a quoted tool's range in USD; a tool without a range reads its list price. */
export function fromUsdOf(tool) {
  const min = Number(tool?.quoteRange?.minUsd);
  return Number.isFinite(min) && min > 0 ? min : listUsd(tool);
}

/** The least a served request pays: the published quote of the row's smallest
 *  real body when its floor is one no request reaches (fromInputQuoteUsd,
 *  above the floor and inside the ceiling), else the floor. */
export function leastServedUsdOf(tool) {
  const floor = fromUsdOf(tool);
  const q = Number(tool?.fromInputQuoteUsd);
  const max = Number(tool?.quoteRange?.maxUsd);
  return tool?.fromInputQuoteUsd != null && Number.isFinite(q) && q > floor && (!Number.isFinite(max) || q <= max) ? q : floor;
}

/** The "from" price as the catalog prints prices: the least a served request
 *  pays, as the list price string itself when that is it, else "$" and the
 *  amount with at least three decimals. */
export function fromPriceLabel(tool) {
  const min = leastServedUsdOf(tool);
  if (min === listUsd(tool)) return String(tool?.price ?? "");
  const [whole, frac = ""] = String(Number(min.toFixed(6))).split(".");
  return `$${whole}.${frac.padEnd(3, "0")}`;
}

/** The per-call price as a listing prints it: "from" and the floor for a
 *  route whose published range spans more than one price, else the list
 *  price. /llms-full.txt, the category pages, the MCP connectors and their
 *  catalog rows all read this one rule. */
export function callPriceLabel(tool) {
  const r = tool?.quoteRange;
  return r && Number(r.maxUsd) > Number(r.minUsd) ? `from ${fromPriceLabel(tool)}` : String(tool?.price ?? "");
}

/** The fields a catalog row adds for a route quoted per request (the
 *  /api/pricing mark: a quote function and its range, or a pricing row that
 *  carries both): `quoted` and its floor. Empty for a fixed price. */
export function quotedFields(tool) {
  return tool?.quoteRange && (typeof tool.quote === "function" || tool.quoted === true) ? { quoted: true, fromUsd: fromUsdOf(tool) } : {};
}
