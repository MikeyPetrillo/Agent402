#!/usr/bin/env node
// A keyless public upstream's 5xx passes a sweep only when the runner's own
// direct read of the same request fails too (scripts/lib/upstream-outage.js,
// scripts/lib/upstream-failure-log-preload.js, scripts/live-public-data-check.js).
// Offline: loopback stub upstreams, a stub kit tree, and a child process that
// loads the preload. Our own 5xx with a healthy upstream fails.
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  isUpstreamErrorShape, isKeyedRequest, upstreamHostsForSlug, failuresBetween, requestMatchesDefinition,
  directReadFails, directReadStatus, upstreamOutageVerdict, accessRefusalStatus,
  bundleLegAnswer, bundleOutageVerdict, declaresUpstreamHosts, legRefusalStatus,
  hollowAnswerVerdict, HOLLOW_READS, declaredSourceVerdict, RUNNER_SOURCE_READS, packOutageVerdict, packUpstreamHosts,
  directReadWithin, timeoutDeadlineMs, upstreamDnsForSlug, declaresUpstreamDns, runnerDnsRead, RUNNER_PUBLIC_RESOLVERS, serverLogStepVerdict, serverLogStepReadVerdict,
  isMarkedOutage, MARKED_SOURCE_READS, directMarkedReadFails, keyedMarkedSourceReads, markedSourceReads, ALCHEMY_KEYED_LANES,
  isBusyMarkedOutage, busyPairEntries, markedReadState, directMarkedReadAnswer, isCommonsBusyCode,
} from "./lib/upstream-outage.js";
import { evmBalancesUrl } from "../src/tools/wallet-balances-rpc.js";
import { certLogTimeoutMessage, CERT_LOG_WINDOW_MS } from "../src/tools/network-kit2.js";
import { createPackGrader } from "./lib/pack-sweep-grade.js";
import { BUNDLE_LEGS } from "../src/tools/bundle-kit.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { isHost } from "./lib/url-host.js";
import { runCheck, CHECKS } from "./live-public-data-check.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? "ok  " : "FAIL"} - ${msg}`); if (!cond) failed++; };

const listen = (handler) => new Promise((resolve) => { const s = createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
const up = await listen((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"features":[]}'); });
const down = await listen((req, res) => { res.writeHead(503); res.end("busy"); });
const notFound = await listen((req, res) => { res.writeHead(404); res.end("no"); });
const forbidden = await listen((req, res) => { res.writeHead(403); res.end("blocked"); });
const unauth = await listen((req, res) => { res.writeHead(401); res.end("who"); });
const limited = await listen((req, res) => { res.writeHead(429, { "retry-after": "60" }); res.end("slow down"); });
const at = (s, p = "/alerts/active?area=CA") => `http://127.0.0.1:${s.address().port}${p}`;

const work = mkdtempSync(join(tmpdir(), "upstream-outage-"));
try {
  // ---- shapes: only the shared fetch helper's upstream-failure answers
  const relayed = { error: "Source URL's host returned HTTP 503 - upstream issue, try again later" };
  ok(isUpstreamErrorShape(502, relayed), "a relayed upstream 5xx (502) is an upstream-error answer");
  ok(isUpstreamErrorShape(504, { error: "Source URL did not respond within our 15 s limit; check that the URL is correct and publicly reachable, or retry" }), "an upstream timeout (504) is an upstream-error answer");
  ok(isUpstreamErrorShape(504, { error: "Could not connect to source URL: fetch failed (ECONNRESET); check that the URL is correct" }), "an upstream connect failure (504) is an upstream-error answer");
  ok(!isUpstreamErrorShape(500, relayed) && !isUpstreamErrorShape(500, { error: "Internal error" }), "our 500 is never an upstream-error answer");
  ok(!isUpstreamErrorShape(502, { error: "Upstream returned non-JSON" }) && !isUpstreamErrorShape(503, { error: "Weather data is temporarily unavailable because of a service problem on our side" }), "our parse 502 and our own 503 are never upstream-error answers");
  ok(!isUpstreamErrorShape(200, { alerts: [] }) && !isUpstreamErrorShape(502, null), "a 200 or an empty body is not one");
  // cert-transparency's own words for its log's deadline and 5xx or 429.
  const ctLate = { error: "The upstream cert transparency log did not respond within 10 s; try again later" };
  ok(isUpstreamErrorShape(502, ctLate) && isUpstreamErrorShape(502, { error: "crt.sh returned HTTP 503" }) && isUpstreamErrorShape(502, { error: "crt.sh returned HTTP 429" }), "cert-transparency's log deadline and 5xx/429 answers (502) are upstream-error answers");
  ok(!isUpstreamErrorShape(502, { error: "crt.sh returned HTTP 404" }) && !isUpstreamErrorShape(502, { error: "crt.sh returned non-JSON - try again later" }) && !isUpstreamErrorShape(422, { error: "crt.sh returned HTTP 400" }), "control: its mislabelled 404, its parse failure and a 4xx it relays are not");
  ok(JSON.stringify([...upstreamHostsForSlug("cert-transparency")]) === JSON.stringify(["crt.sh"]), `cert-transparency declares the keyless log it reads (${[...upstreamHostsForSlug("cert-transparency")].join(", ")})`);
  {
    const ctLog = join(work, "ct-failures.jsonl");
    const ctUrl = "https://crt.sh/?q=%25.example.com&output=json&exclude=expired";
    writeFileSync(ctLog, `${JSON.stringify({ t: 1000, host: "crt.sh", url: ctUrl, method: "GET", keyed: false, error: "AbortError" })}\n`);
    const ct = (o) => upstreamOutageVerdict({ slug: "cert-transparency", status: 502, body: ctLate, t0: 900, t1: 1100, logPath: ctLog, ...o });
    let readUrl = null;
    // crt.sh has a content rule (RUNNER_SOURCE_READS): the runner's read is judged by what it holds.
    const statusOnly = async () => { throw new Error("the status-only read is not used for a host with a content rule"); };
    const answer = (st, text) => async (u) => { readUrl = u; return { status: st, text }; };
    const v1 = await ct({ readFails: statusOnly, readAnswer: answer(0, "") });
    ok(v1.verdict === "upstream" && readUrl === ctUrl, `cert-transparency's log deadline, recorded in the call and refused to the runner's direct read of the same request: excused (${v1.evidence || v1.reason})`);
    const v2 = await ct({ readFails: statusOnly, readAnswer: answer(200, JSON.stringify([{ name_value: "a.example.com" }])) });
    ok(v2.verdict === "fail" && /HTTP 200, 1 row\)/.test(v2.reason), `control: the same answer while crt.sh answers the runner's direct read with rows FAILS (${v2.reason})`);
    const v3 = await ct({ t0: 1200, t1: 1300, readFails: async () => true, readAnswer: answer(0, "") });
    ok(v3.verdict === "fail", "control: no crt.sh failure recorded during the call excuses nothing");
    // The content, not only the status: a 200 with an empty list is the same
    // degraded answer the server got (its "empty list it may not have finished").
    const empty = { error: "The certificate log returned an empty list it may not have finished; try again shortly" };
    const v4 = await ct({ body: empty, readFails: statusOnly, readAnswer: answer(200, "[]") });
    ok(v4.verdict === "upstream" && /HTTP 200, an empty list\)/.test(v4.evidence), `an empty list to the runner too (HTTP 200) is excused by its content (${v4.evidence || v4.reason})`);
    const v5 = await ct({ body: empty, readFails: statusOnly, readAnswer: answer(200, JSON.stringify([{ name_value: "a.example.com" }, { name_value: "b.example.com" }])) });
    ok(v5.verdict === "fail" && /2 rows/.test(v5.reason), `control: rows to the runner (HTTP 200) fail the empty-list answer (${v5.reason})`);
    const v6 = await ct({ body: empty, readFails: statusOnly, readAnswer: answer(200, '{"error":"busy"}') });
    ok(v6.verdict === "upstream" && /an object, not a list/.test(v6.evidence), `a 200 that is not a list to the runner is excused (${v6.evidence || v6.reason})`);
    const v7 = await ct({ body: empty, readFails: statusOnly, readAnswer: answer(404, "<html>502 Bad Gateway</html>") });
    ok(v7.verdict === "upstream", `crt.sh's mislabelled 404 to the runner is excused (${v7.evidence || v7.reason})`);
  }

  // ---- a marked source outage (sourceOutage on the answer): read by the runner's own call
  {
    const { toolErrorFields } = await import("../src/tool-error-fields.js");
    const marked = (statusCode, extra = {}) => toolErrorFields(Object.assign(new Error("x"), { statusCode, sourceOutage: true, ...extra }));
    ok(marked(502).sourceOutage === true && marked(503).sourceOutage === true && marked(504).sourceOutage === true, "an error marked sourceOutage answers the field on a 502, 503 or 504");
    ok(!("sourceOutage" in marked(500)) && !("sourceOutage" in marked(400)) && !("sourceOutage" in toolErrorFields(Object.assign(new Error("x"), { statusCode: 503 }))) && !("sourceOutage" in toolErrorFields(Object.assign(new Error("x"), { statusCode: 503, sourceOutage: "yes" }))), "control: a 500, a 400, an unmarked 503 or a mark that is not true answers no field");
    // The tools mark only their source's failure, never a request of ours.
    const sol = readFileSync(join(ROOT, "src", "tools", "solana-intel-kit.js"), "utf8");
    ok(sol.includes("...(why === \"deadline\" || why === \"unreachable\" ? { sourceOutage: true } : {})") && sol.includes("const why = stage1.unread.get(poolKeys[0]);"), "sol-price marks its lane's outage only when the lane did not answer or could not be reached (a refused read covers a request we built)");
    const media = readFileSync(join(ROOT, "src", "tools", "licensed-media-kit.js"), "utf8");
    ok(media.includes("PARAMETER_ERROR.test(code) ? {} : { sourceOutage: true }"), "licensed-media-search marks a refused search unless its code names a parameter");
    const enrich = readFileSync(join(ROOT, "src", "tools", "enrich-kit.js"), "utf8");
    ok(/if \(res\.status >= 500\) throw outage\(/.test(enrich) && /if \(res\.status === 429\) throw outage\(/.test(enrich) && /throw bad\(`\$\{upstream\} refused the request \(HTTP 403\)`, 502\);/.test(enrich), "the Wikimedia read marks its source's 5xx and 429, never its plain 403");
    ok(declaresUpstreamHosts("sol-price") && upstreamHostsForSlug("sol-price").has("solana-rpc.publicnode.com") && Object.hasOwn(MARKED_SOURCE_READS, "solana-rpc.publicnode.com"), "sol-price declares the keyless Solana lane, which has a runner read");
    ok(declaresUpstreamHosts("licensed-media-search") && upstreamHostsForSlug("licensed-media-search").has("commons.wikimedia.org") && Object.hasOwn(MARKED_SOURCE_READS, "commons.wikimedia.org"), "licensed-media-search declares Commons, which has a runner read");
    const { PUBLICNODE_RPCS } = await import("../src/rpc-terms.js");
    const { COMMONS_API } = await import("../src/tools/enrich-kit.js");
    ok(MARKED_SOURCE_READS["solana-rpc.publicnode.com"].url === PUBLICNODE_RPCS.solana && MARKED_SOURCE_READS["commons.wikimedia.org"].url.startsWith(`${COMMONS_API}?`), "the runner reads the same keyless lane and the same API the tools read");
    ok(isMarkedOutage(503, { error: "x", sourceOutage: true }) && !isMarkedOutage(500, { sourceOutage: true }) && !isMarkedOutage(503, { error: "x" }) && !isMarkedOutage(503, { sourceOutage: "true" }), "a marked outage is a 502, 503 or 504 that carries sourceOutage: true");
    let calls = 0;
    const read = (fails) => async (entry) => { calls++; ok(typeof entry?.url === "string" && typeof entry.answers === "function", "the runner's read is a listed entry"); return fails; };
    const solBody = { error: "Solana token prices could not be computed: the Solana RPC did not answer within its deadline - retry shortly", sourceOutage: true };
    const mediaBody = { error: "Wikimedia Commons could not run this search - retry shortly", sourceOutage: true };
    const verdictOf = (o) => upstreamOutageVerdict({ slug: "sol-price", status: 503, body: solBody, t0: 900, t1: 1100, logPath: join(work, "no-such-log.jsonl"), ...o });
    let v = await verdictOf({ readMarkedFails: read(true) });
    ok(v.verdict === "upstream" && /solana-rpc\.publicnode\.com/.test(v.evidence) && /getSlot/.test(v.evidence), `sol-price's marked outage while the node fails the runner's own call too: excused (${v.evidence || v.reason})`);
    v = await verdictOf({ readMarkedFails: read(false) });
    ok(v.verdict === "fail" && /answers the runner's own JSON-RPC getSlot call/.test(v.reason), `control: the same answer while the node answers the runner FAILS (${v.reason})`);
    // Commons is read by its answer (a busy rule): each read is { status, text }.
    const ROWS = JSON.stringify({ query: { search: [{ title: "File:Light.jpg" }] } });
    const BUSY = JSON.stringify({ error: { code: "cirrussearch-too-busy-error", info: "Search is currently too busy. Please try again later." } });
    const answer = (status, text) => async (entry) => { calls++; ok(typeof entry?.url === "string" && typeof entry.busy === "function", "the runner's Commons read is its listed entry"); return { status, text }; };
    v = await verdictOf({ slug: "licensed-media-search", status: 502, body: mediaBody, readMarkedAnswer: answer(503, "down") });
    ok(v.verdict === "upstream" && /commons\.wikimedia\.org/.test(v.evidence), `licensed-media-search's marked refusal while Commons fails the runner's own search too: excused (${v.evidence || v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 502, body: mediaBody, readMarkedAnswer: answer(200, ROWS) });
    ok(v.verdict === "fail" && /commons\.wikimedia\.org answers the runner's own GET read/.test(v.reason), `control: the same answer while Commons answers the runner FAILS (${v.reason})`);
    // A busy Commons: the busy answer is judged by the runner's reads around the call.
    const busyBody = { error: "Wikimedia Commons' search is busy right now and did not run this search - retry in 30 seconds", sourceOutage: true, hint: "source-busy", retryAfterSeconds: 30 };
    const around = (...texts) => new Map([["commons.wikimedia.org", texts.map((t) => (typeof t === "string" ? { status: 200, text: t } : t))]]);
    ok(isBusyMarkedOutage(503, busyBody) && !isBusyMarkedOutage(503, mediaBody) && !isBusyMarkedOutage(503, { error: "x", hint: "source-busy" }) && !isBusyMarkedOutage(400, busyBody), "a busy answer is a marked outage that says source-busy");
    calls = 0;
    v = await verdictOf({ slug: "licensed-media-search", status: 503, body: busyBody, busyReads: around(ROWS, BUSY), readMarkedAnswer: answer(200, ROWS) });
    ok(v.verdict === "upstream" && /answers its source busy and declares commons\.wikimedia\.org, which answers the runner's own GET read busy too, read 2 times around the call/.test(v.evidence) && calls === 0, `a busy answer while the runner's read around the call is busy too: excused by the reads around it, no later read (${v.evidence || v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 503, body: busyBody, busyReads: around({ status: 0, text: "" }, ROWS) });
    ok(v.verdict === "upstream" && /fails the runner's own GET read too, read 2 times around the call/.test(v.evidence), `a busy answer while a read around the call gets no answer: excused (${v.evidence || v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 503, body: busyBody, busyReads: around(ROWS, ROWS), readMarkedAnswer: answer(200, BUSY) });
    ok(v.verdict === "fail" && /commons\.wikimedia\.org answers the runner's own GET read with rows, read 2 times around the call/.test(v.reason) && calls === 0, `control: a busy answer while every read around the call gets rows FAILS, whatever a later read says (${v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 503, body: busyBody, readMarkedAnswer: answer(200, BUSY) });
    ok(v.verdict === "upstream" && calls === 1, `with no reads kept around the call, one read now is made: busy excuses a busy answer (${v.evidence || v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 503, body: busyBody, readMarkedAnswer: answer(200, ROWS) });
    ok(v.verdict === "fail" && calls === 2, `control: with no reads kept, one read now with rows FAILS a busy answer (${v.reason})`);
    // A tool error that is not busy is never excused by a busy read.
    v = await verdictOf({ slug: "licensed-media-search", status: 502, body: mediaBody, busyReads: around(BUSY, BUSY) });
    ok(v.verdict === "fail" && /busy, which is the source answering/.test(v.reason), `control: a marked refusal that is not busy FAILS while every read around the call is busy (${v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 502, body: mediaBody, readMarkedAnswer: answer(200, BUSY) });
    ok(v.verdict === "fail", `control: a marked refusal that is not busy FAILS while a read now is busy (${v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 502, body: mediaBody, busyReads: around(BUSY, { status: 503, text: "down" }) });
    ok(v.verdict === "upstream", `a marked refusal that is not busy, while a read around the call fails outright: excused as before (${v.evidence || v.reason})`);
    v = await verdictOf({ slug: "licensed-media-search", status: 500, body: busyBody, busyReads: around(BUSY) });
    ok(v.verdict === "fail", "control: a busy-marked 500 is no marked outage and FAILS while the runner reads busy");
    v = await verdictOf({ slug: "licensed-media-search", status: 503, body: { error: busyBody.error, hint: "source-busy" }, busyReads: around(BUSY) });
    ok(v.verdict === "fail", "control: busy words with no sourceOutage mark FAIL while the runner reads busy");
    // The runner's read states and the busy codes, held equal to the tool's.
    const commons = MARKED_SOURCE_READS["commons.wikimedia.org"];
    ok(markedReadState(commons, { status: 200, text: ROWS }) === "answers" && markedReadState(commons, { status: 200, text: BUSY }) === "busy"
      && markedReadState(commons, { status: 200, text: JSON.stringify({ error: { code: "maxlag" } }) }) === "busy"
      && markedReadState(commons, { status: 200, text: JSON.stringify({ error: { code: "cirrussearch-backend-error" } }) }) === "fails"
      && markedReadState(commons, { status: 429, text: "" }) === "fails" && markedReadState(commons, { status: 0, text: "" }) === "fails",
    "a Commons read is rows (answers), a busy code (busy), or anything else (fails)");
    const { isBusyCode } = await import("../src/tools/licensed-media-kit.js");
    const codes = ["cirrussearch-too-busy-error", "cirrussearch-regex-too-busy-error", "maxlag", "ratelimited", "RATELIMITED", "cirrussearch-backend-error", "cirrussearch-busy", "cirrussearch-", "badvalue", "readonly", "maxlag2", "xcirrussearch-too-busy-error", "cirrussearch-too-busy-error ", "", null, undefined];
    ok(codes.every((c) => isBusyCode(c) === isCommonsBusyCode(c)) && codes.filter((c) => isBusyCode(c)).length === 6, "the runner's busy codes are the tool's");
    ok(JSON.stringify(busyPairEntries("licensed-media-search").map(([h]) => h)) === JSON.stringify(["commons.wikimedia.org"]) && busyPairEntries("sol-price").length === 0 && busyPairEntries("cert-transparency").length === 0, "only a declared host with a busy rule is read around the call");
    const sweep = readFileSync(join(ROOT, "scripts", "test-non-metered-examples.js"), "utf8");
    const sAt = (...parts) => sweep.indexOf(parts.join(""));
    ok(sAt("const besideBusy = busyEntries.map(([h, e]) => ", "directMarkedReadAnswer(e)") > 0 && sAt("const besideBusy", " = ") < sAt("const res = await fetch(url, { ...init, ", "signal: AbortSignal.timeout(timeout) });")
      && sAt("isBusyMarkedOutage(out.status, out.body) ? await ", "Promise.all(busyEntries.map(") > 0 && sAt("t1: r.t1, ...(r.busyReads ? { busyReads: ", "r.busyReads } : {}) });") > 0,
    "the sweep reads a busy source beside each attempt, again after a busy answer, and grades by those reads");
    calls = 0;
    v = await verdictOf({ slug: "licensed-media-search", status: 502, body: { error: mediaBody.error }, readMarkedFails: read(true) });
    ok(v.verdict === "fail" && v.reason === "not an upstream-error answer" && calls === 0, `control: the same words with no mark FAIL without a read, whatever the source does (${v.reason})`);
    v = await verdictOf({ body: { error: "Internal error", sourceOutage: true }, status: 500, readMarkedFails: read(true) });
    ok(v.verdict === "fail" && calls === 0, "control: a marked 500 FAILS while the source fails the runner");
    v = await verdictOf({ slug: "sol-token-pairs", readMarkedFails: read(true) });
    ok(v.verdict === "fail" && calls === 0, `control: a marked answer from a tool that declares no host the runner reads FAILS (${v.reason})`);
    // A stub tree: the mark never excuses a tool that does not declare the source.
    const markRoot = join(work, "mark-root");
    mkdirSync(join(markRoot, "src", "tools"), { recursive: true });
    writeFileSync(join(markRoot, "src", "tools", "sol-stub-kit.js"), `export const T = [{ route: "POST /api/sol-price", slug: "sol-price", upstreamHosts: ["api.dexscreener.com"], handler: () => read() }, { route: "POST /api/x-media", slug: "x-media", handler: () => read("https://commons.wikimedia.org/w/api.php") }];\n`);
    v = await verdictOf({ root: markRoot, readMarkedFails: read(true) });
    ok(v.verdict === "fail" && /declares no host the runner can read/.test(v.reason) && calls === 0, `control: a definition that does not declare the source FAILS (${v.reason})`);
    v = await verdictOf({ root: markRoot, slug: "x-media", status: 502, body: mediaBody, readMarkedFails: read(true) });
    ok(v.verdict === "fail" && /declares no upstream host/.test(v.reason) && calls === 0, `control: a host only named in the handler, not declared, FAILS (${v.reason})`);
    // The runner's reads themselves, against loopback stubs.
    const node = (status, text) => listen((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { node.last = { method: req.method, body: b }; res.writeHead(status, { "content-type": "application/json" }); res.end(text); }); });
    const live = await node(200, '{"jsonrpc":"2.0","result":123456,"id":1}');
    const sick = await node(200, '{"jsonrpc":"2.0","error":{"code":-32005,"message":"behind"},"id":1}');
    const gone = await node(503, "busy");
    const rpcAt = (s2) => ({ ...MARKED_SOURCE_READS["solana-rpc.publicnode.com"], url: `http://127.0.0.1:${s2.address().port}/` });
    ok(!(await directMarkedReadFails(rpcAt(live))) && node.last?.method === "POST" && JSON.parse(node.last.body).method === "getSlot", "the runner's JSON-RPC read (a POST of getSlot) of a node that answers a slot does not fail");
    ok(await directMarkedReadFails(rpcAt(sick)) && await directMarkedReadFails(rpcAt(gone)) && await directMarkedReadFails({ ...rpcAt(live), url: "http://127.0.0.1:1/" }), "a JSON-RPC error with no result, a 503 or no answer fails the runner's read");
    const commonsBusy = await node(200, JSON.stringify({ error: { code: "cirrussearch-too-busy-error", info: "busy" } }));
    const commonsRows = await node(200, JSON.stringify({ query: { search: [{ title: "File:A.jpg" }] } }));
    const commonsAt = (s2) => ({ ...MARKED_SOURCE_READS["commons.wikimedia.org"], url: `http://127.0.0.1:${s2.address().port}/` });
    const busyRead = await directMarkedReadAnswer(commonsAt(commonsBusy));
    ok(busyRead.status === 200 && markedReadState(commonsAt(commonsBusy), busyRead) === "busy" && !(await directMarkedReadFails(commonsAt(commonsBusy))) && !(await directMarkedReadFails(commonsAt(commonsRows))) && node.last?.method === "GET",
      "the runner's Commons read: a busy answer is read as busy, which is not a failed read, and rows are rows");
    const busyVerdict = await upstreamOutageVerdict({ slug: "licensed-media-search", status: 502, body: { error: "Wikimedia Commons could not run this search - retry shortly", sourceOutage: true }, t0: 900, t1: 1100, logPath: join(work, "no-such-log.jsonl"), markedReads: { ...MARKED_SOURCE_READS, "commons.wikimedia.org": commonsAt(commonsBusy) } });
    ok(busyVerdict.verdict === "fail", `control (live stub): a refusal that is not busy FAILS while the runner's own read of Commons answers busy (${busyVerdict.reason})`);
    const busyExcused = await upstreamOutageVerdict({ slug: "licensed-media-search", status: 503, body: { error: "busy", sourceOutage: true, hint: "source-busy" }, t0: 900, t1: 1100, logPath: join(work, "no-such-log.jsonl"), markedReads: { ...MARKED_SOURCE_READS, "commons.wikimedia.org": commonsAt(commonsBusy) } });
    ok(busyExcused.verdict === "upstream", `a busy answer is excused while the runner's own read of Commons answers busy (${busyExcused.evidence || busyExcused.reason})`);
    for (const s2 of [commonsBusy, commonsRows]) s2.close();
    const apiUp = await node(200, '{"batchcomplete":true,"query":{"search":[{"title":"File:Lighthouse.jpg"}]}}');
    const apiErr = await node(200, '{"error":{"code":"internal_api_error_Elastica","info":"search backend"}}');
    const apiAt = (s2) => ({ ...MARKED_SOURCE_READS["commons.wikimedia.org"], url: `http://127.0.0.1:${s2.address().port}/w/api.php?action=query` });
    ok(!(await directMarkedReadFails(apiAt(apiUp))) && node.last?.method === "GET", "the runner's Commons read (a GET) of an API that answers a search does not fail");
    ok(await directMarkedReadFails(apiAt(apiErr)) && await directMarkedReadFails(apiAt(gone)) && await directMarkedReadFails(apiAt(live)), "an API error answer, a 503, or a 200 that holds no search fails the runner's read");
    for (const s2 of [live, sick, gone, apiUp, apiErr]) s2.close();
  }

  // ---- a marked outage of a tool that declares several readable sources: only the one the call failed on
  {
    const reads = [];
    const read = (fails) => async (entry) => { reads.push(new URL(entry.url).hostname); return fails; };
    const body = { error: "RPC upstream unavailable for base (HTTP 503 from upstream)", sourceOutage: true };
    const log = join(work, "marked-lanes.jsonl");
    const row = (host, extra = {}) => JSON.stringify({ t: 1000, host, method: "POST", keyed: /alchemy/.test(host), ...(/alchemy/.test(host) ? {} : { url: `https://${host}/` }), ...extra });
    const bn = (o) => upstreamOutageVerdict({ slug: "block-number", status: 502, body, t0: 900, t1: 1100, logPath: log, ...o });
    ok([...upstreamHostsForSlug("block-number")].filter((h) => Object.hasOwn(MARKED_SOURCE_READS, h)).length > 1, "block-number declares several lanes the runner can read");
    writeFileSync(log, `${row("base-rpc.publicnode.com", { status: 503 })}\n`);
    let v = await bn({ readMarkedFails: read(true) });
    ok(v.verdict === "upstream" && v.hosts?.[0] === "base-rpc.publicnode.com" && reads.join() === "base-rpc.publicnode.com", `the lane the call failed on, failing the runner's own call too: excused, and only it is read (${v.evidence || v.reason})`);
    reads.length = 0;
    v = await bn({ readMarkedFails: read(false) });
    ok(v.verdict === "fail" && /base-rpc\.publicnode\.com answers the runner's own JSON-RPC eth_chainId call/.test(v.reason), `control: the same lane answering the runner FAILS (${v.reason})`);
    reads.length = 0;
    writeFileSync(log, "");
    v = await bn({ readMarkedFails: read(true) });
    ok(v.verdict === "fail" && /no failed request to a declared host/.test(v.reason) && reads.length === 0, `control: no failed request recorded during the call FAILS without a read, whatever every lane does (${v.reason})`);
    writeFileSync(log, `${row("base-mainnet.g.alchemy.com", { status: 503 })}\n${row("base-rpc.publicnode.com", { status: 503, t: 2000 })}\n${row("api.example.org", { error: "TimeoutError" })}\n`);
    v = await bn({ readMarkedFails: read(true) });
    ok(v.verdict === "fail" && reads.length === 0, `control: a failure on the keyed lane, one outside the call's window, or on a host it does not declare FAILS (${v.reason})`);
    writeFileSync(log, `${row("mainnet.base.org", { status: 200 })}\n`);
    v = await bn({ readMarkedFails: read(true) });
    ok(v.verdict === "fail" && reads.length === 0, "control: a row that is no failure (a 200) is no evidence");
    writeFileSync(log, `${row("mainnet.base.org", { error: "TimeoutError" })}\n`);
    v = await bn({ readMarkedFails: read(true) });
    ok(v.verdict === "upstream" && v.hosts?.[0] === "mainnet.base.org", "a lane that gave the call no answer counts as failed");
    reads.length = 0;
    v = await bn({ body: { error: body.error }, readMarkedFails: read(true) });
    ok(v.verdict === "fail" && v.reason === "not an upstream-error answer" && reads.length === 0, "control: the same answer with no mark FAILS without a read");

    // eas-attestations: an indexer that gave the call no answer is graded by
    // the runner's own read of that indexer, and only that one.
    {
      const easBody = { error: "EAS is unreachable from here (attestations read failed before any answer). Nothing was charged. Retry shortly.", sourceOutage: true };
      const eas = (o) => upstreamOutageVerdict({ slug: "eas-attestations", status: 503, body: easBody, t0: 900, t1: 1100, logPath: log, ...o });
      ok(declaresUpstreamHosts("eas-attestations") && [...upstreamHostsForSlug("eas-attestations")].every((h) => Object.hasOwn(MARKED_SOURCE_READS, h)), "eas-attestations declares its indexers, each with a runner read");
      writeFileSync(log, `${row("easscan.org", { error: "TypeError" })}\n`);
      reads.length = 0;
      v = await eas({ readMarkedFails: read(true) });
      ok(v.verdict === "upstream" && v.hosts?.[0] === "easscan.org" && reads.join() === "easscan.org", `an indexer that gave the call no answer and fails the runner's own read: excused (${v.evidence || v.reason})`);
      reads.length = 0;
      v = await eas({ readMarkedFails: read(false) });
      ok(v.verdict === "fail" && /easscan\.org answers the runner's own POST read/.test(v.reason), `control: the indexer answering the runner FAILS, so a failure of ours is never excused (${v.reason})`);
      writeFileSync(log, `${row("base.easscan.org", { error: "TypeError" })}\n`);
      reads.length = 0;
      v = await eas({ readMarkedFails: async (entry) => { reads.push(new URL(entry.url).hostname); return new URL(entry.url).hostname === "easscan.org"; } });
      ok(v.verdict === "fail" && reads.join() === "base.easscan.org", `control: a failure on another indexer is read on that indexer alone (${v.reason})`);
      reads.length = 0;
      writeFileSync(log, `${row("easscan.org", { error: "TypeError" })}\n`);
      v = await eas({ body: { error: easBody.error }, readMarkedFails: read(true) });
      ok(v.verdict === "fail" && v.reason === "not an upstream-error answer" && reads.length === 0, "control: the same EAS answer with no mark FAILS without a read");
    }

    // One readable source: the host is known, no row is needed.
    const sanc = { error: "we could not load one or more lists, so this answer would be incomplete and is refused rather than reported as no match", sourceOutage: true };
    v = await upstreamOutageVerdict({ slug: "sanctions-name", status: 503, body: sanc, t0: 900, t1: 1100, logPath: join(work, "no-such-log.jsonl"), readMarkedFails: read(true) });
    ok(v.verdict === "upstream" && v.hosts?.[0] === "sanctionslistservice.ofac.treas.gov", `a single declared source failing the runner's own read: excused (${v.evidence || v.reason})`);
    v = await upstreamOutageVerdict({ slug: "sanctions-name", status: 503, body: sanc, t0: 900, t1: 1100, logPath: join(work, "no-such-log.jsonl"), readMarkedFails: read(false) });
    ok(v.verdict === "fail", `control: the source answering the runner FAILS (${v.reason})`);
    // crypto-price declares CoinGecko's hosts by a spread beside its check's host: one of them the runner can read.
    reads.length = 0;
    v = await upstreamOutageVerdict({ slug: "crypto-price", status: 502, body: { error: "CoinGecko upstream HTTP 503 - try again later", sourceOutage: true }, t0: 900, t1: 1100, logPath: join(work, "no-such-log.jsonl"), readMarkedFails: read(true) });
    ok(v.verdict === "upstream" && reads.join() === "api.coingecko.com", `crypto-price's marked CoinGecko outage is read on the keyless host alone (${v.evidence || v.reason})`);
    // A tool whose only sources are keyed lanes: the mark never excuses it.
    reads.length = 0;
    v = await upstreamOutageVerdict({ slug: "wallet-balances", status: 502, body: { error: "Chain RPC error (HTTP 503)", sourceOutage: true }, t0: 900, t1: 1100, logPath: log, readMarkedFails: read(true) });
    ok(v.verdict === "fail" && /declares no host the runner can read/.test(v.reason) && reads.length === 0, `control: a tool that reads keyed lanes only FAILS with its mark (${v.reason})`);

    // The keyed lanes, read with a key of the RUNNER's own (never the server's).
    const runnerKey = "runnerOwnKey0123456789";
    const kenv = { OUTAGE_READ_ALCHEMY_API_KEY: runnerKey, OUTAGE_READ_COINGECKO_API_KEY: "cgRunnerKey0123456789" };
    ok(Object.keys(keyedMarkedSourceReads({})).length === 0 && Object.keys(keyedMarkedSourceReads({ ALCHEMY_API_KEY: runnerKey, COINGECKO_API_KEY: runnerKey, SOLANA_RPC_URL: "https://solana-mainnet.g.alchemy.com/v2/x" })).length === 0,
      "control: without a runner key of its own there is no keyed read, and the server's key variables are never read");
    ok(Object.keys(keyedMarkedSourceReads({ OUTAGE_READ_ALCHEMY_API_KEY: "short", OUTAGE_READ_COINGECKO_API_KEY: "bad key\nx-other: 1" })).length === 0, "control: a key of another shape reads nothing");
    const K = keyedMarkedSourceReads(kenv);
    const wbHosts = [...upstreamHostsForSlug("wallet-balances")].sort();
    ok(wbHosts.every((h) => Object.hasOwn(ALCHEMY_KEYED_LANES, h)) && wbHosts.every((h) => K[h]?.keyed === true), `every lane wallet-balances declares has a keyed read with the runner's key (${wbHosts.join(", ")})`);
    ok(["base", "ethereum", "base-sepolia"].every((n) => { const u = evmBalancesUrl(n, { ALCHEMY_API_KEY: runnerKey }); return K[new URL(u).hostname]?.url === u && K[new URL(u).hostname].body?.method === "eth_chainId"; }),
      "the EVM lane reads are the URLs wallet-balances builds (src/tools/wallet-balances-rpc.js evmBalancesUrl), with eth_chainId");
    ok(K["solana-mainnet.g.alchemy.com"]?.body?.method === "getSlot" && K["solana-devnet.g.alchemy.com"]?.body?.method === "getSlot", "the Solana lanes are read with getSlot");
    ok(K["pro-api.coingecko.com"]?.url === "https://pro-api.coingecko.com/api/v3/ping" && K["pro-api.coingecko.com"].headers?.["x-cg-pro-api-key"] === kenv.OUTAGE_READ_COINGECKO_API_KEY, "CoinGecko's keyed host is pinged with the runner's key in the pro header");
    ok(!Object.keys(K).some((h) => Object.hasOwn(MARKED_SOURCE_READS, h)) && Object.keys(markedSourceReads(kenv)).length === Object.keys(MARKED_SOURCE_READS).length + Object.keys(K).length, "the keyed reads sit beside the keyless table, never in it");
    const wlog = join(work, "keyed-lanes.jsonl");
    writeFileSync(wlog, `${JSON.stringify({ t: 1000, host: "base-mainnet.g.alchemy.com", method: "POST", keyed: true, status: 503 })}\n`);
    const wb = (o) => upstreamOutageVerdict({ slug: "wallet-balances", status: 502, body: { error: "Chain RPC error (HTTP 503)", sourceOutage: true }, t0: 900, t1: 1100, logPath: wlog, markedReads: markedSourceReads(kenv), ...o });
    reads.length = 0;
    v = await wb({ readMarkedFails: read(true) });
    ok(v.verdict === "upstream" && v.hosts?.[0] === "base-mainnet.g.alchemy.com" && reads.join() === "base-mainnet.g.alchemy.com", `wallet-balances' marked outage on the lane the call failed on, failing the runner's keyed read too: excused (${v.evidence || v.reason})`);
    ok(!String(v.evidence).includes(runnerKey) && /keyed JSON-RPC eth_chainId call/.test(v.evidence), "the verdict names the host and the kind of read, never the key");
    v = await wb({ readMarkedFails: read(false) });
    ok(v.verdict === "fail" && !String(v.reason).includes(runnerKey), `control: the lane answering the runner's keyed read FAILS (${v.reason})`);
    writeFileSync(wlog, `${JSON.stringify({ t: 1000, host: "eth-mainnet.g.alchemy.com", method: "POST", keyed: true, status: 200 })}\n`);
    reads.length = 0;
    v = await wb({ readMarkedFails: read(true) });
    ok(v.verdict === "fail" && reads.length === 0, `control: no failed request to a keyed lane during the call FAILS unread (${v.reason})`);
    v = await upstreamOutageVerdict({ slug: "wallet-balances", status: 502, body: { error: "Chain RPC error (HTTP 503)", sourceOutage: true }, t0: 900, t1: 1100, logPath: wlog, markedReads: markedSourceReads({}), readMarkedFails: read(true) });
    ok(v.verdict === "fail" && /declares no host the runner can read/.test(v.reason), "control: the same answer on a runner with no key of its own FAILS");
    // The keyed read itself sends the key where the lane takes it, against a loopback stub.
    const cgStub = await listen((req, res) => { cgStub.last = req.headers["x-cg-pro-api-key"]; res.writeHead(200, { "content-type": "application/json" }); res.end('{"gecko_says":"(V3) To the Moon!"}'); });
    ok(!(await directMarkedReadFails({ ...K["pro-api.coingecko.com"], url: `http://127.0.0.1:${cgStub.address().port}/api/v3/ping` })) && cgStub.last === kenv.OUTAGE_READ_COINGECKO_API_KEY, "the runner's keyed ping carries its key header and passes on a ping answer");
    cgStub.close();

    // The runner's EVM lane read itself, against loopback stubs.
    const lane = (status, text) => listen((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { lane.last = JSON.parse(b || "{}"); res.writeHead(status, { "content-type": "application/json" }); res.end(text); }); });
    const evmUp = await lane(200, '{"jsonrpc":"2.0","id":1,"result":"0x2105"}');
    const evmErr = await lane(200, '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"header not found"}}');
    const evmAt = (s2) => ({ ...MARKED_SOURCE_READS["mainnet.base.org"], url: `http://127.0.0.1:${s2.address().port}/` });
    ok(!(await directMarkedReadFails(evmAt(evmUp))) && lane.last?.method === "eth_chainId", "the runner's lane read (a POST of eth_chainId) of a node that answers its chain id does not fail");
    ok(await directMarkedReadFails(evmAt(evmErr)), "a JSON-RPC error with no result fails the runner's lane read");
    for (const s2 of [evmUp, evmErr]) s2.close();
  }

  // ---- keyed requests are never re-read
  ok(isKeyedRequest(new URL("https://h.example/x?api_key=1"), {}) && isKeyedRequest(new URL("https://h.example/x?token=1"), {}), "a key-like query parameter marks the request keyed");
  ok(isKeyedRequest(new URL("https://h.example/x"), { Authorization: "Bearer x" }) && isKeyedRequest(new URL("https://h.example/x"), new Headers({ "x-api-key": "k" })), "a credential header (object or Headers) marks it keyed");
  ok(!isKeyedRequest(new URL("https://api.weather.gov/alerts/active?area=CA"), { "User-Agent": "a", Accept: "b", "If-None-Match": "c" }), "a keyless request with the fetch helper's own headers is keyless");
  // A key in the URL path: by host, or by a configured credential's value.
  ok(isKeyedRequest(new URL("https://base-mainnet.g.alchemy.com/v2/abc"), {}, {}), "a host that takes its key in the path marks the request keyed");
  const env = { SOME_API_KEY: "pathSecretValue12345", PLAIN: "pathSecretValue12345x" };
  ok(isKeyedRequest(new URL("https://rpc.example/v1/pathSecretValue12345/call"), {}, env) && isKeyedRequest(new URL("https://rpc.example/q?x=pathSecretValue12345"), {}, env), "a configured credential's value in a path segment or a query value marks the request keyed");
  ok(!isKeyedRequest(new URL("https://rpc.example/v1/public/call"), {}, env) && !isKeyedRequest(new URL("https://rpc.example/v1/pathSecretValue1234/call"), {}, { SOME_API_KEY: "short" }), "control: a URL without the value, or a value too short to be a credential, stays keyless");

  // ---- a URL we built wrong is ours, whatever the upstream answers
  ok(requestMatchesDefinition("weather-alerts", "https://api.weather.gov/alerts/active?area=CA"), "weather-alerts' own request matches the path its definition writes");
  ok(!requestMatchesDefinition("weather-alerts", "https://api.weather.gov/points/1,2"), "a path the definition never writes does not match");
  ok(!requestMatchesDefinition("weather-alerts", "https://api.weather.gov/alerts/active?area=undefined") && !requestMatchesDefinition("weather-alerts", "https://api.weather.gov/alerts/active?area=%5Bobject%20Object%5D") && !requestMatchesDefinition("weather-alerts", "https://api.weather.gov/alerts//active"), "an interpolation's residue (undefined, an object's string form) or an empty segment does not match");

  // ---- two tools on one host failing in the same window: each is judged by
  // its own request (the log is the whole server's)
  {
    const fdLog = join(work, "fiscal-failures.jsonl");
    const H = "api.fiscaldata.treasury.gov";
    const debt = `https://${H}/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=1`;
    const rates = `https://${H}/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?sort=-record_date&page[size]=20`;
    const rowOf = (t, url) => JSON.stringify({ t, host: H, url, method: "GET", keyed: false, error: "AbortError" });
    const late = { error: "Source URL did not respond within our 8 s limit; check that the URL is correct and publicly reachable, or retry" };
    const fd = async (lines) => { writeFileSync(fdLog, `${lines.join("\n")}\n`); let read = null; const v = await upstreamOutageVerdict({ slug: "treasury-debt", status: 504, body: late, t0: 900, t1: 1100, logPath: fdLog, readFails: async (u) => { read = u; return true; } }); return { ...v, read }; };
    const both = await fd([rowOf(1000, debt), rowOf(1050, rates)]);
    ok(both.verdict === "upstream" && both.read === debt, `treasury-debt failing beside treasury-avg-rates on the same host is judged by its own request, the latest row being the other tool's (${both.evidence || both.reason}; read ${both.read})`);
    const other = await fd([rowOf(1050, rates)]);
    ok(other.verdict === "fail" && /not the shape/.test(other.reason) && other.read === null, `control: only the other tool's request recorded excuses nothing and reads nothing (${other.reason})`);
  }

  // ---- hosts are derived from the tool definitions in src/tools/
  ok(upstreamHostsForSlug("weather-alerts").has("api.weather.gov"), "weather-alerts' upstream host (api.weather.gov) is read from its definition");
  ok(upstreamHostsForSlug("earthquakes").has("earthquake.usgs.gov"), "earthquakes' upstream host (earthquake.usgs.gov) is read from its definition");
  ok([...upstreamHostsForSlug("weather-current")].some((h) => h === "open-meteo.com" || h.endsWith(".open-meteo.com")), "weather-current's upstream host is an Open-Meteo host from the weather kit");
  ok(!upstreamHostsForSlug("weather-alerts").has("earthquake.usgs.gov"), "a tool's hosts are its own definition's, not its kit neighbors'");
  ok(upstreamHostsForSlug("no-such-tool-slug").size === 0, "an unknown slug names no host");
  for (const c of CHECKS) ok(upstreamHostsForSlug(c.slug).size > 0, `the live check for ${c.slug} has a derived upstream host`);

  // ---- a stub kit tree whose tool reads the loopback stub host
  const kitRoot = join(work, "root");
  mkdirSync(join(kitRoot, "src", "tools"), { recursive: true });
  writeFileSync(join(kitRoot, "src", "tools", "stub-kit.js"), `export const T = [{ route: "GET /api/stub", slug: "stub-tool", handler: () => getJson("http://127.0.0.1:1/alerts") }, { route: "GET /api/other", slug: "other-tool", handler: () => getJson("https://other.example/x") }, { route: "POST /api/stub-bundle", slug: "stub-bundle", upstreamHosts: ["stub.example"], sources: ["https://cited.example/page"], handler: () => legs() }, made({ slug: "made-tool", upstreamHosts: ["made.example"] }), { route: "GET /api/named", slug: "named-tool", upstreamHosts: NAMED_HOSTS, handler: () => legs() }, { route: "GET /api/unnamed", slug: "unnamed-tool", upstreamHosts: NO_SUCH_LIST, handler: () => legs() }];\n`);
  writeFileSync(join(kitRoot, "src", "tools", "named-endpoint.js"), `export const NAMED_HOSTS = Object.freeze(["named.example", "alt.named.example"]);\n`);
  const log = join(work, "failures.jsonl");
  const row = (o) => writeFileSync(log, `${JSON.stringify({ t: 1000, host: "127.0.0.1", method: "GET", keyed: false, status: 503, ...o })}\n`, { flag: "a" });

  const verdictFor = async (o) => (await upstreamOutageVerdict({ slug: "stub-tool", status: 502, body: relayed, t0: 900, t1: 1100, logPath: log, root: kitRoot, ...o })).verdict;

  rmSync(log, { force: true }); row({ url: at(down) });
  ok(await verdictFor({}) === "upstream", "(stub) relayed 5xx + failure recorded in the call + the runner's direct read refused too: excused");
  rmSync(log, { force: true }); row({ url: at(up) });
  ok(await verdictFor({}) === "fail", "(stub) relayed 5xx while the upstream answers the runner's direct read: FAILS (ours)");
  rmSync(log, { force: true }); row({ url: at(notFound) });
  ok(await verdictFor({}) === "fail", "(stub) the runner's direct read answers 404 (our request is wrong, not an outage): FAILS");
  rmSync(log, { force: true }); row({ url: at(down) });
  ok(await verdictFor({ status: 500, body: { error: "Internal error" } }) === "fail", "(stub) our own 500 fails even while the upstream refuses the runner");
  ok(await verdictFor({ status: 502, body: { error: "Upstream returned non-JSON" } }) === "fail", "(stub) our own parse 502 fails even while the upstream refuses the runner");
  ok(await verdictFor({ t0: 1200, t1: 1300 }) === "fail", "(stub) a failure recorded outside the call's window excuses nothing");
  ok(await verdictFor({ slug: "other-tool" }) === "fail", "(stub) a failure on a host the tool's definition does not name excuses nothing");
  ok(await verdictFor({ logPath: join(work, "missing.jsonl") }) === "fail", "(stub) no failure log (server booted without the preload) excuses nothing");
  rmSync(log, { force: true }); row({ keyed: true });
  ok(await verdictFor({}) === "fail", "(stub) a keyed request is never re-read and excuses nothing");
  rmSync(log, { force: true }); row({ url: at(down, "/wrong/place") });
  ok(await verdictFor({}) === "fail", "(stub) a 5xx to a path the definition never builds, refused to the runner too, is ours: FAILS");
  rmSync(log, { force: true }); row({ url: at(down, "/alerts/undefined") });
  ok(await verdictFor({}) === "fail", "(stub) a 5xx to a URL with an interpolation's residue is ours: FAILS");
  rmSync(log, { force: true }); row({ url: at(down), method: "POST" });
  ok(await verdictFor({}) === "fail", "(stub) a POST is never re-sent and excuses nothing");
  // ---- an access refusal: excused only when the runner gets the same status
  const refusedBody = (n) => ({ error: `The host refused this server's request (HTTP ${n}) - this is access, not a bad URL: the resource may require credentials we do not hold, or the host may block this server's requests while serving yours` });
  ok(accessRefusalStatus(422, refusedBody(403)) === 403 && accessRefusalStatus(422, refusedBody(401)) === 401, "our access-refusal 422 names the upstream status (403, 401)");
  ok(accessRefusalStatus(503, { error: "The host rate-limited or timed out this server (HTTP 429) - the URL is fine, this is throttling at h; retry later" }) === 429, "our rate-limit 503 names the upstream 429");
  ok(accessRefusalStatus(503, { error: "The host rate-limited or timed out this server (HTTP 408) - the URL is fine" }) === null && accessRefusalStatus(500, refusedBody(403)) === null && accessRefusalStatus(422, { error: "Source URL returned HTTP 404 - check the URL" }) === null, "a 408, a 500 with the words, or a caller 404 is not an access refusal");
  const refusedFor = (n, o = {}) => verdictFor({ status: 422, body: refusedBody(n), ...o });
  rmSync(log, { force: true }); row({ url: at(forbidden), status: 403 });
  ok(await refusedFor(403) === "upstream", "(stub) a 403 refusal recorded in the call + the runner's direct read refused 403 too: excused");
  rmSync(log, { force: true }); row({ url: at(up), status: 403 });
  ok(await refusedFor(403) === "fail", "(stub) a 403 refusal while the host answers the runner's direct read 200: FAILS");
  rmSync(log, { force: true }); row({ url: at(unauth), status: 403 });
  ok(await refusedFor(403) === "fail", "(stub) a 403 refusal while the runner's direct read gets a different refusal (401): FAILS");
  rmSync(log, { force: true }); row({ url: at(down), status: 403 });
  ok(await refusedFor(403) === "fail", "(stub) a 403 refusal while the runner's direct read gets a 503: FAILS");
  rmSync(log, { force: true }); row({ url: at(forbidden), status: 503 });
  ok(await refusedFor(403) === "fail", "(stub) a 403 answer with only a 5xx recorded in the call excuses nothing");
  rmSync(log, { force: true }); row({ url: at(forbidden), status: 403, method: "POST" });
  ok(await refusedFor(403) === "fail", "(stub) a refused POST is never re-sent and excuses nothing");
  rmSync(log, { force: true }); row({ status: 403, keyed: true });
  ok(await refusedFor(403) === "fail", "(stub) a refused keyed request is never re-read and excuses nothing");
  rmSync(log, { force: true }); row({ url: at(forbidden), status: 403 });
  ok(await refusedFor(403, { slug: "other-tool" }) === "fail", "(stub) a refusal on a host the tool's definition does not name excuses nothing");
  ok(await verdictFor({}) === "fail", "(stub) a relayed 5xx with only a 403 recorded in the call excuses nothing");
  ok(await directReadStatus(at(forbidden)) === 403 && await directReadStatus("http://127.0.0.1:1/") === 0, "the runner's direct read status: 403 as answered, 0 for no answer");

  // ---- a bundle product's failure is read as its leg's, against the hosts the bundle declares
  {
    const limitedWords = "The host rate-limited or timed out this server (HTTP 429) - the URL is fine, this is throttling at api.open-meteo.com; retry later";
    const bundleBody = (leg, words, unit = "Chicago DC") => ({ error: `6 of 6 unit(s) could not be completed on the source's side (first: ${unit}, ${leg}: ${words}). Nothing was charged. Retry later.` });
    const legs = ["stub-tool", "other-tool"];
    const inner = bundleLegAnswer(503, bundleBody("stub-tool", limitedWords), legs);
    ok(inner?.leg === "stub-tool" && inner.status === 503 && inner.body.error === limitedWords, "a bundle's source-side failure names its leg and carries the leg's own message");
    ok(bundleLegAnswer(503, bundleBody("stub-tool", limitedWords, "41.88,-87.63"), legs)?.leg === "stub-tool" && bundleLegAnswer(503, bundleBody("stub-tool", limitedWords, "A, other-tool: B"), legs)?.leg === "other-tool", "the leg is the first one the answer names after the unit, whatever the unit's label holds");
    ok(bundleLegAnswer(503, bundleBody("unknown-tool", limitedWords), legs) === null && bundleLegAnswer(503, bundleBody("stub-tool", limitedWords), []) === null && bundleLegAnswer(503, { error: limitedWords }, legs) === null, "a leg the bundle does not run, a tool with no legs, or an answer in other words is not a bundle failure");
    ok(bundleLegAnswer(500, bundleBody("stub-tool", limitedWords), legs) === null && bundleLegAnswer(422, { error: "2 of 6 input(s) could not be read: X (bad). Fix or remove them and send again; nothing was charged" }, legs) === null, "a 500 in those words, or the bundle's caller-input 422, is not one");
    const row0 = row;
    // The bundle declares a named host; the stub rows carry it and a loopback URL to re-read.
    const brow = (o) => row0({ host: "stub.example", ...o });
    const bundleFor = (o = {}) => bundleOutageVerdict({ slug: "stub-bundle", legs, status: 503, body: bundleBody("stub-tool", limitedWords), t0: 900, t1: 1100, logPath: log, root: kitRoot, ...o });
    rmSync(log, { force: true }); brow({ url: at(limited), status: 429 });
    const excused = await bundleFor();
    ok(excused?.verdict === "upstream" && excused.leg === "stub-tool", "(stub) a bundle whose leg was rate-limited (429 recorded in the call) while the runner's direct read gets 429 too: excused, leg named");
    rmSync(log, { force: true }); brow({ url: at(up), status: 429 });
    ok((await bundleFor())?.verdict === "fail", "(stub) a bundle whose leg was rate-limited while the host answers the runner's direct read 200: FAILS");
    rmSync(log, { force: true }); brow({ url: at(down), status: 429 });
    ok((await bundleFor())?.verdict === "fail", "(stub) a bundle's 429 while the runner's direct read gets a 503: FAILS");
    rmSync(log, { force: true }); brow({ url: at(limited), status: 429, keyed: true });
    ok((await bundleFor())?.verdict === "fail", "(stub) a bundle's 429 on a keyed request is never re-read: FAILS");
    rmSync(log, { force: true }); brow({ url: at(limited), status: 429, host: "undeclared.example" });
    ok((await bundleFor())?.verdict === "fail", "(stub) a 429 from a host the bundle does not declare excuses nothing");
    rmSync(log, { force: true }); brow({ url: at(limited, "/wrong/place"), status: 429 });
    ok((await bundleFor())?.verdict === "fail", "(stub) a 429 to a path the leg's definition never builds is ours: FAILS");
    rmSync(log, { force: true }); brow({ url: at(down) });
    ok((await bundleFor({ status: 502, body: bundleBody("stub-tool", relayed.error) }))?.verdict === "upstream", "(stub) a bundle whose leg relayed an upstream 5xx the runner is refused too: excused");
    rmSync(log, { force: true }); brow({ url: at(up) });
    ok((await bundleFor({ status: 502, body: bundleBody("stub-tool", relayed.error) }))?.verdict === "fail", "(stub) a bundle whose leg relayed a 5xx while the upstream answers the runner: FAILS");
    rmSync(log, { force: true }); brow({ url: at(limited), status: 429 });
    ok(await bundleFor({ body: bundleBody("stub-tool", "Upstream returned non-JSON"), status: 502 }) === null && await bundleFor({ body: { error: "Internal error" }, status: 500 }) === null, "(stub) a leg's own failure, or any other answer of the bundle, is not read as an outage (graded by the other rules)");
    // The declared list is the whole answer: a host the definition only cites is not read.
    ok([...upstreamHostsForSlug("stub-bundle", kitRoot)].join() === "stub.example" && declaresUpstreamHosts("stub-bundle", kitRoot) && !declaresUpstreamHosts("stub-tool", kitRoot), "a declared upstreamHosts list is the tool's hosts, without the hosts it cites");
    ok([...upstreamHostsForSlug("made-tool", kitRoot)].join() === "made.example", "a definition built by a factory (no route literal) is found by its slug");
    ok([...upstreamHostsForSlug("named-tool", kitRoot)].sort().join() === "alt.named.example,named.example" && declaresUpstreamHosts("named-tool", kitRoot), "a declaration that names another module's exported list reads that list's hosts");
    ok(upstreamHostsForSlug("unnamed-tool", kitRoot).size === 0 && !declaresUpstreamHosts("unnamed-tool", kitRoot), "a declaration naming a list no module defines declares no host");

    // The shipped tree: each bundle product is a network tool, declares the
    // hosts its legs read, and every leg is a network tool too.
    for (const [slug, own] of Object.entries(BUNDLE_LEGS)) {
      ok(WALLET_ONLY_SLUGS.has(slug), `${slug} is classed as a network tool (WALLET_ONLY_SLUGS), so a sweep never grades it as pure computation`);
      ok(declaresUpstreamHosts(slug), `${slug} declares the upstream hosts its legs read`);
      ok(own.every((leg) => WALLET_ONLY_SLUGS.has(leg)), `${slug}'s legs are network tools`);
    }
    const hostsOf = (slug) => [...upstreamHostsForSlug(slug)];
    // Membership in the declared host set, read with Set.has: each name is a whole
    // declared host, never a substring of a URL.
    const declares = (slug, host) => upstreamHostsForSlug(slug).has(host);
    ok(["api.open-meteo.com", "archive-api.open-meteo.com", "air-quality-api.open-meteo.com", "ensemble-api.open-meteo.com", "geocoding-api.open-meteo.com"].every((h) => hostsOf("weather-risk-brief").includes(h)), "weather-risk-brief declares every Open-Meteo host its legs read");
    ok(declares("filings-brief", "data.sec.gov") && declares("filings-brief", "efts.sec.gov") && ["api.coingecko.com", "pro-api.coingecko.com"].every((h) => hostsOf("token-diligence").includes(h)), "filings-brief declares the SEC hosts and token-diligence the CoinGecko host");
    for (const slug of ["bank-holidays", "school-holidays", "next-holidays", "long-weekends", "country-business-days", "business-day-planner", "settlement-calendar"]) {
      ok(WALLET_ONLY_SLUGS.has(slug) && declaresUpstreamHosts(slug) && declares(slug, "nagerholidays.com") && !declares(slug, "www.opm.gov"), `${slug} is a network tool and declares the holiday source's host, not the pages it cites`);
    }
    for (const slug of ["weather-thresholds", "weather-window", "weather-probability", "weather-market-brackets", "weather-market-board"]) {
      ok(hostsOf(slug).some((h) => h.endsWith(".open-meteo.com")), `${slug} (reads through the weather kit's helper) names an Open-Meteo host`);
    }
    // The exact answer that failed a sweep: the forecast host rate-limited the runner.
    const real = { error: "6 of 6 unit(s) could not be completed on the source's side (first: Chicago DC, weather-thresholds: The host rate-limited or timed out this server (HTTP 429) - the URL is fine, this is throttling at api.open-meteo.com; retry later). Nothing was charged. Retry later." };
    const realRow = { url: "https://api.open-meteo.com/v1/forecast?latitude=41.88&longitude=-87.63&hourly=temperature_2m&forecast_hours=168", host: "api.open-meteo.com", status: 429 };
    const realFor = (got) => bundleOutageVerdict({ slug: "weather-risk-brief", legs: BUNDLE_LEGS["weather-risk-brief"], status: 503, body: real, t0: 900, t1: 1100, logPath: log, readStatus: async () => got });
    rmSync(log, { force: true }); row(realRow);
    ok((await realFor(429))?.verdict === "upstream", "weather-risk-brief's rate-limited leg is excused when the runner's direct read of the same request gets 429 too");
    ok((await realFor(200))?.verdict === "fail", "weather-risk-brief's rate-limited leg FAILS when the forecast host answers the runner's direct read");
    // A leg that reads through its own helper names the limit in that helper's words.
    const cgWords = "Market data upstream rate-limited this request - retry in about 60 seconds";
    ok(legRefusalStatus(503, { error: cgWords }) === 429 && legRefusalStatus(503, { error: limitedWords }) === 429 && legRefusalStatus(502, { error: cgWords }) === null && legRefusalStatus(503, { error: "Market data is not configured on this deployment. You were not charged." }) === null && legRefusalStatus(503, { error: "This server paces its Market data requests and has no room this moment; retry in 1 s." }) === null,
      "a market leg's rate-limit answer reads as the source's 429; its other 503s (not configured, our own pacing) do not");
    const cgBody = { error: `4 of 4 unit(s) could not be completed on the source's side (first: bitcoin, coin-profile: ${cgWords}). Nothing was charged. Retry later.` };
    const cgRow = { url: "https://api.coingecko.com/api/v3/coins/bitcoin?localization=false&tickers=false&market_data=true", host: "api.coingecko.com", status: 429 };
    const cgFor = (got, o = {}) => bundleOutageVerdict({ slug: "token-diligence", legs: BUNDLE_LEGS["token-diligence"], status: 503, body: cgBody, t0: 900, t1: 1100, logPath: log, readStatus: async () => got, ...o });
    rmSync(log, { force: true }); row(cgRow);
    const cgExcused = await cgFor(429);
    ok(cgExcused?.verdict === "upstream" && cgExcused.leg === "coin-profile", "token-diligence's rate-limited leg is excused when the runner's direct read of the same request gets 429 too");
    ok((await cgFor(200))?.verdict === "fail", "token-diligence's rate-limited leg FAILS when the market host answers the runner's direct read");
    rmSync(log, { force: true }); row({ ...cgRow, keyed: true, url: undefined });
    ok((await cgFor(429))?.verdict === "fail", "token-diligence's rate-limited leg on a keyed request is never re-read: FAILS");
    rmSync(log, { force: true }); row({ ...cgRow, status: 503 });
    ok((await cgFor(429))?.verdict === "fail", "a rate-limit answer with only a 5xx recorded in the call excuses nothing");
  }

  ok(await directReadFails(at(down)) === true && await directReadFails(at(up)) === false && await directReadFails("http://127.0.0.1:1/") === true, "the runner's direct read: 503 and no answer fail, 200 answers");

  // ---- the preload records failed outbound requests, keyed ones without their URL
  const plog = join(work, "preload.jsonl");
  const child = `
    await fetch(${JSON.stringify(at(down))}).catch(() => {});
    await fetch(${JSON.stringify(at(up))}).catch(() => {});
    await fetch(${JSON.stringify(at(down, "/x?api_key=SECRETVALUE"))}).catch(() => {});
    await fetch(${JSON.stringify(at(down, "/h"))}, { headers: { Authorization: "Bearer SECRETVALUE" } }).catch(() => {});
    await fetch("http://127.0.0.1:1/").catch(() => {});
    await fetch(${JSON.stringify(at(forbidden, "/f"))}, { headers: { Accept: "text/html" } }).catch(() => {});
    await fetch(${JSON.stringify(at(notFound, "/n"))}).catch(() => {});
    await fetch(${JSON.stringify(at(down, "/v2/PATHSECRETVALUE99"))}).catch(() => {});
  `;
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", join(ROOT, "scripts/lib/upstream-failure-log-preload.js"), "--input-type=module", "-e", child], { env: { ...process.env, UPSTREAM_FAILURE_LOG: plog, STUB_RPC_API_KEY: "PATHSECRETVALUE99" }, stdio: "inherit" });
    p.on("exit", resolve);
  });
  ok(code === 0, "the preload child ran");
  const text = existsSync(plog) ? readFileSync(plog, "utf8") : "";
  const rows = failuresBetween(0, Date.now() + 1, plog);
  const byUrl = rows.filter((r) => !r.keyed);
  ok(rows.length === 6, `only failed requests are logged: 503 x4, one with no answer and one 403, never the 200 or the 404 (${rows.length} rows)`);
  ok(byUrl.some((r) => r.status === 403 && r.accept === "text/html" && r.url === at(forbidden, "/f")), "a keyless refusal is logged with its URL, status and Accept header");
  ok(byUrl.length === 3 && byUrl.some((r) => r.url === at(down) && r.status === 503) && byUrl.some((r) => r.error && isHost(r.url, "127.0.0.1") && new URL(r.url).port === "1"), "a keyless failure is logged with its URL and status or error");
  ok(rows.filter((r) => r.keyed).length === 3 && rows.filter((r) => r.keyed).every((r) => !("url" in r)), "a keyed failure (query key, credential header, or a configured key in the path) is logged by host only");
  ok(!text.includes("SECRETVALUE"), "no credential reaches the log");

  // ---- the live-sites step: pass, outage, our defect
  const stubCheck = { slug: "stub-tool", path: "/api/stub", pass: (b) => Array.isArray(b?.alerts) };
  process.env.LIVE_CHECK_RETRY_MS = "0";
  const fixed = (status, body) => async () => ({ status, body, t0: 900, t1: 1100 });
  const verdict = (url) => async (a) => { rmSync(log, { force: true }); row({ url }); return upstreamOutageVerdict({ ...a, logPath: log, root: kitRoot }); };
  ok((await runCheck(stubCheck, { callTool: fixed(200, { alerts: [] }), verdict: verdict(at(down)) })).outcome === "pass", "(live check) a 200 with alerts passes");
  ok((await runCheck(stubCheck, { callTool: fixed(502, relayed), verdict: verdict(at(down)) })).outcome === "upstream", "(live check) an upstream outage the runner sees too passes with a warning");
  ok((await runCheck(stubCheck, { callTool: fixed(502, relayed), verdict: verdict(at(up)) })).outcome === "fail", "(live check) the same answer while the upstream answers the runner FAILS");
  ok((await runCheck(stubCheck, { callTool: fixed(200, { nope: 1 }), verdict: verdict(at(down)) })).outcome === "fail", "(live check) a malformed 200 FAILS");
  ok((await runCheck(stubCheck, { callTool: fixed(500, { error: "Internal error" }), verdict: verdict(at(down)) })).outcome === "fail", "(live check) our own 500 FAILS while the upstream is down");

  // ---- hollow examples: excused only per tool, only when the runner's direct
  // read of the same request is empty or failing too
  {
    const input = { domain: "agent402.tools" };
    let asked = [];
    const reads = (status, text) => async (u) => { asked.push(u); return { status, text }; };
    // The entry's URL is the one the tool builds for the same input.
    const { NETWORK_TOOLS2 } = await import("../src/tools/network-kit2.js");
    const ct = NETWORK_TOOLS2.find((t) => t.slug === "cert-transparency");
    const realFetch = globalThis.fetch, built = [];
    const savedKey = process.env.CERTSPOTTER_API_KEY;
    delete process.env.CERTSPOTTER_API_KEY;
    globalThis.fetch = async (u) => { built.push(String(u)); return { ok: true, status: 200, text: async () => "[]" }; };
    try { await ct.handler(input); await ct.handler({ ...input, includeExpired: true }); } finally { globalThis.fetch = realFetch; if (savedKey !== undefined) process.env.CERTSPOTTER_API_KEY = savedKey; }
    const entry = HOLLOW_READS["cert-transparency"];
    ok(built[0] === entry.url(input) && built.at(-1) === entry.url({ ...input, includeExpired: true }), `(hollow) the crt.sh read the sweep makes is the one the tool builds (${built[0]})`);
    ok(declaresUpstreamHosts("cert-transparency") && upstreamHostsForSlug("cert-transparency").has("crt.sh"), "(hollow) cert-transparency declares crt.sh");
    let v = await hollowAnswerVerdict({ slug: "cert-transparency", input, read: reads(200, "[]") });
    ok(v?.verdict === "upstream" && /crt\.sh/.test(v.evidence), `(hollow) tool empty and the runner's direct read empty: excused with the reason (${v?.evidence})`);
    for (const [st, text] of [[0, ""], [502, "busy"], [404, "502 Bad Gateway"], [200, '{"error":"busy"}'], [200, "<html>"]]) {
      v = await hollowAnswerVerdict({ slug: "cert-transparency", input, read: reads(st, text) });
      ok(v?.verdict === "upstream", `(hollow) the runner's direct read failing (HTTP ${st || "none"}, ${text.slice(0, 16) || "no body"}) excuses it too`);
    }
    v = await hollowAnswerVerdict({ slug: "cert-transparency", input, read: reads(200, '[{"id":1,"name_value":"agent402.tools"}]') });
    ok(v?.verdict === "fail" && /with rows/.test(v.reason), `(hollow) tool empty while the runner's direct read has rows: FAILS (${v?.reason})`);
    asked = [];
    v = await hollowAnswerVerdict({ slug: "dns-lookup", input, read: reads(200, "[]") });
    ok(v === null && asked.length === 0, "(hollow) a tool with no hollow-read entry is never excused, and nothing is read");
    v = await hollowAnswerVerdict({ slug: "cert-transparency", input: {}, read: reads(200, "[]") });
    ok(v?.verdict === "fail", "(hollow) no direct read built from the input excuses nothing");
    v = await hollowAnswerVerdict({ slug: "stub-tool", input, read: reads(200, "[]"), reads: { "stub-tool": entry }, root: kitRoot });
    ok(v?.verdict === "fail" && /does not declare crt\.sh/.test(v.reason), "(hollow) an entry for a tool that does not declare its host excuses nothing");
    ok(Object.keys(HOLLOW_READS).join() === "cert-transparency", "(hollow) only cert-transparency holds a hollow-read entry");
  }

  // ---- a declared source's TIMEOUT is compared with the runner's read of
  // the same request held to the tool's own deadline, made fresh
  {
    const crt = RUNNER_SOURCE_READS["crt.sh"];
    ok(timeoutDeadlineMs(crt, certLogTimeoutMessage(CERT_LOG_WINDOW_MS)) === CERT_LOG_WINDOW_MS && timeoutDeadlineMs(crt, certLogTimeoutMessage(CERT_LOG_WINDOW_MS, 2)) === CERT_LOG_WINDOW_MS && timeoutDeadlineMs(crt, certLogTimeoutMessage(1800)) === 1800,
      "(timeout) the deadline read from cert-transparency's timeout words is the tool's own window");
    ok(timeoutDeadlineMs(crt, "crt.sh returned HTTP 404") === null && timeoutDeadlineMs(RUNNER_SOURCE_READS["api.bls.gov"], certLogTimeoutMessage()) === null, "(timeout) another answer, or a host with no timeout words, is no timeout");
    const LATE = certLogTimeoutMessage(CERT_LOG_WINDOW_MS);
    const rowsText = JSON.stringify([{ name_value: "a.agent402.tools" }]);
    let kept = 0, timed = [];
    const keptRead = async () => { kept++; return { status: 404, text: "" }; };
    const timedRead = (answer) => async (url, ms) => { timed.push([url, ms]); return answer; };
    let v = await declaredSourceVerdict({ slug: "cert-transparency", error: LATE, read: keptRead, readWithin: timedRead({ status: 0, text: "", ms: CERT_LOG_WINDOW_MS }) });
    ok(v?.verdict === "upstream" && /no answer within the tool's 18 s too/.test(v.evidence) && kept === 0 && timed[0]?.[0] === crt.url && timed[0]?.[1] === CERT_LOG_WINDOW_MS,
      `(timeout) tool timed out, the runner's same query times out inside the tool's window too: excused, named, the kept read unused (${v?.evidence}; ${JSON.stringify(timed[0])})`);
    v = await declaredSourceVerdict({ slug: "cert-transparency", error: LATE, read: keptRead, readWithin: timedRead({ status: 200, text: rowsText, ms: 12_000 }) });
    ok(v?.verdict === "fail" && /crt\.sh HTTP 200 in 12 s, inside the tool's 18 s/.test(v.reason), `(timeout) tool timed out, the runner's same query answers inside the window: FAILS (${v?.reason})`);
    v = await declaredSourceVerdict({ slug: "cert-transparency", error: LATE, read: keptRead, readWithin: timedRead({ status: 200, text: rowsText, ms: 17_900 }) });
    ok(v?.verdict === "upstream" && /takes 17\.9 s of the tool's 18 s/.test(v.evidence), `(timeout) the same query takes nearly the whole window for the runner too: excused, named (${v?.evidence || v?.reason})`);
    v = await declaredSourceVerdict({ slug: "cert-transparency", error: LATE, read: keptRead, readWithin: timedRead({ status: 200, text: rowsText, ms: 16_100 }) });
    ok(v?.verdict === "fail", `(timeout) control: under nine tenths of the window it still FAILS (${v?.reason})`);
    v = await declaredSourceVerdict({ slug: "cert-transparency", error: "crt.sh returned HTTP 404", read: keptRead, readWithin: async () => { throw new Error("timed read for a non-timeout"); } });
    ok(v?.verdict === "upstream" && kept === 1, "(timeout) a non-timeout answer is still judged by the run's kept read");
    v = await declaredSourceVerdict({ slug: "cert-transparency", error: "crt.sh returned HTTP 404", read: async () => ({ status: 200, text: rowsText }), paired: new Map([[crt.url, { status: 404, text: "", ms: 300 }]]) });
    ok(v?.verdict === "upstream" && /read beside the call/.test(v.evidence), `(paired) a 404 while crt.sh refuses the read beside the call is excused, whatever a kept read says (${v?.evidence || v?.reason})`);
    v = await declaredSourceVerdict({ slug: "cert-transparency", error: "crt.sh returned HTTP 502", read: keptRead, paired: new Map([[crt.url, { status: 200, text: rowsText, ms: 300 }]]) });
    ok(v?.verdict === "fail" && kept === 1 && /crt\.sh HTTP 200, 1 row, read beside the call/.test(v.reason), `(paired) a 502 while crt.sh answers the read beside the call FAILS, the kept read unused (${v?.reason || v?.evidence})`);
    // The pack path reads the step's timeout the same way.
    timed = [];
    const packV = await packOutageVerdict({ pack: "security-audit", status: 502, body: { pack: "security-audit", failedSteps: [{ slug: "cert-transparency", statusCode: 502, error: LATE }] }, read: keptRead, readWithin: timedRead({ status: 200, text: rowsText, ms: 500 }) });
    ok(packV?.verdict === "fail" && timed.length === 1, `(timeout) a pack step's timeout with the same query answering the runner inside the window FAILS (${packV?.reason})`);
    // The real timed read: a stub that answers after the deadline gets no answer; one inside it is read.
    const slow = await listen((req, res) => setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("[]"); }, 400));
    try {
      const u = `http://127.0.0.1:${slow.address().port}/q`;
      const late = await directReadWithin(u, 150), inTime = await directReadWithin(u, 3000);
      ok(late.status === 0 && late.ms < 380 && inTime.status === 200 && inTime.text === "[]" && inTime.ms >= 390, `(timeout) the runner's timed read ends at its deadline and reads an answer inside it (${late.status} at ${late.ms} ms; ${inTime.status} at ${inTime.ms} ms)`);
    } finally { slow.close(); }
  }

  // ---- skill-pack sweep: a step whose source refuses the server is graded by
  // the same rule (sourceAllowanceVerdict): excused, and named, only when the
  // step's tool declares the source's host and the source refuses the
  // runner's direct read too (scripts/lib/pack-sweep-grade.js)
  {
    const packRoot = join(work, "pack-tree");
    mkdirSync(join(packRoot, "src", "tools"), { recursive: true });
    writeFileSync(join(packRoot, "src", "tools", "bls-stub-kit.js"), `export const T = [{ route: "GET /api/bls-a", slug: "bls-a", upstreamHosts: ["api.bls.gov"], handler: () => read() }, { route: "GET /api/bls-b", slug: "bls-b", upstreamHosts: ["api.bls.gov"], handler: () => read() }, { route: "POST /api/ct-stub", slug: "ct-stub", upstreamHosts: ["crt.sh"], handler: () => read() }, { route: "GET /api/other-src", slug: "other-src", upstreamHosts: ["other.example"], handler: () => read() }];\n`);
    writeFileSync(join(packRoot, "src", "tools", "slow-stub-kit.js"), `export const T = [{ route: "GET /api/slow-src", slug: "slow-src", upstreamHosts: ["slow.example"], handler: () => read("https://slow.example/v1/forecast?latitude=1") }];\n`);
    writeFileSync(join(packRoot, "src", "tools", "kit-ct-stub.js"), `const BASE = "https://crt.sh/";\nexport const T = [{ route: "GET /api/kit-ct", slug: "kit-ct", handler: () => read(BASE) }];\n`);
    writeFileSync(join(packRoot, "src", "tools", "bare-stub-kit.js"), `export const T = [{ route: "GET /api/bare", slug: "bare-tool", handler: () => compute() }, { route: "GET /api/calc", slug: "calc-tool", handler: () => compute() }];\n`);
    const REFUSED = "The U.S. Bureau of Labor Statistics API did not answer or refused the read (the publisher's own limit or outage); retry shortly. Nothing was charged.";
    const SPENT = "The U.S. Bureau of Labor Statistics daily query allowance of this server is used up; this decade of the series is not held yet. Retry tomorrow.";
    const blsRefuses = async () => ({ status: 200, text: JSON.stringify({ status: "REQUEST_NOT_PROCESSED", message: ["daily threshold"] }) });
    const blsAnswers = async () => ({ status: 200, text: JSON.stringify({ status: "REQUEST_SUCCEEDED", Results: {} }) });
    const notOurs = { test: () => false };
    const byHostEarly = () => async (url) => (isHost(url, "crt.sh") ? { status: 404, text: "<html>404</html>" } : { status: 200, text: JSON.stringify({ status: "REQUEST_SUCCEEDED" }) });
    const run = async (read, status, json, toolSlugs = ["bls-a", "bls-b", "bare-tool", "calc-tool"]) => {
      const logged = [];
      const g = createPackGrader({ read, root: packRoot, log: (l) => logged.push(l) });
      await g.judge(json, toolSlugs);
      return { ...g.grade({ slug: "stub-pack", status, json, toolSlugs, notOurs }), logged };
    };
    const partial = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "bls-a", ok: false, error: REFUSED }] };
    let r = await run(blsRefuses, 200, partial);
    ok(!r.failed && r.reported === 1 && r.lines.some((l) => /^report - stub-pack: 1 step\(s\) blocked by a key\/upstream, not ours: bls-a$/.test(l)),
      `(pack) a step whose source refuses the runner's direct read too is reported blocked and named, the pack not failed (${r.lines.join(" | ")})`);
    ok(r.logged.some((l) => /^report - bls-a: source refused excused: bls-a declares api\.bls\.gov, which refuses the runner's direct read too \(HTTP 200, status REQUEST_NOT_PROCESSED\)$/.test(l)), `(pack) the excuse names its evidence (${r.logged.join(" | ")})`);
    const allBlocked = { summary: "0/2 steps succeeded", steps: [{ slug: "bls-a", ok: false, error: REFUSED }, { slug: "bls-b", ok: false, error: SPENT }] };
    r = await run(blsRefuses, 200, allBlocked);
    ok(!r.failed && r.lines.some((l) => l === "report - stub-pack: blocked by upstream, not ours (every step: bls-a, bls-b)"),
      `(pack) a pack whose every step is so blocked is reported blocked by upstream and named, not failed (${r.lines.join(" | ")})`);
    const noStep = { error: `No step in the "stub-pack" pack succeeded, so there is nothing to return. Nothing was charged. bls-a: ${REFUSED}; calc-tool: need 6 observations` };
    r = await run(blsRefuses, 502, noStep);
    ok(!r.failed && r.lines.length === 1 && /^report - stub-pack: blocked by upstream, not ours \(no step ran; bls-a: /.test(r.lines[0]),
      `(pack) a 502 no-step answer whose first step is so blocked is reported blocked by upstream (${r.lines.join(" | ")})`);
    r = await run(blsAnswers, 200, partial);
    ok(r.failed && r.lines.some((l) => /^FAIL - stub-pack: 1 step\(s\) fail/.test(l)), `(pack) the same step failing while the runner's direct read succeeds fails (${r.lines.join(" | ")})`);
    r = await run(blsAnswers, 200, allBlocked);
    ok(r.failed, "(pack) a pack whose every step fails while the runner's direct read succeeds fails");
    r = await run(blsAnswers, 502, noStep);
    ok(r.failed && /^FAIL - stub-pack: HTTP 502/.test(r.lines[0]), "(pack) a no-step answer fails while the runner's direct read succeeds");
    const bare = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "bare-tool", ok: false, error: REFUSED }] };
    r = await run(blsRefuses, 200, bare);
    ok(r.failed && r.logged.some((l) => /bare-tool: spent allowance not excused: bare-tool does not declare api\.bls\.gov/.test(l)),
      `(pack, control) a step whose tool declares no host fails even when the source refuses the runner (${r.lines.join(" | ")})`);
    const mixed = { summary: "1/3 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "bls-a", ok: false, error: REFUSED }, { slug: "other-src", ok: false, error: "other-src: our own parse error" }] };
    r = await run(blsRefuses, 200, mixed);
    ok(!r.failed && r.lines.some((l) => /downstream of an upstream\/key failure/.test(l)), `(pack) the existing rule stands: a step downstream of a blocked step is reported, not failed (${r.lines.join(" | ")})`);

    // A declared source's read decides, never the step's words: crt.sh
    // answering the server its mislabelled 404 (security-audit) and a 502
    // (fraud-signals) get one verdict, the runner's read of crt.sh.
    const rows = JSON.stringify([{ name_value: "a.agent402.tools" }]);
    const byHost = (crt, bls = blsAnswers) => async (url) => (isHost(url, "crt.sh") ? crt() : bls());
    const crtRefuses = async () => ({ status: 404, text: "<html>404</html>" });
    const crtAnswers = async () => ({ status: 200, text: rows });
    const wording = { test: (m) => /HTTP 5\d\d/.test(m) };
    const audit = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "ct-stub", ok: false, error: "crt.sh returned HTTP 404" }] };
    const fraud = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "ct-stub", ok: false, error: "crt.sh returned HTTP 502" }] };
    const twoPacks = async (read) => {
      const g = createPackGrader({ read, root: packRoot, log: () => {} });
      const out = [];
      for (const [name, json] of [["security-audit", audit], ["fraud-signals", fraud]]) {
        await g.judge(json, ["calc-tool", "ct-stub"]);
        out.push(g.grade({ slug: name, status: 200, json, toolSlugs: ["calc-tool", "ct-stub"], notOurs: wording }));
      }
      return out;
    };
    let reads = 0;
    const counted = (fn) => async (url) => { reads++; return fn(url); };
    let [a, b] = await twoPacks(counted(byHost(crtRefuses)));
    ok(!a.failed && a.lines.some((l) => /^report - security-audit: 1 step\(s\) blocked by a key\/upstream, not ours: ct-stub$/.test(l)),
      `(pack) crt.sh's 404 to the tool while crt.sh refuses the runner's read is blocked and named (${a.lines.join(" | ")})`);
    ok(!b.failed && reads === 1, `(pack) two packs sharing the step get the same verdict from one read of the host (${b.lines.join(" | ")}; ${reads} read)`);
    [a, b] = await twoPacks(byHost(crtAnswers));
    ok(a.failed && b.failed, `(pack) with crt.sh answering the runner, both packs' crt.sh step FAILS whatever its words (${a.lines[0]} | ${b.lines[0]})`);
    reads = 0;
    r = await run(counted(blsRefuses), 200, allBlocked);
    ok(!r.failed && reads === 1, `(pack) two tools on one host are judged from one direct read of it a run (${reads} reads)`);
    const bareCt = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "bare-tool", ok: false, error: "crt.sh returned HTTP 502" }] };
    const g2 = createPackGrader({ read: byHost(crtRefuses), root: packRoot, log: () => {} });
    await g2.judge(bareCt, ["calc-tool", "bare-tool"]);
    r = g2.grade({ slug: "stub-pack", status: 200, json: bareCt, toolSlugs: ["calc-tool", "bare-tool"], notOurs: wording });
    ok(r.failed, `(pack, control) a step whose tool declares no host FAILS though its words read upstream and crt.sh refuses the runner (${r.lines[0]})`);
    const ctNoStep = { error: `No step in the "security-audit" pack succeeded, so there is nothing to return. ct-stub: crt.sh returned HTTP 404; calc-tool: nothing to read` };
    const g3 = createPackGrader({ read: byHost(crtAnswers), root: packRoot, log: () => {} });
    await g3.judge(ctNoStep, ["ct-stub", "calc-tool"]);
    r = g3.grade({ slug: "security-audit", status: 502, json: ctNoStep, toolSlugs: ["ct-stub", "calc-tool"], notOurs: { test: () => true } });
    ok(r.failed, `(pack) a no-step answer whose first step's source answers the runner FAILS though its words read upstream (${r.lines[0]})`);
    const fine = { summary: "2/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { slug: "bls-a", ok: true }] };
    r = await run(blsAnswers, 200, fine);
    ok(!r.failed && r.lines.join() === "ok - stub-pack: 2/2 steps succeeded", "(pack) a working pack passes");
    // The rule's reach: only a tool whose own definition declares hosts, each one read here.
    const refusedAll = async () => ({ status: 404, text: "" });
    ok((await declaredSourceVerdict({ slug: "cert-transparency", read: refusedAll }))?.verdict === "upstream", "(source) cert-transparency (declares crt.sh) is graded by the runner's read of crt.sh");
    ok(RUNNER_SOURCE_READS["crt.sh"].url === HOLLOW_READS["cert-transparency"].url({ domain: "agent402.tools" }), "(source) the crt.sh read is the hollow-read query for the published example");
    for (const slug of ["us-macro-series", "asn-info", "treasury-yield-curve", "stats-summary"]) {
      ok((await declaredSourceVerdict({ slug, read: refusedAll })) === null, `(source) ${slug} (several sources, a kit's hosts only, or none) is not graded by this rule`);
    }
    ok((await declaredSourceVerdict({ slug: "kit-ct", read: refusedAll, root: packRoot })) === null && (await declaredSourceVerdict({ slug: "ct-stub", read: refusedAll, root: packRoot }))?.verdict === "upstream",
      "(source) a host only its kit names is not a declaration: the rule reads the tool's own upstreamHosts");
    // ---- a pack's all-steps-failed answer, read from its fields (packOutageVerdict):
    // excused only when every failed step that ran is excused by a single-tool
    // rule against a host the PACK declares, and every other step never ran.
    {
      writeFileSync(join(packRoot, "src", "tools", "skill-runner.js"), `export const PACK_STEPS = {\n  "bls-pack": {\n    mode: "chain",\n    upstreamHosts: ["api.bls.gov"],\n    steps: [{ slug: "bls-a" }, { slug: "calc-tool" }],\n  },\n  "ct-pack": {\n    mode: "fanout",\n    upstreamHosts: ["crt.sh"],\n    steps: [{ slug: "ct-stub" }],\n  },\n  "slow-pack": {\n    mode: "fanout",\n    upstreamHosts: ["slow.example"],\n    steps: [{ slug: "slow-src" }],\n  },\n  "silent-pack": {\n    mode: "chain",\n    steps: [{ slug: "bls-a" }],\n  },\n  "other-pack": {\n    mode: "chain",\n    upstreamHosts: ["crt.sh"],\n    steps: [{ slug: "bls-a" }],\n  },\n};\n`);
      const step = (slug, error, extra = {}) => ({ slug, statusCode: 503, error, ...extra });
      const blockedStep = { slug: "calc-tool", statusCode: 422, error: "need 6 observations", blocked: true, after: ["bls-a"] };
      const answer = (pack, failedSteps) => ({ error: `No step in the "${pack}" pack succeeded, so there is nothing to return.`, tool: `skill-${pack}`, pack, failedSteps });
      const verdict = (pack, failedSteps, read, status = 502) => packOutageVerdict({ pack, status, body: answer(pack, failedSteps), read, root: packRoot });
      let pv = await verdict("bls-pack", [step("bls-a", REFUSED), step("bls-b", SPENT), blockedStep], blsRefuses);
      ok(pv?.verdict === "upstream" && /bls-a: bls-a declares api\.bls\.gov, which refuses the runner's direct read too/.test(pv.evidence) && /fed by them and not served: calc-tool/.test(pv.evidence),
        `(pack fields) every step that ran refused by a declared host the runner's direct read sees refusing too: excused, each step named (${pv?.evidence || pv?.reason})`);
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), blockedStep], blsAnswers);
      ok(pv?.verdict === "fail" && /step bls-a: .*answers the runner's direct read/.test(pv.reason), `(pack fields) the same answer while the source answers the runner FAILS (${pv?.reason})`);
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), step("calc-tool", "our own parse error", { statusCode: 500 })], blsRefuses);
      ok(pv?.verdict === "fail" && /step calc-tool failed for a reason that is no declared source's refusal \(ours\)/.test(pv.reason), `(pack fields) one step failing with our own error FAILS the pack though the other is the source's (${pv?.reason})`);
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), step("bare-tool", REFUSED)], blsRefuses);
      ok(pv?.verdict === "fail" && /step bare-tool: bare-tool does not declare api\.bls\.gov/.test(pv.reason), `(pack fields) a step whose tool declares no host FAILS the pack, whatever its words (${pv?.reason})`);
      pv = await verdict("other-pack", [step("bls-a", REFUSED)], blsRefuses);
      ok(pv?.verdict === "fail" && /read api\.bls\.gov the pack other-pack does not declare/.test(pv.reason), `(pack fields) a step refused by a host the pack does not declare FAILS (${pv?.reason})`);
      pv = await verdict("silent-pack", [step("bls-a", REFUSED)], blsRefuses);
      ok(pv?.verdict === "fail" && /declares no upstream host/.test(pv.reason), `(pack fields) a pack that declares no host is never excused (${pv?.reason})`);
      pv = await verdict("bls-pack", [blockedStep], blsRefuses);
      ok(pv?.verdict === "fail" && /no failed step was judged on its own answer/.test(pv.reason), `(pack fields) an answer whose every step is marked blocked excuses nothing (${pv?.reason})`);
      // A step that ran on an input mapped from a failed step's missing output.
      const starved = (statusCode, after = ["bls-a"]) => ({ slug: "calc-tool", statusCode, error: "values must hold at least 2 numbers", starved: true, after });
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), blockedStep, starved(400)], blsRefuses);
      ok(pv?.verdict === "upstream", `(pack fields) a step fed by the refused step that ran and refused its input as input (a 4xx) does not fail the pack (${pv?.evidence || pv?.reason})`);
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), starved(500)], blsRefuses);
      ok(pv?.verdict === "fail" && /step calc-tool failed for a reason that is no declared source's refusal \(ours\)/.test(pv.reason), `(pack fields) the same step answering 500 is judged on its own answer and FAILS (${pv?.reason})`);
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), starved(400, ["some-other-step"])], blsRefuses);
      ok(pv?.verdict === "fail" && /was fed by no step whose failure is its source's/.test(pv.reason), `(pack fields) a step fed by a step that is not an excused one FAILS (${pv?.reason})`);
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), { ...blockedStep, after: [] }], blsRefuses);
      ok(pv?.verdict === "fail", "(pack fields) a blocked step that names no step it came after FAILS");
      pv = await verdict("bls-pack", [step("bls-a", REFUSED), { slug: "calc-tool", as: "first", statusCode: 422, error: "x", blocked: true, after: ["bls-a"] }, { slug: "calc-tool", statusCode: 400, error: "y", starved: true, after: ["first"] }], blsRefuses);
      ok(pv?.verdict === "upstream", "(pack fields) a step fed through another fed step, in chain order, is the source's too");
      pv = await packOutageVerdict({ pack: "bls-pack", status: 502, body: answer("ct-pack", [step("ct-stub", "crt.sh returned HTTP 404")]), read: byHostEarly(), root: packRoot });
      ok(pv?.verdict === "fail" && /names the pack ct-pack/.test(pv.reason), "(pack fields) fields naming another pack excuse nothing");
      pv = await verdict("ct-pack", [step("ct-stub", "crt.sh returned HTTP 404", { statusCode: 502 })], byHostEarly());
      ok(pv?.verdict === "upstream", `(pack fields) a crt.sh step is read by the same rule against the pack's declared crt.sh (${pv?.evidence || pv?.reason})`);
      ok((await packOutageVerdict({ pack: "bls-pack", status: 502, body: { error: `No step in the "bls-pack" pack succeeded, so there is nothing to return. bls-a: ${REFUSED}` }, read: blsRefuses, root: packRoot })) === null
        && (await verdict("bls-pack", [step("bls-a", REFUSED)], blsRefuses, 400)) === null && (await verdict("bls-pack", [step("bls-a", REFUSED)], blsRefuses, 200)) === null,
        "(pack fields) an answer without the fields, a 400 and a 200 are not read by this rule (null: the caller's other rules grade them)");
      // The real tree: the packs declare what the rule reads.
      ok([...packUpstreamHosts("forecasting-bake-off")].some((h) => h === "api.bls.gov") && [...packUpstreamHosts("security-audit")].join() === "crt.sh" && packUpstreamHosts("decode-blob").size === 0 && packUpstreamHosts("no-such-pack").size === 0,
        "(pack fields) the pack runner's entries declare their hosts as literal lists, and a pack with no source declares none");
      ok(upstreamHostsForSlug("cert-transparency").size === 1 && upstreamHostsForSlug("us-macro-series").has("api.bls.gov") && upstreamHostsForSlug("stats-summary").size === 0, "(pack fields) a pack's host list is never read as a tool's own");
    }
    // ---- the server's own failure log is one more input (serverLogStepVerdict):
    // crt.sh answered the server 502 during the call and the runner 200 a
    // minute later (a flap). Excused only by a row in the call's window, to a
    // host the step's tool names and the pack declares, of the upstream class.
    {
      const flapLog = join(work, "pack-flap.jsonl");
      const ctUrl = "https://crt.sh/?q=%25.agent402.tools&output=json&exclude=expired";
      const row = (o = {}) => ({ t: 1000, host: "crt.sh", method: "GET", keyed: false, status: 502, url: ctUrl, ...o });
      const setLog = (...rows) => writeFileSync(flapLog, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
      const win = { pack: "ct-pack", t0: 900, t1: 1100, logPath: flapLog };
      const ct502 = { slug: "ct-stub", ok: false, statusCode: 502, error: "crt.sh returned HTTP 502" };
      const sweep = async (step, window = win, read = byHost(crtAnswers)) => {
        const logged = [];
        const g = createPackGrader({ read, readWithin: async (u) => ({ ...(await read(u)), ms: 0 }), root: packRoot, log: (l) => logged.push(l) });
        const json = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, step] };
        await g.judge(json, ["calc-tool", "ct-stub"], window);
        return { ...g.grade({ slug: "security-audit", status: 200, json, toolSlugs: ["calc-tool", "ct-stub"], notOurs: { test: () => false } }), logged, clean: g.isClean({ status: 200, json, notOurs: { test: () => false } }) };
      };
      // (a) the CI shape: server log holds crt.sh's 502, the runner reads 200.
      setLog(row());
      let r = await sweep(ct502);
      ok(!r.failed && r.clean && r.lines.some((l) => /^report - security-audit: 1 step\(s\) blocked by a key\/upstream, not ours: ct-stub$/.test(l)) && r.logged.some((l) => /^report - ct-stub: upstream failure excused: server log: crt\.sh answered the server HTTP 502 during the step/.test(l)),
        `(pack log) crt.sh 502 in the server log during the call, runner read 200: excused, evidence "server log" (${r.lines.join(" | ")} || ${r.logged.join(" | ")})`);
      setLog(row({ status: undefined, error: "AbortError" }));
      r = await sweep({ ...ct502, error: "The upstream cert transparency log did not respond within 18 s; try again later" });
      ok(!r.failed && r.logged.some((l) => /server log: crt\.sh answered the server AbortError/.test(l)), `(pack log) a recorded timeout during the call excuses the step's deadline answer (${r.logged.join(" | ")})`);
      setLog(row({ status: 429 }));
      r = await sweep({ ...ct502, error: "crt.sh returned HTTP 429" });
      ok(!r.failed, `(pack log) crt.sh's 429 to the server during the call excuses its 429 answer (${r.lines.join(" | ")})`);
      // (b) empty log, runner 200.
      setLog();
      r = await sweep(ct502);
      ok(r.failed && r.logged.some((l) => /upstream failure not excused: server log: no failed upstream request recorded during the call/.test(l)), `(pack log) empty log, runner 200: FAILS, the reason named (${r.logged.join(" | ")})`);
      // (c) another host failing in the window.
      setLog(row({ host: "other.example", url: "https://other.example/x" }));
      r = await sweep(ct502);
      ok(r.failed, `(pack log) another host's failure in the window: FAILS (${r.lines[0]})`);
      // (d) our own 500 with no upstream entry, and with crt.sh's row beside it.
      setLog();
      r = await sweep({ slug: "ct-stub", ok: false, statusCode: 500, error: "Internal error" });
      ok(r.failed, `(pack log) our own 500, no upstream entry: FAILS (${r.lines[0]})`);
      setLog(row());
      r = await sweep({ slug: "ct-stub", ok: false, statusCode: 500, error: "Internal error" });
      ok(r.failed, `(pack log) our own 500 FAILS though crt.sh failed in the window (${r.lines[0]})`);
      r = await sweep({ slug: "ct-stub", ok: false, statusCode: 502, error: "crt.sh returned non-JSON - try again later" });
      ok(r.failed, `(pack log) our parse 502 FAILS though crt.sh failed in the window (${r.lines[0]})`);
      // (e) the row outside the step's window.
      setLog(row({ t: 2000 }), row({ t: 100 }));
      r = await sweep(ct502);
      ok(r.failed, `(pack log) crt.sh's 502 outside the call's window: FAILS (${r.lines[0]})`);
      // (f) a 4xx the upstream gave our request is a caller mistake, never upstream class.
      for (const st of [400, 404, 403, 401]) {
        setLog(row({ status: st }));
        r = await sweep(ct502);
        ok(r.failed, `(pack log) a recorded crt.sh ${st} does not excuse a 5xx answer (${r.lines[0]})`);
      }
      setLog(row({ status: 503 }));
      r = await sweep({ slug: "ct-stub", ok: false, statusCode: 422, error: "crt.sh returned HTTP 400" });
      ok(r.failed, `(pack log) a 4xx the tool relays FAILS though crt.sh failed in the window (${r.lines[0]})`);
      setLog(row({ status: 502 }));
      r = await sweep({ ...ct502, error: "crt.sh returned HTTP 429" });
      ok(r.failed, `(pack log) a 429 answer needs a recorded 429, not a 5xx (${r.lines[0]})`);
      // Our own limit passing on a source we chose: the log's row is our abort,
      // so the runner's read of that very request, held to the same limit, decides.
      {
        const LIMIT = "A source this tool reads did not answer within our 15 s limit; your input is not the cause - retry shortly";
        const late = { slug: "ct-stub", ok: false, statusCode: 504, error: LIMIT };
        const asked = [];
        const sweepRead = async (step, answer, over = {}) => {
          const logged = [];
          const g = createPackGrader({ read: byHost(crtAnswers), readWithin: async (u, ms) => { asked.push([u, ms]); return answer; }, root: packRoot, log: (l) => logged.push(l) });
          const json = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, step] };
          await g.judge(json, ["calc-tool", "ct-stub"], { ...win, ...over });
          return { ...g.grade({ slug: "p", status: 200, json, toolSlugs: ["calc-tool", "ct-stub"], notOurs: { test: () => false } }), logged };
        };
        const abort = row({ status: undefined, error: "AbortError" });
        const none = { status: 0, text: "", ms: 15_000 }, answers = { status: 200, text: "{}", ms: 900 };
        // The stub tool that declares its source by host with no read of the runner's own (kit-ct reads BASE).
        const plain = { ...late, slug: "slow-src" };
        const slowUrl = "https://slow.example/v1/forecast?latitude=1";
        const slowRow = row({ host: "slow.example", url: slowUrl, status: undefined, error: "AbortError" });
        setLog(slowRow);
        r = await sweepRead(plain, none, { pack: "slow-pack" });
        ok(!r.failed && asked.length === 1 && asked[0][0] === slowUrl && asked[0][1] === 15_000 && r.logged.some((l) => /slow\.example gave the server AbortError and fails the runner's direct read of the same request too \(no answer within 15 s\)/.test(l)), `(pack limit) our 15 s limit on a source that gives the runner no answer in 15 s either is excused, and named (${r.logged.join(" | ")})`);
        for (const st of [503, 429]) { r = await sweepRead(plain, { ...answers, status: st }, { pack: "slow-pack" }); ok(!r.failed, `(pack limit) and when the runner is answered HTTP ${st}`); }
        r = await sweepRead(plain, answers, { pack: "slow-pack" });
        ok(r.failed && r.logged.some((l) => /not excused: slow\.example answers the runner's direct read of the same request \(HTTP 200 in 900 ms\), so the server not getting it is ours/.test(l)), `(pack limit) control: a source that answers the runner makes it ours: FAILS, the reason printed (${r.logged.join(" | ")})`);
        r = await sweepRead(plain, { ...answers, status: 400 }, { pack: "slow-pack" });
        ok(r.failed, "(pack limit) control: a 4xx to the runner is an answer: FAILS");
        const before = asked.length;
        for (const [what, rows, step, over] of [
          ["nothing recorded", [], plain, {}],
          ["a request of another shape", [row({ ...slowRow, url: "https://slow.example/undefined" })], plain, {}],
          ["a request to a host the tool does not name", [abort], plain, {}],
          ["a row outside the call", [{ ...slowRow, t: 5000 }], plain, {}],
          ["a keyed request", [{ ...slowRow, keyed: true, url: undefined }], plain, {}],
          ["a host the pack does not declare", [slowRow], plain, { pack: "bls-pack" }],
          ["our own 500 in the same words", [slowRow], { ...plain, statusCode: 500 }, {}],
          ["our own failed DNS lookup", [slowRow], { ...plain, statusCode: 504, error: "A source this tool reads could not be reached: this server's DNS lookup for its host failed; this is on our side, not your input - retry shortly" }, {}],
        ]) {
          setLog(...rows);
          r = await sweepRead(step, none, { pack: "slow-pack", ...over });
          ok(r.failed, `(pack limit) control: ${what}: FAILS, whatever the runner would read`);
        }
        ok(asked.length === before, "(pack limit) and in none of those is the source read at all");
        // The catalog sweep's rule for a pack none of whose steps ran, and for the tool alone.
        setLog(slowRow);
        const packAnswer = { error: 'No step in the "slow-pack" pack succeeded, so there is nothing to return.', pack: "slow-pack", failedSteps: [{ slug: "slow-src", statusCode: 504, error: LIMIT }] };
        const pv2 = (got) => packOutageVerdict({ pack: "slow-pack", status: 502, body: packAnswer, read: byHost(crtAnswers), readWithin: async () => got, root: packRoot, logPath: flapLog, t0: 900, t1: 1100 });
        ok((await pv2(none))?.verdict === "upstream" && (await pv2(answers))?.verdict === "fail", "(pack limit) the catalog sweep reads a pack's fields by the same rule, both ways");
        const held = [];
        const tool = (fails) => upstreamOutageVerdict({ slug: "slow-src", status: 504, body: { error: LIMIT }, t0: 900, t1: 1100, logPath: flapLog, root: packRoot, readFails: async (u, o) => { held.push(o?.deadlineMs); return fails; } });
        ok((await tool(true)).verdict === "upstream" && (await tool(false)).verdict === "fail" && held.every((h) => h === 15_000), "(pack limit) and the tool sweep reads the tool's own answer so, the runner's read held to the same 15 s");
        // The real tree: the request the energy pack's solar step makes is one its definition builds, on a host the pack declares.
        setLog(row({ host: "api.open-meteo.com", url: "https://api.open-meteo.com/v1/forecast?latitude=33.4&longitude=-112.1&hourly=global_tilted_irradiance", status: undefined, error: "AbortError" }));
        const real = (got) => serverLogStepReadVerdict({ slug: "solar-forecast", statusCode: 504, error: LIMIT, packHosts: packUpstreamHosts("energy-weather"), t0: 900, t1: 1100, logPath: flapLog, readWithin: async () => got });
        ok((await real(none)).verdict === "upstream" && (await real(answers)).verdict === "fail", `(pack limit) the energy-weather pack's solar step, whose source timed out in CI, is judged by the runner's read (${(await real(answers)).reason})`);
      }
      // The row must be a keyless GET of the request the definition builds.
      for (const o of [{ keyed: true, url: undefined }, { method: "POST" }, { url: "https://crt.sh/undefined?q=x" }]) {
        setLog(row(o));
        r = await sweep(ct502);
        ok(r.failed, `(pack log) a keyed, non-GET or wrongly built recorded request excuses nothing (${JSON.stringify(o)})`);
      }
      // No window (the sweep named no log) reads nothing; a pack that does not declare the host excuses nothing.
      setLog(row());
      r = await sweep(ct502, null);
      ok(r.failed && !r.logged.some((l) => /server log/.test(l)), "(pack log) without a window the log is not read and the runner's read stands");
      r = await sweep(ct502, { ...win, pack: "bls-pack" });
      ok(r.failed, `(pack log) a host the pack does not declare (it declares another) excuses nothing (${r.lines[0]})`);
      // One answer's log excuse is not remembered for the next answer.
      {
        const g = createPackGrader({ read: byHost(crtAnswers), root: packRoot, log: () => {} });
        const first = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { ...ct502 }] };
        await g.judge(first, ["calc-tool", "ct-stub"], win);
        const second = { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, { ...ct502 }] };
        await g.judge(second, ["calc-tool", "ct-stub"], { ...win, t0: 5000, t1: 6000 });
        const a = g.grade({ slug: "p1", status: 200, json: first, toolSlugs: [], notOurs: { test: () => false } });
        const b = g.grade({ slug: "p2", status: 200, json: second, toolSlugs: [], notOurs: { test: () => false } });
        ok(!a.failed && b.failed, `(pack log) the excuse holds for its own answer only: a later answer outside any recorded failure FAILS (${a.lines[0]} | ${b.lines[0]})`);
      }
      // A no-step answer's first step, read from the answer's fields.
      {
        const g = createPackGrader({ read: byHost(crtAnswers), root: packRoot, log: () => {} });
        const json = { error: `No step in the "ct-pack" pack succeeded, so there is nothing to return. ct-stub: crt.sh returned HTTP 502; calc-tool: nothing to read`, pack: "ct-pack", failedSteps: [{ slug: "ct-stub", statusCode: 502, error: "crt.sh returned HTTP 502" }] };
        await g.judge(json, ["ct-stub", "calc-tool"], win);
        const gr = g.grade({ slug: "ct-pack", status: 502, json, toolSlugs: ["ct-stub", "calc-tool"], notOurs: { test: () => false } });
        ok(!gr.failed && /the server log holds its source failing during the call/.test(gr.lines[0]), `(pack log) a no-step answer whose first step's failure the log holds is reported, the evidence named (${gr.lines[0]})`);
      }
      // The catalog sweep's reading of a pack's all-steps-failed answer (packOutageVerdict).
      const fieldsAnswer = { error: `No step in the "ct-pack" pack succeeded, so there is nothing to return.`, pack: "ct-pack", failedSteps: [{ slug: "ct-stub", statusCode: 502, error: "crt.sh returned HTTP 502" }] };
      const pov = (o) => packOutageVerdict({ pack: "ct-pack", status: 502, body: fieldsAnswer, read: byHost(crtAnswers), root: packRoot, logPath: flapLog, t0: 900, t1: 1100, ...o });
      setLog(row());
      let pv = await pov();
      ok(pv?.verdict === "upstream" && /ct-stub: server log: crt\.sh answered the server HTTP 502/.test(pv.evidence), `(pack fields log) the runner reads 200, the server log holds crt.sh's 502: excused, evidence "server log" (${pv?.evidence || pv?.reason})`);
      pv = await pov({ t0: undefined, t1: undefined });
      ok(pv?.verdict === "fail", `(pack fields log) no window: the runner's read stands (${pv?.reason})`);
      setLog();
      pv = await pov();
      ok(pv?.verdict === "fail" && /server log: no failed upstream request/.test(pv.reason), `(pack fields log) empty log: FAILS, both inputs named (${pv?.reason})`);
      setLog(row({ t: 2000 }));
      pv = await pov();
      ok(pv?.verdict === "fail", "(pack fields log) a row outside the window: FAILS");
      setLog(row({ status: 404 }));
      pv = await pov();
      ok(pv?.verdict === "fail", "(pack fields log) a recorded 4xx: FAILS");
      setLog(row());
      pv = await packOutageVerdict({ pack: "ct-pack", status: 502, body: { ...fieldsAnswer, failedSteps: [{ slug: "ct-stub", statusCode: 500, error: "Internal error" }] }, read: byHost(crtAnswers), root: packRoot, logPath: flapLog, t0: 900, t1: 1100 });
      ok(pv?.verdict === "fail", `(pack fields log) our own 500 FAILS though crt.sh failed in the window (${pv?.reason})`);
      // Wiring: the pack sweep's server writes its own log and the sweep reads each call's window.
      const ymlText = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
      const packStep = ymlText.slice(ymlText.indexOf("- name: Skill packs answer their own published example"), ymlText.indexOf("node scripts/test-pack-examples.js"));
      ok(/export UPSTREAM_FAILURE_LOG="\$RUNNER_TEMP\/pack-upstream-failures\.jsonl"/.test(packStep) && /PORT=3097 node --import \.\/scripts\/lib\/own-examples-preload\.js --import \.\/scripts\/lib\/upstream-failure-log-preload\.js src\/server\.js/.test(packStep),
        "(pack log) the pack sweep's server answers its own examples, loads the failure-log preload and writes its own log");
      const packSrc = readFileSync(join(ROOT, "scripts/test-pack-examples.js"), "utf8");
      ok(/grader\.judge\(json, pack\.toolSlugs, FAILURE_LOG \? \{ pack: pack\.slug, t0, t1: Date\.now\(\), logPath: FAILURE_LOG \}/.test(packSrc), "(pack log) the pack sweep gives the grader each call's window and the log");
      const nmSrc = readFileSync(join(ROOT, "scripts/test-non-metered-examples.js"), "utf8");
      ok(nmSrc.includes("packOutageVerdict({ pack, status: r.status, body: r.body, read, t0: r.t0, t1: r.t1"), "(pack log) the catalog sweep gives the pack rule each call's window");
    }
    const packSweep = readFileSync(join(ROOT, "scripts/test-pack-examples.js"), "utf8");
    ok(packSweep.includes("createPackGrader(") && packSweep.includes("grader.judge(") && packSweep.includes("grader.grade("), "(pack) the skill-pack sweep grades every pack through the shared grader");
  }

  // ---- DNS source: a tool whose upstream is a DNS zone it queries
  // (`upstreamDns`, dnsSourceVerdict) is excused for a resolver failure only
  // when the runner's own read of the same query, through the same resolvers,
  // fails too; any other failure of it is ours (scripts/lib/pack-sweep-grade.js)
  {
    const dnsRoot = join(work, "dns-tree");
    mkdirSync(join(dnsRoot, "src", "tools"), { recursive: true });
    writeFileSync(join(dnsRoot, "src", "tools", "dns-stub-kit.js"), `const BASE = "https://kit-wide.example/";\nexport const T = [{ route: "POST /api/zone-tool", slug: "zone-tool", upstreamDns: ["origin.zone.example", "zone.example"], handler: () => q() }, { route: "POST /api/plain-dns", slug: "plain-dns", handler: () => q(BASE) }, { route: "GET /api/calc", slug: "calc-tool", handler: () => compute() }];\n`);
    const TIMEOUT = "ASN lookup failed: queryTxt ETIMEOUT 4.3.2.1.origin.zone.example";
    const rowsOf = (answered, code) => [{ via: "host resolver", answered, code }, ...RUNNER_PUBLIC_RESOLVERS.map((via) => ({ via, answered, code }))];
    let asked = [];
    const dnsFails = async (q) => { asked.push(`${q.type} ${q.name}`); return rowsOf(false, "ETIMEOUT"); };
    const dnsAnswers = async (q) => { asked.push(`${q.type} ${q.name}`); return rowsOf(true, null); };
    const oneAnswers = async (q) => { asked.push(`${q.type} ${q.name}`); return [...rowsOf(false, "ESERVFAIL").slice(1), { via: "host resolver", answered: true, code: "ENODATA" }]; };
    const noHttp = async () => { throw new Error("an HTTP read for a DNS source"); };
    // Words that read "upstream" to the sweep's wording rules: they never decide a DNS-sourced step.
    const loose = { test: () => true };
    const grade = async (resolveDns, steps, { notOurs = { test: () => false }, status = 200, json } = {}) => {
      const logged = [];
      const g = createPackGrader({ read: noHttp, resolveDns, root: dnsRoot, log: (l) => logged.push(l) });
      const body = json || { summary: "1/2 steps succeeded", steps: [{ slug: "calc-tool", ok: true }, ...steps] };
      await g.judge(body, ["calc-tool", "zone-tool", "plain-dns"]);
      return { ...g.grade({ slug: "dns-pack", status, json: body, toolSlugs: ["calc-tool", "zone-tool", "plain-dns"], notOurs }), logged };
    };
    asked = [];
    let r = await grade(dnsFails, [{ slug: "zone-tool", ok: false, error: TIMEOUT }]);
    ok(!r.failed && r.lines.some((l) => l === "report - dns-pack: 1 step(s) blocked by a key/upstream, not ours: zone-tool")
      && r.logged.some((l) => /^report - zone-tool: DNS source failure excused: zone-tool declares the DNS source origin\.zone\.example; the server's TXT query failed ETIMEOUT, and the runner's own read of 4\.3\.2\.1\.origin\.zone\.example \(host resolver ETIMEOUT, 8\.8\.8\.8 ETIMEOUT, 9\.9\.9\.9 ETIMEOUT, 1\.1\.1\.1 ETIMEOUT\) fails too$/.test(l))
      && JSON.stringify(asked) === '["TXT 4.3.2.1.origin.zone.example"]',
      `(dns) a resolver failure the runner's own read of the same query gets too is excused, reported and its evidence named (${r.lines.join(" | ")}; ${r.logged.join(" | ")}; asked ${asked.join(",")})`);
    r = await grade(dnsAnswers, [{ slug: "zone-tool", ok: false, error: TIMEOUT }], { notOurs: loose });
    ok(r.failed && r.lines.some((l) => /^FAIL - dns-pack: 1 step\(s\) fail/.test(l)) && r.logged.some((l) => /zone-tool: DNS source failure not excused: .*runner's own read of it answers/.test(l)),
      `(dns) the server's resolver failure while the runner's read of the same query answers FAILS, whatever the words (${r.lines.join(" | ")})`);
    r = await grade(oneAnswers, [{ slug: "zone-tool", ok: false, error: TIMEOUT }], { notOurs: loose });
    ok(r.failed, `(dns) one resolver answering the runner (an authoritative no-data included) FAILS the step (${r.logged.join(" | ")})`);
    asked = [];
    r = await grade(dnsFails, [{ slug: "plain-dns", ok: false, error: TIMEOUT }]);
    ok(r.failed && asked.length === 0, `(dns, control) the same failure from a tool that declares no DNS source is never excused by the DNS rule, and nothing is asked (${r.lines.join(" | ")}; asked ${asked.length})`);
    for (const error of ["ASN lookup failed: Unexpected token < in JSON", "Internal error", "upstream answered garbage (HTTP 500)", "queryTxt ENOTFOUND 4.3.2.1.origin.zone.example"]) {
      asked = [];
      r = await grade(dnsFails, [{ slug: "zone-tool", ok: false, error }], { notOurs: loose });
      ok(r.failed && asked.length === 0 && r.logged.some((l) => /DNS source failure not excused: .*no resolver failure \(ours\)/.test(l)), `(dns) a DNS-sourced step's non-resolver failure FAILS with its resolver failing the runner and its words read loose: "${error}"`);
    }
    r = await grade(dnsFails, [{ slug: "zone-tool", ok: false, error: "queryTxt ETIMEOUT 4.3.2.1.other.example" }], { notOurs: loose });
    ok(r.failed && r.logged.some((l) => /under no DNS source zone-tool declares/.test(l)), "(dns) a failed query outside the declared zone FAILS");
    asked = [];
    r = await grade(dnsFails, [{ slug: "zone-tool", ok: false, error: "lookup failed: ESERVFAIL" }]);
    ok(r.failed && asked.length === 0 && r.logged.some((l) => /names no query/.test(l)), `(dns) a resolver failure naming no query FAILS without a read: it cannot be tied to the declared source (${asked.join(",") || "nothing asked"})`);
    // The server's failure log has no DNS case: its rows are HTTP reads, so a
    // DNS-sourced step is never excused by one, even a failed read of a host its
    // kit names inside the call's window. A resolver failure naming no query is
    // refused there with that reason, never read against any zone or host.
    {
      const dnsLog = join(work, "dns-log.jsonl");
      writeFileSync(dnsLog, `${JSON.stringify({ t: 1000, host: "kit-wide.example", method: "GET", keyed: false, status: 502, url: "https://kit-wide.example/" })}\n`);
      const win = { t0: 900, t1: 1100, logPath: dnsLog, root: dnsRoot };
      const bare = serverLogStepVerdict({ slug: "zone-tool", statusCode: 504, error: "Could not connect to source URL: ESERVFAIL", ...win });
      ok(bare?.verdict === "fail" && /names no query/.test(bare.reason), `(dns log) a DNS-sourced step whose resolver failure names no query is refused by the server log rule, not excused by a kit host's row (${bare?.verdict}: ${bare?.reason || bare?.evidence})`);
      const named = serverLogStepVerdict({ slug: "zone-tool", statusCode: 504, error: "Could not connect to source URL: queryTxt ETIMEOUT 4.3.2.1.origin.zone.example", ...win });
      ok(named?.verdict === "fail" && /runner's read of that query/.test(named.reason), `(dns log) a named DNS failure is left to the runner's read of the query (${named?.reason})`);
      const ctl = serverLogStepVerdict({ slug: "plain-dns", statusCode: 504, error: "Could not connect to source URL: ESERVFAIL", ...win });
      ok(ctl?.verdict === "upstream", `(dns log, control) the same row excuses a tool with no DNS source that reads that host (${ctl?.verdict}: ${ctl?.reason || ctl?.evidence})`);
      let rr = await grade(dnsFails, [{ slug: "zone-tool", ok: false, statusCode: 504, error: "Could not connect to source URL: ESERVFAIL" }]);
      ok(rr.failed, `(dns log) the pack grade fails it too (${rr.lines.join(" | ")})`);
    }
    const noStep = { error: `No step in the "dns-pack" pack succeeded, so there is nothing to return. zone-tool: ${TIMEOUT}; calc-tool: nothing to read` };
    r = await grade(dnsFails, [], { status: 502, json: noStep });
    ok(!r.failed && /^report - dns-pack: blocked by upstream, not ours \(no step ran; zone-tool: /.test(r.lines[0] || ""), `(dns) a no-step answer whose first step is so excused is reported blocked by upstream (${r.lines.join(" | ")})`);
    r = await grade(dnsAnswers, [], { status: 502, json: noStep, notOurs: loose });
    ok(r.failed, `(dns) the same no-step answer FAILS when the runner's read answers (${r.lines.join(" | ")})`);
    // Each failed step is read on its own: a later answer's other query is asked again.
    {
      const g = createPackGrader({ read: noHttp, resolveDns: dnsFails, root: dnsRoot, log: () => {} });
      asked = [];
      for (const ip of ["4.3.2.1", "8.7.6.5"]) await g.judge({ steps: [{ slug: "zone-tool", ok: false, error: `queryTxt ETIMEOUT ${ip}.origin.zone.example` }] }, ["zone-tool"]);
      ok(asked.length === 2, `(dns) two answers' different queries are each read (${asked.join(",")})`);
    }
    // The declaration: asn-info declares the zone its handler queries, the
    // runner asks the resolvers its fallback asks, and the zone's names are no HTTP host.
    const { CYMRU_FALLBACK } = await import("../src/tools/network-kit2.js");
    ok(JSON.stringify([...CYMRU_FALLBACK]) === JSON.stringify([...RUNNER_PUBLIC_RESOLVERS]), "(dns) the runner asks the public resolvers asn-info's fallback asks");
    const { PUBLIC_RESOLVERS } = await import("../src/tools/dns-resolve.js");
    ok(JSON.stringify([...PUBLIC_RESOLVERS]) === JSON.stringify([...RUNNER_PUBLIC_RESOLVERS]), "(dns) the runner asks the public resolvers the shared lookup asks");
    for (const slug of ["dns", "dns-lookup", "spf-check", "dmarc-check", "dkim-lookup"]) ok(declaresUpstreamDns(slug), `(dns) ${slug} declares the zone its example looks up`);
    const asnZones = upstreamDnsForSlug("asn-info");
    ok(declaresUpstreamDns("asn-info") && asnZones.has("origin.asn.cymru.com") && asnZones.has("asn.cymru.com"), `(dns) asn-info declares the DNS zone it reads (${[...asnZones]})`);
    const asnHosts = upstreamHostsForSlug("asn-info");
    ok(![...asnZones].some((z) => asnHosts.has(z)) && !upstreamHostsForSlug("cert-transparency").has("asn.cymru.com"), "(dns) a declared DNS name is never read as an HTTP host, the tool's own or its kit's");
    ok(upstreamDnsForSlug("cert-transparency").size === 0 && upstreamDnsForSlug("a2a-card-fetch").size === 0, "(dns) a tool that declares no DNS source has none");
    // The strict sweep grades asn-info's own answer by the same rule.
    const { sourceRefusalGrade } = await import("./test-non-metered-examples.js");
    const asn = { slug: "asn-info", method: "post", path: "/api/asn-info" };
    const real = { status: 502, body: { error: "ASN lookup failed: queryTxt ETIMEOUT 8.8.8.8.origin.asn.cymru.com" } };
    let sg = await sourceRefusalGrade(asn, real, noHttp, undefined, undefined, dnsFails);
    ok(/^asn-info: answered 502 .*runner's own read of 8\.8\.8\.8\.origin\.asn\.cymru\.com .* fails too/.test(sg?.skip || ""), `(dns, strict) the catalog sweep excuses asn-info's resolver failure the runner's read gets too (${sg?.skip || sg?.fail})`);
    sg = await sourceRefusalGrade(asn, real, noHttp, undefined, undefined, dnsAnswers);
    ok(/not excused: .*answers/.test(sg?.fail || ""), `(dns, strict) and FAILS it when the runner's read answers (${sg?.fail || sg?.skip})`);
    // The real read: a resolver that never answers is held to the bound.
    const { createSocket } = await import("node:dgram");
    const silent = createSocket("udp4");
    await new Promise((res) => silent.bind(0, "127.0.0.1", res));
    try {
      const t0 = Date.now();
      const rows = await runnerDnsRead({ type: "TXT", name: "agent402-runner-read.invalid", servers: [`127.0.0.1:${silent.address().port}`], ms: 300 });
      const stub = rows.find((x) => x.via.startsWith("127.0.0.1"));
      ok(rows.length === 2 && rows[0].via === "host resolver" && stub && !stub.answered && ["no answer", "ETIMEOUT"].includes(stub.code) && Date.now() - t0 < 2_000,
        `(dns) the runner's read asks the host resolver and each named server, a silent one held to its bound (${JSON.stringify(rows)}; ${Date.now() - t0} ms)`);
    } finally { silent.close(); }
  }

  // ---- wiring: the strict sweep grades a bundle's failure by the bundle rule
  // after the pure-computation grade and before its rate-limit skip
  {
    const sweepSrc = readFileSync(join(ROOT, "scripts/test-non-metered-examples.js"), "utf8");
    const pure = sweepSrc.indexOf("if (isPureCpuSlug(t.slug)) {"), graded = sweepSrc.indexOf("await bundleFailureGrade(t, r)"), skip = sweepSrc.indexOf("if (isRateLimited(r.status, r.body, r.threw)) {");
    ok(pure > 0 && graded > pure && skip > graded, "the strict sweep reads a bundle's failure against the runner before its rate-limit skip");
  }
  // ---- wiring: both CI boots load the preload, the live step runs the check
  const yml = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
  const boots = yml.split("\n").filter((l) => /--import \.\/scripts\/lib\/upstream-failure-log-preload\.js src\/server\.js/.test(l));
  ok(boots.length >= 2, `the strict sweep's and the live-sites step's servers load the failure-log preload (${boots.length} boots)`);
  ok(/node scripts\/live-public-data-check\.js/.test(yml) && !/weather-alerts malformed/.test(yml), "the live-sites step runs live-public-data-check.js, not a bare curl assert");
  const sweep = readFileSync(join(ROOT, "scripts/test-non-metered-examples.js"), "utf8");
  ok(sweep.includes("upstreamOutageVerdict(") && sweep.includes("upstream-failure-log-preload.js"), "the strict sweep reads the outage verdict and boots its own server with the preload");
  ok(/if \(hollow\.length\) \{\s*const g = await hollowGrade\(t, hollow\)/.test(sweep), "the strict sweep grades an empty documented array by the hollow-read rule");
} finally {
  for (const s of [limited, up, down, notFound, forbidden, unauth]) s.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
