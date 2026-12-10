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
const { NETWORK_TOOLS, setPropagationAsk } = await import("../src/tools/network-kit.js");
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
// dns-propagation: every resolver failing is no verdict (503, uncharged), never
// a 200 reading "consistent" over an empty set; one failing is named.
setPropagationAsk(async () => ({ err: "ESERVFAIL", recs: [] }));
{
  const r = await errOf(() => tool("dns-propagation").handler({ host: "dnssec-failed.org", type: "A" }));
  ok(r.err?.statusCode === 503 && r.err?.retryAfter > 0, `dns-propagation: every resolver SERVFAIL answers 503 with Retry-After (got ${r.err?.statusCode ?? "200 " + JSON.stringify(r.value?.consistent)})`);
}
setPropagationAsk(async () => ({ err: "timeout", recs: [] }));
ok((await errOf(() => tool("dns-propagation").handler({ host: "example.com" }))).err?.statusCode === 503, "dns-propagation: every resolver timing out answers 503");
setPropagationAsk(async (resolver) => (resolver === "9.9.9.9" ? { err: "ESERVFAIL", recs: [] } : { err: null, recs: ["192.0.2.1"] }));
{
  const r = await errOf(() => tool("dns-propagation").handler({ host: "example.com" }));
  ok(r.value?.consistent === true && r.value?.answered === 3 && r.value?.unmeasured?.join() === "9.9.9.9", `dns-propagation: one resolver failing is named in unmeasured, the verdict is over the three that answered (${JSON.stringify(r.value && { c: r.value.consistent, a: r.value.answered, u: r.value.unmeasured })})`);
}
// Control: NXDOMAIN everywhere is an answer (consistent, no unmeasured), not a failure.
setPropagationAsk(async () => ({ err: "ENOTFOUND", recs: [] }));
{
  const r = await errOf(() => tool("dns-propagation").handler({ host: "nope.example" }));
  ok(r.value?.consistent === true && !("unmeasured" in r.value), "control: dns-propagation NXDOMAIN from every resolver is a 200 answer with nothing unmeasured");
}
setPropagationAsk(null);

// email-deliverability: a DKIM selector lookup that failed is not "no DKIM".
{
  const answer = (n, t) => n.includes("_domainkey") ? Promise.reject(resolverFailure(t, n, "ESERVFAIL")) : Promise.resolve(t === "MX" ? [{ exchange: "mx.example.com", priority: 10 }] : n.startsWith("_dmarc") ? [["v=DMARC1; p=reject"]] : [["v=spf1 -all"]]);
  setDnsResolveLegs({ host: answer, public: answer, hedgeMs: 10 });
  const r = await errOf(() => tool("email-deliverability").handler({ domain: "example.com" }));
  const dkim = r.value?.checks?.find((c) => c.check === "dkim");
  ok(dkim?.status === "unknown" && r.value?.summary === "partial" && r.value?.unmeasured?.includes("dkim"), `email-deliverability: DKIM selector lookups failing read unknown and partial, not fail (${JSON.stringify(dkim)})`);
  // Control: selectors answering NODATA is a measured "no DKIM".
  const nodata = (n, t) => n.includes("_domainkey") ? Promise.reject(Object.assign(new Error(`query${t} ENODATA ${n}`), { code: "ENODATA" })) : answer(n, t);
  setDnsResolveLegs({ host: nodata, public: nodata, hedgeMs: 10 });
  const c = await errOf(() => tool("email-deliverability").handler({ domain: "example.com" }));
  ok(c.value?.checks?.find((x) => x.check === "dkim")?.status === "fail", "control: DKIM selectors answering NODATA still read fail");
  const all = (n, t) => Promise.reject(resolverFailure(t, n, "ESERVFAIL"));
  setDnsResolveLegs({ host: all, public: all, hedgeMs: 10 });
  const a = await errOf(() => tool("email-deliverability").handler({ domain: "example.com" }));
  ok(a.err?.statusCode === 503 && a.err?.retryAfter > 0, `email-deliverability: every lookup failing answers 503, never a 200 with score 0 (got ${a.err?.statusCode ?? "200 score " + a.value?.score})`);
  setDnsResolveLegs(null);
}

// The host's resolver also serves the platform's private zone: a public name
// whose CNAME leads there must not read a private address back through it.
// An A or AAAA answer of the host's resolver that holds a private address is
// asked of the public resolvers instead, which answer what the internet sees.
{
  const { dnsLookup } = await import("../src/tools/dns.js");
  const viaHost = (name, type) => { asked.push(`host ${type} ${name}`); return Promise.resolve(type === "AAAA" ? ["fd12::9"] : type === "A" ? ["10.9.9.9"] : ["db.internal"]); };
  setDnsResolveLegs({ host: viaHost, public: noSuchName, hedgeMs: 5_000 });
  const a = await errOf(() => dnsLookup("leak.attacker.example.com", "A"));
  ok(a.value && a.value.records.length === 0, `a private A answer from the host's resolver is not read back (${JSON.stringify(a.value?.records ?? a.err?.message)})`);
  const a6 = await errOf(() => dnsLookup("leak.attacker.example.com", "AAAA"));
  ok(a6.value && a6.value.records.length === 0, `a private AAAA answer from the host's resolver is not read back (${JSON.stringify(a6.value?.records ?? a6.err?.message)})`);
  const pubAnswer = (name, type) => { asked.push(`public ${type} ${name}`); return Promise.resolve(type === "A" ? ["10.1.2.3"] : []); };
  setDnsResolveLegs({ host: viaHost, public: pubAnswer, hedgeMs: 5_000 });
  const p = await errOf(() => dnsLookup("split.example.com", "A"));
  ok(JSON.stringify(p.value?.records) === JSON.stringify(["10.1.2.3"]), `(control) a private address the public resolvers publish is answered as they publish it (${JSON.stringify(p.value?.records)})`);
  setDnsResolveLegs({ host: answering(["93.184.216.34"]), public: noSuchName, hedgeMs: 5_000 });
  const g = await errOf(() => dnsLookup("example.com", "A"));
  ok(JSON.stringify(g.value?.records) === JSON.stringify(["93.184.216.34"]), `(control) a public answer from the host's resolver is answered (${JSON.stringify(g.value?.records)})`);
  setDnsResolveLegs({ host: viaHost, public: noSuchName, hedgeMs: 5_000 });
  const c = await errOf(() => dnsLookup("leak.attacker.example.com", "CNAME"));
  ok(JSON.stringify(c.value?.records) === JSON.stringify(["db.internal"]), "(control) a CNAME answer is the name the zone published, answered as is");
  setDnsResolveLegs(null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
