#!/usr/bin/env node
// Live guard for the gateway's model tables. Network test (public OpenRouter
// catalog, no key): fails the model-drift workflow (every 6 hours) when a model id we ADVERTISE or FAIL OVER TO no
// longer exists upstream, when MODEL_COST underestimates a live price
// inside a flat tier's max_price bound, when too few of a model's endpoints fit
// under the row the metered tier sends as max_price, when a MODEL_COST row sits more than 15%
// above the dearest live endpoint of every servable model it owns (stale high),
// or when an endpoint bills a higher long-context price (pricing.overrides,
// from a prompt size on) that the row's `tiers` do not cover for a prompt the
// tier can admit.
//
// Why: the stale-id class has bitten three times - gemini-2.0-flash(-lite)
// vanished while leading every auto band (2026-08-04, a failed round-trip per
// routed call), ministral-3b/8b were renamed and claude-3.5-haiku left while
// still advertised on /v1/models, and the TTS chain carried zyphra/zonos with
// ZERO endpoints (2026-08-19, a wasted round-trip on every walk past link 3).
// Each was found by a human reading the live catalog. This reads it every 6 hours (.github/workflows/model-drift.yml, which opens an issue).
//
// It FAILS on network error rather than skipping: a skipped guard is the same
// silent green that let every one of those ship.
//
// Exit codes (scripts/lib/model-drift-result.js): 0 clean, 3 when the ONLY
// failing assertion is rule 4b's stale-high one (it prints the fixed line
// guard-result=stale-high-only), 1 for any other failure. A stale-high row
// moves with every upstream repricing, so the workflow pages on exit 3 only
// when the previous run also ended stale high only; every other failure,
// including a row UNDER the live price, pages on the first run.
//
// Rule 4b grades against the dearest price seen over STALE_HIGH_WINDOW_DAYS,
// not this read alone, when MODEL_DRIFT_OWNED_HISTORY names the file the
// workflow carries between runs (scripts/lib/cost-row-drift.js gradeOverWindow):
// a provider that leaves a model's endpoint list for a few days no longer
// turns a correct row stale high. Unset, it grades this read alone.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf, minOf } from "./lib/spread-safe.js";
import { readFileSync, writeFileSync } from "node:fs";
import {
  TIERS, priorityFactorFor, AUTO_RANKINGS, SPEECH_MODELS, RETIRING_MODELS, retirementPending, flexModelIds, reasoningRows, reasoningRowMatches, costFor, tierFor, tierAllows, STEALTH_MODEL_IDS, modelsList, PRIORITY_PRICE_FACTOR,
  IMAGES_MODEL, AVAILABILITY_SUCCESSORS, MARGIN, PREFIX_CANONICAL, advertisedPrefixes, retiringModel, meteredRowFit, flatRowFit, priceSortFor, priceSortEntry, directMapGaps,
} from "../src/tools/llm-gateway-kit.js";
import { meterMarkup } from "../src/gateway-meter.js";
import { IMAGE_TIERS, IMAGES_FAST_TOOLS } from "../src/tools/llm-images-fast-kit.js";
import { LLM_GATEWAY_TOOLS } from "../src/tools/llm-gateway-kit.js";
import { LLM_MESSAGES_TOOLS } from "../src/tools/llm-messages-kit.js";
import { LLM_RESPONSES_TOOLS } from "../src/tools/llm-responses-kit.js";
import { LLM_GEMINI_TOOLS } from "../src/tools/llm-gemini-kit.js";
import { LLM_CONTEXT_TOOLS } from "../src/tools/llm-context-kit.js";
import { LLM_TOOLS } from "../src/tools/llm-kit.js";
import { PRIMARY_PREFERENCE } from "../openclaw/models.js";
import { upstreamCosts } from "../src/upstream-costs.js";
import { DOMAIN_AUDIT_MODELS } from "../src/tools/domain-audit-kit.js";
import { DOSSIER_MODELS } from "../src/tools/dossier-kit.js";
import { FILING_MODELS } from "../src/tools/filing-watch-kit.js";
import { FUND_MODELS } from "../src/tools/fund-report-kit.js";
import { INSIDER_MODELS } from "../src/tools/insider-flow-kit.js";
import { LINKEDIN_MODELS } from "../src/tools/linkedin-article-kit.js";
import { RECALL_MODELS } from "../src/tools/recall-report-kit.js";
import { CONTRACTOR_MODELS } from "../src/tools/contractor-report-kit.js";
import { RESEARCH_MODELS } from "../src/tools/research-deep-kit.js";
import { TICKER_PACK_MODELS } from "../src/tools/ticker-pack-kit.js";
import { TOKEN_BRIEF_MODELS } from "../src/tools/token-brief-kit.js";
import { TOKEN_RISK_MODELS } from "../src/tools/token-risk-kit.js";
import { requireUpstreamCosts } from "./lib/require-upstream-costs.js";
import { noteOwnedPrice, staleHighRows, describeStaleHigh, STALE_HIGH_TOLERANCE, STALE_HIGH_WINDOW_DAYS, gradeOverWindow, timeWindowPrices, describeHeld, overridesOf, longContextGaps, describeLongContext, describeDearEndpoint, removablePriceSorts } from "./lib/cost-row-drift.js";
import { modelCostRows } from "../src/tools/llm-gateway-kit.js";
import { PRIORITY_ENDPOINT_TAG, parseDirectPricing, listedNotCheaperAnywhere } from "../src/gateway-direct-pricebook.js";
import { directUpstreamConfig } from "../src/gateway-direct-upstream.js";
import { advertisedIds, advertisedExpiring } from "./lib/advertised-expiry.js";
import { guardExitCode, STALE_HIGH_ONLY_EXIT, STALE_HIGH_ONLY_MARKER, skippedLine, directUpstreamInputs } from "./lib/model-drift-result.js";
// Providers this run had no input for, named in the result line.
const skippedProviders = [];
requireUpstreamCosts("test-gateway-model-ids");

// STEALTH listings (none today: STEALTH_MODEL_IDS is empty) are the ONE id class this guard must not
// fail on. A cloaked model is published under a pseudonym while a lab collects
// traffic and is DELETED without notice the moment it is unmasked - that is
// the expected end of its life, not a defect in our tables, and failing CI on
// it would block every unrelated change on somebody else's release schedule.
// Losing one is still reported loudly, just not as a failure. Nothing else gets this treatment: every other dead id is a bug.
const STEALTH = new Set(STEALTH_MODEL_IDS);
const isStealth = (p) => STEALTH.has(p);
const warn = (m) => console.log(`WARN - ${m}`);
// CI logs are public: name the model only. Run locally for the full detail.
const brief = (short, full) => (process.env.CI ? short : full);

// `kind` "stale-high" marks rule 4b's finding, the one failure that may wait
// a run before it pages (see the exit codes above).
let pass = 0, fail = 0, staleHighFail = 0;
const ok = (c, m, kind) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; if (kind === "stale-high") staleHighFail++; console.error(`FAIL - ${m}`); } };

async function catalog(url, minEntries) {
  const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  const j = await res.json();
  // A catalog that suddenly shrinks below the floor is a read failure, not a
  // verdict - refuse to grade against it (the speech list is ~18 today).
  if (!Array.isArray(j?.data) || j.data.length < minEntries) throw new Error(`${url} -> implausible catalog (${j?.data?.length} entries)`);
  return j.data;
}
let models, speech, imageModels, videoModels;
try {
  [models, speech, imageModels, videoModels] = await Promise.all([
    catalog("https://openrouter.ai/api/v1/models", 100),
    catalog("https://openrouter.ai/api/v1/models?output_modalities=speech", 5),
    catalog("https://openrouter.ai/api/v1/images/models", 10),
    catalog("https://openrouter.ai/api/v1/videos/models", 5),
  ]);
} catch (e) {
  console.error(`FAIL - could not read the live OpenRouter catalog (${e.message}); refusing to report green`);
  process.exit(1);
}
const ids = new Set(models.map((m) => m.id));
const speechIds = new Set(speech.map((m) => m.id));
const imageIds = new Set(imageModels.map((m) => m.id));
const videoIds = new Set(videoModels.map((m) => m.id));
console.log(`live catalog: ${ids.size} models, ${speechIds.size} speech models`);

// 1. Every advertised concrete prefix resolves to at least one live id under
//    the tier's own match rule (exact, "-suffix" or ":variant"). Family
//    prefixes ("deepseek/") only need one live id under them. A tier's list is
//    read as it is advertised (advertisedPrefixes): an id past its
//    RETIRING_MODELS date is served as its successor and never sent upstream
//    as itself, so it is graded as that successor (rule 5a grades the entry);
//    a note asks for the stale entry to go.
const resolves = (p) => p.endsWith("/")
  ? [...ids].some((id) => id.startsWith(p))
  : ids.has(p) || [...ids].some((id) => id.startsWith(p + "-") || id.startsWith(p + ":"));
const advertisedTiers = Object.fromEntries(Object.keys(TIERS).map((slug) => [slug, { prefixes: advertisedPrefixes(slug) }]));
for (const [slug, tier] of Object.entries(TIERS)) {
  const stale = tier.prefixes.filter((p) => !p.endsWith("/") && retiringModel(p));
  if (stale.length) console.log(`note - ${slug} still lists ${stale.join(", ")} by name past the retirement date; advertised as the successor or left out (drop the entry)`);
  const allDead = advertisedTiers[slug].prefixes.filter((p) => !resolves(p));
  const deadStealth = allDead.filter(isStealth);
  const dead = allDead.filter((p) => !isStealth(p));
  for (const p of deadStealth) {
    warn(`${slug}: stealth listing ${p} is GONE from the live catalog - EXPECTED for a cloaked model. Not a CI failure. Production drops the tier at boot (503 + off /v1/models, never a charge); set OX_ALPHA_ENABLED=off to remove the route, or repoint the tier at the unmasked id.`);
  }
  ok(dead.length === 0, `${slug}: every advertised model id resolves upstream${dead.length ? ` (dead: ${dead.join(", ")})` : ""}`);
  const deadFb = (tier.fallbacks || []).filter((m) => !ids.has(m));
  ok(deadFb.length === 0, `${slug}: every failover link exists upstream${deadFb.length ? ` (dead: ${deadFb.join(", ")})` : ""}`);
}
// 1b. Every id GET /v1/models lists (family wildcards aside) must be an EXACT
//     live id - an agent sends what it reads there verbatim. Check 1 only asks
//     whether something resolves UNDER a prefix, which let a bare family
//     prefix ("anthropic/claude-opus") ride the list until a live buyer sent
//     it and OpenRouter rejected it (2026-08-26).
{
  // Exempt: family wildcards, the TTS chain (speech catalog), and the OpenAI-
  // direct embeddings ids (no "/": not OpenRouter ids at all).
  // Image ids (the /v1/images/generations link) live in the IMAGE catalog, not
  // the chat list; they are graded against it just below.
  const listed = modelsList().data.map((m) => m.id).filter((id) => !id.endsWith("*") && id.includes("/") && !speechIds.has(id) && !imageIds.has(id));
  const notExact = listed.filter((id) => !ids.has(id) && !isStealth(id));
  ok(notExact.length === 0, `every id on /v1/models is an exact live upstream id${notExact.length ? ` (not ids: ${notExact.join(", ")})` : ""}`);
}
// 1c. Every image link (/v1/images/generations, /fast, /pro) is live in the
//     image catalog, and the model /v1/models advertises for the images route
//     is the first link.
for (const [slug, t] of Object.entries(IMAGE_TIERS)) {
  const dead = [...t.chain, ...(t.rowGated || [])].filter((l) => !imageIds.has(l.model)).map((l) => l.model);
  ok(dead.length === 0, `${slug}: every image link is live in the image catalog${dead.length ? ` (dead: ${dead.join(", ")})` : ""}`);
}
ok(IMAGE_TIERS["v1-images"]?.chain[0]?.model === IMAGES_MODEL, `/v1/models advertises the images route's first link (${IMAGES_MODEL})`);
// 2. Auto-router rankings are exact ids and must all be live.
for (const [q, byCat] of Object.entries(AUTO_RANKINGS)) {
  for (const [cat, list] of Object.entries(byCat)) {
    const dead = list.filter((m) => !ids.has(m));
    ok(dead.length === 0, `AUTO_RANKINGS.${q}.${cat}: all ranked ids live${dead.length ? ` (dead: ${dead.join(", ")})` : ""}`);
  }
}
// 3. TTS chain: every link is in the live speech list, and so is every
//    /api/tts backup that is not a chain link, with each voice its map sends.
const { TTS_BACKUP_ENTRIES } = await import("../src/tools/tts-kit.js");
for (const link of SPEECH_MODELS) ok(speechIds.has(link.id), `speech chain link ${link.id} is live`);
for (const e of TTS_BACKUP_ENTRIES) {
  const m = speech.find((x) => x.id === e.id);
  const gone = [...new Set(Object.values(e.map))].filter((v) => !(m?.supported_voices || []).includes(v));
  ok(!!m && gone.length === 0, `tts backup ${e.id} is live and serves every mapped voice${gone.length ? ` (gone: ${gone.join(", ")})` : ""}`);
}
// 1b. Every speech link's private per-char row is at or above the DEAREST live endpoint
//     for that model, not the catalog headline. TTS bills per INPUT char, so
//     this row IS the worst-case bound the $0.06 chain and the $0.005 lite tier
//     are priced under, and the headline can be any one endpoint, not the
//     dearest. Provider pinning is not honoured on /audio/speech (measured
//     2026-09-18), so the max is the only honest bound. Nothing here noticed
//     until an audit did (tts-lite was loss-making at its old cap).
{
  const under = [];
  for (const link of [...SPEECH_MODELS, ...TTS_BACKUP_ENTRIES]) {
    let prices = [];
    try {
      const j = await (await fetch(`https://openrouter.ai/api/v1/models/${link.id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json();
      prices = (j?.data?.endpoints || []).map((e) => Number(e?.pricing?.prompt)).filter(Number.isFinite);
    } catch { /* fall through to the headline */ }
    const headline = Number(speech.find((m) => m.id === link.id)?.pricing?.prompt);
    if (Number.isFinite(headline)) prices.push(headline);
    if (!prices.length) continue; // liveness already asserted above; an unpriced row is not an under-count
    const live = maxOf(prices);
    const row = upstreamCosts().speech[link.id];
    if (row == null) { under.push(`${link.id} (no private speech row)`); continue; }
    if (live > row) under.push(brief(link.id, `${link.id}: row ${row} < dearest live endpoint ${live}/char (${prices.length} price(s) read)`));
  }
  ok(under.length === 0, `no speech row is under its dearest live endpoint price${under.length ? `:\n    ${under.join("\n    ")}` : ""}`);
}
// 1d. /api/tts and /api/tts-hd on ElevenLabs (2026-10-07), and the Scribe
//     model diarize:true sends: each model is live, every voice the ten names
//     map to is still one it serves, and each private row is at or above the
//     DEAREST live endpoint at its undiscounted price. Scribe is billed per
//     second, the row per minute.
{
  const { TTS_TIERS, ELEVENLABS_VOICE_MAP } = await import("../src/tools/tts-kit.js");
  const { DIARIZE_MODEL } = await import("../src/tools/stt-kit.js");
  const all = (await (await fetch("https://openrouter.ai/api/v1/models?output_modalities=all", { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json())?.data || [];
  const dearest = async (id) => {
    const j = await (await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null);
    const p = (j?.data?.endpoints || []).map((e) => { const r = Number(e?.pricing?.prompt); const d = Number(e?.pricing?.discount) || 0; return d > 0 && d < 1 ? r / (1 - d) : r; }).filter(Number.isFinite);
    return p.length ? maxOf(p) : null;
  };
  for (const id of Object.values(TTS_TIERS).filter((x) => x.provider === "elevenlabs").flatMap((x) => x.chain)) {
    const m = all.find((x) => x.id === id);
    ok(!!m, `${id} is live`);
    const missing = Object.values(ELEVENLABS_VOICE_MAP).filter((v) => !(m?.supported_voices || []).includes(v));
    ok(m && missing.length === 0, `${id} still serves every mapped voice${missing.length ? ` (gone: ${missing.join(", ")})` : ""}`);
    const live = await dearest(id), row = upstreamCosts().speech[id];
    ok(live !== null && Number.isFinite(row) && row >= live - 1e-12, brief(id, `${id}: private row ${row} covers the dearest endpoint ${live}/char`));
  }
  ok(all.some((x) => x.id === DIARIZE_MODEL), `${DIARIZE_MODEL} is live`);
  const liveSec = await dearest(DIARIZE_MODEL), perMin = upstreamCosts().sttPerMinute[DIARIZE_MODEL];
  ok(liveSec !== null && Number.isFinite(perMin) && perMin >= liveSec * 60 - 1e-9, brief(DIARIZE_MODEL, `${DIARIZE_MODEL}: private per-minute row ${perMin} covers ${liveSec}/s`));
}
// 1d2. The named models beside the chains (src/speech-additions.js). Each is
//      live, and a speech one still serves every voice its map and its list
//      name. A speech addition's private row covers its dearest live endpoint
//      per character, as every other speech row does. A transcription
//      addition's listed unit differs by provider: where a supervised paid
//      call has measured it (`listedPer`), its per-minute row covers the
//      dearest live endpoint in that unit; a model with no measured unit is
//      not compared, and is switched on (NAMED_AUDIO_MODELS) only after such a
//      call.
{
  const { SPEECH_ADDITIONS, STT_ADDITIONS, LISTED_UNIT_MINUTES } = await import("../src/speech-additions.js");
  const sttLive = (await (await fetch("https://openrouter.ai/api/v1/models?output_modalities=transcription", { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null))?.data || [];
  for (const a of SPEECH_ADDITIONS) {
    const m = speech.find((x) => x.id === a.id);
    const listed = new Set(m?.supported_voices || []);
    const gone = [...a.voices].filter((v) => !listed.has(v));
    ok(!!m && gone.length === 0, `named speech model ${a.id} is live and serves every voice we list${gone.length ? ` (gone: ${gone.slice(0, 8).join(", ")})` : ""}`);
    const row = upstreamCosts().speech[a.id];
    const j = await (await fetch(`https://openrouter.ai/api/v1/models/${a.id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null);
    const prices = (j?.data?.endpoints || []).map((e) => { const r = Number(e?.pricing?.prompt); const d = Number(e?.pricing?.discount) || 0; return d > 0 && d < 1 ? r / (1 - d) : r; }).filter(Number.isFinite);
    const live = prices.length ? maxOf(prices) : null;
    ok(live !== null && Number.isFinite(row) && row >= live - 1e-12, brief(a.id, `${a.id}: private row ${row} covers the dearest endpoint ${live}/char`));
  }
  for (const a of STT_ADDITIONS) {
    ok(sttLive.some((x) => x.id === a.id), `named transcription model ${a.id} is live`);
    if (!a.listedPer) continue;
    const perUnit = LISTED_UNIT_MINUTES[a.listedPer];
    const j = await (await fetch(`https://openrouter.ai/api/v1/models/${a.id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null);
    const prices = (j?.data?.endpoints || []).map((e) => { const r = Number(e?.pricing?.prompt); const d = Number(e?.pricing?.discount) || 0; return d > 0 && d < 1 ? r / (1 - d) : r; }).filter(Number.isFinite);
    const live = prices.length ? maxOf(prices) : null, row = upstreamCosts().sttPerMinute[a.id];
    ok(Number.isFinite(perUnit) && live !== null && Number.isFinite(row) && row * perUnit >= live - 1e-12, brief(a.id, `${a.id}: private per-minute row ${row} covers the dearest endpoint ${live}/${a.listedPer}`));
  }
}
// 1e. Our audio data policy (src/openrouter-audio-policy.js) sends zdr:true to
//     the models in AUDIO_ZDR_MODELS. That is only safe while EVERY endpoint
//     OpenRouter lists for the model is a ZDR endpoint: otherwise the flag
//     narrows routing, and with none left the call answers 404 (a failover
//     walk ends; the Scribe path fails). Every listed model must be one we
//     send, so the set cannot hold a stale id.
{
  const { AUDIO_ZDR_MODELS } = await import("../src/openrouter-audio-policy.js");
  const { TTS_TIERS, TTS_BACKUP_MODELS } = await import("../src/tools/tts-kit.js");
  const { DIARIZE_MODEL } = await import("../src/tools/stt-kit.js");
  const { ADDITION_MODEL_IDS } = await import("../src/speech-additions.js");
  const sent = new Set([...SPEECH_MODELS.map((m) => m.id), ...Object.values(TTS_TIERS).flatMap((t) => t.chain || [t.model]), ...TTS_BACKUP_MODELS, DIARIZE_MODEL, ...ADDITION_MODEL_IDS]);
  ok([...AUDIO_ZDR_MODELS].every((id) => sent.has(id)), `every zdr audio model is one we send${[...AUDIO_ZDR_MODELS].filter((id) => !sent.has(id)).map((id) => ` (stale: ${id})`).join("")}`);
  const zdrNames = new Set(((await (await fetch("https://openrouter.ai/api/v1/endpoints/zdr", { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null))?.data || []).map((e) => e.name));
  ok(zdrNames.size > 50, `the ZDR endpoint list is readable (${zdrNames.size} endpoints)`);
  for (const id of sent) {
    const eps = (await (await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null))?.data?.endpoints || [];
    const nonZdr = eps.filter((e) => !zdrNames.has(e.name)).map((e) => e.name);
    if (AUDIO_ZDR_MODELS.has(id)) ok(eps.length > 0 && nonZdr.length === 0, `${id}: every endpoint is ZDR, so zdr:true never narrows its routing${nonZdr.length ? ` (not ZDR: ${nonZdr.join(", ")})` : ""}`);
    else if (eps.length > 0 && nonZdr.length === 0) console.log(`note - ${id} is now ZDR on every endpoint; it can join AUDIO_ZDR_MODELS`);
  }
}
// 1f. The Decisions data policy (src/decision-one.js) sends zdr:true to
//     Decision-1 and the pinned Jev version over OpenRouter: the same rule,
//     every endpoint each lists must be a ZDR endpoint.
{
  const { DECISION_ONE_MODEL, DECISION_ONE_SUCCESSOR_MODEL, GEMINI_DECISION_MODEL, LUNA_DECISION_MODEL, decisionsProviderPolicy, jevOpenRouterModel } = await import("../src/decision-one.js");
  const { JEV_PINNED } = await import("../src/tools/judge-kit.js");
  const zdrNames = new Set(((await (await fetch("https://openrouter.ai/api/v1/endpoints/zdr", { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null))?.data || []).map((e) => e.name));
  for (const id of [DECISION_ONE_MODEL, DECISION_ONE_SUCCESSOR_MODEL, jevOpenRouterModel(JEV_PINNED), GEMINI_DECISION_MODEL, LUNA_DECISION_MODEL]) {
    const eps = (await (await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null))?.data?.endpoints || [];
    const nonZdr = eps.filter((e) => !zdrNames.has(e.name)).map((e) => e.name);
    if (decisionsProviderPolicy(id).zdr) ok(eps.length > 0 && nonZdr.length === 0, `${id}: every Decisions endpoint is ZDR, so zdr:true never narrows its routing${nonZdr.length ? ` (not ZDR: ${nonZdr.join(", ")})` : ""}`);
    else if (eps.length > 0 && nonZdr.length === 0) console.log(`note - ${id} is now ZDR on every endpoint; it can join DECISIONS_ZDR_MODELS`);
  }
}
// 1g. OpenAI's own models sent over OpenRouter (src/tools/openai-upstream.js)
//     are pinned to its "openai" endpoint: each id must list one, until the
//     kit serves it by its successor.
{
  const { OVER_OPENROUTER } = await import("../src/tools/openai-upstream.js");
  const { retiredSuccessor } = await import("../src/tools/llm-kit.js");
  for (const id of OVER_OPENROUTER.filter((m) => !retiredSuccessor(m))) {
    const eps = (await (await fetch(`https://openrouter.ai/api/v1/models/openai/${id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json().catch(() => null))?.data?.endpoints || [];
    ok(eps.some((e) => e.tag === "openai"), `openai/${id}: lists OpenAI's own endpoint`);
  }
}
// 4. Price floor: for every live model a tier admits, MODEL_COST must not price
//    it UNDER the DEAREST endpoint a default-tier call can be routed to, prompt
//    and completion taken separately, while that endpoint sits inside the
//    tier's max_price bound (an endpoint above the bound is refused by the
//    provider.max_price every flat-tier call carries). The catalog HEADLINE is
//    one endpoint's price and was what this rule compared against until
//    2026-09-18: regional endpoints inside the tier bound billed well above
//    the headline on some models, so the clamp was letting through more
//    tokens than the bound allowed on a fallback. Same shape as the speech rule above (1b).
//
//    Endpoints tagged "*/fast" or "*/priority" are the PRIORITY service tier
//    (billed at a multiple of list). Since
//    2026-09-18 a wire sends service_tier "priority" ONLY through the shared
//    serviceTierFor() helper, and only when validateServiceTier() accepted it
//    on a tier flagged `priority: true` (pro, premium), where the clamp prices
//    the row at priorityFactorFor(model). So on those tiers a priority endpoint
//    inside the tier's max_price bound must bill at most factor x the row
//    (checked below); on every other tier the priority endpoints bound
//    nothing we serve and are excluded - a `:nitro` model's default attempt
//    carries an explicit service_tier "default", which is what keeps the
//    variant from admitting them (a live luna:nitro call with no field was
//    served at priority that day). Both facts pinned from source here, with
//    the images route's flex literal as the control that the scan sees the
//    field at all. Underestimating = the clamp lets too many tokens through.
//
//    The METERED tier is the exception: it sends the row itself as
//    provider.max_price (meteredBoundFor), so an endpoint dearer than the row
//    is left out upstream and can never bill above the quote. There the row is
//    graded for service instead (meteredRowFit): it fails only when too few of
//    the model's endpoints fit under it, none at all, or none that takes tools
//    where any does (2026-11-20: deepseek-v4-pro-0813 had 22 of 23 under its
//    row and failed the all-endpoints rule with no buyer at risk).
//
//    A flat tier passes with an endpoint above the row only when its calls for
//    that model really carry provider.sort "price" (priceSortFor, the function
//    the wires call), so cheaper hosts are preferred, and an endpoint that fits
//    the row is there to be picked (flatRowFit). Only the models a tier's
//    priceSortModels names are sorted on base, so a new dear endpoint on any
//    other model fails and the line says how to add it. An entry whose dear
//    endpoint is gone is noted as removable, never failed.
{
  const wires = ["llm-gateway-kit.js", "llm-messages-kit.js", "llm-responses-kit.js"]
    .map((f) => readFileSync(new URL(`../src/tools/${f}`, import.meta.url), "utf8"));
  const all = wires.concat(readFileSync(new URL("../src/tools/llm-images-fast-kit.js", import.meta.url), "utf8")).join("\n");
  ok(wires.every((src) => /service_tier:\s*serviceTierFor\(/.test(src) && /validateServiceTier\(input, tier\)/.test(src)), "every chat/messages/responses wire sets its outbound service_tier through serviceTierFor() and validates the buyer's through validateServiceTier()");
  // Control: the comment-stripped scan still sees the wires' own service_tier
  // fields (the images route's flex literal was the control until that route
  // moved to the Image API on 2026-09-24).
  const code = all.replace(/^\s*\/\/.*$/gm, "");
  ok(!/service_tier:\s*["'`]priority["'`]/.test(code) && (code.match(/service_tier:\s*serviceTierFor\(/g) || []).length >= 3, 'no wire spells service_tier "priority" outside the helper (control: the scan sees every wire\'s serviceTierFor field)');
  const kit = wires[0];
  ok(/if \(\/:nitro\$\/i\.test\(String\(model \|\| ""\)\)\) return "default";/.test(kit) && /body\?\.service_tier === "priority"\) return "priority"/.test(kit), 'serviceTierFor: an explicit "default" on :nitro, "priority" only from a validated body');
  ok(JSON.stringify(Object.entries(TIERS).filter(([, t]) => t.priority === true).map(([s]) => s)) === '["v1-chat-pro","v1-chat-premium"]', "priority is offered on pro and premium only (the tiers rule 4 checks priority endpoints for)");
}
// Priority-tier tags read two ways on the live catalog: "openai/fast" /
// "anthropic/fast" and "google-vertex/global/priority" / "xai/zdr/priority".
// "openai/ultrafast" (2026-10-08, gpt-6.1-sol family) is the same kind of
// endpoint: a service tier a request must ask for, and the gateway refuses
// every service_tier value except priority/fast/default/auto, so no call can
// reach it. Grading it as a routable endpoint would push the row to its price.
// One definition, shared with the direct upstream's cost guard.
const PRIORITY_TAG = PRIORITY_ENDPOINT_TAG;
async function endpointPrices(id) {
  try {
    const r = await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) return null;
    const eps = (await r.json())?.data?.endpoints;
    if (!Array.isArray(eps)) return null;
    // An endpoint priced by the hour is one entry per price (`hours` marks the
    // ones for other hours), so the verdict is the same at every hour.
    return eps.flatMap((e) => [
      { tag: String(e?.tag || ""), p: Number(e?.pricing?.prompt) * 1e6, c: Number(e?.pricing?.completion) * 1e6, o: overridesOf(e?.pricing), ctx: Number(e?.context_length), tools: (e?.supported_parameters || []).includes("tools") },
      ...timeWindowPrices(e?.pricing).map((w) => ({ tag: String(e?.tag || ""), p: w.prompt, c: w.completion, o: [], ctx: Number(e?.context_length), hours: true })),
    ]).filter((e) => Number.isFinite(e.p) && Number.isFinite(e.c));
  } catch { return null; }
}
const admitted = models.filter((m) => {
  // ":batch" (async) and ":online" (per-request web billing) are refused by
  // refuseCostVariants on every wire, so their live prices bound nothing we
  // serve (qwen3.8-2.4t-a95b:batch listed ABOVE its own base model, 2026-08-28).
  if (/:(batch|online)$/.test(m.id)) return false;
  // A retiring id is never sent upstream as itself: canonicalModel serves its
  // successor, priced by the successor's row, so its own listing bounds nothing.
  // A scheduled one (asItselfUntil) is still served as itself until its date,
  // so its row is graded like any other until then.
  const retiring = RETIRING_MODELS[m.id.split(":")[0]];
  if (retiring && !retirementPending(retiring)) return false;
  return !!tierFor(m.id);
});
const under = [];
// Flat-tier models with an endpoint above the row whose calls prefer cheaper hosts.
const preferCheaper = [];
// Tier slug -> { id, read, above } per live model it admits, for the tiers with
// a priceSortModels list.
const sortReadings = new Map(Object.keys(TIERS).filter((s) => TIERS[s].priceSortModels).map((s) => [s, []]));
// Row key -> the dearest routable prices of the servable models it prices
// (the stale-high half, graded after the loop).
const owned = new Map();
const rowKeyOf = (cost) => { for (const [prefix, c] of modelCostRows()) if (c === cost) return prefix; return null; };
let endpointReads = 0, headlineOnly = 0, priorityExcluded = 0, priorityChecked = 0, meteredGraded = 0, meteredLeftOut = 0;
// Long-context findings, one per row key and unit, at the smallest prompt size
// it starts (rule 4c below), and how many endpoint overrides were graded.
const longGaps = new Map();
let overridesGraded = 0;
// The largest prompt (upstream tokens) a tier can admit for a model: the
// model's context window, and the input that alone fits the tier's budget at
// the row's base prompt rate (flat: MARGIN x price, at the rate min'd with the
// bound; metered: the per-call cap over the markup). Taken at the base rate,
// so it is never under what a long-context tier's dearer rate admits.
const admittedTokensFor = (tier, row, m, eps) => {
  const ctxs = [Number(m.context_length), ...(eps || []).map((e) => e.ctx)].filter((n) => Number.isFinite(n) && n > 0);
  const ctx = ctxs.length ? maxOf(ctxs) : Infinity;
  const usd = tier.metered ? tier.maxQuoteUsd / (meterMarkup() || 1) : tier.price * MARGIN;
  const rate = tier.metered || !tier.maxPrice ? row.prompt : Math.min(row.prompt, tier.maxPrice.prompt);
  return Math.min(ctx, rate > 0 && Number.isFinite(usd) ? (usd / rate) * 1e6 : Infinity);
};
{
  const queue = [...admitted];
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const eps = await endpointPrices(m.id);
      if (eps) endpointReads++; else headlineOnly++;
      // Grade the row under EVERY tier that admits the model, each against its
      // own bound. tierFor() alone returns the FIRST home, and a family prefix
      // on a budget tier ("qwen/" on base) filtered out an endpoint above that
      // bound - while the metered tier admits the same id under a far wider
      // bound and sends the row itself as provider.max_price, so a row under
      // the dearest endpoint made the model unservable there (qwen3.8-max-prime,
      // 2026-09-24: every metered call refused upstream).
      for (const slug of Object.keys(TIERS).filter((s) => tierAllows(s, m.id))) {
      const tier = TIERS[slug];
      const reading = { id: m.id, read: !!eps, above: false };
      sortReadings.get(slug)?.push(reading);
      let prices = [];
      let priorityPrices = [];
      if (eps) {
        // Priority endpoints: bounded by factor x row on the tiers that sell
        // the priority knob, excluded (never routed to) everywhere else.
        if (tier.priority === true) priorityPrices = eps.filter((e) => PRIORITY_TAG.test(e.tag));
        else priorityExcluded += eps.filter((e) => PRIORITY_TAG.test(e.tag)).length;
        prices = eps.filter((e) => !PRIORITY_TAG.test(e.tag));
      }
      const hp = Number(m.pricing?.prompt) * 1e6, hc = Number(m.pricing?.completion) * 1e6;
      if (Number.isFinite(hp) && Number.isFinite(hc)) prices.push({ tag: "headline", p: hp, c: hc, o: overridesOf(m.pricing) });
      // An endpoint above the tier bound on EITHER unit is refused by provider.max_price.
      if (tier.maxPrice) {
        prices = prices.filter((e) => e.p <= tier.maxPrice.prompt && e.c <= tier.maxPrice.completion);
        priorityPrices = priorityPrices.filter((e) => e.p <= tier.maxPrice.prompt && e.c <= tier.maxPrice.completion);
      }
      if (!prices.length && !priorityPrices.length) continue;
      const table = costFor(m.id);
      if (!table) { under.push(brief(`${m.id} (no MODEL_COST entry)`, `${m.id} (no MODEL_COST entry; dearest routable endpoint $${maxOf(prices.map((e) => e.p))}/$${maxOf(prices.map((e) => e.c))})`)); continue; }
      // What this row must cover for this model on this tier: the dearest
      // routable endpoint, and a priority endpoint divided by the factor the
      // priority tiers price it at.
      noteOwnedPrice(owned, rowKeyOf(table), table, m.id, {
        prompt: Math.max(maxOf(prices.map((e) => e.p)), maxOf(priorityPrices.map((e) => e.p / priorityFactorFor(m.id, tier)))),
        completion: Math.max(maxOf(prices.map((e) => e.c)), maxOf(priorityPrices.map((e) => e.c / priorityFactorFor(m.id, tier)))),
      });
      if (tier.metered) {
        // The metered tier sends the row itself as provider.max_price, so an
        // endpoint above it is left out upstream and bills nothing: the row is
        // graded for service there (meteredRowFit), against every non-priority
        // endpoint the model lists (the tier-wide bound is never sent on it).
        const listed = (eps || []).filter((e) => !e.hours && !PRIORITY_TAG.test(e.tag));
        const v = meteredRowFit(table, (listed.length ? listed : prices).map((e) => ({ prompt: e.p, completion: e.c, tools: e.tools === true })));
        meteredGraded++;
        if (v.fit < v.routable) meteredLeftOut++;
        if (!v.serviceable) under.push(brief(`${m.id} (${slug}: ${v.reasons.join(", ")})`, `${m.id} (${slug}): ${v.fit} of ${v.routable} endpoint(s) fit under the row it sends as provider.max_price (${v.reasons.join(", ")})`));
      } else if (prices.length) {
        const p = maxOf(prices.map((e) => e.p)), c = maxOf(prices.map((e) => e.c));
        // The headline repeats one endpoint's price, and an endpoint priced by
        // the hour is graded at each of its prices: one that fits only at some
        // hours is not counted as fitting.
        const own = eps ? prices.filter((e) => e.tag !== "headline") : prices;
        const byTag = new Map();
        for (const e of own) { const s = byTag.get(e.tag); byTag.set(e.tag, { prompt: Math.max(e.p, s?.prompt ?? 0), completion: Math.max(e.c, s?.completion ?? 0), tools: e.tools === true || s?.tools === true }); }
        const v = flatRowFit(table, [...byTag.values()], { sorted: priceSortFor(tier, m.id) });
        const above = p > table.prompt + 1e-9 || c > table.completion + 1e-9;
        reading.above = above;
        const todo = above ? describeDearEndpoint({ tierSlug: slug, id: m.id, reasons: v.reasons, listed: !!priceSortEntry(tier, m.id) }) : "";
        if (above && !v.covered && v.accepted) preferCheaper.push(`${m.id} (${slug})`);
        else if (above) {
          const dearP = prices.find((e) => e.p === p)?.tag, dearC = prices.find((e) => e.c === c)?.tag;
          under.push(brief(`${m.id} (${slug}): ${todo}`, `${m.id} dearest routable endpoint $${p} (${dearP}) / $${c} (${dearC}) vs table $${table.prompt}/$${table.completion} (${slug}; ${prices.length} endpoint price(s) read): ${todo}`));
        }
      }
      // 4c. Long-context prices on the endpoints this tier can route to (a
      //     priority endpoint's at the factor the priority tiers price it at),
      //     against the row's tiers, for prompts the tier can admit.
      {
        const overrides = [
          ...prices.flatMap((e) => e.o || []),
          ...priorityPrices.flatMap((e) => (e.o || []).map((o) => ({ ...o, prompt: o.prompt / priorityFactorFor(m.id, tier), completion: o.completion / priorityFactorFor(m.id, tier) }))),
        ];
        overridesGraded += overrides.length;
        const key = rowKeyOf(table);
        for (const f of longContextGaps(table, overrides, admittedTokensFor(tier, table, m, eps))) {
          const k = `${key}|${f.unit}`;
          const seen = longGaps.get(k);
          if (!seen || f.aboveTokens < seen.f.aboveTokens) longGaps.set(k, { key, f });
        }
      }
      for (const e of priorityPrices) {
        priorityChecked++;
        if (e.p > table.prompt * priorityFactorFor(m.id, tier) + 1e-9 || e.c > table.completion * priorityFactorFor(m.id, tier) + 1e-9) {
          under.push(brief(`${m.id} priority (${slug})`, `${m.id} PRIORITY endpoint ${e.tag} $${e.p}/$${e.c} over ${priorityFactorFor(m.id, tier)}x the table row $${table.prompt}/$${table.completion} (${slug} sells service_tier priority at that factor)`));
        }
      }
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}
console.log(`rule 4: ${admitted.length} admitted live models, ${endpointReads} endpoint lists read, ${headlineOnly} graded on the headline alone, ${priorityChecked} priority-tier endpoint(s) checked at the model's priority factor (${PRIORITY_PRICE_FACTOR}x unless PRIORITY_FACTOR_BY_MODEL names it) on the priority tiers, ${priorityExcluded} excluded elsewhere; metered: ${meteredGraded} graded for service under the row, ${meteredLeftOut} with an endpoint the row leaves out`);
if (preferCheaper.length) console.log(`note - rule 4: ${preferCheaper.length} model(s) have an endpoint above the row and prefer cheaper hosts: ${preferCheaper.sort().join(", ")}`);
for (const [slug, readings] of sortReadings) {
  for (const e of removablePriceSorts(TIERS[slug].priceSortModels, readings)) console.log(`note - rule 4: ${e.id} no longer has an endpoint above its row on ${slug} (listed ${e.read}): its priceSortModels entry can be removed`);
}
ok(meteredGraded >= admitted.length / 2, `rule 4 graded the metered tier's rows for service (${meteredGraded} of ${admitted.length} admitted models); zero would mean the metered branch is blind`);
ok(priorityChecked >= 3, `rule 4 checked priority endpoints on the priority tiers (${priorityChecked}; the 2026-09-18 read found openai/fast on sol, terra, astra and anthropic/fast on opus-5, google */priority on gemini-2.5-pro) - zero would mean the read is blind`);
ok(endpointReads >= admitted.length / 2, `rule 4 read endpoint lists for most admitted models (${endpointReads} of ${admitted.length}); a headline-only run would be the old, weaker check`);
ok(under.length === 0, `MODEL_COST never underestimates a live admitted model's dearest routable endpoint${under.length ? `:\n    ${under.join("\n    ")}` : ""}`);
// 4b. The other direction: a row more than STALE_HIGH_TOLERANCE above the
//     dearest routable endpoint of EVERY servable model it owns (graded per
//     unit against the dearest of them, so a family row is judged by its
//     dearest member). Stale high inflates metered quotes and keeps a model
//     off a flat tier whose bound sits under the row. Key, unit and percent
//     only: never a rate, in CI or locally.
{
  const historyFile = process.env.MODEL_DRIFT_OWNED_HISTORY || "";
  let previousHistory = null;
  if (historyFile) { try { previousHistory = JSON.parse(readFileSync(historyFile, "utf8")); } catch { previousHistory = null; } }
  const seen = gradeOverWindow(previousHistory, owned, { now: Date.now() });
  if (historyFile) { try { writeFileSync(historyFile, `${JSON.stringify(seen.history)}\n`); } catch (e) { console.log(`note - rule 4b could not save its price history (${e.code || "write failed"}); the next run grades its own read alone`); } }
  for (const h of seen.held) console.log(`note - ${describeHeld(h)}`);
  const high = staleHighRows(seen.graded);
  console.log(`rule 4b: ${owned.size} cost row(s) graded against the servable models they own, ${historyFile ? `over the dearest price seen in ${STALE_HIGH_WINDOW_DAYS} days (${seen.earlierReads} earlier read(s))` : "on this read alone (no history file)"}`);
  ok(owned.size > 0, "rule 4b graded at least one cost row (zero would mean the read is blind)");
  ok(high.length === 0, `no MODEL_COST row sits more than ${Math.round(STALE_HIGH_TOLERANCE * 100)}% above the dearest endpoint every servable model it owns listed${historyFile ? ` in ${STALE_HIGH_WINDOW_DAYS} days` : ""}${high.length ? `:\n    ${high.map(describeStaleHigh).join("\n    ")}` : ""}`, "stale-high");
}
// 4c (graded in the loop above). Row key, unit, direction and the prompt size
//     only: never a rate, in CI or locally.
{
  const lines = [...longGaps.values()].sort((a, b) => a.key.localeCompare(b.key) || a.f.unit.localeCompare(b.f.unit)).map(({ key, f }) => describeLongContext(key, f));
  console.log(`rule 4c: ${overridesGraded} long-context endpoint override(s) graded against the rows' tiers`);
  ok(overridesGraded > 0, "rule 4c graded at least one long-context override (zero would mean the read is blind)");
  ok(lines.length === 0, `every MODEL_COST row covers the long-context prices its servable models bill at the prompt sizes their tiers admit${lines.length ? `:\n    ${lines.join("\n    ")}` : ""}`);
}
// 5. Expiring models: OpenRouter stamps expiration_date; anything we rank or
//    fail over to that expires within 14 days fails now, not on the day.
const soon = Date.now() + 14 * 86_400_000;
const expiryOf = (m) => m.expiration_date || m.deprecation_date || null;
const watched = new Set([...Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()), ...Object.values(TIERS).flatMap((t) => t.fallbacks || [])]);
const expiring = models.filter((m) => watched.has(m.id) && expiryOf(m) && Date.parse(expiryOf(m)) < soon).map((m) => `${m.id} (${expiryOf(m)})`);
ok(expiring.length === 0, `no ranked/fallback model expires within 14 days${expiring.length ? ` (${expiring.join(", ")})` : ""}`);
// 5d. ADVERTISED ids: every id a tier lists by name or /v1/models prints is
//     one a caller reads and sends verbatim. Until 2026-11-10 rule 5 watched
//     ranked and fallback ids only, and llama-3.2-1b-instruct sat on the nano
//     list with a date ten days out, unseen. Inside the same 14-day horizon
//     such an id fails unless RETIRING_MODELS already names the successor that
//     takes over on or before the upstream date (rule 5a grades that successor).
{
  // Every id a list names, a retired one included: RETIRING_MODELS covers a
  // retired id here (its successor took over on its date), so it is a note.
  const advertised = advertisedIds(TIERS, modelsList().data.map((m) => m.id));
  ok(advertised.size >= 20 && Object.values(TIERS).every((t) => t.prefixes.filter((p) => !p.endsWith("/")).every((p) => advertised.has(p))), `the expiry watch covers every id a tier lists by name (${advertised.size})`);
  const due = advertisedExpiring({ models, advertised, retiring: RETIRING_MODELS, now: Date.now() });
  for (const d of due.filter((x) => x.covered)) console.log(`note - advertised id ${d.id} expires upstream ${d.expires}; RETIRING_MODELS serves ${d.successor} from its date`);
  const open = due.filter((x) => !x.covered);
  ok(open.length === 0, `no advertised model expires within 14 days without a scheduled successor${open.length ? ` (${open.map((x) => `${x.id} ${x.expires}`).join(", ")}: add it to RETIRING_MODELS with a successor dated on or before that day)` : ""}`);
}
// 5-media. Every image, speech and video chain id, read from whichever
//     catalog lists it (image ids are mostly absent from the chat list).
//     Until 2026-11-05 rule 5 watched chat ids only, and gpt-5-image-mini
//     rode two image chains with a date set, unseen. Image and video links
//     sit with the defaults: their chains are one to three links and each
//     link's bound is a private row for that one model, so a successor is a
//     decided change and ANY upstream date fails now. The speech chain walks
//     six links across providers, so a speech id meets rule 5's 14-day
//     horizon, and a later date is printed as a warning.
{
  const { TTS_TIERS, TTS_BACKUP_MODELS } = await import("../src/tools/tts-kit.js");
  const { VIDEO_LINKS } = await import("../src/tools/llm-images-fast-kit.js");
  const visualIds = new Set([...Object.values(IMAGE_TIERS).flatMap((t) => [...t.chain, ...(t.rowGated || [])].map((l) => l.model)), ...VIDEO_LINKS.map((l) => l.model)]);
  const speechChainIds = new Set([
    ...SPEECH_MODELS.map((m) => m.id),
    ...Object.values(TTS_TIERS).flatMap((t) => t.chain || [t.model]),
    ...TTS_BACKUP_MODELS,
  ].filter(Boolean));
  const dated = new Map();
  for (const m of [...models, ...speech, ...imageModels, ...videoModels]) {
    if ((visualIds.has(m.id) || speechChainIds.has(m.id)) && expiryOf(m)) dated.set(m.id, expiryOf(m));
  }
  ok(visualIds.size >= 5 && speechChainIds.size >= 6, `the expiry watch covers every image and video link (${visualIds.size}) and every speech chain id (${speechChainIds.size})`);
  const visualDated = [...dated].filter(([id]) => visualIds.has(id));
  ok(visualDated.length === 0, `no image or video link carries an upstream expiration date${visualDated.length ? ` (${visualDated.map(([id, d]) => `${id} ${d}`).join(", ")}: pick a successor)` : ""}`);
  const speechDated = [...dated].filter(([id]) => speechChainIds.has(id) && !visualIds.has(id));
  for (const [id, d] of speechDated) if (Date.parse(d) >= soon) warn(`speech chain id ${id} expires upstream ${d} - choose its successor before then`);
  const due = speechDated.filter(([, d]) => Date.parse(d) < soon);
  ok(due.length === 0, `no speech chain id expires within 14 days${due.length ? ` (${due.map(([id, d]) => `${id} ${d}`).join(", ")})` : ""}`);
}
// 5-video. Each video model's listed 720p per-second SKUs (silent, with
//     sound) and its per-picture SKU are at or under the private rows the
//     clip's bound is built from: a reprice above a row fails here, and the
//     route goes on serving at the row until the row is raised.
{
  const { VIDEO_LINKS, VIDEOS_CLIP_LITE_LINK, videoRateKey, videoImageKey } = await import("../src/tools/llm-images-fast-kit.js");
  for (const link of [...VIDEO_LINKS, VIDEOS_CLIP_LITE_LINK]) {
    const m = videoModels.find((x) => x.id === link.model);
    if (!m) { ok(false, `video model ${link.model} is listed upstream`); continue; }
    const skus = m.pricing_skus || {};
    const usd = (k) => (k && Number.isFinite(Number(skus[k])) ? Number(skus[k]) / (link.listed.cents ? 100 : 1) : null);
    for (const [option, key, row] of [["silent", link.listed.silent, upstreamCosts().media?.[videoRateKey(link.model, false, link.resolution)]?.perSecondUsd], ...(link.listed.audio ? [["sound", link.listed.audio, upstreamCosts().media?.[videoRateKey(link.model, true)]?.perSecondUsd]] : []), ...(link.imageInputBilled ? [["picture", link.listed.image, upstreamCosts().media?.[videoImageKey(link.model)]?.perImageUsd]] : [])]) {
      const live = usd(key);
      ok(live != null && Number.isFinite(row) && live <= row + 1e-9, `${link.model} ${option}${link.resolution ? ` ${link.resolution}` : ""}: the listed SKU is at or under its row${live == null ? " (SKU not listed)" : Number.isFinite(row) ? "" : " (no row)"}`);
    }
  }
}
// 5a. RETIRING_MODELS maps ids the upstream is removing to a successor. An
//     entry must describe an id the upstream really is removing (it carries
//     an expiration date), and its named successor must be live and admitted;
//     an id already gone upstream is reported, and its entry stays.
for (const [id, r] of Object.entries(RETIRING_MODELS)) {
  const m = models.find((x) => x.id === id);
  if (!m) { warn(`RETIRING_MODELS: ${id} is gone upstream - its entry stays, mapping callers to ${r.use}`); continue; }
  // A scheduled entry rests on the vendor's own shutdown notice, which the
  // upstream catalog may not carry yet.
  if (r.asItselfUntil && !expiryOf(m)) warn(`RETIRING_MODELS: ${id} is scheduled for ${r.until} from the vendor's notice; the upstream lists no expiration date yet`);
  // The upstream clears expiration_date once the date passes and lists the id
  // until its endpoints are removed, so past `until` a missing date is the
  // retirement in progress, not a withdrawn one.
  else if (!expiryOf(m) && Date.now() >= Date.parse(`${r.until}T00:00:00Z`)) warn(`RETIRING_MODELS: ${id} is past its ${r.until} retirement and still listed upstream with no date - its entry stays, mapping callers to ${r.use}`);
  else ok(!!expiryOf(m), `RETIRING_MODELS: ${id} carries an upstream expiration date (${expiryOf(m) || "none - a refusal with no retirement behind it"})`);
  ok(ids.has(r.use) && !!tierFor(r.use), `RETIRING_MODELS: ${id}'s named successor ${r.use} is live and admitted`);
}
// 5b. DEFAULTS have no horizon: a tier's defaultModel is what a caller who names
//     no model is served, and OpenClaw's PRIMARY_PREFERENCE is what `setup`
//     writes into a user's config. A chain can walk past an expiring link; a
//     default needs a decided successor, so ANY expiration date upstream fails
//     now. Built 2026-09-18 for claude-haiku-4.5 (metered default + OpenClaw's
//     first pick; retirement floor 2026-10-15, no notice yet, no haiku-5 in the
//     catalog to switch to) - the old rule watched ranked/fallback ids only.
{
  const defaults = new Set([
    ...Object.values(TIERS).map((t) => t.defaultModel).filter(Boolean),
    ...PRIMARY_PREFERENCE,
  ]);
  ok(defaults.has("anthropic/claude-haiku-4.5") && PRIMARY_PREFERENCE[0] === "anthropic/claude-haiku-4.5", "the default set covers the metered tier default and OpenClaw's first pick (haiku-4.5 today)");
  for (const id of defaults) {
    const m = models.find((x) => x.id === id);
    if (!m && isStealth(id)) { warn(`default ${id} is a stealth listing and is gone - expected, not a failure`); continue; }
    ok(!!m, `default model ${id} is live upstream`);
    if (!m) continue;
    const exp = expiryOf(m);
    ok(!exp, `default model ${id} carries no expiration/deprecation date upstream${exp ? ` (marked ${exp}: pick a successor - it is served to callers who name no model)` : ""}`);
  }
}

// 5c. REPORT products call one fixed model per stage with no failover chain, so
//     they sit with the defaults: a missing id fails, and so does any upstream
//     expiration date (a report needs a decided successor before its model goes).
//     Each kit exports its list "for the live-catalog guard"; until 2026-10-04
//     nothing here imported them, so a retired report model would have surfaced
//     only as a failed paid report.
{
  const REPORT_MODELS = {
    "domain-audit": DOMAIN_AUDIT_MODELS, dossier: DOSSIER_MODELS, "filing-report": FILING_MODELS,
    "fund-report": FUND_MODELS, "insider-report": INSIDER_MODELS, "linkedin-article": LINKEDIN_MODELS,
    "recall-report": RECALL_MODELS, "contractor-report": CONTRACTOR_MODELS, research: RESEARCH_MODELS, "ticker-pack": TICKER_PACK_MODELS,
    "token-brief": TOKEN_BRIEF_MODELS, "token-risk": TOKEN_RISK_MODELS,
  };
  const reportIds = new Map();
  for (const [kit, list] of Object.entries(REPORT_MODELS)) {
    ok(Array.isArray(list) && list.length > 0, `report kit ${kit} exports its model list`);
    for (const id of list || []) reportIds.set(id, [...(reportIds.get(id) || []), kit]);
  }
  for (const [id, kits] of reportIds) {
    const m = models.find((x) => x.id === id);
    ok(!!m, `report model ${id} is live upstream (${kits.join(", ")})`);
    if (!m) continue;
    const exp = expiryOf(m);
    ok(!exp, `report model ${id} carries no expiration/deprecation date upstream${exp ? ` (marked ${exp}: pick a successor for ${kits.join(", ")})` : ""}`);
  }
}

// 6. Flex table: every FLEX_MODELS entry must still carry a "*/flex" endpoint
//    upstream - flex on a model without one 404s and costs a failed attempt
//    per call (the same wasted-round-trip class as a dead chain link).
//    flexModelIds() adds a retiring id's flex row while it is served as itself.
for (const id of flexModelIds()) {
  let tags = null;
  try {
    const r = await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { signal: AbortSignal.timeout(30_000) });
    if (r.ok) tags = ((await r.json())?.data?.endpoints || []).map((e) => String(e.tag || ""));
  } catch { /* reported below */ }
  ok(Array.isArray(tags) && tags.some((t) => /\/flex$/.test(t)), `flex: ${id} still has a flex endpoint upstream${tags ? ` (tags: ${tags.join(", ")})` : " (endpoints unreadable)"}`);
}
// Informational, never fails: ranked/fallback models that gained flex since the table was written.
{
  const watchedIds = [...new Set([...Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()), ...Object.values(TIERS).flatMap((t) => t.fallbacks || [])])]
    .filter((m) => /^(openai|google)\//.test(m) && !flexModelIds().some((p) => m === p || m.startsWith(p + "-")));
  const gained = [];
  for (const id of watchedIds) {
    try {
      const r = await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { signal: AbortSignal.timeout(30_000) });
      if (r.ok && ((await r.json())?.data?.endpoints || []).some((e) => /\/flex$/.test(String(e.tag || "")))) gained.push(id);
    } catch { /* informational */ }
  }
  if (gained.length) console.log(`note - ranked models with a flex endpoint not yet in FLEX_MODELS: ${gained.join(", ")}`);
}

// 7. Reasoning table: every REASONING_MODELS entry must still describe a live
//    reasoning model whose supported_efforts contain every effort we list
//    (an effort we might inject that upstream dropped = a 400 per call), and
//    whose reasoning is default-on or mandatory (else the default injection is
//    pointless). Prefix rows (gpt-5.6-) are checked against every live id
//    that matches. reasoningRows() adds a retiring id's row while it is served
//    as itself, so the row stops being graded on the id's retirement date.
for (const row of reasoningRows()) {
  const label = row.id || row.prefix;
  const matches = models.filter((m) => reasoningRowMatches(row, m.id));
  if (matches.length === 0 && isStealth(label)) {
    warn(`reasoning: stealth listing ${label} is gone from the live catalog - EXPECTED, not a CI failure (see above).`);
    continue;
  }
  ok(matches.length > 0, `reasoning: ${label} matches at least one live model`);
  // A live id is served by the LONGEST row that matches it (reasoningProfile),
  // so a prefix row is graded only on the ids no longer row claims
  // (meta/muse-spark-open has its own row under the meta/muse-spark prefix).
  const keyLen = (r) => (r.id || r.prefix).length;
  const governs = (m) => !reasoningRows().some((o) => o !== row && keyLen(o) > keyLen(row) && reasoningRowMatches(o, m.id));
  for (const m of matches.filter(governs)) {
    const r = m.reasoning || {};
    const live = Array.isArray(r.supported_efforts) ? r.supported_efforts : [];
    const missing = row.efforts.filter((e) => !live.includes(e));
    ok(missing.length === 0, `reasoning: ${m.id} supports every effort we list${missing.length ? ` (missing upstream: ${missing.join(", ")}; live: ${live.join(", ")})` : ""}`);
    // `adaptive` rows (Claude Haiku 5.5): the catalog lists a default effort
    // but neither flag; thinking is adaptive, on by default.
    ok(r.mandatory === true || r.default_enabled === true || (row.adaptive === true && typeof r.default_effort === "string"), `reasoning: ${m.id} still reasons by default (mandatory=${r.mandatory}, default_enabled=${r.default_enabled}) - else drop it from the table`);
    // The `mandatory` flag picks what reasoningOffFor sends (the report kits'
    // least-reasoning request): `enabled: false` on a mandatory model is a 400
    // per call, the lowest effort on one that can switch off spends tokens.
    ok((row.mandatory === true) === (r.mandatory === true), `reasoning: ${label} mandatory flag matches the live catalog for ${m.id} (row ${row.mandatory === true}, live ${r.mandatory === true})`);
  }
}
// Availability successors (AVAILABILITY_SUCCESSORS) stand in for a requested
// model whose hosts are all down. Each must be live, support tools whenever the
// requested model does (the 2026-10-06 outage was a tool-using agent), and cost
// no more at its DEAREST live endpoint than the requested model's private row:
// that row is the max_price cap and the metered quote the successor serves under.
for (const [requested, succ] of Object.entries(AVAILABILITY_SUCCESSORS).flatMap(([r, list]) => list.map((m) => [r, m]))) {
  ok(ids.has(succ), `availability successor ${succ} (for ${requested}) is live`);
  ok(Object.keys(TIERS).some((t) => tierAllows(t, requested) && tierAllows(t, succ)), `${succ} is served on a tier that serves ${requested}`);
  const endpoints = async (id) => {
    try { return (await (await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })).json())?.data?.endpoints || []; } catch { return null; }
  };
  const [reqEps, succEps] = [await endpoints(requested), await endpoints(succ)];
  ok(Array.isArray(succEps) && succEps.length > 0, `${succ}: live endpoints readable`);
  if (!Array.isArray(succEps) || !succEps.length) continue;
  const tools = (eps) => (eps || []).some((e) => (e.supported_parameters || []).includes("tools"));
  ok(!tools(reqEps) || tools(succEps), `${succ} supports tools wherever ${requested} does`);
  // The successor serves under the requested model's row on the metered tier
  // (provider.max_price = costFor(requested)), and every link is re-clamped at
  // its OWN row on every tier. So a successor endpoint dearer than the
  // requested row is safe only when (a) the successor's own row covers it and
  // (b) endpoints inside the requested row remain, with tools wherever the
  // requested model has them, for the metered cap to route to.
  // Priority endpoints are graded as rule 4 grades them: never routed on a
  // tier without the priority knob, and divided by priorityFactorFor on a
  // tier with it, where the clamp prices the row at that factor.
  const row = costFor(requested);
  const succRow = costFor(succ);
  const sharedPriorityTiers = Object.keys(TIERS).filter((t) => TIERS[t].priority === true && tierAllows(t, requested) && tierAllows(t, succ));
  const priorityShared = sharedPriorityTiers.length > 0;
  // The strictest factor the requested model is priced at on a shared tier.
  const sharedFactor = priorityShared ? minOf(sharedPriorityTiers.map((t) => priorityFactorFor(requested, TIERS[t]))) : PRIORITY_PRICE_FACTOR;
  const graded = succEps.flatMap((e) => {
    if (!PRIORITY_TAG.test(String(e?.tag || ""))) return [e];
    if (!priorityShared) return [];
    const scaled = Object.fromEntries(["prompt", "completion"].map((k) => [k, Number(e?.pricing?.[k]) / sharedFactor]));
    return [{ ...e, pricing: { ...e.pricing, ...scaled } }];
  });
  const priceOf = (e, k) => Number(e?.pricing?.[k]) * 1e6;
  const within = (e, r) => ["prompt", "completion"].every((k) => !Number.isFinite(priceOf(e, k)) || priceOf(e, k) <= r[k] + 1e-9);
  const dear = (k) => maxOf(graded.map((e) => priceOf(e, k)).filter(Number.isFinite));
  ok(graded.length > 0, `${succ}: at least one endpoint is routable on a tier that serves ${requested} (${graded.length} of ${succEps.length})`);
  const cheaper = graded.every((e) => within(e, row));
  if (cheaper) {
    ok(true, `${succ}'s dearest routable endpoint costs no more than ${requested}'s row`);
  } else {
    const capped = graded.filter((e) => within(e, row));
    const covered = !!succRow && graded.every((e) => within(e, succRow));
    ok(covered, `${succ}'s own row covers its dearest routable endpoint, so the per-link clamp holds where it costs more than ${requested}'s row${covered ? "" : brief(" (amounts withheld in CI)", ` (live ${dear("prompt")}/${dear("completion")} per 1M vs row ${succRow ? `${succRow.prompt}/${succRow.completion}` : "none"})`)}`);
    ok(capped.length > 0, `${succ} keeps live endpoints inside ${requested}'s row for the metered cap to route to (${capped.length} of ${graded.length})`);
    ok(!tools(reqEps) || tools(capped), `${succ} supports tools on an endpoint inside ${requested}'s row wherever ${requested} supports tools`);
  }
}

// Direct upstream (src/gateway-direct-pricebook.js): with DIRECT_UPSTREAM_URL
// and DIRECT_UPSTREAM_MODELS set (Actions secrets on model-drift.yml), every
// mapped model's listed prices on the direct upstream's public listing (no key)
// must parse, be positive, carry no per-request fee, and pass the serving
// guard's listed comparison against the OpenRouter endpoints each admitting
// tier can route to (priority endpoints and endpoints above the tier's
// max_price excluded; the metered tier's bound is the model's own row) at one
// of the guard's reference call shapes. Serving already keeps such a model on
// OpenRouter; this opens the drift issue. The ids come from a secret, so the
// lines carry counts and neutral reason codes only: never an id, a price or
// the upstream's address.
{
  const inputs = directUpstreamInputs();
  if (inputs === "half") ok(false, "direct upstream: one of DIRECT_UPSTREAM_URL and DIRECT_UPSTREAM_MODELS is set without the other, so nothing of it was checked");
  else if (inputs === "skip") {
    skippedProviders.push("direct-upstream");
    console.log("note - DIRECT_UPSTREAM_URL / DIRECT_UPSTREAM_MODELS unset: the direct-upstream listed-price check is skipped");
  } else {
    // The listing needs no key; a placeholder only satisfies the config parser and is sent nowhere.
    const cfg = directUpstreamConfig({ ...process.env, DIRECT_UPSTREAM_KEY: process.env.DIRECT_UPSTREAM_KEY || "listing-read-sends-no-key" });
    ok(!!cfg, "direct upstream: DIRECT_UPSTREAM_URL and DIRECT_UPSTREAM_MODELS parse");
    let listing = null;
    if (cfg) {
      try {
        const r = await fetch(cfg.modelsUrl, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
        const j = r.ok ? await r.json() : null;
        listing = Array.isArray(j?.data) && j.data.length ? new Map(j.data.filter((m) => typeof m?.id === "string").map((m) => [m.id, m])) : null;
      } catch { listing = null; }
      ok(!!listing, "direct upstream: the public model listing is readable");
    }
    // A mapped id no direct attempt reaches (retired, no tier), and a family
    // failover the map misses whose successor the listing offers, fail here,
    // by code and count only. With no listing a failover is a note, not a
    // failure: an unoffered successor is no gap anyone can close.
    if (cfg) {
      const all = directMapGaps(cfg.models, { offered: listing ? listing.keys() : null });
      const gaps = all.filter((g) => !g.info);
      const gapCodes = Object.entries(gaps.reduce((a, g) => ({ ...a, [g.code]: (a[g.code] || 0) + 1 }), {})).map(([c, n]) => `${c} x${n}`).join(", ");
      ok(gaps.length === 0, `direct upstream: every mapped id can take a direct attempt and every family failover is mapped${gapCodes ? ` (${gapCodes})` : ""}`);
      if (all.length > gaps.length) console.log(`note - direct upstream: ${all.length - gaps.length} family failover(s) or listed id(s) unchecked, no listing to read`);
    }
    if (cfg && listing) {
      const reasons = {};
      let graded = 0, degraded = 0, unbounded = 0;
      for (const [orId, upId] of cfg.models) {
        graded++;
        const found = new Set();
        const m = listing.get(upId);
        const direct = m ? parseDirectPricing(m.pricing) : { reason: "unlisted" };
        if (direct.reason) found.add(direct.reason);
        const eps = direct.reason ? null : await endpointPrices(orId);
        if (!direct.reason && !(Array.isArray(eps) && eps.length)) found.add("endpoints_unreadable");
        const slugs = Object.keys(TIERS).filter((sl) => tierAllows(sl, orId));
        if (!slugs.length) found.add("no_tier");
        if (!found.size) {
          for (const slug of slugs) {
            const tier = TIERS[slug];
            const bound = tier.metered ? costFor(orId) : tier.maxPrice;
            const routable = eps.filter((e) => !PRIORITY_TAG.test(e.tag) && (!bound || (e.p <= bound.prompt + 1e-9 && e.c <= bound.completion + 1e-9))).map((e) => ({ prompt: e.p, completion: e.c }));
            if (!routable.length) { unbounded++; continue; }
            if (listedNotCheaperAnywhere(direct, routable)) found.add("listed_prices");
          }
        }
        if (found.size) degraded++;
        for (const r of found) reasons[r] = (reasons[r] || 0) + 1;
      }
      const codes = Object.entries(reasons).map(([r, n]) => `${r} x${n}`).join(", ");
      ok(degraded === 0, `direct upstream: ${graded} mapped model(s) graded, ${degraded} degraded${codes ? ` (${codes})` : ""}`);
      if (unbounded) console.log(`note - direct upstream: ${unbounded} model-tier pair(s) with no routable OpenRouter endpoint under the tier's bound`);
    }
  }
}

// Published examples name a real model. The tier tables above can be clean
// while a route's discovery example still names an id that left the catalog
// (v1-chat-premium shipped "anthropic/claude-opus-4" after it was gone, which
// the tier's "anthropic/claude-opus" prefix still admits): a buyer who copies
// the example gets an upstream failure. Only "vendor/model" ids are checked;
// bare ids go to a first-party API, not OpenRouter.
{
  const anyLive = (m) => ids.has(m) || speechIds.has(m) || imageIds.has(m) || videoIds.has(m);
  const kits = [LLM_GATEWAY_TOOLS, LLM_MESSAGES_TOOLS, LLM_RESPONSES_TOOLS, LLM_GEMINI_TOOLS, LLM_CONTEXT_TOOLS, LLM_TOOLS, IMAGES_FAST_TOOLS];
  for (const tool of kits.flat()) {
    const named = [tool.discovery?.input?.model, tool.discovery?.output?.example?.model]
      .filter((m) => typeof m === "string" && m.includes("/") && !isStealth(m));
    const dead = [...new Set(named)].filter((m) => !anyLive(m));
    if (named.length) ok(dead.length === 0, `${tool.slug}: the published example names a live model${dead.length ? ` (dead: ${dead.join(", ")})` : ""}`);
  }
}
// Informational: ranked/fallback models that reason by default but are NOT in the table
// (they would get no default effort and could return paid empty "length" answers).
{
  const watchedIds = [...new Set([...Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()), ...Object.values(TIERS).flatMap((t) => t.fallbacks || [])])];
  const untabled = watchedIds.filter((id) => { const m = models.find((x) => x.id === id); const r = m?.reasoning; return r && (r.mandatory === true || r.default_enabled === true) && Array.isArray(r.supported_efforts) && !reasoningRows().some((row) => reasoningRowMatches(row, id)); });
  if (untabled.length) console.log(`note - ranked/fallback models that reason by default but have no REASONING_MODELS row: ${untabled.join(", ")}`);
}
// Every exact id the tiers name (a tier entry that is itself a live id, a
// default, a fallback, a rung, a family name's concrete model) that reasons by
// default with an effort list has a REASONING_MODELS row: without one a tier
// injects no effort and a small budget can be spent reasoning.
{
  const liveIds = new Set(models.map((m) => m.id));
  const exact = new Set([...Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()), ...Object.values(PREFIX_CANONICAL)]);
  for (const [slug, t] of Object.entries(TIERS)) {
    for (const p of advertisedTiers[slug].prefixes) if (liveIds.has(p)) exact.add(p);
    for (const m of [t.defaultModel, t.defaultModelCompat, ...(t.fallbacks || [])]) if (m) exact.add(m);
  }
  const untabled = [...exact].filter((id) => { const r = models.find((x) => x.id === id)?.reasoning; return r && (r.mandatory === true || r.default_enabled === true) && Array.isArray(r.supported_efforts) && !reasoningRows().some((row) => reasoningRowMatches(row, id)); });
  ok(exact.size > 10 && untabled.length === 0, `every exact admitted id that reasons by default has a REASONING_MODELS row (${exact.size} ids read)${untabled.length ? `; missing: ${untabled.join(", ")}` : ""}`);
}

console.log(`\n${pass} passed, ${fail} failed${skippedProviders.length ? `; not checked: ${skippedProviders.join(", ")}` : ""}`);
if (skippedProviders.length) console.log(skippedLine(skippedProviders));
const exitCode = guardExitCode({ failed: fail, staleHighFailed: staleHighFail });
if (exitCode === STALE_HIGH_ONLY_EXIT) console.log(STALE_HIGH_ONLY_MARKER);
process.exit(exitCode);
