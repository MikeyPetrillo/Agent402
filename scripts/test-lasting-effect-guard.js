#!/usr/bin/env node
// Every tool whose run leaves an effect after its answer is on the
// lasting-effect list (src/lasting-effect-slugs.js), which keeps it out of
// batches, implicit replays, forgiven hang-ups, first-call allowances, MPP
// sessions and keep-alive buys. The settlement-accounting review's F3:
// testnet-fund (a faucet drip sent before the answer, from an allowance the
// server shares with every caller) was missing, so a batch could drip it
// many times on one payment.
//
// The guard reads each tool definition in src/tools/ and finds the effect
// sinks its code reaches: a faucet or onramp-session POST, a chain write
// (writeContract, sendTransaction, sendRawTransaction), or a write to a kept
// store (webhook and alert registrations, the form inbox, sale feedback,
// attestations). A helper (a top-level function or const outside any tool
// definition) whose body reaches a sink, or another such helper, is a sink
// too, across every kit, so a handler a shared factory builds
// (makePriceWebhookHandler) is seen through it. A slug with a sink must be on
// the list or named in REVIEWED below with the reason its effect ends with
// the answer.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { LASTING_EFFECT_SLUG_LIST, hasLastingEffect } from "../src/lasting-effect-slugs.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// Reviewed: a sink reached, and the effect ends with the answer.
const REVIEWED = Object.freeze({
  "onramp-link": "mints a single-use checkout session: the answer is the link, an unused session expires on its own, and nothing moves unless a person completes the purchase on the provider's page (own-origin only, refused by batch, /ref, /aws and the router)",
});

const CALL_SINK = /cdpFetch\(\s*"POST"\s*,\s*"[^"]*\/(?:faucet|onramp\/sessions)"|\b(?:writeContract|sendTransaction|sendRawTransaction)\s*\(/;
const STORE_SINK = /\b(?:priceWebhooks|coinAlerts|policyAlerts|formInboxes|recordSaleFeedback|setAttestation)\b/;
const strip = (src) => src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
const DECL = /^(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=)/gm;
const escapeRe = (s) => s.replace(/[$]/g, "\\$");
/** Top-level declarations of a file: [{ name, body }] (catalog arrays left out). */
function declsOf(code) {
  const at = [...code.matchAll(DECL)].map((m) => ({ name: m[1] || m[2], index: m.index }));
  return at.map((d, i) => ({ name: d.name, body: code.slice(d.index, at[i + 1]?.index ?? code.length) })).filter((d) => !/^\s*route:\s*/m.test(d.body));
}
function sinkIn(text, names) {
  const call = CALL_SINK.exec(text) || STORE_SINK.exec(text);
  if (call) return call[0].slice(0, 60);
  for (const n of names) if (new RegExp(`\\b${escapeRe(n)}\\b`).test(text)) return `${n}()`;
  return null;
}
/** Every helper name in one file that reaches a sink, given the sink names
 *  it imports from other kits. */
function sinkNamesOf(src, imported = new Set()) {
  const decls = declsOf(strip(src));
  const names = new Set(imported);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of decls) if (!names.has(d.name) && sinkIn(d.body.slice(d.body.indexOf("=") + 1), names)) { names.add(d.name); grew = true; }
  }
  return names;
}
/** The names a file imports from the kits in `exported` (file -> sink names). */
function importedSinks(src, exported) {
  const out = new Set();
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/([\w-]+\.js)"/g)) {
    const from = exported.get(m[2]);
    if (!from) continue;
    for (const part of m[1].split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (orig && from.has(orig)) out.add((alias || orig).trim());
    }
  }
  return out;
}
/** [{ slug, sink }] for every tool definition in `src` that reaches a sink. */
function sinkSlugsOf(src, names = sinkNamesOf(src), consts = new Map()) {
  const code = strip(src);
  const local = new Map([...consts, ...[...code.matchAll(/(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*"([a-z0-9-]+)"/g)].map((m) => [m[1], m[2]])]);
  const starts = [...code.matchAll(/^\s*route:\s*/gm)].map((m) => m.index);
  const out = [];
  starts.forEach((at, i) => {
    const chunk = code.slice(at, starts[i + 1] ?? code.length);
    const m = /^\s*slug:\s*(?:"([a-z0-9-]+)"|([A-Z][A-Z0-9_]*))/m.exec(chunk);
    const slug = m ? (m[1] || local.get(m[2])) : null;
    if (!slug) return;
    const sink = sinkIn(chunk, names);
    if (sink) out.push({ slug, sink });
  });
  return out;
}

const DIR = fileURLToPath(new URL("../src/tools/", import.meta.url));
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const kits = readdirSync(DIR).filter((n) => n.endsWith(".js")).map((f) => ({ f, src: readFileSync(join(DIR, f), "utf8") }));
// Sink names per kit, each seeded with the sink names it imports from another
// kit, to a fixpoint across kits.
const exported = new Map();
for (let grew = true; grew;) {
  grew = false;
  for (const k of kits) {
    const names = sinkNamesOf(k.src, importedSinks(k.src, exported));
    if (!exported.has(k.f) || exported.get(k.f).size !== names.size) { exported.set(k.f, names); grew = true; }
  }
}
// Slug constants a kit imports (PRICE_WEBHOOK_SLUG from ../price-webhooks.js).
const consts = new Map();
for (const f of readdirSync(SRC).filter((n) => n.endsWith(".js"))) {
  for (const m of readFileSync(join(SRC, f), "utf8").matchAll(/export\s+const\s+([A-Z][A-Z0-9_]*_SLUG)\s*=\s*"([a-z0-9-]+)"/g)) consts.set(m[1], m[2]);
}
const found = [];
for (const { f, src } of kits) for (const r of sinkSlugsOf(src, exported.get(f), consts)) found.push({ ...r, file: f });

const missing = found.filter((r) => !hasLastingEffect(r.slug) && !Object.hasOwn(REVIEWED, r.slug));
ok(missing.length === 0, `every tool that reaches an effect sink is on the lasting-effect list or reviewed (${missing.map((r) => `${r.slug} in ${r.file}: ${r.sink}`).join("; ") || "none missing"})`);
ok(found.some((r) => r.slug === "testnet-fund") && hasLastingEffect("testnet-fund"), "testnet-fund reaches the faucet and is on the list");
ok(found.some((r) => r.slug === "onramp-link") && !hasLastingEffect("onramp-link"), "onramp-link reaches the onramp session and is reviewed, not listed");
const expected = ["price-webhook", "coin-alert", "policy-alert", "form-inbox", "feedback", "attest"];
ok(expected.every((s) => found.some((r) => r.slug === s)), `the registration, feedback and attestation tools are seen through their stores (${expected.filter((s) => !found.some((r) => r.slug === s)).join(", ") || "all seen"})`);
const stale = Object.keys(REVIEWED).filter((s) => !found.some((r) => r.slug === s));
ok(stale.length === 0, `every reviewed slug still reaches a sink (${stale.join(", ") || "none stale"})`);
// Controls: the scan sees a new sink, through a helper too, and leaves a
// read-only tool alone.
const fake = 'export const T = [{\n  route: "POST /api/drip-more",\n  slug: "drip-more",\n  handler: async () => cdpFetch("POST", "/platform/v2/evm/faucet", {}),\n}, {\n  route: "GET /api/read-only",\n  slug: "read-only",\n  handler: async () => cdpFetch("POST", "/platform/v2/data/query/run", {}),\n}];';
const seen = sinkSlugsOf(fake).map((r) => r.slug);
ok(seen.join() === "drip-more", `control: a new faucet tool is caught and a query tool is not (${seen.join()})`);
const helper = 'function makeIt() { return () => coinAlerts.add(1); }\nexport const T = [{\n  route: "POST /api/x",\n  slug: "via-helper",\n  handler: makeIt(),\n}];';
const viaHelper = sinkSlugsOf(helper).map((r) => r.slug);
ok(viaHelper.join() === "via-helper", `control: a tool whose handler a helper builds is seen through the helper (${viaHelper.join()})`);
ok(LASTING_EFFECT_SLUG_LIST.length === new Set(LASTING_EFFECT_SLUG_LIST).size, "the list has no repeats");
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
