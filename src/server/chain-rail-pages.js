// The Stellar and Algorand marketplace pages: each rail's receipt strip and
// 30-day activity scan, cached, and the /stellar and /algorand routes.
//
// Moved from src/server.js. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js. The two activity maps are handed back for the
// memory-store registrations server.js makes below the call.
import { stellarRail, stellarActivity, algorandRail, algorandActivity } from "../revenue-live.js";
import { CHAIN_PAGES } from "../market-page.js";
import { railNotOffered } from "../rails.js";
import { operatorNoticePage } from "../operator-pages.js";
import { stellarPage, stellarSellers } from "../stellar-page.js";
import { algorandPage, algorandSellers } from "../algorand-page.js";

export function registerChainRailPages(app, ctx) {
const { BASE_URL, chainPageExtras, chainPayable, getIndexSnapshot, hostEntryFigures, htmlCache, labelledSnapshotAsync, memoSurfaceAsync, sendErrorPage, sendAdPage, urlHostOf } = ctx;
// @inline-begin
// /stellar's receipt strip reuses stellarRail with the same 60s cache
// discipline the /revenue page applies: a public page must not turn every
// request into Horizon fetches (rate-limits shared with the revenue ledger).
const STELLAR_RAIL_TTL_MS = 60_000;
let stellarRailCache = { at: 0, value: null };
let stellarRailInFlight = null;
async function getStellarRailCached() {
  if (Date.now() - stellarRailCache.at < STELLAR_RAIL_TTL_MS) return stellarRailCache.value;
  if (!stellarRailInFlight) {
    stellarRailInFlight = (async () => {
      try {
        const r = await stellarRail((process.env.STELLAR_WALLET_ADDRESS || "").trim());
        stellarRailCache = { at: Date.now(), value: r && !r.error ? r : null };
      } catch {
        stellarRailCache = { at: Date.now(), value: null };
      } finally {
        stellarRailInFlight = null;
      }
    })();
  }
  await stellarRailInFlight;
  return stellarRailCache.value;
}
// 30-day activity scan (Transactions/Volume/Buyers cards): pages Horizon
// harder than the receipt strip, so a longer 10-min cache, keyed per wallet:
// /stellar?seller=<host> switches the scan to that seller's advertised
// Stellar payTo. Wallets only ever come from the index snapshot (strkey-
// validated there AND re-checked here), never from user input, so the
// selector can't be used to make Horizon fetch arbitrary paths. The map is
// bounded by the known-seller count; a failed scan caches null and the
// section renders its honest "unavailable" line rather than zeros.
const STELLAR_ACTIVITY_TTL_MS = 10 * 60_000;
const STELLAR_STRKEY_RE = /^G[A-Z2-7]{55}$/;
const stellarActivityByWallet = new Map(); // wallet -> { at, value, inFlight }
async function getStellarActivityFor(wallet) {
  if (!wallet || !STELLAR_STRKEY_RE.test(wallet)) return null;
  if (stellarActivityByWallet.size > 500) stellarActivityByWallet.clear(); // safety sweep
  let entry = stellarActivityByWallet.get(wallet);
  if (entry && !entry.inFlight && Date.now() - entry.at < STELLAR_ACTIVITY_TTL_MS) return entry.value;
  if (!entry || !entry.inFlight) {
    entry = entry || { at: 0, value: null, inFlight: null };
    stellarActivityByWallet.set(wallet, entry);
    entry.inFlight = (async () => {
      try {
        const a = await stellarActivity(wallet);
        entry.at = Date.now();
        entry.value = a && !a.error ? a : null;
      } catch {
        entry.at = Date.now();
        entry.value = null;
      } finally {
        entry.inFlight = null;
      }
    })();
  }
  await entry.inFlight;
  return entry.value;
}
// The Stellar x402 marketplace: the index snapshot filtered to the Stellar
// rail, plus live settlement receipts. stellarRail is best-effort (6s Horizon
// timeouts internally); a flake renders the honest "unavailable" line.
app.get("/stellar", async (req, res) => {
  if (railNotOffered(CHAIN_PAGES.stellar.caip2)) return htmlCache(res, 300, 900).send(operatorNoticePage(BASE_URL, "chain", { path: "/stellar", name: "Stellar" }));
  const build = async (seller) => {
    const snapshot = getIndexSnapshot();
    const sellers = stellarSellers(snapshot);
    const q = String(seller || "").toLowerCase().slice(0, 253);
    const picked = (q && sellers.find((s) => !s.local && urlHostOf(s.homepage || s.origin) === q)) || sellers.find((s) => s.local) || null;
    const selfWallet = (process.env.STELLAR_WALLET_ADDRESS || "").trim();
    const wallet = picked && !picked.local ? picked.stellarWallet : selfWallet;
    const [rail, activity] = await Promise.all([getStellarRailCached(), getStellarActivityFor(wallet)]);
    const selectedSeller = picked
      ? { local: !!picked.local, host: picked.local ? null : urlHostOf(picked.homepage || picked.origin), name: picked.displayName || null }
      : null;
    const html = stellarPage(BASE_URL, { snapshot: await labelledSnapshotAsync(snapshot), rail, activity, selectedSeller, stellarWallet: selfWallet || undefined, host: hostEntryFigures("stellar"), payable: chainPayable("stellar"), ...chainPageExtras("stellar") });
    // Missing a chain read, the page is kept 2 s at most, not a minute.
    return { html, partial: !rail || !activity };
  };
  try {
    if (req.query.seller) return htmlCache(res, 120, 600).send((await build(req.query.seller)).html);
    // The plain page is one shared build a minute, as /base is.
    const { html } = await memoSurfaceAsync("market:stellar", 60_000, () => build(""));
    sendAdPage(req, res, html, "chain", { network: CHAIN_PAGES.stellar.caip2 });
  } catch (e) {
    sendErrorPage(res, 500);
  }
});
// /algorand's receipt strip reuses algorandRail with the same 60s cache
// discipline /stellar applies: a public page must not turn every request
// into indexer/algod fetches.
const ALGORAND_RAIL_TTL_MS = 60_000;
let algorandRailCache = { at: 0, value: null };
let algorandRailInFlight = null;
// Resolve `p`, or `fallback()` once `ms` passes; `p` keeps running either way.
const ALGORAND_PAGE_WAIT_MS = Number(process.env.ALGORAND_PAGE_WAIT_MS || 8000);
function withinMs(p, ms, fallback) {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((resolve) => { t = setTimeout(() => resolve(fallback()), ms); t.unref?.(); }),
  ]);
}
async function getAlgorandRailCached() {
  if (Date.now() - algorandRailCache.at < ALGORAND_RAIL_TTL_MS) return algorandRailCache.value;
  if (!algorandRailInFlight) {
    algorandRailInFlight = (async () => {
      try {
        const r = await algorandRail((process.env.ALGORAND_WALLET_ADDRESS || "").trim());
        algorandRailCache = { at: Date.now(), value: r && !r.error ? r : null };
      } catch {
        algorandRailCache = { at: Date.now(), value: null };
      } finally {
        algorandRailInFlight = null;
      }
    })();
  }
  await algorandRailInFlight;
  return algorandRailCache.value;
}
// 30-day activity scan (Transactions/Volume/Buyers cards): pages the
// indexer harder than the receipt strip, so a longer 10-min cache, keyed per
// wallet: /algorand?seller=<host> switches the scan to that seller's
// advertised Algorand payTo. Wallets only ever come from the index snapshot
// (strkey-validated there AND re-checked here), never from user input, so
// the selector can't be used to make the indexer fetch arbitrary paths. The
// map is bounded by the known-seller count; a failed scan caches null and
// the section renders its honest "unavailable" line rather than zeros.
const ALGORAND_ACTIVITY_TTL_MS = 10 * 60_000;
const ALGORAND_STRKEY_RE = /^[A-Z2-7]{58}$/;
const algorandActivityByWallet = new Map(); // wallet -> { at, value, inFlight }
async function getAlgorandActivityFor(wallet) {
  if (!wallet || !ALGORAND_STRKEY_RE.test(wallet)) return null;
  if (algorandActivityByWallet.size > 500) algorandActivityByWallet.clear(); // safety sweep
  let entry = algorandActivityByWallet.get(wallet);
  if (entry && !entry.inFlight && Date.now() - entry.at < ALGORAND_ACTIVITY_TTL_MS) return entry.value;
  if (!entry || !entry.inFlight) {
    entry = entry || { at: 0, value: null, inFlight: null };
    algorandActivityByWallet.set(wallet, entry);
    entry.inFlight = (async () => {
      try {
        const a = await algorandActivity(wallet);
        entry.at = Date.now();
        entry.value = a && !a.error ? a : null;
      } catch {
        entry.at = Date.now();
        entry.value = null;
      } finally {
        entry.inFlight = null;
      }
    })();
  }
  await entry.inFlight;
  return entry.value;
}
// The Algorand x402 marketplace: the index snapshot filtered to the
// Algorand rail, plus live settlement receipts. algorandRail is best-effort
// (6s timeouts internally); a flake renders the honest "unavailable" line.
app.get("/algorand", async (req, res) => {
  if (railNotOffered(CHAIN_PAGES.algorand.caip2)) return htmlCache(res, 300, 900).send(operatorNoticePage(BASE_URL, "chain", { path: "/algorand", name: "Algorand" }));
  const build = async (seller) => {
    const snapshot = getIndexSnapshot();
    const sellers = algorandSellers(snapshot);
    const q = String(seller || "").toLowerCase().slice(0, 253);
    const picked = (q && sellers.find((s) => !s.local && urlHostOf(s.homepage || s.origin) === q)) || sellers.find((s) => s.local) || null;
    const selfWallet = (process.env.ALGORAND_WALLET_ADDRESS || "").trim();
    const wallet = picked && !picked.local ? picked.algorandWallet : selfWallet;
    // The indexer can stall; the page never waits on it past ALGORAND_PAGE_WAIT_MS.
    // The scans keep running and fill their caches; this render shows the last
    // good value, or the honest "unavailable" line when there is none yet.
    const [rail, activity] = await Promise.all([
      withinMs(getAlgorandRailCached(), ALGORAND_PAGE_WAIT_MS, () => algorandRailCache.value ?? null),
      withinMs(getAlgorandActivityFor(wallet), ALGORAND_PAGE_WAIT_MS, () => algorandActivityByWallet.get(wallet)?.value ?? null),
    ]);
    const selectedSeller = picked
      ? { local: !!picked.local, host: picked.local ? null : urlHostOf(picked.homepage || picked.origin), name: picked.displayName || null }
      : null;
    const html = algorandPage(BASE_URL, { snapshot: await labelledSnapshotAsync(snapshot), rail, activity, selectedSeller, algorandWallet: selfWallet || undefined, host: hostEntryFigures("algorand"), payable: chainPayable("algorand"), ...chainPageExtras("algorand") });
    // Missing a chain read, the page is kept 2 s at most, not a minute.
    return { html, partial: !rail || !activity };
  };
  try {
    if (req.query.seller) return htmlCache(res, 120, 600).send((await build(req.query.seller)).html);
    // The plain page is one shared build a minute, as /base is.
    const { html } = await memoSurfaceAsync("market:algorand", 60_000, () => build(""));
    sendAdPage(req, res, html, "chain", { network: CHAIN_PAGES.algorand.caip2 });
  } catch (e) {
    sendErrorPage(res, 500);
  }
});
// @inline-end
return { stellarActivityByWallet, algorandActivityByWallet };
}
