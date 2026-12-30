// The two races between a scheduled re-check pass and the owner's own change
// to a seller's free preview link (src/seller-free-preview.js), run against
// whatever document the caller hands in: scripts/test-seller-free-preview.js
// runs them on a memory document and the file store, and
// scripts/test-seller-free-preview-pg.js on a real Postgres. Each answers
// true, or a text saying what was stored instead.

const START = Date.parse("2026-12-01T00:00:00Z");

/**
 * A pass holds a link that has failed for a week and, ahead of it, a link whose
 * check is slow. While that check reads, the owner (another process on the same
 * stored document) names a new link in place of the failing one. The pass must
 * not delete the new link.
 */
export async function forgetRace({ doc, createFreePreviewStore, minGapMs, keepMs, seller = "https://a.example" }) {
  let t = START, failing = false, release = null, began = null;
  // The slow link must be read before the failing one is forgotten. The pass reads
  // the least recently checked first and, on a tie, in stored key order: a file
  // keeps the order written, the database orders keys by length and then by
  // text. This name comes first under both.
  const K = "https://0.example";
  const pass = createFreePreviewStore({ doc, now: () => t, check: async (url) => { if (new URL(url).origin === K && began) { const w = new Promise((r) => { release = r; }); began(); await w; } return failing && url === `${seller}/old` ? { ok: false, errorCode: "free_preview_not_200", error: "x" } : { ok: true }; } });
  const owner = createFreePreviewStore({ doc, now: () => t, check: async () => ({ ok: true }) });
  await pass.set(K, `${K}/sample`, { listingReadAt: t });
  await pass.set(seller, `${seller}/old`, { listingReadAt: t });
  failing = true;
  t += minGapMs + 1000;
  await pass.recheckDue({ listing: () => ({ listed: true, readAt: t }) }); // the old link starts failing
  if (pass.get(seller)?.passing !== false) return "setup: the old link is not failing";
  t += keepMs + 1000; // a week on: the old link is due to be forgotten, and the slow link is read first
  const started = new Promise((r) => { began = r; });
  const run = pass.recheckDue({ listing: () => ({ listed: true, readAt: t }) });
  await started; began = null;
  await owner.refresh();
  if (owner.get(seller)?.url !== `${seller}/old`) { release(); await run; return "setup: the pass forgot the old link before the slow check, so nothing raced"; }
  const named = await owner.set(seller, `${seller}/new`, { listingReadAt: t });
  release(); await run;
  const stored = (await doc.read({ quiet: true })).body?.entries?.[seller];
  await pass.remove(K); await pass.remove(seller);
  return named.ok === true && stored?.url === `${seller}/new` && stored.passing === true ? true : `stored: ${JSON.stringify(stored || null)}`;
}

/**
 * A re-check of a link is reading when the owner, in another process, removes
 * the link (`change: "remove"`) or names a new one (`change: "replace"`). The
 * re-check's result must not bring the old link back.
 */
export async function recheckRace({ doc, createFreePreviewStore, minGapMs, change = "remove", seller = "https://a.example" }) {
  let t = START, release = null, began = null;
  const pass = createFreePreviewStore({ doc, now: () => t, check: async () => { if (began) { const w = new Promise((r) => { release = r; }); began(); await w; } return { ok: true }; } });
  const owner = createFreePreviewStore({ doc, now: () => t, check: async () => ({ ok: true }) });
  await pass.set(seller, `${seller}/one`, { listingReadAt: t });
  t += minGapMs + 1000;
  const started = new Promise((r) => { began = r; });
  const run = pass.recheckDue({ listing: () => ({ listed: true, readAt: t }) });
  await started; began = null;
  await owner.refresh();
  if (change === "remove") await owner.remove(seller); else await owner.set(seller, `${seller}/two`, { listingReadAt: t });
  release(); await run;
  const stored = (await doc.read({ quiet: true })).body?.entries?.[seller] || null;
  const mine = pass.get(seller);
  await owner.remove(seller);
  if (change === "remove") return stored === null && mine === null ? true : `stored: ${JSON.stringify(stored)}`;
  return stored?.url === `${seller}/two` && mine?.url === `${seller}/two` ? true : `stored: ${JSON.stringify(stored)}`;
}
