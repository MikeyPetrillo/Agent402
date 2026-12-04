#!/usr/bin/env node
// Store an image for the server's post queue (src/tweet-images.js): sends a
// local PNG or JPEG to POST /__operator/tweet-images/<id>. Posts nothing.
//
//   AGENT402_OPERATOR_TOKEN=... node scripts/tweet-image.js <file> <id>
//
// The token is read from the environment and never printed. TARGET_URL names
// another server (https, or a local one).
import { readFileSync } from "node:fs";

const [file, id] = process.argv.slice(2);
const token = process.env.AGENT402_OPERATOR_TOKEN || "";
const fail = (m) => { console.error(m); process.exit(1); };
if (!file || !id) fail("usage: node scripts/tweet-image.js <file> <id>");
if (!token) fail("AGENT402_OPERATOR_TOKEN is not set");
let target;
try { target = new URL(`/__operator/tweet-images/${encodeURIComponent(id)}`, process.env.TARGET_URL || "https://agent402.tools"); } catch { fail("TARGET_URL is not a URL"); }
if (target.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(target.hostname)) fail("the token is sent over https only");
let bytes;
try { bytes = readFileSync(file); } catch (e) { fail(`cannot read ${file} (${e.code})`); }
let res;
try {
  // A redirect is refused: the token goes to the named server only.
  res = await fetch(target, { method: "POST", redirect: "error", headers: { "X-Operator-Token": token, "Content-Type": "application/octet-stream" }, body: bytes, signal: AbortSignal.timeout(120_000) });
} catch (e) { fail(`could not reach ${target.host} (${e?.cause?.code || e?.name})`); }
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.ok) fail(`not stored: HTTP ${res.status} ${res.status === 404 ? "(is the token right?)" : body.error || ""}`);
console.log(`stored ${body.id}: ${body.type}, ${body.bytes} bytes`);
