// asn-info reads Team Cymru's DNS zone. A host resolver that fails on that
// zone (SERVFAIL or a timeout, seen on CI runners) must not fail the call:
// the lookup is retried once through public resolvers. An authoritative
// "no such name" (ENOTFOUND, ENODATA) is an answer and is never retried.
import "./lib/offline-stores.js";
import { createSocket } from "node:dgram";
import { promises as dnsPromises } from "node:dns";
const { cymruTxt, setCymruLookups, serialResolveTxt, CYMRU_FALLBACK, NETWORK_TOOLS2, ASN_OWNER_LOOKUP_MS, ASN_ORIGIN_FALLBACK_MS, CYMRU_HEDGE_MS, CYMRU_PUBLIC_SERVER_MS } = await import("../src/tools/network-kit2.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok - " + m); } else { fail++; console.error("FAIL - " + m); } };
const err = (code) => Object.assign(new Error(`query ${code}`), { code });
const REC = [["15169 | 8.8.8.0/24 | US | arin | 2023-12-28"]];

for (const code of ["ESERVFAIL", "ETIMEOUT", "ECONNREFUSED", "EREFUSED"]) {
  let fb = 0;
  const r = await cymruTxt("8.8.8.8.origin.asn.cymru.com", { primary: async () => { throw err(code); }, fallback: async () => { fb++; return REC; } });
  ok(fb === 1 && r === REC, `${code} from the host resolver is retried once through public resolvers`);
}
for (const code of ["ENOTFOUND", "ENODATA"]) {
  let fb = 0, threw = null;
  try { await cymruTxt("x.origin.asn.cymru.com", { primary: async () => { throw err(code); }, fallback: async () => { fb++; return REC; } }); }
  catch (e) { threw = e.code; }
  ok(fb === 0 && threw === code, `${code} is an answer: no retry, the code reaches the handler`);
}
{
  let fb = 0;
  const r = await cymruTxt("ok", { primary: async () => REC, fallback: async () => { fb++; return []; } });
  ok(fb === 0 && r === REC, "a working host resolver is used alone");
}
{
  let threw = null;
  try { await cymruTxt("x", { primary: async () => { throw err("ESERVFAIL"); }, fallback: async () => { throw err("ETIMEOUT"); } }); }
  catch (e) { threw = e.code; }
  ok(threw === "ETIMEOUT", "both failing surfaces the fallback's error (the handler answers 502, uncharged)");
}

// The caller path: the asn-info handler itself goes through cymruTxt, so a
// failing host resolver is answered from the public fallback (both lookups).
{
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  const seen = [];
  setCymruLookups({
    primary: async (n) => { seen.push(["primary", n]); throw err("ESERVFAIL"); },
    fallback: async (n) => { seen.push(["fallback", n]); return n.endsWith(".origin.asn.cymru.com") ? REC : [["15169 | US | arin | 2000-03-30 | GOOGLE, US"]]; },
  });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    ok(r.asn === "AS15169" && r.owner === "GOOGLE, US", `the handler answers from the fallback when the host resolver fails (${r.asn}, ${r.owner})`);
    ok(seen.filter(([w]) => w === "fallback").length === 2 && seen.every(([, n]) => n.endsWith(".asn.cymru.com")), "both handler lookups (origin and owner) went through the fallback, inside the Cymru zone only");
  } finally { setCymruLookups(null); }
}
// The owner lookup is the second query and only adds the name: it has a
// deadline of its own, so a resolver that never answers it cannot hold the
// call. Past it the answer goes out with the origin record, owner null, and a
// field that says the name could not be read.
{
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  ok(Number.isFinite(ASN_OWNER_LOOKUP_MS) && ASN_OWNER_LOOKUP_MS >= 1000 && ASN_OWNER_LOOKUP_MS <= 5000, `the owner lookup has a deadline of a few seconds (${ASN_OWNER_LOOKUP_MS} ms)`);
  let ownerAsked = 0;
  setCymruLookups({
    primary: async (n) => { if (n.endsWith(".origin.asn.cymru.com")) return REC; ownerAsked++; return new Promise(() => {}); },
    fallback: async () => { throw err("ETIMEOUT"); },
    ownerMs: 40,
  });
  try {
    let guardTimer;
    const guard = new Promise((resolve) => { guardTimer = setTimeout(resolve, 5000, "held"); });
    const r = await Promise.race([asnTool.handler({ ip: "8.8.8.8" }), guard]);
    clearTimeout(guardTimer);
    ok(r !== "held", "an owner lookup that never answers does not hold the call");
    ok(r?.asn === "AS15169" && r.prefix === "8.8.8.0/24" && r.owner === null && r.ownerUnavailable === true && ownerAsked === 1, `the answer keeps the origin record, with owner null and ownerUnavailable (${JSON.stringify(r)})`);
  } finally { setCymruLookups(null); }
  // Past the owner deadline nothing is left running: both resolvers' owner
  // lookups (the host resolver and the hedged fallback) are canceled.
  const ownerSignals = [];
  const hangOwner = (who) => (n, signal) => (n.endsWith(".origin.asn.cymru.com") ? Promise.resolve(REC) : (ownerSignals.push([who, signal]), new Promise(() => {})));
  setCymruLookups({ primary: hangOwner("primary"), fallback: hangOwner("fallback"), hedgeMs: 5, ownerMs: 40 });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    const pending = ownerSignals.filter(([, s]) => !s?.aborted).map(([w]) => w);
    ok(r.ownerUnavailable === true && ownerSignals.length === 2 && pending.length === 0, `the owner deadline cancels both resolver lookups (${ownerSignals.length} started, still running: ${pending.join(",") || "none"})`);
  } finally { setCymruLookups(null); }
  // An owner lookup that answers in time is unchanged, and says nothing extra.
  setCymruLookups({ primary: async (n) => (n.endsWith(".origin.asn.cymru.com") ? REC : [["15169 | US | arin | 2000-03-30 | GOOGLE, US"]]), ownerMs: 40 });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    ok(r.owner === "GOOGLE, US" && !("ownerUnavailable" in r), "an owner lookup that answers in time is served as before");
  } finally { setCymruLookups(null); }
  // A lookup that fails outright (both resolvers) also says the name could not be read.
  setCymruLookups({ primary: async (n) => { if (n.endsWith(".origin.asn.cymru.com")) return REC; throw err("ESERVFAIL"); }, fallback: async () => { throw err("ETIMEOUT"); } });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    ok(r.owner === null && r.ownerUnavailable === true, "a failed owner lookup says so in a field");
  } finally { setCymruLookups(null); }
  // An AS with no name on record is an answer: owner null, nothing unavailable.
  setCymruLookups({ primary: async (n) => { if (n.endsWith(".origin.asn.cymru.com")) return REC; throw err("ENOTFOUND"); } });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    ok(r.owner === null && !("ownerUnavailable" in r), "no name on record is an answer, not an unavailable lookup");
  } finally { setCymruLookups(null); }
}
// The hedge: a host resolver that never answers (no error, no answer) must
// not keep the public fallback from answering. The fallback starts once the
// host resolver has had CYMRU_HEDGE_MS, the first answer wins and the other
// lookup is canceled; a host resolver that answers first still wins.
{
  ok(Number.isFinite(CYMRU_HEDGE_MS) && CYMRU_HEDGE_MS > 0 && CYMRU_HEDGE_MS * 2 <= ASN_OWNER_LOOKUP_MS, `the fallback starts well inside the owner deadline (${CYMRU_HEDGE_MS} of ${ASN_OWNER_LOOKUP_MS} ms)`);
  const OWNER = [["15169 | US | arin | 2000-03-30 | GOOGLE, US"]];
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  const signals = [];
  const hang = (n, signal) => { signals.push(["primary", n, signal]); return new Promise(() => {}); };
  setCymruLookups({
    primary: (n, signal) => (n.endsWith(".origin.asn.cymru.com") ? Promise.resolve(REC) : hang(n, signal)),
    fallback: async (n, signal) => { signals.push(["fallback", n, signal]); await new Promise((r) => setTimeout(r, 5)); return OWNER; },
    hedgeMs: 20, ownerMs: 400,
  });
  try {
    const t0 = Date.now();
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    const ms = Date.now() - t0;
    ok(r.owner === "GOOGLE, US" && !("ownerUnavailable" in r) && ms < 400, `a host resolver that never answers the owner query: the fallback's answer is served inside the deadline (${r.owner}, ${ms} ms)`);
    const p = signals.find(([w]) => w === "primary");
    ok(p && p[2]?.aborted === true, "the host resolver's lookup that lost is canceled");
  } finally { setCymruLookups(null); }
  // A host resolver that answers before the hedge: the fallback is never asked.
  let fb = 0;
  const r1 = await cymruTxt("AS15169.asn.cymru.com", { primary: async () => OWNER, fallback: async () => { fb++; return []; }, hedgeMs: 50 });
  await new Promise((r) => setTimeout(r, 80));
  ok(r1 === OWNER && fb === 0, "a host resolver that answers in time is used alone, and the fallback never starts");
  // Both running: the host resolver answers first and wins; the fallback is canceled.
  let fbSignal = null;
  const r2 = await cymruTxt("AS15169.asn.cymru.com", {
    primary: () => new Promise((r) => setTimeout(r, 40, OWNER)),
    fallback: (n, signal) => { fbSignal = signal; return new Promise((r) => setTimeout(r, 400, [["late"]])); },
    hedgeMs: 5,
  });
  ok(r2 === OWNER && fbSignal?.aborted === true, "with both running, the first answer (the host resolver's) wins and the fallback is canceled");
  // The fallback fails while the host resolver is still running: its answer is waited for.
  const r3 = await cymruTxt("AS15169.asn.cymru.com", { primary: () => new Promise((r) => setTimeout(r, 40, OWNER)), fallback: async () => { throw err("ETIMEOUT"); }, hedgeMs: 5 });
  ok(r3 === OWNER, "a fallback resolver failure waits for the host resolver's answer");
  // An authoritative "no such name" from the fallback is an answer.
  let threw = null;
  try { await cymruTxt("AS0.asn.cymru.com", { primary: () => new Promise(() => {}), fallback: async () => { throw err("ENOTFOUND"); }, hedgeMs: 5 }); }
  catch (e) { threw = e.code; }
  ok(threw === "ENOTFOUND", "the fallback's ENOTFOUND is an answer, not waited past");
  // The caller's signal cancels both lookups.
  const ac = new AbortController();
  const seen = [];
  const p = cymruTxt("AS15169.asn.cymru.com", { primary: (n, s) => { seen.push(s); return new Promise(() => {}); }, fallback: (n, s) => { seen.push(s); return new Promise(() => {}); }, hedgeMs: 5, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  let code = null;
  try { await p; } catch (e) { code = e.code; }
  ok(code === "ECANCELLED" && seen.length === 2 && seen.every((s) => s.aborted), "the caller's signal ends the lookup and cancels both resolvers");
}
// The public fallback asks its servers in list order, one at a time. Every
// listed server has to be reachable inside the owner deadline: the wait on
// one server, times the servers, fits in what is left after the hedge. Read
// against real DNS sockets on loopback: the first server never answers, the
// second does, and the owner comes back inside the deadline.
{
  const left = ASN_OWNER_LOOKUP_MS - CYMRU_HEDGE_MS;
  ok(Number.isFinite(CYMRU_PUBLIC_SERVER_MS) && CYMRU_PUBLIC_SERVER_MS >= 300 && CYMRU_PUBLIC_SERVER_MS * CYMRU_FALLBACK.length <= left, `every public resolver fits in the owner deadline after the hedge (${CYMRU_FALLBACK.length} x ${CYMRU_PUBLIC_SERVER_MS} ms of ${left} ms)`);
  const OWNER_TXT = "15169 | US | arin | 2000-03-30 | GOOGLE, US";
  const listen = (onQuery) => new Promise((resolve) => { const s = createSocket("udp4"); s.on("message", (msg, from) => onQuery(s, msg, from)); s.bind(0, "127.0.0.1", () => resolve(s)); });
  // One TXT answer to the question asked: the query's header and question,
  // marked as a response, then a record that points back at the name.
  const answer = (msg, text) => {
    let end = 12; while (msg[end] !== 0) end += msg[end] + 1; end += 5;
    const head = Buffer.from(msg.subarray(0, end));
    head[2] = 0x81; head[3] = 0x80; head.writeUInt16BE(1, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
    const txt = Buffer.from(text);
    const rr = Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 60]), Buffer.from([(txt.length + 1) >> 8, (txt.length + 1) & 255, txt.length]), txt]);
    return Buffer.concat([head, rr]);
  };
  const asked = [];
  const t0 = Date.now();
  const silent = await listen(() => { asked.push(["first", Date.now() - t0]); });
  const second = await listen((s, msg, from) => { asked.push(["second", Date.now() - t0]); s.send(answer(msg, OWNER_TXT), from.port, from.address); });
  const servers = [`127.0.0.1:${silent.address().port}`, `127.0.0.1:${second.address().port}`];
  try {
    // The rule alone: the second server is asked once the first has had its wait.
    const r = await serialResolveTxt(servers)("AS15169.asn.cymru.com");
    const ms = Date.now() - t0;
    ok((r[0] || []).join("") === OWNER_TXT && asked[0]?.[0] === "first" && asked.some(([w]) => w === "second") && ms >= CYMRU_PUBLIC_SERVER_MS - 50 && ms < left, `a first server that never answers: the second is asked after ${CYMRU_PUBLIC_SERVER_MS} ms and answers inside the time left (${ms} ms of ${left})`);
    // The handler: a host resolver that never answers the owner query, and a
    // fallback whose first server never answers. The owner is still served.
    asked.length = 0;
    setCymruLookups({ primary: (n) => (n.endsWith(".origin.asn.cymru.com") ? Promise.resolve(REC) : new Promise(() => {})), fallback: serialResolveTxt(servers) });
    const t1 = Date.now();
    const out = await NETWORK_TOOLS2.find((d) => d.slug === "asn-info").handler({ ip: "8.8.8.8" });
    const took = Date.now() - t1;
    ok(out.owner === "GOOGLE, US" && !("ownerUnavailable" in out) && took < ASN_OWNER_LOOKUP_MS, `with the default deadline and hedge, the second public server's owner answer is served (${JSON.stringify(out.owner)}, ${took} ms of ${ASN_OWNER_LOOKUP_MS})`);
    // Control: a wait as long as the deadline never reaches the second server in time.
    asked.length = 0;
    setCymruLookups({ primary: (n) => (n.endsWith(".origin.asn.cymru.com") ? Promise.resolve(REC) : new Promise(() => {})), fallback: serialResolveTxt(servers, ASN_OWNER_LOOKUP_MS) });
    const slow = await NETWORK_TOOLS2.find((d) => d.slug === "asn-info").handler({ ip: "8.8.8.8" });
    ok(slow.owner === null && slow.ownerUnavailable === true && !asked.some(([w]) => w === "second"), "control: with a per-server wait as long as the deadline, the second server is never asked and the owner is unavailable");
  } finally { setCymruLookups(null); silent.close(); second.close(); }
}
// Issue #2083: on a CI runner whose host resolver never answers the Cymru
// zone, a public server that answered after its turn was given up on, and the
// owner came back unavailable. The walk keeps every asked server's lookup:
// the next is asked after CYMRU_PUBLIC_SERVER_MS, and the first answer wins,
// late or not. Real DNS sockets on loopback: the first server never answers,
// the second answers 700 ms after it is asked (a cold cache), the third never
// answers.
{
  const OWNER_TXT = "36459 | US | arin | 2012-03-23 | GITHUB, US";
  const listen = (onQuery) => new Promise((resolve) => { const s = createSocket("udp4"); s.on("message", (msg, from) => onQuery(s, msg, from)); s.bind(0, "127.0.0.1", () => resolve(s)); });
  const answer = (msg, text) => {
    let end = 12; while (msg[end] !== 0) end += msg[end] + 1; end += 5;
    const head = Buffer.from(msg.subarray(0, end));
    head[2] = 0x81; head[3] = 0x80; head.writeUInt16BE(1, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
    const txt = Buffer.from(text);
    const rr = Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 60]), Buffer.from([(txt.length + 1) >> 8, (txt.length + 1) & 255, txt.length]), txt]);
    return Buffer.concat([head, rr]);
  };
  const timers = new Set();
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const asked = [];
  let t0 = Date.now();
  const silentA = await listen(() => { asked.push(["a", Date.now() - t0]); });
  const slowB = await listen((s, msg, from) => { asked.push(["b", Date.now() - t0]); later(700, () => s.send(answer(msg, OWNER_TXT), from.port, from.address)); });
  const silentC = await listen(() => { asked.push(["c", Date.now() - t0]); });
  const servers = [silentA, slowB, silentC].map((s) => `127.0.0.1:${s.address().port}`);
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  try {
    t0 = Date.now();
    const r = await serialResolveTxt(servers)("AS36459.asn.cymru.com").catch((e) => [[`error ${e.code}`]]);
    const ms = Date.now() - t0;
    const firstB = asked.find(([w]) => w === "b")?.[1];
    ok((r[0] || []).join("") === OWNER_TXT && firstB >= CYMRU_PUBLIC_SERVER_MS - 50 && firstB < CYMRU_PUBLIC_SERVER_MS * 2 && ms < CYMRU_PUBLIC_SERVER_MS + 700 + 400, `the second server is asked after ${CYMRU_PUBLIC_SERVER_MS} ms and its late answer is served (${firstB} ms, answered at ${ms} ms)`);
    // The handler, with the default deadline and hedge: the host resolver
    // answers the origin record and never the owner query.
    asked.length = 0;
    setCymruLookups({ primary: (n) => (n.endsWith(".origin.asn.cymru.com") ? Promise.resolve(REC) : new Promise(() => {})), fallback: serialResolveTxt(servers) });
    t0 = Date.now();
    const out = await asnTool.handler({ ip: "8.8.8.8" });
    const took = Date.now() - t0;
    ok(out.owner === "GITHUB, US" && !("ownerUnavailable" in out) && took < ASN_OWNER_LOOKUP_MS, `a public server that answers 700 ms after it is asked serves the owner inside the deadline (${JSON.stringify(out.owner)}, ${took} ms of ${ASN_OWNER_LOOKUP_MS})`);
    // Every server is asked once its turn comes, in list order, while none has answered.
    asked.length = 0;
    const allSilent = [silentA, silentC].map((s) => `127.0.0.1:${s.address().port}`);
    t0 = Date.now();
    const ac = new AbortController();
    const p = serialResolveTxt(allSilent)("AS1.asn.cymru.com", ac.signal);
    await new Promise((r) => setTimeout(r, CYMRU_PUBLIC_SERVER_MS + 200));
    ac.abort();
    let code = null;
    try { await p; } catch (e) { code = e.code; }
    const order = asked.map(([w]) => w);
    ok(code === "ECANCELLED" && order[0] === "a" && order.includes("c") && order.indexOf("c") > 0, `servers are asked in list order, the next while the one before is still unanswered (${order.join(",")})`);
  } finally { setCymruLookups(null); for (const t of timers) clearTimeout(t); silentA.close(); slowB.close(); silentC.close(); }
}
// The origin lookup has a deadline of its own, from the moment its public
// fallback starts: a host resolver that fails at once and public servers that
// never answer end in a 502 after ASN_ORIGIN_FALLBACK_MS (no later than the
// single-resolver walk this replaced, about 2.4 s), and a host resolver that
// never answers ends at the hedge plus that deadline, not at its own timeout.
// A hung host resolver with a public server that answers in 1.5 s is still
// served. Real DNS sockets on loopback for every resolver, the host's included.
{
  ok(Number.isFinite(ASN_ORIGIN_FALLBACK_MS) && ASN_ORIGIN_FALLBACK_MS >= 1500 + 200 && ASN_ORIGIN_FALLBACK_MS <= 2400, `the origin lookup's fallback deadline fits a 1.5 s public answer and is no longer than the old walk (${ASN_ORIGIN_FALLBACK_MS} ms)`);
  const ORIGIN_TXT = "15169 | 8.8.8.0/24 | US | arin | 2023-12-28";
  const OWNER_TXT = "15169 | US | arin | 2000-03-30 | GOOGLE, US";
  const listen = (onQuery) => new Promise((resolve) => { const s = createSocket("udp4"); s.on("message", (msg, from) => onQuery(s, msg, from)); s.bind(0, "127.0.0.1", () => resolve(s)); });
  const qname = (msg) => { const parts = []; let i = 12; while (msg[i] !== 0) { parts.push(msg.subarray(i + 1, i + 1 + msg[i]).toString()); i += msg[i] + 1; } return parts.join("."); };
  const reply = (msg, text, rcode = 0) => {
    let end = 12; while (msg[end] !== 0) end += msg[end] + 1; end += 5;
    const head = Buffer.from(msg.subarray(0, end));
    head[2] = 0x81; head[3] = 0x80 | rcode; head.writeUInt16BE(text == null ? 0 : 1, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
    if (text == null) return head;
    const txt = Buffer.from(text);
    const rr = Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 60]), Buffer.from([(txt.length + 1) >> 8, (txt.length + 1) & 255, txt.length]), txt]);
    return Buffer.concat([head, rr]);
  };
  const timers = new Set();
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  // The host resolver: the system's own settings (default timeout and tries), pointed at a stub.
  const hostAt = (sock) => (name, signal) => {
    const r = new dnsPromises.Resolver();
    r.setServers([`127.0.0.1:${sock.address().port}`]);
    const cancel = () => { try { r.cancel(); } catch { /* ignore */ } };
    signal?.addEventListener("abort", cancel, { once: true });
    return r.resolveTxt(name).finally(() => { signal?.removeEventListener("abort", cancel); cancel(); });
  };
  const servfail = await listen((s, msg, from) => s.send(reply(msg, null, 2), from.port, from.address));
  const hostSilent = await listen(() => {});
  const pubSilent = await Promise.all([listen(() => {}), listen(() => {}), listen(() => {})]);
  const pubSlow = await listen((s, msg, from) => later(1500, () => s.send(reply(msg, qname(msg).endsWith(".origin.asn.cymru.com") ? ORIGIN_TXT : OWNER_TXT), from.port, from.address)));
  const addr = (s) => `127.0.0.1:${s.address().port}`;
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  const run = async () => {
    let guardTimer;
    const guard = new Promise((resolve) => { guardTimer = setTimeout(resolve, 8000, { held: true }); });
    const t0 = Date.now();
    const out = await Promise.race([asnTool.handler({ ip: "8.8.8.8" }).then((r) => ({ r }), (e) => ({ e })), guard]);
    clearTimeout(guardTimer);
    return { ...out, ms: Date.now() - t0 };
  };
  try {
    // A host resolver that answers SERVFAIL at once, and three silent public servers.
    setCymruLookups({ primary: hostAt(servfail), fallback: serialResolveTxt(pubSilent.map(addr)) });
    const a = await run();
    ok(!a.held && a.e?.statusCode === 502 && a.ms >= ASN_ORIGIN_FALLBACK_MS - 100 && a.ms <= ASN_ORIGIN_FALLBACK_MS + 400 && a.ms <= 2600, `a host resolver that fails at once and silent public servers: 502 at the origin deadline, no slower than the old walk (${a.e?.statusCode}, ${a.ms} ms of ${ASN_ORIGIN_FALLBACK_MS})`);
    // A host resolver that never answers, and silent public servers: bounded at hedge + deadline.
    setCymruLookups({ primary: hostAt(hostSilent), fallback: serialResolveTxt(pubSilent.map(addr)) });
    const b = await run();
    const bound = CYMRU_HEDGE_MS + ASN_ORIGIN_FALLBACK_MS;
    ok(!b.held && b.e?.statusCode === 502 && b.ms >= bound - 100 && b.ms <= bound + 400, `a host resolver that never answers and silent public servers: 502 at the hedge plus the origin deadline, not the host's own timeout (${b.held ? "held" : b.e?.statusCode}, ${b.ms} ms of ${bound})`);
    // Control: a hung host resolver and a public server that answers in 1.5 s is served.
    setCymruLookups({ primary: hostAt(hostSilent), fallback: serialResolveTxt([addr(pubSlow), ...pubSilent.map(addr)]) });
    const c = await run();
    ok(!c.held && c.r?.asn === "AS15169" && c.r?.prefix === "8.8.8.0/24" && c.ms >= 1500 && c.ms <= 4000 + ASN_OWNER_LOOKUP_MS, `control: a hung host resolver with a public server that answers in 1.5 s is served (${c.r?.asn ?? c.e?.message}, ${c.ms} ms)`);
  } finally {
    setCymruLookups(null);
    for (const t of timers) clearTimeout(t);
    for (const s of [servfail, hostSilent, pubSlow, ...pubSilent]) s.close();
  }
}
// A host resolver that left the origin lookup to the public fallback is not
// waited on again for the owner: the owner's fallback starts at once. A host
// resolver that answered the origin still gets the hedge on the owner.
{
  const OWNER = [["36459 | US | arin | 2012-03-23 | GITHUB, US"]];
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  const ownerFallbackAt = [];
  let t0 = Date.now();
  setCymruLookups({
    primary: () => new Promise(() => {}),
    fallback: (n) => {
      if (n.endsWith(".origin.asn.cymru.com")) return Promise.resolve(REC);
      ownerFallbackAt.push(Date.now() - t0);
      return new Promise((r) => setTimeout(r, 150, OWNER));
    },
    hedgeMs: 200, ownerMs: 300,
  });
  try {
    t0 = Date.now();
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    ok(r.owner === "GITHUB, US" && !("ownerUnavailable" in r), `a host resolver that did not answer the origin: the owner's fallback starts at once and answers inside the deadline (${JSON.stringify(r.owner)}, owner fallback asked at ${ownerFallbackAt.join(",")} ms)`);
  } finally { setCymruLookups(null); }
  let ownerFallbacks = 0;
  setCymruLookups({
    primary: (n) => (n.endsWith(".origin.asn.cymru.com") ? Promise.resolve(REC) : new Promise((r) => setTimeout(r, 50, OWNER))),
    fallback: async (n) => { if (!n.endsWith(".origin.asn.cymru.com")) ownerFallbacks++; return OWNER; },
    hedgeMs: 200, ownerMs: 300,
  });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    await new Promise((res) => setTimeout(res, 250));
    ok(r.owner === "GITHUB, US" && ownerFallbacks === 0, `control: a host resolver that answered the origin keeps the hedge, and the owner's fallback is never asked (${ownerFallbacks})`);
  } finally { setCymruLookups(null); }
}
// An owner that could not be read names the query it could not read, so the
// corpus runner asks that same query again (and nothing else) to confirm.
{
  const asnTool = NETWORK_TOOLS2.find((d) => d.slug === "asn-info");
  setCymruLookups({ primary: async (n) => { if (n.endsWith(".origin.asn.cymru.com")) return REC; throw err("ESERVFAIL"); }, fallback: async () => { throw err("ETIMEOUT"); } });
  try {
    const r = await asnTool.handler({ ip: "8.8.8.8" });
    ok(r.ownerUnavailable === true && r.ownerLookup?.type === "TXT" && r.ownerLookup?.name === "AS15169.asn.cymru.com", `the unavailable owner names its query (${JSON.stringify(r.ownerLookup)})`);
    const { unmeasuredMarks, runnerConfirmsUnmeasured } = await import("./test-corpus.js");
    const marks = unmeasuredMarks(r);
    const owner = marks.find((m) => m.covers.includes("owner"));
    ok(owner?.lookup?.type === "TXT" && owner.lookup.name === "AS15169.asn.cymru.com", "the corpus runner reads the owner mark's query");
    const asked = [], hostReads = [];
    const failing = async (name, type) => { asked.push(`${type} ${name}`); throw err("ETIMEOUT"); };
    const c = await runnerConfirmsUnmeasured({ marks, slug: "asn-info", targetHost: null, resolve: failing, readFails: async (u) => { hostReads.push(u); return true; } });
    ok(c.confirmed === true && JSON.stringify(asked) === '["TXT AS15169.asn.cymru.com"]' && hostReads.length === 0, `the runner re-asks the named TXT query and reads no host (${asked.join(",")}; hosts read: ${hostReads.join(",") || "none"})`);
    const d = await runnerConfirmsUnmeasured({ marks, slug: "asn-info", targetHost: null, resolve: async () => [["15169 | US | arin | 2000-03-30 | GOOGLE, US"]], readFails: async (u) => { hostReads.push(u); return true; } });
    ok(d.confirmed === false && hostReads.length === 0, "the named query answers the runner: not confirmed, and still no host is read");
  } finally { setCymruLookups(null); }
}
// /privacy names the public resolvers the fallback sends a lookup through.
{
  const { privacyPage } = await import("../src/privacy.js");
  const html = String(typeof privacyPage === "function" ? privacyPage("https://example.test") : "");
  const para = (html.match(/<li>[^<]*<code>asn-info<\/code>[\s\S]*?<\/li>/) || [""])[0];
  ok(para.length > 0 && CYMRU_FALLBACK.every((ip) => para.includes(ip)) && /Team Cymru/.test(para) && /IP address/.test(para), `/privacy says where an asn-info lookup goes, naming each public resolver (${para.slice(0, 80)})`);
  // The resolver asks its servers in list order, the next only when the one before does not answer: the page says that, in that order.
  const at = CYMRU_FALLBACK.map((ip) => para.indexOf(ip));
  ok(at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1])) && /first, then/.test(para) && /each only if the one before it does not answer/.test(para.replace(/\s+/g, " ")) && !/sent once\s+through the public resolvers/.test(para), "/privacy names the resolvers in the order they are asked, each only if the one before does not answer");
}
ok(JSON.stringify([...CYMRU_FALLBACK]) === JSON.stringify(["8.8.8.8", "9.9.9.9", "1.1.1.1"]), "the default fallback is the three public resolvers");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
