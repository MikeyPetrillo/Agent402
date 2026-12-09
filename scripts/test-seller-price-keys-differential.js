// Reading the snake_case price keys (price_usd, amount_usd,
// max_amount_required) must not move a price the readers already gave. The
// table below is a set of seller entries (manifest rows, whole manifests
// with sibling entries and a service-wide payment block, OpenAPI operation
// payment objects) in camelCase-only, snake_case-only,
// both-spellings and mixed-family forms. BEFORE holds what each entry was
// priced before the snake_case keys were read (recorded by running the same
// rows through that revision of src/x402-index.js); NOW holds today's price.
//
// Asserted: every entry that had a price keeps it exactly, with no exception,
// an entry that had none may gain one, and NOW matches. A row or OpenAPI
// payment object carrying both priceUsd and price_usd so still reads price_usd
// (the row reader's order), and a price object still reads priceUsd.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
const ix = await import("../src/x402-index.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error(`FAIL - ${m}`); } };

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", PAY = "0x1111111111111111111111111111111111111111";
const flat = { network: "eip155:8453", asset: USDC, payTo: PAY };
const ROWS = [
  // camelCase only
  ["row", { price: "$5" }], ["row", { price: 0.02 }], ["row", { priceUsd: "0.01" }], ["row", { amountUsd: "0.01" }],
  ["row", { amount: "0.05" }], ["row", { ...flat, amount: "5000000" }], ["row", { ...flat, maxAmountRequired: "5000000" }],
  ["row", { price: { amountUsd: "0.01" } }], ["row", { price: { priceUsd: "0.01" } }], ["row", { price: { amount: "10000", ...flat } }],
  ["row", { accepts: [{ scheme: "exact", ...flat, amount: "5000000" }] }], ["row", { accepts: [{ scheme: "exact", ...flat, maxAmountRequired: "5000000" }] }],
  ["row", { payment: { ...flat, amount: "1000" } }], ["row", { payment: { ...flat, maxAmountRequired: "1000" } }],
  // snake_case only
  ["row", { price_usd: "0.01" }], ["row", { price_usd: 0.01 }], ["row", { amount_usd: "0.001" }], ["row", { ...flat, max_amount_required: "1000" }],
  ["row", { ...flat, max_amount_required: 1000 }], ["row", { max_amount_required: "1000" }],
  ["row", { price: { amount_usd: "0.003" } }], ["row", { price: { price_usd: "0.003" } }], ["row", { price: { ...flat, max_amount_required: "1000" } }],
  ["row", { accepts: [{ scheme: "exact", ...flat, max_amount_required: "1000" }] }], ["row", { payment: { ...flat, max_amount_required: "1000" } }],
  ["row", { payment: { accepts: [{ scheme: "exact", ...flat, max_amount_required: "1000" }] } }],
  // one family, both spellings
  ["row", { priceUsd: "5", price_usd: "0.001" }], ["row", { price_usd: "0.001", priceUsd: "5" }], ["row", { priceUsd: 0.001, price_usd: 9 }],
  ["row", { priceUsd: {}, price_usd: "0.002" }], ["row", { priceUsd: "0.002", price_usd: {} }], ["row", { priceUsd: "0.01", price_usd: "0.01" }],
  ["row", { price: { priceUsd: "5", price_usd: "0.001" } }], ["row", { price: { amountUsd: "5", amount_usd: "0.001" } }],
  ["row", { ...flat, maxAmountRequired: "5000000", max_amount_required: "1000" }],
  ["row", { accepts: [{ scheme: "exact", ...flat, maxAmountRequired: "5000000", max_amount_required: "1000" }] }],
  // two families at once
  ["row", { price: "$5", price_usd: "0.001" }], ["row", { price: "$5", amount_usd: "0.001" }], ["row", { priceUsd: "5", amount_usd: "0.001" }],
  ["row", { price_usd: "5", amount_usd: "0.001" }], ["row", { price: { priceUsd: "5", amount_usd: "0.001" } }],
  ["row", { price: { price_usd: "5", amount_usd: "0.001" } }], ["row", { price: { amountUsd: "5", price_usd: "0.001" } }],
  ["row", { amount: "0.05", max_amount_required: "1000" }], ["row", { amount: 0.05, max_amount_required: 1000 }],
  ["row", { price: "$5", max_amount_required: "1000" }], ["row", { priceUsd: "5", max_amount_required: "1000" }],
  ["row", { price_usd: "5", max_amount_required: "1000" }], ["row", { amount: "0.05", amount_usd: "0.001" }],
  ["row", { ...flat, amount: "5000000", max_amount_required: "1000" }], ["row", { ...flat, price: "$5", max_amount_required: "1000" }],
  ["row", { accepts: [{ scheme: "exact", ...flat, amount: "5000000" }], max_amount_required: "1000" }],
  ["row", { accepts: [{ scheme: "exact", ...flat, amount: "5000000", max_amount_required: "1000" }] }],
  ["row", { price: "$5", accepts: [{ scheme: "exact", ...flat, max_amount_required: "1000" }] }],
  ["row", { price: "$5", payment: { ...flat, max_amount_required: "1000" } }],
  ["row", { payment: { ...flat, amount: "5000000", max_amount_required: "1000" } }],
  ["row", { price: { amount: "0.05", max_amount_required: "1000" } }], ["row", { display: "$0.07", amount: "70000", currency: "USDC", max_amount_required: "1000" }],
  // unusable values
  ["row", { price_usd: { toString: 1 } }], ["row", { price: "$5", price_usd: "  " }], ["row", { price: "$5", max_amount_required: { valueOf: 2 } }],
  ["row", { amount: "0.05", max_amount_required: {} }],
  // service-wide payment block, rows that state nothing or a price of their own
  ["manifest", { payment: { ...flat, amount: "1000" }, resources: ["https://snake.example/api/a"] }],
  ["manifest", { payment: { ...flat, max_amount_required: "1000" }, resources: ["https://snake.example/api/a"] }],
  ["manifest", { payment: { ...flat, amount: "5000000", max_amount_required: "1000" }, resources: ["https://snake.example/api/a"] }],
  ["manifest", { payment: { ...flat, max_amount_required: "1000" }, resources: [{ resource: "https://snake.example/api/a", price: "$5" }] }],
  ["manifest", { accepts: [{ scheme: "exact", ...flat, amount: "1000" }], resources: [{ resource: "https://snake.example/api/a", amount: "2000" }] }],
  ["manifest", { accepts: [{ scheme: "exact", ...flat, amount: "1000" }], resources: [{ resource: "https://snake.example/api/a", amount: "2000", max_amount_required: "9000" }] }],
  // single-resource manifest
  ["manifest", { resource: "https://snake.example/api/a", accepts: [{ scheme: "exact", ...flat, maxAmountRequired: "1000" }] }],
  ["manifest", { resource: "https://snake.example/api/a", accepts: [{ scheme: "exact", ...flat, max_amount_required: "1000" }] }],
  ["manifest", { resource: "https://snake.example/api/a", accepts: [{ scheme: "exact", ...flat, amount: "5000000", max_amount_required: "1000" }] }],
  // OpenAPI operation payment objects
  ["openapi", { "x-payment-info": { priceUsd: "0.01" } }], ["openapi", { "x-payment-info": { price_usd: "0.01" } }],
  ["openapi", { "x-payment-info": { amountUsd: "0.01" } }], ["openapi", { "x-payment-info": { amount_usd: "0.01" } }],
  ["openapi", { "x-payment-info": { priceUsd: "5", price_usd: "0.001" } }], ["openapi", { "x-payment-info": { price_usd: 9, priceUsd: 0.001 } }],
  ["openapi", { "x-payment-info": { price: "5", amount_usd: "0.001" } }], ["openapi", { "x-payment-info": { amountUsd: "5", amount_usd: "0.001" } }],
  ["openapi", { "x-payment-info": { priceUsd: "5", amount_usd: "0.001" } }], ["openapi", { "x-payment-info": { price_usd: "5", amount_usd: "0.001" } }],
  ["openapi", { "x-payment-info": { amount_usd: 0 } }], ["openapi", { "x-payment-info": { price: 0, amount_usd: "0.001" } }],
  ["openapi", { "x-x402": { ...flat, amount: "1000" } }], ["openapi", { "x-x402": { ...flat, maxAmountRequired: "1000" } }],
  ["openapi", { "x-x402": { ...flat, max_amount_required: "1000" } }], ["openapi", { "x-x402": { ...flat, amount: "5000000", max_amount_required: "1000" } }],
  ["openapi", { "x-x402": { accepts: [{ scheme: "exact", ...flat, maxAmountRequired: "1000" }] } }],
  ["openapi", { "x-x402": { accepts: [{ scheme: "exact", ...flat, max_amount_required: "1000" }] } }],
  ["openapi", { "x-x402": { accepts: [{ scheme: "exact", ...flat, amount: "5000000", max_amount_required: "1000" }] } }],
  ["openapi", { "x-payment-info": { amount: "0.05", max_amount_required: "1000" } }],
  ["openapi", { "x-price-usd": "0.02", "x-payment-info": { amount_usd: "0.001" } }],
  // an empty or zero camelCase value beside a snake_case key: the reading of "" / 0 / "0" stands
  ...["", 0, "0"].flatMap((z) => [
    ["manifest", { resource: "https://snake.example/api/a", accepts: [{ scheme: "exact", ...flat, maxAmountRequired: z, max_amount_required: "1000" }] }],
    ["manifest", { resource: "https://snake.example/api/a", accepts: [{ scheme: "exact", ...flat, amount: z, max_amount_required: "1000" }] }],
    ["row", { ...flat, maxAmountRequired: z, max_amount_required: "1000" }],
    ["row", { ...flat, amount: z, max_amount_required: "1000" }],
    ["row", { accepts: [{ scheme: "exact", ...flat, maxAmountRequired: z, max_amount_required: "1000" }] }],
    ["row", { payment: { ...flat, maxAmountRequired: z, max_amount_required: "1000" } }],
    ["row", { priceUsd: z, price_usd: "0.001" }], ["row", { price_usd: z, priceUsd: "0.001" }], ["row", { price: z, price_usd: "0.001" }],
    ["row", { price: z, amount_usd: "0.001" }], ["row", { amount: z, max_amount_required: "1000" }], ["row", { amount: z, amount_usd: "0.001" }],
    ["row", { price: { amountUsd: z, amount_usd: "0.001" } }], ["row", { price: { priceUsd: z, price_usd: "0.001" } }],
    ["row", { price: { amountUsd: z, price_usd: "0.001" } }],
    ["manifest", { payment: { ...flat, amount: z, max_amount_required: "1000" }, resources: ["https://snake.example/api/a"] }],
    ["openapi", { "x-payment-info": { amountUsd: z, amount_usd: "0.001" } }], ["openapi", { "x-payment-info": { priceUsd: z, price_usd: "0.001" } }],
    ["openapi", { "x-payment-info": { price: z, amount_usd: "0.001" } }],
    ["openapi", { "x-x402": { accepts: [{ scheme: "exact", ...flat, maxAmountRequired: z, max_amount_required: "1000" }] } }],
    ["openapi", { "x-x402": { ...flat, amount: z, max_amount_required: "1000" } }],
  ]),
  // a price that comes from a later step of the same reading: a sibling on the path, a second entry for the route, another catalogue
  ...[{ max_amount_required: "1000" }, { amount: "5000000", max_amount_required: "1000" }].flatMap((snake) => [
    ["manifest", { payment: { ...flat, ...snake }, resources: ["GET /api/a"], endpoints: [{ path: "/api/a", method: "POST", price: "$5" }] }],
    ["manifest", { payment: { ...flat, ...snake }, endpoints: [{ path: "/api/a", method: "POST", price: "$5" }], resources: ["GET /api/a"] }],
    ["manifest", { payment: { ...flat, ...snake }, resources: ["https://snake.example/api/a"], resourceCatalog: [{ resource: "https://snake.example/api/a", price: "$5" }] }],
    ["manifest", { resources: [{ resource: "GET /api/a", ...flat, ...snake }], endpoints: [{ path: "/api/a", method: "POST", price: "$5" }] }],
    ["manifest", { resources: [{ resource: "https://snake.example/api/a", ...flat, ...snake }, { resource: "https://snake.example/api/a", price: "$5" }] }],
    ["manifest", { resources: [{ resource: "https://snake.example/api/a", price: "$5" }, { resource: "https://snake.example/api/a", ...flat, ...snake }] }],
    ["manifest", { tools: [{ endpoint: "/api/a", method: "GET", accepts: [{ scheme: "exact", ...flat, ...snake }] }], endpoints: [{ path: "/api/a", methods: ["GET", "POST"], price: "$5" }] }],
  ]),
  ["manifest", { resources: [{ resource: "GET /api/a", amount_usd: "0.001", price: { amount_usd: "0.001" } }], endpoints: [{ path: "/api/a", method: "POST", price: "$5" }] }],
  ["manifest", { resources: [{ resource: "GET /api/a", price: { amount_usd: "0.001" } }, { resource: "POST /api/a", price: { amountUsd: "5" } }] }],
  ["manifest", { resources: [{ resource: "https://snake.example/api/a", price_usd: "  ", price: "$7" }], endpoints: [{ path: "/api/a", method: "POST", price: "$5" }] }],
  ["manifest", { payment: { ...flat, max_amount_required: "1000" }, resources: ["GET /api/a", "GET /api/b"], endpoints: [{ path: "/api/a", method: "POST", price: "$5" }] }],
];
// What a reader prices an entry at, per listed route: { "GET /api/a": "$5" }.
// An OpenAPI payment object has one figure, under "".
function pricesWith(ix, [kind, v]) {
  const O = "https://snake.example", usd = (p) => (typeof p === "number" ? `$${p}` : p ?? null);
  try {
    if (kind === "openapi") { const r = ix.openapiOperationPayment(v); return { "": r.paid === false ? "free" : usd(r.price) }; }
    const manifest = kind === "row" ? { resources: [{ resource: `${O}/api/a`, name: "a", ...v }] } : v;
    return Object.fromEntries(ix.normaliseManifestTools(manifest, O).map((t) => [`${t.method} ${t.route}`, usd(t.price)]));
  } catch (e) { return { "": `THREW ${e.message}` }; }
}

const BEFORE = [{"GET /api/a": "$5"}, {"GET /api/a": "$0.02"}, {"GET /api/a": "$0.01"}, {"GET /api/a": null}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$0.01"}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": "$0.003"}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$9"}, {"GET /api/a": "$0.002"}, {"GET /api/a": null}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$70000"}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$0.001"}, {"GET /api/a": null}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.002"}, {"GET /api/a": "$0.002"}, {"POST /api/a": "$0.001"}, {"POST /api/a": null}, {"POST /api/a": "$5"}, {"": "$0.01"}, {"": "$0.01"}, {"": "$0.01"}, {"": null}, {"": "$0.001"}, {"": "$9"}, {"": "$5"}, {"": "$5"}, {"": "$5"}, {"": "$5"}, {"": null}, {"": "free"}, {"": "$0.001"}, {"": null}, {"": null}, {"": "$5"}, {"": "$0.001"}, {"": null}, {"": "$5"}, {"": "$0.05"}, {"": "$0.02"}, {"POST /api/a": "$0"}, {"POST /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": null}, {"GET /api/a": "$0.001"}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": "$0"}, {"": null}, {"": "$0.001"}, {"": null}, {"": "free"}, {"": null}, {"POST /api/a": "$0"}, {"POST /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"": "free"}, {"": "$0.001"}, {"": "free"}, {"": "free"}, {"": "free"}, {"POST /api/a": "$0"}, {"POST /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"": "free"}, {"": "$0.001"}, {"": "free"}, {"": "free"}, {"": "free"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"POST /api/a": "$5"}, {"GET /api/a": "$5", "GET /api/b": null, "POST /api/a": "$5"}];
const NOW = [{"GET /api/a": "$5"}, {"GET /api/a": "$0.02"}, {"GET /api/a": "$0.01"}, {"GET /api/a": null}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$0.01"}, {"GET /api/a": null}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": null}, {"GET /api/a": "$0.003"}, {"GET /api/a": "$0.003"}, {"GET /api/a": null}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$9"}, {"GET /api/a": "$0.002"}, {"GET /api/a": "$0.002"}, {"GET /api/a": "$0.01"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$70000"}, {"GET /api/a": null}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.05"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$0.002"}, {"GET /api/a": "$0.002"}, {"POST /api/a": "$0.001"}, {"POST /api/a": "$0.001"}, {"POST /api/a": "$5"}, {"": "$0.01"}, {"": "$0.01"}, {"": "$0.01"}, {"": "$0.01"}, {"": "$0.001"}, {"": "$9"}, {"": "$5"}, {"": "$5"}, {"": "$5"}, {"": "$5"}, {"": null}, {"": "free"}, {"": "$0.001"}, {"": null}, {"": null}, {"": "$5"}, {"": "$0.001"}, {"": "$0.001"}, {"": "$5"}, {"": "$0.05"}, {"": "$0.02"}, {"POST /api/a": "$0"}, {"POST /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": null}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0.001"}, {"GET /api/a": null}, {"GET /api/a": "$0"}, {"": "$0.001"}, {"": "$0.001"}, {"": "$0.001"}, {"": "free"}, {"": null}, {"POST /api/a": "$0"}, {"POST /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"": "free"}, {"": "$0.001"}, {"": "free"}, {"": "free"}, {"": "free"}, {"POST /api/a": "$0"}, {"POST /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0.001"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"GET /api/a": "$0"}, {"": "free"}, {"": "$0.001"}, {"": "free"}, {"": "free"}, {"": "free"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"GET /api/a": "$5", "POST /api/a": "$5"}, {"POST /api/a": "$5"}, {"GET /api/a": "$5", "GET /api/b": "$0.001", "POST /api/a": "$5"}];

ok(ROWS.length === BEFORE.length && ROWS.length === NOW.length && ROWS.length >= 170, `the table lines up (${ROWS.length} rows)`);
// The one named move since BEFORE was recorded (2.27.4): a price written for
// a named verb is that verb's alone (pathPriceFitsRow, src/x402-index.js).
// In these rows a GET beside a POST written at $5 took the POST's $5; it now
// reads its own figure (its entry's, or the service-wide terms'), $0.001, and
// the POST keeps $5. Every other row and every other route is held as before.
const VERB_PRICE_MOVED = new Map([155, 156, 158, 169, 170, 172].map((i) => [i, { route: "GET /api/a", was: "$5", now: "$0.001" }]));
for (const [i, m] of VERB_PRICE_MOVED) {
  ok(BEFORE[i][m.route] === m.was && NOW[i]["POST /api/a"] === "$5", `#${i}: recorded with the POST's price on the GET, and the POST priced $5`);
  NOW[i] = { ...NOW[i], [m.route]: m.now };
}
let kept = 0, added = 0;
ROWS.forEach((row, i) => {
  const got = pricesWith(ix, row), label = `#${i} ${row[0]} ${JSON.stringify(row[1]).slice(0, 140)}`;
  ok(JSON.stringify(got) === JSON.stringify(NOW[i]), `${label}: priced ${JSON.stringify(got)}, recorded ${JSON.stringify(NOW[i])}`);
  ok(Object.keys(got).sort().join() === Object.keys(BEFORE[i]).sort().join(), `${label}: lists the same routes as before (${Object.keys(got).join(", ")})`);
  for (const [route, was] of Object.entries(BEFORE[i])) {
    const moved = VERB_PRICE_MOVED.get(i);
    if (moved && moved.route === route) { kept++; ok(got[route] === moved.now, `${label}: ${route} reads its own ${moved.now}, not the POST's ${was} (${got[route]})`); }
    else if (was != null) { kept++; ok(got[route] === was, `${label}: ${route} was priced ${was}, now ${got[route]}`); }
    else if (got[route] != null) added++;
  }
});
const priced = BEFORE.reduce((n, o) => n + Object.values(o).filter((p) => p != null).length, 0);
ok(kept === priced && kept >= 140 && added >= 10, `every figure an entry had is checked, and some entries gain one (${kept} kept, ${added} gained)`);

console.log(`test-seller-price-keys-differential: ${pass} passed, ${fail} failed (${ROWS.length} rows, ${kept} prices kept, ${added} gained)`);
process.exit(fail ? 1 : 0);
