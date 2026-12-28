#!/usr/bin/env node
// Paid-route contract sweep of what PAYMENT-REQUIRED emits. Boots the real
// server against a local /supported stub (no payment is ever made); every
// route builds the same x402 v2 challenge it builds in production, and each
// one is checked against the official schemas, the Bazaar validators, the
// byte budgets and its own published example.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { bootServer } from "./lib/boot-server.js";
import { parsePaymentRequired, ResourceInfoSchema } from "@x402/core/schemas";
import { validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";
import { boundedSchemaFromExample, SHAPE_HAPPY_PATH_ONLY } from "../src/openapi-schema.js";
import { gradeX402Response } from "../src/tools/x402-kit.js";
import { CAIP2_PATTERN } from "../src/avm-network.js";
import { hasShortenedExample, replayableInput, openapiOperation } from "./lib/replayable-example.js";
import { listingInjectionFinding, addressesReader } from "../src/listing-screen.js";
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { BAZAAR_DESCRIPTIONS, BAZAAR_OUTPUT_SCHEMAS, BAZAAR_SERVICE_NAMES, BAZAAR_TAG_LEADS, bazaarCapDescription, isExamplePointer, TAG_FILLER, slugRepeatsTag } from "../src/payments.js";
import { attributionTailOf } from "../src/data-attribution.js";
import { listingCompletenessGaps } from "../src/own-listing-rules.js";
import { FLAGSHIPS } from "./bazaar-rank-monitor.js";

// Routes whose 402 carried a real sample output on the baseline tree. A route
// over its byte budget may carry the /openapi.json pointer instead (counted
// apart below); one of these giving up its real example to it is a regression.
const REAL_EXAMPLE_BASELINE = new Set(JSON.parse(readFileSync(new URL("./bazaar-example-baseline.json", import.meta.url), "utf8")).routes);
// The typed-judgment listings (descriptionFirst in their kits): each keeps its
// whole description beside the sample-answer pointer, and judge its model enum.
const openapiOutputExample = (openapi, endpoint) => {
  const ok = openapiOperation(openapi, endpoint.method || "GET", endpoint.path)?.responses?.["200"]?.content?.["application/json"];
  return ok?.example ?? ok?.examples?.default?.value;
};
const WHOLE_LISTING_ROUTES = new Set(["POST /v1/judge", "POST /v1/decisions", "POST /api/loop-gate"]);
// The encoded challenge header a buyer echoes back stays under this.
const MAX_HEADER_CHARS = 12_000;
// The JSON body mirrors the header's PaymentRequired object (see
// src/payment-required-body.js). Nobody echoes the body back, so this is not
// the header's echo ceiling; it is a ratchet so a mirrored body cannot grow
// without anyone noticing.
const MAX_BODY_BYTES = 12_000;
// That ceiling is checked on this boot's single rail, where bodies run about
// half the size a many-rail offer produces, so on its own it cannot see a
// production-shaped body. The composition check can: a mirrored body is the
// decoded header plus our own fields and nothing more, so it is bounded by the
// header (which scripts/test-challenge-size.js caps against production) plus
// our own fields, and those are capped here.
const MAX_OWN_FIELD_BYTES = 2_048;
// The switch-on pass (RETURNING_WALLET_PRICE=on in this suite's environment,
// run as a lane step of its own): every eligible route's 402 body then also
// carries `returningWalletPrice` (src/returning-wallet.js), and every bound
// above must hold with it. Each request names, and proves (a signature of its
// own per route, X-Agent402-Wallet-Proof), a wallet that has never paid, so
// the body measured is the widest the offer takes on an unpaid request (the
// offer plus the reason the quote did not change).
const RETURNING_WALLET_ON = String(process.env.RETURNING_WALLET_PRICE ?? "").trim().toLowerCase() === "on";
const { privateKeyToAccount } = await import("viem/accounts");
const UNUSED_ACCOUNT = privateKeyToAccount("0x" + "5a".repeat(32));
const UNUSED_WALLET = UNUSED_ACCOUNT.address.toLowerCase();
/** The hint and its proof for one route of the server at `origin` (the host name a proof names is BASE_URL's). */
async function unusedWalletHeaders(origin, route) {
  const host = new URL(process.env.BASE_URL || origin).hostname.toLowerCase();
  const time = Math.floor(Date.now() / 1000);
  const message = `Agent402 returning-wallet price\nhost: ${host}\nroute: ${route}\nwallet: ${UNUSED_WALLET}\ntime: ${time}`;
  return { "X-Agent402-Wallet": UNUSED_WALLET, "X-Agent402-Wallet-Proof": `${time}.${await UNUSED_ACCOUNT.signMessage({ message })}` };
}
// Routes listed at the returning-wallet minimum price ($0.001 by default) carry
// no offer, so the floor counts only routes above it (275 at this writing).
const MIN_OFFER_ROUTES = 250;
const MIN_ROUTES = 560;
const CONCURRENCY = 12;
let base = "";

// The helper's contract, checked before anything boots: an object example
// gets an object schema, anything else gets none.
for (const v of [null, "raw", [1, 2], 7, true]) {
  if (boundedSchemaFromExample(v, 500) !== null) throw new Error(`boundedSchemaFromExample(${JSON.stringify(v)}) should be null`);
}
if (boundedSchemaFromExample({ ok: true }, 500)?.type !== "object") throw new Error("boundedSchemaFromExample({ ok: true }) should be an object schema");
// listingOmitsOutputFields: the 402 sample leaves out the named dotted paths
// and keeps everything else; a path the sample lacks changes nothing.
{
  const { withoutListingOmittedOutputFields } = await import("../src/payments.js");
  const d = { input: { a: 1 }, output: { example: { a: 1, b: { c: 2, d: 3 } } } };
  const cut = withoutListingOmittedOutputFields(d, ["b.c", "x.y"]);
  const listed = { output: { example: { days: [{ p: 1, u: "mm" }, { p: 2, u: "mm" }], n: [1] } } };
  const through = withoutListingOmittedOutputFields(listed, ["days.u"]);
  if (JSON.stringify(through.output.example) !== JSON.stringify({ days: [{ p: 1 }, { p: 2 }], n: [1] }) || listed.output.example.days[0].u !== "mm" || withoutListingOmittedOutputFields(listed, ["n.u", "days.z"]) !== listed) throw new Error("a path through a list drops the field from each record, in a copy, and a path no record carries changes nothing");
  if (JSON.stringify(cut.output.example) !== JSON.stringify({ a: 1, b: { d: 3 } }) || d.output.example.b.c !== 2 || withoutListingOmittedOutputFields(d, ["z"]) !== d) throw new Error("withoutListingOmittedOutputFields drops only the named paths, in a copy");
}

// The stub facilitator: answers /supported for Base exact, nothing else.
const stub = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url === "/supported") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    } else { res.writeHead(404); res.end(); }
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubPort = stub.address().port;

// Dummy keys let the gated paid routes register without reaching an upstream.
const serverEnv = (extra = {}) => ({
  FREE_MODE: "",
  NODE_ENV: "test",
  NETWORK: "base",
  PAYMENT_NETWORKS: "base",
  WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
  FACILITATOR_URL: `http://127.0.0.1:${stubPort}`,
  CDP_API_KEY_ID: "",
  CDP_API_KEY_SECRET: "",
  OPENROUTER_TTS_ENABLED: "true",
  X_BEARER_TOKEN: "test",
  APOLLO_API_KEY: "test",
  TYPESAFE_API_KEY: "test",
  X402_INDEX_CRAWL: "off",
  MPP_INDEX_CRAWL: "off",
  MONITOR_SCHEDULER: "off",
  FREE_ALERTS: "off",
  FOLLOWUPS: "off",
  STATS_ALLOW_EPHEMERAL: "true",
  ...extra,
});
const booting = bootServer({ stores: false, timeoutMs: 60_000, env: serverEnv() });
let child = null;

const failures = [];
const fail = (route, problem) => { failures.push(`${route}: ${problem}`); };
const jsonType = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v === "number" ? "number" : typeof v);

try {
  const srv = await booting.catch((e) => { throw new Error(`server did not boot:\n${e.message.slice(-1200)}`); });
  child = srv.child;
  base = srv.url;
  const pricing = await (await fetch(`${base}/api/pricing`)).json();
  const endpoints = Array.isArray(pricing.endpoints) ? pricing.endpoints : [];
  if (!endpoints.length) throw new Error("/api/pricing lists no endpoints");
  if (endpoints.length < MIN_ROUTES) throw new Error(`/api/pricing lists ${endpoints.length} routes, fewer than the ${MIN_ROUTES} floor`);
  // The paid sweeps replay each 402's example input; a long string there is
  // a placeholder, and the full example must come back from /openapi.json.
  const openapi = await (await fetch(`${base}/openapi-full.json`)).json();
  let shortenedExamples = 0;

  const rows = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < endpoints.length) {
      const endpoint = endpoints[cursor++];
      const method = String(endpoint.method || "GET").toUpperCase();
      const route = `${method} ${endpoint.path}`;
      try {
        const res = await fetch(base + endpoint.path, {
          method,
          headers: { "content-type": "application/json", ...(RETURNING_WALLET_ON ? await unusedWalletHeaders(base, route) : {}) },
          body: /^(POST|PUT|PATCH)$/.test(method) ? "{}" : undefined,
          signal: AbortSignal.timeout(20_000),
        });
        const bodyText = await res.text();
        rows.push({ endpoint, route, status: res.status, encoded: res.headers.get("payment-required") || "", bodyText, cacheControl: res.headers.get("cache-control") || "" });
      } catch (e) { fail(route, `request failed: ${e.message}`); }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  // The amount a 402 asks for against what the price list publishes. A
  // fixed-price route asks exactly its list price. A quoted route (its row says
  // quoted: true with a quoteRange) prices the body it was sent, so its 402 for
  // this probe's empty body lands anywhere inside the published range, whose
  // floor is the list price. This boot offers Base only, so accepts[0] is USDC
  // on Base at six decimals; compared as integer micro-dollars.
  const microOf = (usd) => Math.round(Number(String(usd ?? "").replace(/[^0-9.]/g, "")) * 1e6);
  let fixedPriced = 0;
  let quotedPriced = 0;
  // Output-schema tallies: routes whose published fields are all required,
  // happy-path-only routes, and routes whose example is not an object.
  const schemaTally = { fullyRequired: 0, happyPathOnly: 0, nonObject: 0 };
  let largestHeader = { route: "", bytes: 0 };
  let largestBody = { route: "", bytes: 0 };
  let largestOwn = { route: "", bytes: 0 };
  const ownSizes = [];
  const offer = { routes: 0, widest: 0 };
  let speechChecked = false;
  // path -> listing mimeType, for every tool whose example answers raw bytes.
  const binaryListings = new Map();
  const method0 = (route) => route.split(" ")[0];
  let extractTagSeen = false;
  // Slugs whose 402 lists the Bazaar title (BAZAAR_SERVICE_NAMES), and the
  // control that keeps its catalog name.
  const bazaarTitlesSeen = new Set();
  let titleControlSeen = false;
  // Slugs whose 402 lists its written output schema (BAZAAR_OUTPUT_SCHEMAS),
  // and a control that keeps the schema typed from its example.
  const writtenSchemasSeen = new Set();
  let writtenControlSeen = false;
  const ajv = new Ajv({ strict: false, allErrors: true });
  // Fields the Bazaar ranks on (description, output schema, service metadata):
  // routes that carry each one, printed and required of every route.
  const has = { serviceName: 0, tags: 0, icon: 0, description: 0, input: 0, output: 0, outputSchema: 0, screened: 0 };
  // A pointer stands in for a sample output too large for the 402: legitimate
  // for an oversized route, counted apart so it never reads as a real example.
  has.outputPointer = 0; has.outputSchemaPointer = 0;
  has.complete = 0;
  const flagshipsSeen = new Set();
  let wholeListingSeen = 0;
  // The transcription routes declare the two fields a cut answer adds
  // (discovery.output.optional); their listing's schema carries both.
  const TRIM_ROUTES = new Set(["/api/transcribe", "/api/transcribe-pro", "/v1/audio/transcriptions", "/v1/pro/audio/transcriptions"]);
  let trimSeen = 0;
  const attributedSeen = new Set();
  const LISTING_ICON = /\.(?:png|jpe?g|webp|gif)$/i;
  const iconPaths = new Set();

  for (const { endpoint, route, status, encoded, bodyText, cacheControl } of rows) {
    if (status !== 402) { fail(route, `expected 402, got ${status}`); continue; }
    if (!encoded) { fail(route, "missing PAYMENT-REQUIRED header"); continue; }
    if (encoded.length > largestHeader.bytes) largestHeader = { route, bytes: encoded.length };
    if (encoded.length > MAX_HEADER_CHARS) fail(route, `${encoded.length}-char PAYMENT-REQUIRED header exceeds ${MAX_HEADER_CHARS}`);
    let paymentRequired;
    try { paymentRequired = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
    catch (e) { fail(route, `challenge is not base64 JSON: ${e.message}`); continue; }
    const parsed = parsePaymentRequired(paymentRequired);
    if (!parsed.success) fail(route, `PaymentRequiredSchema: ${parsed.error?.issues?.[0]?.message || "invalid"}`);

    // The body carries the same object as the header, key for key.
    const bodyBytes = Buffer.byteLength(bodyText || "");
    if (bodyBytes > largestBody.bytes) largestBody = { route, bytes: bodyBytes };
    if (bodyBytes > MAX_BODY_BYTES) fail(route, `${bodyBytes}-byte 402 body exceeds ${MAX_BODY_BYTES}`);
    let body = null;
    try { body = JSON.parse(bodyText); } catch { fail(route, `402 body is not JSON: ${String(bodyText).slice(0, 80)}`); }
    if (body) {
      const differs = Object.keys(paymentRequired).filter((k) => !isDeepStrictEqual(body[k], paymentRequired[k]));
      if (differs.length) fail(route, `402 body does not mirror the header on: ${differs.join(",")}`);
      const own = Object.fromEntries(Object.entries(body).filter(([k]) => !(k in paymentRequired)));
      const ownBytes = Buffer.byteLength(JSON.stringify(own));
      if (ownBytes > largestOwn.bytes) largestOwn = { route, bytes: ownBytes };
      ownSizes.push({ route, bytes: ownBytes });
      // The returning-wallet offer: on eligible routes while the switch is on
      // (in fields, with the reason this unused wallet is quoted list), and on
      // no route while it is off.
      if (own.returningWalletPrice !== undefined) {
        const field = own.returningWalletPrice;
        offer.routes++;
        offer.widest = Math.max(offer.widest, Buffer.byteLength(JSON.stringify(field)));
        if (!RETURNING_WALLET_ON) fail(route, "402 body carries returningWalletPrice with the switch off");
        else if (field?.header !== "X-Agent402-Wallet" || field.applied !== false || field.why !== "unqualified" || field.note !== undefined) fail(route, `returningWalletPrice for a wallet that never paid reads ${JSON.stringify(field).slice(0, 200)}`);
      }
      if (ownBytes > MAX_OWN_FIELD_BYTES) fail(route, `402 body's own fields (${Object.keys(own).join(",")}) take ${ownBytes} bytes, over ${MAX_OWN_FIELD_BYTES}`);
      const headerJsonBytes = Buffer.from(encoded, "base64").length;
      if (bodyBytes > headerJsonBytes + ownBytes) fail(route, `402 body is ${bodyBytes} bytes, more than the decoded header (${headerJsonBytes}) plus its own fields (${ownBytes})`);
      const bodyParsed = parsePaymentRequired(body);
      if (!bodyParsed.success) fail(route, `402 body PaymentRequiredSchema: ${bodyParsed.error.issues[0]?.message || "invalid"}`);
      // Our own grader, run on our own mirrored body: no tool description or
      // example may make it read as an internal-error leak.
      const graded = gradeX402Response({ href: `${base}${endpoint.path}`, protocol: "https:", status, cacheControl, bodyText, paymentRequiredHeader: encoded });
      const hygiene = (graded.checks || []).find((c) => c.id === "error-hygiene");
      const terms = (graded.checks || []).find((c) => c.id === "terms-present");
      if (terms?.status !== "pass") fail(route, `402 terms fail our own audit: ${terms?.detail || "check missing"}`);
      if (!hygiene || hygiene.status !== "pass") fail(route, `402 body fails error-hygiene: ${hygiene?.detail || "check missing"}`);
    }
    const listing = paymentRequired.resource || {};
    if (typeof listing.serviceName === "string" && listing.serviceName.trim()) has.serviceName++; else fail(route, "listing has no serviceName");
    if (Object.hasOwn(BAZAAR_SERVICE_NAMES, endpoint.slug ?? "")) {
      if (listing.serviceName === BAZAAR_SERVICE_NAMES[endpoint.slug]) bazaarTitlesSeen.add(endpoint.slug);
      else fail(route, `listing serviceName ${JSON.stringify(listing.serviceName)} is not its Bazaar title ${JSON.stringify(BAZAAR_SERVICE_NAMES[endpoint.slug])}`);
      const lead = BAZAAR_TAG_LEADS[endpoint.slug] || [];
      if (lead.length && !lead.every((t, i) => listing.tags?.[i + 1] === t)) fail(route, `listing tags ${JSON.stringify(listing.tags)} do not lead with ${JSON.stringify(lead)} after the category`);
    }
    if (endpoint.slug === "weather-hourly") {
      if (listing.serviceName === "Hourly weather forecast (global)") titleControlSeen = true;
      else fail(route, `control: listing serviceName ${JSON.stringify(listing.serviceName)} is not the catalog name`);
    }
    if (Array.isArray(listing.tags) && listing.tags.length >= 1 && listing.tags.length <= 5 && (!endpoint.category || listing.tags[0] === endpoint.category)) has.tags++;
    else fail(route, `listing tags are not 1..5 led by the category: ${JSON.stringify(listing.tags)}`);
    // The slug outranks the generic fillers: a listing that reaches a filler
    // carries its slug first, unless the slug only repeats a tag it has.
    if (Array.isArray(listing.tags) && endpoint.slug) {
      // The trailing run of fillers (a tool may carry "x402" as its own tag).
      let firstFiller = listing.tags.length;
      while (firstFiller > 0 && TAG_FILLER.includes(listing.tags[firstFiller - 1])) firstFiller--;
      if (firstFiller === listing.tags.length) firstFiller = -1;
      const named = firstFiller < 0 ? listing.tags : listing.tags.slice(0, firstFiller);
      if (firstFiller >= 0 && !named.includes(endpoint.slug) && !slugRepeatsTag(endpoint.slug, named)) fail(route, `listing reaches a filler tag before its slug: ${JSON.stringify(listing.tags)}`);
      if (listing.tags.indexOf(endpoint.slug) > firstFiller && firstFiller >= 0) fail(route, `listing puts a filler before its slug: ${JSON.stringify(listing.tags)}`);
    }
    let iconPath = "";
    try { iconPath = new URL(listing.iconUrl).pathname; } catch { /* checked below */ }
    if (LISTING_ICON.test(iconPath)) { has.icon++; iconPaths.add(iconPath); } else fail(route, `listing icon is not a PNG, JPG, WebP or GIF path: ${listing.iconUrl}`);
    const desc = String(listing.description || "");
    // The fixed flagship queries the weekly rank monitor asks the Bazaar
    // search (scripts/bazaar-rank-monitor.js): the tool each one names says
    // so in its own description, the text the search ranks, as a plain
    // phrase (a plural counts), once is enough.
    {
      const flagship = FLAGSHIPS.find((f) => f.slug === endpoint.slug);
      if (flagship) {
        flagshipsSeen.add(flagship.slug);
        const phrase = new RegExp(`\\b${flagship.query.replace(/\s+/g, "\\s+")}`, "i");
        if (!phrase.test(desc)) fail(route, `flagship query "${flagship.query}" is not a phrase in its listing description: ${desc.slice(0, 120)}`);
      }
    }
    if (desc.length >= 40 && desc.length <= 500 && !/(?:^|\s)\(?\?[a-zA-Z_]\w*=/.test(desc)) has.description++;
    else fail(route, `listing description is ${desc.length} chars or keeps a query hint (40..500, no hint): ${desc.slice(0, 80)}`);
    // The Bazaar delists metadata that reads as an instruction to an agent.
    // Our own two screens read every listing the way they read a seller's.
    {
      const finding = listingInjectionFinding(`${listing.serviceName ?? ""} ${desc} ${(listing.tags || []).join(" ")} ${endpoint.slug ?? ""} ${endpoint.path}`);
      const sentence = desc.split(/(?<=[.!?])\s+/).find((x) => addressesReader(x));
      const ident = [listing.serviceName, ...(listing.tags || [])].find((x) => x && addressesReader(x));
      if (finding || sentence || ident) fail(route, `listing trips the listing screen (${finding || "reader"}): ${sentence || ident || desc.slice(0, 80)}`);
      else has.screened++;
    }
    // The listing's content type is the one the published example answers
    // with, read from the tool def (its mimeType, which the /api/pricing row
    // carries when it is not JSON). A binary tool's listing names its bytes,
    // and its /openapi.json 200 lists the same type first.
    {
      const want = endpoint.mimeType || "application/json";
      if (listing.mimeType !== want) fail(route, `listing mimeType is ${listing.mimeType}, the tool answers its example with ${want}`);
      if (endpoint.mimeType) binaryListings.set(endpoint.path, listing.mimeType);
      const types = Object.keys(openapiOperation(openapi, method0(route), endpoint.path)?.responses?.["200"]?.content || {});
      const wantTypes = endpoint.responseTypes || [want];
      if (!isDeepStrictEqual(types, wantTypes)) fail(route, `/openapi-full.json 200 content types ${JSON.stringify(types)} are not ${JSON.stringify(wantTypes)}`);
    }
    {
      const info = ResourceInfoSchema.safeParse(paymentRequired.resource);
      if (!info.success) fail(route, `ResourceInfoSchema: ${info.error?.issues?.[0]?.message || "invalid"}`);
      const tags = Array.isArray(listing.tags) ? listing.tags : [];
      if (tags.length > 5) fail(route, `listing carries ${tags.length} tags, more than 5`);
      if (endpoint.path === "/api/extract") {
        if (tags.includes("scraping")) extractTagSeen = true;
        else fail(route, `the route-specific "scraping" tag was displaced: ${JSON.stringify(tags)}`);
      }
    }
    {
      // accepts[0] is read here ahead of the outputSchema checks below, which
      // declare their own `accepts` for the whole list.
      const amount = Number(paymentRequired.accepts?.[0]?.amount);
      const list = microOf(endpoint.price);
      if (!Number.isFinite(amount) || !(list > 0)) fail(route, `unreadable 402 amount (${paymentRequired.accepts?.[0]?.amount}) or list price (${endpoint.price})`);
      else if (endpoint.quoted === true) {
        quotedPriced++;
        const min = microOf(endpoint.quoteRange?.minUsd), max = microOf(endpoint.quoteRange?.maxUsd);
        if (!(min > 0) || !(max >= min)) fail(route, `quoted row without a usable quoteRange (${JSON.stringify(endpoint.quoteRange)})`);
        else if (min !== list) fail(route, `quoted row's floor (${min}) is not its list price (${list})`);
        else if (amount < min || amount > max) fail(route, `402 asks ${amount} micro-USD, outside the published range ${min}..${max}`);
      } else {
        fixedPriced++;
        if (amount !== list) fail(route, `402 asks ${amount} micro-USD, list price is ${list} (a route whose 402 varies must say quoted: true with a quoteRange on /api/pricing)`);
      }
    }

    const extension = paymentRequired.extensions?.bazaar;
    if (!extension) { fail(route, "missing bazaar extension"); continue; }
    {
      const input = extension.info?.input;
      if (hasShortenedExample(input?.body) || hasShortenedExample(input?.queryParams)) {
        shortenedExamples++;
        const replay = replayableInput(input, openapiOperation(openapi, endpoint.method || "GET", endpoint.path));
        if (!replay) fail(route, "the 402's example input is shortened and /openapi.json has no full example to replay");
        else if (hasShortenedExample(replay)) fail(route, "the replayable example still carries a placeholder");
      }
      if (endpoint.path === "/api/html-frames" && hasShortenedExample(input)) fail(route, "html-frames' 402 example lost its document to the byte budget");
    }
    {
      const spec = validateDiscoveryExtensionSpec(extension);
      if (!spec.valid) fail(route, `Bazaar spec: ${(spec.errors || []).join("; ")}`);
      const schemaCheck = validateDiscoveryExtension(extension);
      if (!schemaCheck.valid) fail(route, `Bazaar schema: ${(schemaCheck.errors || []).join("; ")}`);
    }
    // Completeness: the fields a listing is ranked and curated on, each one
    // present and real on every route (listingCompletenessGaps).
    {
      const gaps = listingCompletenessGaps({ endpoint, listing, extension });
      if (gaps.length) fail(route, `listing is incomplete: ${gaps.join("; ")}`);
      else has.complete++;
    }
    const example = extension.info?.output?.example;
    const outputSchema = extension.schema?.properties?.output?.properties?.example;
    // accepts[0].outputSchema (2026-09-02): the spec's own field carries the
    // extension's typed schema, on the FIRST accept only (one copy, never per
    // rail: the buyer echoes the challenge back).
    const accepts = Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : [];
    // The Bazaar validator parses every accept's network with the strict
    // CAIP-2 grammar (reference at most 32 characters of [-_a-zA-Z0-9]); one
    // id outside it drops the whole route from discovery.
    for (const a of accepts) if (!CAIP2_PATTERN.test(String(a?.network || ""))) fail(route, `accept network "${a?.network}" is not a strict CAIP-2 id`);
    if (outputSchema) {
      if (JSON.stringify(accepts[0]?.outputSchema) !== JSON.stringify(outputSchema)) fail(route, "accepts[0].outputSchema is not the extension's typed output schema");
      if (accepts.slice(1).some((a) => a.outputSchema !== undefined)) fail(route, "outputSchema duplicated onto a later accept");
    } else if (accepts[0]?.outputSchema !== undefined) fail(route, "accepts[0].outputSchema present with no extension schema to source it");
    if (extension.info?.input) has.input++; else fail(route, "bazaar extension has no input");
    const pointer = isExamplePointer(example);
    if (example === undefined) fail(route, "bazaar extension has no output example");
    else if (pointer) {
      has.outputPointer++;
      if (REAL_EXAMPLE_BASELINE.has(route)) fail(route, "the 402 carried a real sample output on the baseline and now carries the /openapi.json pointer");
    } else has.output++;
    if (!outputSchema) fail(route, "bazaar extension has no output schema");
    else if (pointer) has.outputSchemaPointer++;
    else has.outputSchema++;
    // A catalog text that ends with the attribution its sources' terms require
    // (src/data-attribution.js; a pack carries one per source its tools serve)
    // keeps the same run at the end of its 402 listing, whatever the budget cut.
    const attribution = attributionTailOf(endpoint.description || "");
    if (attribution) {
      attributedSeen.add(endpoint.slug);
      if (!desc.endsWith(attribution)) fail(route, `listing lost the attribution its catalog text ends with: ...${desc.slice(-80)}`);
    }
    if (WHOLE_LISTING_ROUTES.has(route)) {
      wholeListingSeen++;
      const source = BAZAAR_DESCRIPTIONS[endpoint.slug] || endpoint.description;
      if (!source) fail(route, "no catalog description to compare the listing with");
      else if (desc !== bazaarCapDescription(source)) fail(route, `listing description was cut by the byte budget (${desc.length} of ${bazaarCapDescription(source).length} chars): ${desc.slice(-60)}`);
      if (!(pointer || isDeepStrictEqual(example, openapiOutputExample(openapi, endpoint)))) fail(route, "sample output is neither the real example nor the /openapi.json pointer");
      if (endpoint.path === "/v1/judge") {
        const modelEnum = extension.schema?.properties?.input?.properties?.body?.properties?.model?.enum;
        const published = openapiOperation(openapi, "POST", endpoint.path)?.requestBody?.content?.["application/json"]?.schema?.properties?.model?.enum;
        if (!Array.isArray(published) || !published.length) fail(route, "/openapi-full.json publishes no model enum to compare the listing with");
        else if (!isDeepStrictEqual(modelEnum, published)) fail(route, `listing input lost the model enum (${JSON.stringify(modelEnum)})`);
      }
    }
    if (binaryListings.has(endpoint.path)) {
      // A binary listing carries a string naming its bytes and a string
      // schema with their media type, never a JSON object for a buyer to
      // take as the answer's shape.
      if (typeof example !== "string" || !example.includes(listing.mimeType)) fail(route, `binary listing's sample output does not name its ${listing.mimeType} bytes: ${JSON.stringify(example)}`);
      if (outputSchema?.type !== "string" || outputSchema?.contentMediaType !== listing.mimeType) fail(route, `binary listing's output schema is not a ${listing.mimeType} string: ${JSON.stringify(outputSchema)}`);
      if (extension.info?.output?.type !== "binary") fail(route, `binary listing's output.type is ${JSON.stringify(extension.info?.output?.type)}, not "binary"`);
    } else if (extension.info?.output && extension.info.output.type !== "json") fail(route, `JSON listing's output.type is ${JSON.stringify(extension.info.output.type)}`);
    // A written schema is what the 402 lists, it accepts the tool's full
    // published answer, it sits beside the real sample (never the pointer),
    // and it costs the input none of its property descriptions.
    if (Object.hasOwn(BAZAAR_OUTPUT_SCHEMAS, endpoint.slug ?? "")) {
      const written = BAZAAR_OUTPUT_SCHEMAS[endpoint.slug];
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(outputSchema ?? null)), JSON.parse(JSON.stringify(written)))) fail(route, `listing output schema is not its written schema: ${JSON.stringify(outputSchema)}`);
      else writtenSchemasSeen.add(endpoint.slug);
      const full = openapiOutputExample(openapi, endpoint);
      if (full === undefined) fail(route, "no /openapi-full.json example to hold the written schema to");
      else if (!ajv.validate(written, full)) fail(route, `the written schema rejects the published example: ${ajv.errorsText(ajv.errors)}`);
      if (pointer) fail(route, "a written schema sits beside the /openapi.json pointer, not the real sample");
      else if (example && typeof example === "object") {
        const present = Object.keys(example).filter((k) => example[k] !== null && example[k] !== undefined).sort();
        if (JSON.stringify([...(written.required || [])].sort()) !== JSON.stringify(present)) fail(route, `the written schema's required list is not the sample's present fields (${present.join(",")})`);
        const extra = Object.keys(written.properties || {}).filter((k) => !(k in example));
        if (extra.length) fail(route, `the written schema lists fields the sample lacks: ${extra.join(",")}`);
      }
      const inProps = extension.schema?.properties?.input?.properties;
      const fields = Object.entries(inProps?.queryParams?.properties || inProps?.body?.properties || {});
      const bare = fields.filter(([, v]) => !v?.description).map(([k]) => k);
      if (!fields.length || bare.length) fail(route, `the written schema cost the input its descriptions (${bare.join(",") || "no fields"})`);
    } else if (endpoint.slug === "weather-history") {
      // Control: a sibling outside the map lists the schema typed from its
      // example, which carries no description.
      if (outputSchema && !JSON.stringify(outputSchema).includes('"description"')) writtenControlSeen = true;
      else fail(route, `control: a slug outside the written schemas lists ${JSON.stringify(outputSchema)}`);
    }
    if (example === undefined || !outputSchema) continue;
    if (JSON.stringify(outputSchema).length > 500) fail(route, `output schema is ${JSON.stringify(outputSchema).length} chars, over 500`);
    if (TRIM_ROUTES.has(endpoint.path)) {
      trimSeen++;
      if (outputSchema.properties?.trimmedToCapSeconds?.type !== "number" || outputSchema.properties?.durationUnconfirmed?.type !== "boolean") fail(route, "output schema lacks trimmedToCapSeconds and durationUnconfirmed");
    }
    const exampleType = jsonType(example);
    if (exampleType === "object") {
      const required = Array.isArray(outputSchema.required) ? outputSchema.required : [];
      const published = Object.keys(outputSchema.properties || {}).filter((k) => example[k] !== null && example[k] !== undefined);
      if (SHAPE_HAPPY_PATH_ONLY.has(endpoint.path)) {
        schemaTally.happyPathOnly++;
        if (required.length) fail(route, `variable route invents required fields: ${required.join(",")}`);
      } else if (published.length) {
        schemaTally.fullyRequired++;
        const missing = published.filter((k) => !required.includes(k));
        if (missing.length) fail(route, `published fields not required: ${missing.join(",")}`);
      }
    } else {
      schemaTally.nonObject++;
      const declared = outputSchema.type;
      if (!(declared === exampleType || (exampleType === "integer" && declared === "number"))) fail(route, `raw ${exampleType} example is declared ${declared || "without a type"}`);
    }
    if (endpoint.path === "/v1/audio/speech") {
      speechChecked = true;
      if (exampleType === "object" || outputSchema.type === "object") fail(route, "speech output is declared an object, not raw");
    }
  }
  if (rows.length !== endpoints.length) fail("catalog", `probed ${rows.length}/${endpoints.length} endpoints`);
  // The icon every listing names is served as an image (a host without
  // Chromium redirects to the SVG, which this boot may be).
  for (const iconPath of iconPaths) {
    const icon = await fetch(`${base}${iconPath}`, { redirect: "manual" });
    await icon.arrayBuffer();
    const type = icon.headers.get("content-type") || "";
    if (!(icon.status === 200 && type.startsWith("image/png")) && icon.status !== 302) fail(`GET ${iconPath}`, `listing icon answers ${icon.status} ${type}`);
  }
  console.log(`listing fields on ${rows.length} routes: ${Object.entries(has).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  console.log(`sample outputs: ${has.output} real, ${has.outputPointer} /openapi.json pointers (schemas: ${has.outputSchema} real, ${has.outputSchemaPointer} for a pointer)`);
  // FRED, CoinGecko, Jupiter, GeoNames, Open-Meteo and NVD routes, and the packs that run them.
  if (attributedSeen.size < 60 || ![...attributedSeen].some((s) => s.startsWith("skill-"))) fail("catalog", `checked the attribution on ${attributedSeen.size} listings, packs included (expected 60 or more)`);
  if (trimSeen !== TRIM_ROUTES.size) fail("catalog", `checked ${trimSeen} of ${TRIM_ROUTES.size} transcription listings for the cut-answer fields`);
  if (wholeListingSeen !== WHOLE_LISTING_ROUTES.size) fail("catalog", `checked ${wholeListingSeen} of ${WHOLE_LISTING_ROUTES.size} typed-judgment listings`);
  if (!quotedPriced) fail("catalog", "no quoted route was checked against its published range (the metered tiers and decide are quoted)");
  if (!speechChecked) fail("POST /v1/audio/speech", "speech route was never validated as a raw output");
  // Derived from the catalog, so these name the floor, not the list: QR,
  // screenshot, the three image transforms and speech answer raw bytes.
  if (binaryListings.size < 6) fail("catalog", `only ${binaryListings.size} binary listings (${[...binaryListings.keys()].join(", ")}); expected 6 or more`);
  if (binaryListings.get("/api/qr") !== "image/png") fail("GET /api/qr", `listed as ${binaryListings.get("/api/qr") || "JSON"}, answers image/png`);
  if (binaryListings.get("/api/image-convert") !== "image/jpeg") fail("POST /api/image-convert", `listed as ${binaryListings.get("/api/image-convert") || "JSON"}, its example answers image/jpeg`);
  if (binaryListings.has("/api/hash")) fail("GET /api/hash", "a JSON tool is listed as binary");
  console.log(`binary listings: ${[...binaryListings].map(([p, t]) => `${p} ${t}`).join(", ")}`);
  if (!extractTagSeen) fail("POST /api/extract", "the route-specific tag never survived sanitization");
  for (const slug of Object.keys(BAZAAR_SERVICE_NAMES)) if (!bazaarTitlesSeen.has(slug)) fail(slug, "no 402 on this boot listed its Bazaar title");
  if (!titleControlSeen) fail("weather-hourly", "control: no 402 on this boot listed the hourly forecast under its catalog name");
  for (const slug of Object.keys(BAZAAR_OUTPUT_SCHEMAS)) if (!writtenSchemasSeen.has(slug)) fail(slug, "no 402 on this boot listed its written output schema");
  if (!writtenControlSeen) fail("weather-history", "control: no 402 on this boot listed the history route's typed schema");
  for (const f of FLAGSHIPS) if (!flagshipsSeen.has(f.slug)) fail(f.slug, `flagship query "${f.query}" names a slug this boot does not list`);
  console.log(`catalog routes: ${endpoints.length}`);
  console.log(`402 examples shortened by the byte budget (replayed from /openapi-full.json): ${shortenedExamples}`);
  console.log(`output schemas: ${schemaTally.fullyRequired} with a required list, ${schemaTally.happyPathOnly} variable, ${schemaTally.nonObject} raw`);
  console.log(`402 amount vs price list: ${fixedPriced} fixed routes at list price, ${quotedPriced} quoted routes inside their published range`);
  // The rollout switch: with X402_BINARY_LISTINGS=off every binary route
  // lists what it listed before it named its bytes: application/json, output
  // type "json" and the sample below (each tool's legacyListingExample), with
  // the schema derived from that sample. A new binary tool adds its row here.
  {
    const LEGACY_SAMPLES = {
      "/api/screenshot": { contentType: "image/png", body: "(binary PNG image)" },
      "/api/qr": { contentType: "image/png", body: "(binary PNG image)" },
      "/api/image-resize": { __note: "returns the resized image as binary (Content-Type set accordingly)" },
      "/api/image-convert": { __note: "returns the converted image as binary" },
      "/api/image-thumbnail": { __note: "returns the square thumbnail as binary" },
      "/v1/audio/speech": "(raw mp3 bytes - Content-Type: audio/mpeg)",
      "/api/site-from-data": { __note: "returns the site as a zip (Content-Type: application/zip)" },
    };
    try { child.kill("SIGKILL"); } catch { /* stopped */ }
    const off = await bootServer({ stores: false, timeoutMs: 60_000, env: serverEnv({ X402_BINARY_LISTINGS: "off" }) }).catch(() => null);
    const offBase = off?.url;
    try {
      if (!off) fail("X402_BINARY_LISTINGS=off", "server did not boot");
      else for (const endpoint of endpoints.filter((e) => e.mimeType || e.path === "/api/hash")) {
        const offRoute = `${String(endpoint.method || "GET").toUpperCase()} ${endpoint.path}`;
        const res = await fetch(`${offBase}${endpoint.path}`, { method: endpoint.method || "GET", headers: { "content-type": "application/json" }, body: /^(POST|PUT|PATCH)$/i.test(endpoint.method || "") ? "{}" : undefined });
        await res.text();
        const pr = JSON.parse(Buffer.from(res.headers.get("payment-required") || "", "base64").toString("utf8") || "{}");
        const ext = pr.extensions?.bazaar;
        if (res.status !== 402 || pr.resource?.mimeType !== "application/json") fail(offRoute, `switch off: ${res.status}, listed as ${pr.resource?.mimeType}`);
        if (ext?.info?.output?.type !== "json" || ext?.info?.output?.example === undefined) fail(offRoute, `switch off: output is ${JSON.stringify(ext?.info?.output)}`);
        if (!ext || !validateDiscoveryExtension(ext).valid || !validateDiscoveryExtensionSpec(ext).valid) fail(offRoute, "switch off: the declaration does not validate");
        if (!endpoint.mimeType) continue;
        const legacy = LEGACY_SAMPLES[endpoint.path];
        const offSchema = ext?.schema?.properties?.output?.properties?.example;
        if (legacy === undefined) fail(offRoute, "a binary listing has no earlier sample recorded for the switch-off listing (LEGACY_SAMPLES)");
        else if (!isDeepStrictEqual(ext?.info?.output?.example, legacy)) fail(offRoute, `switch off: sample is ${JSON.stringify(ext?.info?.output?.example)}, the earlier listing carried ${JSON.stringify(legacy)}`);
        else if (offSchema?.type !== jsonType(legacy) || offSchema?.contentMediaType !== undefined) fail(offRoute, `switch off: output schema is ${JSON.stringify(offSchema)}`);
        else if (!isDeepStrictEqual(pr.accepts?.[0]?.outputSchema, offSchema)) fail(offRoute, "switch off: accepts[0].outputSchema is not the extension's schema");
      }
    } finally { try { off?.child.kill("SIGKILL"); } catch { /* stopped */ } }
  }
  console.log(`largest 402 header: ${largestHeader.route} at ${largestHeader.bytes} chars`);
  console.log(`largest 402 body: ${largestBody.route} at ${largestBody.bytes} bytes; largest own fields: ${largestOwn.route} at ${largestOwn.bytes} bytes`);
  console.log(`own fields nearest the ${MAX_OWN_FIELD_BYTES}-byte bound: ${ownSizes.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((r) => `${r.route} ${r.bytes} (${MAX_OWN_FIELD_BYTES - r.bytes} to spare)`).join(", ")}`);
  if (RETURNING_WALLET_ON) {
    if (offer.routes < MIN_OFFER_ROUTES) fail("returning-wallet price", `switch on: only ${offer.routes} routes carry returningWalletPrice, fewer than ${MIN_OFFER_ROUTES}`);
    console.log(`returning-wallet price on: ${offer.routes} routes carry the offer, widest ${offer.widest} bytes`);
  }
  for (const f of failures.slice(0, 40)) console.error(`FAIL - ${f}`);
  if (failures.length > 40) console.error(`... ${failures.length - 40} more failure(s)`);
  console.log(`${failures.length ? "FAILED" : "OK"}: ${endpoints.length - failures.length}/${endpoints.length} route checks green`);
  process.exitCode = failures.length ? 1 : 0;
} finally {
  try { child?.kill("SIGKILL"); } catch { /* stopped */ }
  stub.close();
}
