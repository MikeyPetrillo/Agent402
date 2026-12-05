// A lookup no resolver answered is the upstream's failure, answered in one
// shape by every caller-named DNS tool (src/tools/dns-resolve.js): a 503 with
// Retry-After, the attribution in fields and the failed query in node's words,
// which the sweep's DNS rule reads back (scripts/lib/upstream-outage.js
// dnsSourceVerdict). Before, spf-check raced its own 4 s timer and answered a
// 502 "ETIMEDOUT" (a code no resolver gives), which no rule could read.
//
// Offline: both resolver legs are stubs (setDnsResolveLegs), and the runner's
// read is a stub too. Controls: a malformed name stays the caller's 400 and is
// asked of no resolver; an authoritative "no such name" stays a 200; the
// public leg answers when the host's resolver fails or is slow; a runner read
// that answers fails the excuse.
//
//   node scripts/test-dns-resolver-failure.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { setDnsResolveLegs, resolveHedged, resolverFailure, PUBLIC_RESOLVERS } = await import("../src/tools/dns-resolve.js");
const { NETWORK_TOOLS } = await import("../src/tools/network-kit.js");
const { toolErrorFields, faultAdvice } = await import("../src/tool-error-fields.js");
const { dnsSourceVerdict, RUNNER_PUBLIC_RESOLVERS } = await import("./lib/upstream-outage.js");

const tool = (slug) => NETWORK_TOOLS.find((t) => t.slug === slug);
const asked = [];
const failing = (code) => (name, type) => { asked.push(`${type} ${name}`); return Promise.reject(resolverFailure(type, name, code)); };
const answering = (records) => (name, type) => { asked.push(`${type} ${name}`); return Promise.resolve(records); };
const noSuchName = (name, type) => { asked.push(`${type} ${name}`); return Promise.reject(Object.assign(new Error(`query${type} ENOTFOUND ${name}`), { code: "ENOTFOUND" })); };
const never = (name, type, signal) => new Promise((_, rej) => { asked.push(`${type} ${name}`); signal?.addEventListener("abort", () => rej(Object.assign(new Error("cancelled"), { code: "ECANCELLED" }))); });
const errOf = async (fn) => { try { return { value: await fn() }; } catch (e) { return { err: e }; } };

ok(JSON.stringify([...PUBLIC_RESOLVERS]) === JSON.stringify([...RUNNER_PUBLIC_RESOLVERS]), "the shared lookup asks the public resolvers the runner's read asks");

// --- every caller-named DNS tool: no resolver answered -> the shared 503 ------------
const runnerFails = async ({ type, name }) => [{ via: "host resolver", answered: false, code: "ETIMEOUT", type, name }, ...RUNNER_PUBLIC_RESOLVERS.map((via) => ({ via, answered: false, code: "no answer" }))];
const runnerAnswers = async () => [{ via: "host resolver", answered: true, code: null }, ...RUNNER_PUBLIC_RESOLVERS.map((via) => ({ via, answered: true, code: null }))];
for (const code of ["ETIMEOUT", "ESERVFAIL"]) {
  for (const slug of ["dns", "dns-lookup", "spf-check", "dmarc-check", "dkim-lookup"]) {
    asked.length = 0;
    setDnsResolveLegs({ host: failing(code), public: failing(code), hedgeMs: 1_000 });
    const t = tool(slug);
    const { err } = await errOf(() => t.handler({ ...t.discovery.input }));
    const fields = toolErrorFields(err || {});
    ok(err?.statusCode === 503 && err.retryAfter > 0, `${slug} (${code}): no resolver answered -> 503 with Retry-After (${err?.statusCode} ${err?.message})`);
    ok(fields.attribution === (code === "ESERVFAIL" ? "upstream" : "unknown") && fields.retryAfterSeconds > 0, `${slug} (${code}): the attribution and retry ride in fields (${JSON.stringify(fields)})`);
    ok(/not your input/.test(faultAdvice(err, 503).whoseFault), `${slug} (${code}): a free caller is told it is not their input`);
    ok(new RegExp(`\\bquery[A-Za-z]+ ${code} \\S+`).test(err?.message || ""), `${slug} (${code}): the failed query is named in node's words (${err?.message})`);
    ok(asked.length === 2, `${slug} (${code}): the host's resolver and then the public ones were asked (${asked.join(", ")})`);
    // The sweep's rule reads it back: excused only when the runner's own read fails too.
    const excused = await dnsSourceVerdict({ slug, error: err?.message, resolve: runnerFails });
    ok(excused?.verdict === "upstream", `${slug} (${code}): the sweep excuses it when the runner's read fails too (${excused?.verdict}: ${excused?.reason || excused?.evidence})`);
    const ours = await dnsSourceVerdict({ slug, error: err?.message, resolve: runnerAnswers });
    ok(ours?.verdict === "fail", `control: ${slug} (${code}): the same answer FAILS when the runner's read answers (${ours?.reason})`);
  }
}

// --- our own deadline is the same failure, in node's words ---------------------------
setDnsResolveLegs({ host: never, public: never, hedgeMs: 10 });
{
  const t0 = Date.now();
  const { err } = await errOf(() => resolveHedged("slow.example", "TXT", { timeoutMs: 150 }));
  ok(err?.code === "ETIMEOUT" && err.message === "queryTxt ETIMEOUT slow.example" && Date.now() - t0 < 1_000, `a lookup past its deadline rejects as node's ETIMEOUT, not ETIMEDOUT (${err?.code} ${err?.message})`);
}

// --- controls ------------------------------------------------------------------------
// A malformed name is the caller's 400, asked of no resolver.
setDnsResolveLegs({ host: failing("ETIMEOUT"), public: failing("ETIMEOUT"), hedgeMs: 1_000 });
for (const [slug, input] of [["spf-check", { domain: "not a domain!" }], ["dmarc-check", { domain: "exa mple.com" }], ["dkim-lookup", { domain: "google.com", selector: "a..b" }], ["dns-lookup", { host: "bad name" }], ["dns", { name: "bad name!" }], ["spf-check", { domain: "db.internal" }]]) {
  asked.length = 0;
  const { err } = await errOf(() => tool(slug).handler(input));
  ok(err?.statusCode === 400 && asked.length === 0, `control: ${slug} ${JSON.stringify(input)} stays a 400 and asks no resolver (${err?.statusCode} ${err?.message})`);
}
// An authoritative "no such name" is an answer: 200, no record.
setDnsResolveLegs({ host: noSuchName, public: failing("ETIMEOUT"), hedgeMs: 1_000 });
{
  asked.length = 0;
  const { value, err } = await errOf(() => tool("spf-check").handler({ domain: "google.com" }));
  ok(!err && value?.hasRecord === false && asked.length === 1, `control: an authoritative no-such-name stays a 200 with no record, public leg not asked (${err?.message || value?.hasRecord})`);
}
// The host's resolver fails at once: the public ones answer.
setDnsResolveLegs({ host: failing("ESERVFAIL"), public: answering([["v=spf1 -all"]]), hedgeMs: 1_000 });
{
  const { value, err } = await errOf(() => tool("spf-check").handler({ domain: "google.com" }));
  ok(!err && value?.hasRecord === true && value.all === "fail", `the public resolvers answer when the host's fails (${err?.message || value?.raw})`);
}
// The host's resolver never answers: the hedge asks the public ones.
setDnsResolveLegs({ host: never, public: answering([{ exchange: "smtp.google.com", priority: 10 }]), hedgeMs: 20 });
{
  const t0 = Date.now();
  const { value, err } = await errOf(() => tool("dns-lookup").handler({ host: "google.com", type: "MX" }));
  ok(!err && value?.count === 1 && Date.now() - t0 < 1_000, `the hedge answers from the public resolvers while the host's is silent (${err?.message || value?.count})`);
}
// A non-resolver error is not dressed as an upstream failure.
setDnsResolveLegs({ host: (name, type) => Promise.reject(Object.assign(new Error(`query${type} EBADRESP ${name}`), { code: "EBADRESP" })), public: failing("ETIMEOUT"), hedgeMs: 1_000 });
{
  const { err } = await errOf(() => tool("spf-check").handler({ domain: "google.com" }));
  ok(err?.statusCode === 502 && !toolErrorFields(err).attribution, `control: a resolver error that is not a failure to answer stays a 502 of ours (${err?.statusCode} ${err?.message})`);
}

setDnsResolveLegs(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
