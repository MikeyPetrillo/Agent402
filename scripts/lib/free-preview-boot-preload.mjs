// Preload for scripts/test-seller-free-preview.js's booted success path
// (node --import): the server under test reads one seller, and that seller is
// a local http server of the test's, since the guarded fetcher refuses a
// local address. It stands in for the three reads a register call with a free
// preview makes (the owner-proof marker, the preview check, and the re-read
// of the listing's documents) and seeds the seller's listing.
// FREE_PREVIEW_TEST_SELLER names the seller's origin and
// FREE_PREVIEW_TEST_PORT the local port that answers for it.
import { __setMarkerFetchForTest, __setCrawlFetchForTest, __setProbeFetchForTest, __testSeedCache } from "../../src/x402-index.js";
import { __setFreePreviewFetchForTest } from "../../src/seller-free-preview.js";

const seller = process.env.FREE_PREVIEW_TEST_SELLER, port = Number(process.env.FREE_PREVIEW_TEST_PORT);
if (!seller || !(port > 0 && port < 65536)) throw new Error("free-preview-boot-preload needs FREE_PREVIEW_TEST_SELLER and FREE_PREVIEW_TEST_PORT");
const toLocal = (url) => { const u = new URL(url); if (u.origin !== seller) throw new Error(`unexpected read of ${u.origin}`); return `http://127.0.0.1:${port}${u.pathname}${u.search}`; };
// The marker read checks that the answer came from the origin it asked, so the answer keeps the asked address.
__setMarkerFetchForTest(async (url) => { const r = await fetch(toLocal(url), { redirect: "manual" }); const body = await r.text(); return { ok: r.ok, status: r.status, url: String(url), text: async () => body }; });
__setFreePreviewFetchForTest((url, opts = {}) => fetch(toLocal(url), { redirect: "manual", signal: opts.signal }));
// The listing's own documents, read from the same local seller, answered in the guarded fetcher's shape.
__setCrawlFetchForTest(async (url) => {
  const r = await fetch(toLocal(url), { redirect: "manual" });
  if (!r.ok) throw Object.assign(new Error(`upstream answered ${r.status}`), { statusCode: 422, upstreamStatus: r.status });
  return { html: await r.text(), finalUrl: String(url), status: r.status, contentType: r.headers.get("content-type") || "" };
});
__setProbeFetchForTest(async () => { throw new Error("no probe in this test"); });
const seed = () => __testSeedCache([[seller, { manifest: { name: "preview test seller", homepage: seller }, openapiSummary: null, tools: [{ seller, method: "POST", route: "/api/ocr", slug: "ocr", name: "ocr", description: "ocr a thing", category: "vision", tags: ["ocr"], price: 0.003, networks: ["eip155:8453"] }], fetchedAt: Date.now(), error: null, history: [1, 1, 1, 1, 1] }]]);
seed();
// The server's warm start may replace the cache it loads; the seller is put back once it has settled.
setTimeout(seed, 1500).unref();
