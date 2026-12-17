// key-fixture: the test-only tool the bring-your-own-key suites drive
// (src/upstream-key.js). It exists only while the UPSTREAM_KEY_TEST_FIXTURE
// seam is on, which src/test-seams.js never honors on a production boot, so
// no production catalog, listing or route carries it
// (scripts/test-upstream-key-fixture-off.js boots in production mode and
// proves the route is absent and no listed tool takes a key).
//
// It reads one item from a fixture host (UPSTREAM_KEY_FIXTURE_HOST, on the
// reserved .invalid TLD, so only a suite's stub ever answers it), with the
// buyer's key when its request carried one the gate applied, else with the
// stand-in for a server's own key (the UPSTREAM_KEY_FIXTURE_OWN_KEY seam), so
// a suite can prove the two are never sent together.
import { capByCeiling } from "../run-ceiling.js";
import { testSeam, testSeamOn } from "../test-seams.js";
import { upstreamKeyFor, runWithUpstreamKey, upstreamKeyRefusedError, upstreamKeySentence, UPSTREAM_KEY_FIXTURE_SLUG, UPSTREAM_KEY_FIXTURE_HOST } from "../upstream-key.js";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const ITEM_RE = /^[a-z0-9-]{1,40}$/;

async function readItem(item, buyerKey) {
  const headers = { Accept: "application/json" };
  const own = testSeam("UPSTREAM_KEY_FIXTURE_OWN_KEY");
  if (buyerKey) headers.Authorization = `Bearer ${buyerKey}`;
  else if (own) headers.Authorization = `Bearer ${own}`;
  const res = await fetch(`https://${UPSTREAM_KEY_FIXTURE_HOST}/items/${item}`, { headers, redirect: "error", signal: AbortSignal.timeout(capByCeiling(10_000)) });
  if (buyerKey && (res.status === 401 || res.status === 403)) throw upstreamKeyRefusedError(res.status, "Fixture upstream");
  if (res.status === 404) throw bad(`Item ${item} not found`, 404);
  if (!res.ok) throw bad(`Fixture upstream answered ${res.status}`, 502);
  const data = await res.json();
  return { item, value: data?.value ?? null, source: UPSTREAM_KEY_FIXTURE_HOST };
}

export function upstreamKeyFixtureTools() {
  if (!testSeamOn("UPSTREAM_KEY_TEST_FIXTURE")) return [];
  return [{
    route: `POST /api/${UPSTREAM_KEY_FIXTURE_SLUG}`,
    name: "Key fixture (test only)",
    slug: UPSTREAM_KEY_FIXTURE_SLUG,
    category: "data",
    price: "$0.005",
    bazaar: false,
    upstreamHosts: [UPSTREAM_KEY_FIXTURE_HOST],
    description: "Test fixture: reads one item from the fixture upstream. Unknown items return 404." + (upstreamKeySentence(UPSTREAM_KEY_FIXTURE_SLUG) ? ` ${upstreamKeySentence(UPSTREAM_KEY_FIXTURE_SLUG)}` : ""),
    tags: ["test"],
    discovery: {
      bodyType: "json",
      input: { item: "alpha" },
      inputSchema: { properties: { item: { type: "string", maxLength: 40, description: "Item id." } }, required: ["item"] },
      output: { example: { item: "alpha", value: 1, source: UPSTREAM_KEY_FIXTURE_HOST } },
    },
    handler: async (i, req) => {
      const item = typeof i?.item === "string" ? i.item.trim() : "";
      if (!ITEM_RE.test(item)) throw bad('"item" must be 1-40 of a-z, 0-9 and -');
      const key = upstreamKeyFor(req, UPSTREAM_KEY_FIXTURE_SLUG);
      return runWithUpstreamKey(key ? UPSTREAM_KEY_FIXTURE_SLUG : null, () => readItem(item, key), req);
    },
  }];
}
