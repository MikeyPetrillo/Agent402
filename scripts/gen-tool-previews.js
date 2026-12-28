#!/usr/bin/env node
// Make the tool card previews (src/tool-previews.js) and commit them as
// src/generated/tool-previews.json.
//
//   node scripts/gen-tool-previews.js --write   regenerate the file
//   node scripts/gen-tool-previews.js --check   exit 1 when the committed file is stale
//
// It boots a local FREE_MODE server on port 0 and reads the catalog's own
// /api/pricing and /openapi.json. For each preview slug:
//   - a proof-of-work tool (pure CPU, no egress) is run on that local server
//     with its published example, and its answer is kept;
//   - any other tool reads the network (the weather tools read their forecast
//     provider, pdf-to-markdown fetches a PDF from a URL), so it is NOT run:
//     its preview is the answer its published example lists in the catalog
//     (the 200 example in /openapi.json, from the tool's discovery output).
// Nothing here calls an outside host. --check compares what each preview was
// made from (the example input, the source) and the answer's shape, so a
// changed example or answer shape fails scripts/test-tool-previews.js until
// the file is regenerated; a value that differs run to run does not.
import { fetchFullOpenapi } from "./lib/full-openapi.js";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { requestExampleOf } from "../src/openapi-request.js";
import { PREVIEW_SLUGS, TOOL_PREVIEWS_URL, answerShape } from "../src/tool-previews.js";

const HEADER_PARAMS = new Set(["Idempotency-Key", "X-Pow-Solution"]);

/** The published example input of one operation. */
export function exampleInputOf(op) {
  const body = requestExampleOf(op);
  if (body && body.example && typeof body.example === "object") return body.example;
  const out = {};
  for (const p of op?.parameters || []) {
    if (p.in !== "query" || HEADER_PARAMS.has(p.name) || p.example === undefined || p.example === null) continue;
    out[p.name] = p.example;
  }
  return out;
}

function pngSize(buf) {
  if (buf.length < 24 || buf.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Build every preview against a running server at `url`. */
export async function buildPreviews(url, { slugs = PREVIEW_SLUGS } = {}) {
  const pricing = await (await fetch(`${url}/api/pricing`)).json();
  const openapi = await fetchFullOpenapi(url);
  const bySlug = new Map((pricing.endpoints || []).map((e) => [e.slug, e]));
  const previews = {};
  const problems = [];
  for (const slug of slugs) {
    const e = bySlug.get(slug);
    if (!e) { problems.push(`${slug}: not in this server's catalog`); continue; }
    const op = openapi.paths?.[e.path]?.[String(e.method).toLowerCase()];
    if (!op) { problems.push(`${slug}: no ${e.method} ${e.path} in /openapi.json`); continue; }
    const input = exampleInputOf(op);
    const route = `${e.method} ${e.path}`;
    if (!e.computePayable) {
      const published = op.responses?.["200"]?.content?.["application/json"]?.example;
      if (!published || typeof published !== "object") { problems.push(`${slug}: reads the network and lists no published answer to show`); continue; }
      previews[slug] = { slug, route, source: "published-example", input, shape: answerShape(published), answer: published };
      continue;
    }
    const qs = new URLSearchParams(Object.entries(input).map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)])).toString();
    const r = e.method === "GET"
      ? await fetch(`${url}${e.path}${qs ? `?${qs}` : ""}`)
      : await fetch(`${url}${e.path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    const type = String(r.headers.get("content-type") || "").split(";")[0];
    if (r.status !== 200) { problems.push(`${slug}: its example answered ${r.status}`); continue; }
    if (/^image\/(png|jpeg)$/.test(type)) {
      const buf = Buffer.from(await r.arrayBuffer());
      const size = pngSize(buf) || {};
      previews[slug] = { slug, route, source: "run", input, shape: { contentType: type }, image: { dataUrl: `data:${type};base64,${buf.toString("base64")}`, width: 128, height: 128, pixels: size, alt: slug === "qr" && input.text ? `QR code for ${input.text}` : `Answer of ${slug}` } };
      continue;
    }
    const answer = await r.json();
    previews[slug] = { slug, route, source: "run", input, shape: answerShape(answer), answer };
  }
  return { previews, problems };
}

/** What differs between the committed previews and a fresh build: per slug,
 *  the route, the source, the example input and the answer's shape. */
export function comparePreviews(committed, fresh) {
  const diffs = [];
  const keys = new Set([...Object.keys(committed || {}), ...Object.keys(fresh || {})]);
  for (const slug of [...keys].sort()) {
    const a = committed?.[slug], b = fresh?.[slug];
    if (!a) { diffs.push(`${slug}: no committed preview`); continue; }
    if (!b) { diffs.push(`${slug}: committed but no longer built`); continue; }
    for (const f of ["route", "source", "input", "shape"]) {
      if (JSON.stringify(a[f]) !== JSON.stringify(b[f])) diffs.push(`${slug}: ${f} changed (${JSON.stringify(a[f]).slice(0, 120)} -> ${JSON.stringify(b[f]).slice(0, 120)})`);
    }
  }
  return diffs;
}

export function readCommitted() {
  try { return JSON.parse(readFileSync(TOOL_PREVIEWS_URL, "utf8")).previews || {}; } catch { return {}; }
}

export async function bootPreviewServer() {
  return bootServer({ stores: "tool-previews", env: { FREE_MODE: "true", REDIS_URL: "", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
}

async function main() {
  const write = process.argv.includes("--write");
  const srv = await bootPreviewServer();
  let built;
  try { built = await buildPreviews(srv.url); } finally { await srv.stop(); }
  if (built.problems.length) { console.error(`gen-tool-previews: ${built.problems.join("; ")}`); process.exit(1); }
  if (write) {
    const ordered = Object.fromEntries(PREVIEW_SLUGS.filter((s) => built.previews[s]).map((s) => [s, built.previews[s]]));
    writeFileSync(TOOL_PREVIEWS_URL, `${JSON.stringify({ note: "Generated by scripts/gen-tool-previews.js --write: proof-of-work tools run on a local FREE_MODE server, network tools from their published example answer.", previews: ordered }, null, 2)}\n`);
    console.log(`gen-tool-previews: wrote ${Object.keys(ordered).length} previews`);
    return;
  }
  const diffs = comparePreviews(readCommitted(), built.previews);
  if (diffs.length) { console.error(`gen-tool-previews: the committed previews are stale (run node scripts/gen-tool-previews.js --write):\n  ${diffs.join("\n  ")}`); process.exit(1); }
  console.log(`gen-tool-previews: ${Object.keys(built.previews).length} previews match their tools' examples`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().catch((e) => { console.error(e); process.exit(1); });
