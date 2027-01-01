// Test preload: answers the food product database's read for one fixed code
// with a canned product, so a booted server can run the barcode-lookup curl a
// guide prints to a 200 with no call to the outside database (CI never reads
// it). Every other request goes to the real fetch untouched.
//
// Loaded with `node --import ./scripts/lib/product-lookup-stub-preload.js src/server.js`
// by scripts/test-buyer-question-guides.js.
const realFetch = globalThis.fetch;
export const STUB_PRODUCT_CODE = "737628064502";
const PRODUCT_URL = `https://world.openfoodfacts.org/api/v2/product/${STUB_PRODUCT_CODE}.json`;
export const STUB_PRODUCT = { product_name: "Thai peanut noodle kit", brands: "Simply Asia", categories: "Meals", quantity: "155 g", nutrition_grades: "d", countries: "United States" };
globalThis.fetch = async function stubbedProductLookup(input, init) {
  const url = typeof input === "string" ? input : input?.url || String(input);
  if (url === PRODUCT_URL || url.startsWith(`${PRODUCT_URL}?`)) return new Response(JSON.stringify({ code: STUB_PRODUCT_CODE, status: 1, product: STUB_PRODUCT }), { status: 200, headers: { "content-type": "application/json" } });
  return realFetch(input, init);
};
