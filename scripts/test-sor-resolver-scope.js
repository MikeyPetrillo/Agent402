#!/usr/bin/env node
// Source guard for resolveExternalSeller (src/server.js): the proven-payTo map
// must be declared at FUNCTION scope, before the per-chain branches. It was a
// `var` inside the Base branch, so the Tempo and Algorand legs read
// `undefined.get(...)` after their live probe, the surrounding catch marked
// every candidate not-live, and both external legs silently resolved nothing
// (the offline router tests inject the resolver, so they could not see it;
// the first live Tempo SOR buy did, 2026-08-27).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";
const src = serverSource();
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const start = src.indexOf("async function resolveExternalSeller(");
ok(start > 0, "resolveExternalSeller is present");
// The function body ends at the next top-level declaration (its own closing
// brace is not the first "\n}\n" after the start: nested blocks close first).
const nextTop = src.slice(start + 1).search(/\n(?:async function|function|const|let|app\.|export) /);
const fn = src.slice(start, nextTop > 0 ? start + 1 + nextTop : start + 20000);
const decl = fn.indexOf("let provenPayToByOrigin = new Map()");
const branch = fn.indexOf('if (chain === "tempo")');
ok(decl > 0 && branch > 0 && decl < branch, "provenPayToByOrigin is declared at function scope BEFORE the chain branches");
ok(!/var provenPayToByOrigin/.test(fn), "no `var provenPayToByOrigin` inside a branch (the hoisted-undefined shape)");
ok(/provenPayToByOrigin = ev\.provenPayTo;/.test(fn), "the Base branch still assigns the proven-payTo evidence (from dispatchEvidence)");
ok((fn.match(/provenPayToByOrigin[?.]+get\(/g) || []).length >= 1, "the post-probe check still reads the map (so an undefined map would have been fatal on the non-Base legs)");
ok(/r\.unproven = true/.test(fn) && /Number\.isFinite\(gate\.inbound\)/.test(fn),
  "the Solana gate admits an UNPROVEN candidate only when the chain was readable (a count came back) and the quote is within the allowance");
ok(/resolved\.filter\(\(x\) => !x\.unproven\)\.length >= Math\.max\(1, limit\)/.test(fn), "only PROVEN candidates count toward the limit");
ok(/resolved\.sort\(\(a, b\) => \(a\.unproven \? 1 : 0\) - \(b\.unproven \? 1 : 0\)\)/.test(fn) && fn.indexOf("resolved.sort(") < fn.indexOf("resolved.splice("),
  "proven candidates are ordered before unproven ones, then the limit applies");
ok(/sellerRouteRefusedRecently\(r\.url, chain\)/.test(fn) && fn.indexOf("sellerRouteRefusedRecently(r.url, chain)") < fn.indexOf("let probe = isQueryMethod(probeMethod) ? await probeAt(r.url)"),
  "the resolve loop skips a ROUTE whose payment layer refused our payment on this chain BEFORE probing it (the memo x402-buyer writes after a chain-verified refusal)");
ok(!/sellerRefusedRecently\(r\.seller/.test(fn), "the resolver does not bench a whole origin for one route's refusals");
{
  const cand = readFileSync(new URL("../src/sor-candidates.js", import.meta.url), "utf8");
  ok(/resolved\.push\(resolvedCandidateOf\(r, /.test(fn) && /wire: r\.wire \|\| "x402"/.test(cand), "the resolved candidate carries its wire (a Tempo seller settles over MPP; the receipt said x402 before)");
}
// The model-list skip (2026-09-02): a chat seller whose readable model list
// lacks the requested model is skipped BEFORE the probe, and the model reaches
// the resolver from route-execute's params. Pinned from source because the
// offline router tests inject the resolver and cannot see the call site.
ok(/wantModel = null(?:, onlyUrl = null)?(?:, params = null)?(?:, catalogWaitMs = null)? \} = \{\}\)/.test(fn.slice(0, 280)), "resolveExternalSeller accepts wantModel");
ok(/served\.verdict === "not-served"/.test(fn) && fn.indexOf('served.verdict === "not-served"') < fn.indexOf("let probe = isQueryMethod(probeMethod) ? await probeAt(r.url)"),
  "a not-served verdict skips the candidate BEFORE probing it, and only that verdict skips (unknown never does)");
ok(fn.indexOf("sellerRouteRefusedRecently(r.url, chain)") < fn.indexOf("sellerServesModel(r.url, wantModel)"), "the refusal memo is consulted first (cheaper: no fetch)");
// A pinned endpoint is searched again by its own URL words when the task's
// wording leaves it outside the result window (2026-10-01: a planned,
// router-eligible gas seller read as "no seller matched"). Both legs search
// through routeRows, which retries only for a pinned URL that was missed.
ok(/const routeRows = async \(args\) =>/.test(fn) && /if \(!onlyUrl \|\| \(r\.results \|\| \[\]\)\.some\(\(x\) => sameUrl\(x\.url\)\)\) (?:return r;|\{ noteExcluded\(r\.categoryExcluded \|\| 0\); return r; \})/.test(fn) && (fn.match(/await routeRows\(\{ query: task/g) || []).length === 2 && !/await routeQueryAsync\(\{ query: task/.test(fn),
  "a pinned endpoint the wording missed is searched again by its own host and path (both legs)");
const rx = readFileSync(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
ok(/const wantModel = typeof input\.params\?\.model === "string"/.test(rx) && /limit: MAX_CANDIDATES(?: \+ extraCandidates)?, wantModel, params(?:, catalogWaitMs)?(?: \}|, \.\.\.\(target \? \{ onlyUrl: target \} : \{\}\) \})/.test(rx),
  "route-execute hands the params' model, and the params a GET seller's probe is bound to, to the resolver (a stable resolver with nothing feeding it would pass every other test here)");
// The GET probe asks for the URL the paid call will: the resolver and
// route-execute both build it with the one builder (src/bound-request-url.js),
// and the probe reads the bound URL, never the bare listing URL.
ok(/let probe = isQueryMethod\(probeMethod\) \? await probeAt\(r\.url\)\n\s*: await openAtSeller\([^\n]+\);\n\s*if \(isQueryMethod\(probeMethod\) && \(probe\.status === 400 \|\| probe\.status === 422\)\) \{/.test(fn)
  && /boundRequestUrl\(r\.url, \{ method: probeMethod, params: params \|\| \{\}, slug: r\.slug \}\)/.test(fn)
  && fn.indexOf("let probe = isQueryMethod(probeMethod) ? await probeAt(r.url)") < fn.indexOf("boundRequestUrl(r.url")
  && /const probeAt = \(u, timeoutMs = 6000, body = "\{\}"\) => sendRouterProbe\(u, \(\) => probePublicUrl\(u, \{/.test(fn) && (fn.match(/probePublicUrl\(/g) || []).length === 1,
  "the resolver probes a query seller's bare listing URL first, and only a bare 400 or 422 earns one probe at the bound URL (both through probePublicUrl)");
ok(/probe = await probeAt\(boundUrl, BOUND_PROBE_TIMEOUT_MS\)/.test(fn) && /const BOUND_PROBE_TIMEOUT_MS = 3000;/.test(src) && /const probeAt = \(u, timeoutMs = 6000, body = "\{\}"\) => sendRouterProbe\(/.test(fn) && /^\s+timeoutMs,$/m.test(fn),
  "the bound probe runs on its own 3 s timeout, half the bare probe's, so a 400 candidate adds at most 3 s before any payment");
ok(/extUrl = boundRequestUrl\(ext\.url, \{ method: extMethod, params, slug: ext\.slug, req \}\)/.test(rx) && !/new URLSearchParams\(\)/.test(rx),
  "route-execute pays a GET seller at the URL the same builder makes (no second query builder)");
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
