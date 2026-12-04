// The status page, its JSON and probe intake, and the tollbooth page.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import express from "express";
import { svmBuyerStatus } from "../solana-buyer.js";
import { getStats } from "../stats.js";
import { recordProbes } from "../status-store.js";
import { statusPage, statusSnapshot } from "../status.js";
import { tempoBuyerStatus } from "../tempo-buyer.js";
import { tollboothLandingPage } from "../tollbooth-landing.js";
import { gatewayCreditsStatus } from "../tools/llm-gateway-kit.js";
import { upstreamBuyerStatus } from "../upstream-buyer-status.js";
import { avmBuyerStatus } from "../x402-buyer.js";

export function registerStatusPages(app, ctx) {
const { BASE_URL, CATALOG, NETWORK, TOOL_PRICES, WALLET_ADDRESS, WALLET_ENS, dropSurface, htmlCache, memoSurface, statusProbeAuthed, surfaceMemo } = ctx;
// @inline-begin
// Status page. The availability history comes from externally-observed probes
// (src/status-store.js); the live bucket reads are self-reported and labelled
// as such on the page. Cheap enough to render per request — every query is an
// indexed read over one small local table.
async function statusLive() {
  try {
    const [gateway, upstreamBuyer, upstreamBuyerAvm, upstreamBuyerTempo, upstreamBuyerSvm] = await Promise.all([
      gatewayCreditsStatus(), upstreamBuyerStatus(), avmBuyerStatus(), tempoBuyerStatus(), svmBuyerStatus().catch(() => null),
    ]);
    return { gateway: gateway?.status || null, upstreamBuyer: upstreamBuyer?.status || null, upstreamBuyerAvm: upstreamBuyerAvm?.status || null, upstreamBuyerTempo: upstreamBuyerTempo?.status || null, upstreamBuyerSvm: upstreamBuyerSvm?.status || null };
  } catch { return {}; }
}
// One status snapshot per 30 s for /status, /api/status and /api/reliability
// (~170 ms per build on 30 days of probes, polled by our own observers); a new
// probe write drops it so the next read reflects the observation at once.
async function cachedStatusSnapshot() {
  const hit = surfaceMemo.get("status:snapshot");
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  const live = await statusLive();
  return memoSurface("status:snapshot", 0, () => statusSnapshot({ baseUrl: BASE_URL, live }));
}
app.get("/status", async (_req, res) => {
  const stats = getStats({ wallet: WALLET_ADDRESS, walletName: WALLET_ENS, network: NETWORK, toolCount: Object.keys(CATALOG).length, baseUrl: BASE_URL, prices: TOOL_PRICES });
  const snap = await cachedStatusSnapshot();
  htmlCache(res, 60, 300).send(statusPage(BASE_URL, stats, snap));
});
app.get("/api/status", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60").json(await cachedStatusSnapshot());
});
// Probe intake. Authenticated because it writes the record that /status is
// built from — an open endpoint would let anyone forge our uptime history.
// Accepts the probe-only STATUS_PROBE_TOKEN (see statusProbeAuthed) as well as
// the operator token, so an observer on another platform need not hold a
// credential that also reaches /__operator/refunds/update and friends.
app.post("/api/status/probe", express.json({ limit: "256kb" }), (req, res) => {
  if (!statusProbeAuthed(req)) return res.status(404).json({ error: "Not found" });
  dropSurface("status:");
  const body = req.body || {};
  const rows = [];
  const push = (component, ok, detail, ts, url) => {
    const t = Number(ts ?? body.ts ?? Date.now());
    if (!Number.isFinite(t) || !component) return;
    rows.push({ ts: t, source: String(body.source || "heartbeat"), component: String(component), ok: !!ok, detail: detail || null, url: url || body.url || null });
  };
  if (Array.isArray(body.probes)) {
    for (const p of body.probes.slice(0, 5000)) push(p.component, p.ok, p.detail, p.ts, p.url);
  } else if (body.components && typeof body.components === "object") {
    for (const [k, v] of Object.entries(body.components)) {
      const ok = typeof v === "object" ? !!v.ok : !!v;
      push(k, ok, typeof v === "object" ? v.detail : null, body.ts, body.url);
    }
  }
  const written = recordProbes(rows);
  res.json({ ok: true, received: rows.length, written });
});
app.get("/tollbooth", (_req, res) => htmlCache(res, 300, 900).send(tollboothLandingPage(BASE_URL)));
// The hosted tollbooth pages are retired: both URLs move to the self-hosted
// product page, and the intake answers 410 without reading, storing or sending
// anything. The rows it stored are deleted at boot (src/leads-db.js).
for (const retired of ["/tollbooth/cloud", "/tollbooth/waitlist"]) {
  app.get(retired, (_req, res) => res.redirect(301, "/tollbooth"));
}
app.post("/api/tollbooth/waitlist", (_req, res) => {
  res.status(410).json({ ok: false, error: "gone", message: "The tollbooth waitlist is closed. agent402-tollbooth is open source and self-hosted: see /tollbooth.", see: "/tollbooth" });
});
// @inline-end
return { cachedStatusSnapshot };
}
