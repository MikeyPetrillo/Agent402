// Cloudflare Worker entry for the tollbooth, open-source pay-per-crawl on the
// edge. Deploy in front of your origin: humans pass through, AI crawlers solve
// a proof-of-work per request.
//
// THIS STOCK WORKER IS PROOF-OF-WORK ONLY. It holds no payment verifier and
// talks to no facilitator, so it cannot verify or settle a USDC payment, and
// its 402 carries no USDC quote and no MPP challenge (TOLLBOOTH_PAYTO is not
// read as a quote here: set, it is ignored with one warning). It does not
// settle Tempo either. To take money, run the Node proxy
// (`npx agent402-tollbooth`, with TOLLBOOTH_PAYTO and
// TOLLBOOTH_FACILITATOR_URL) or the Node middleware in front of the site, or
// write a Worker of your own around createEdgeTollbooth({ payTo, verifyX402 })
// with a verifier that verifies and settles.
//
// wrangler.toml:
//   name = "tollbooth"
//   main = "node_modules/agent402-tollbooth/worker.js"
//   [vars]
//   TOLLBOOTH_UPSTREAM = "https://your-origin.example.com"
//   TOLLBOOTH_OBSERVE  = "true"                # optional: observe-only, never 402
//   TOLLBOOTH_PRESET   = "training"            # optional: training | training+search | all (default training+search)
//   TOLLBOOTH_CHARGE_AGENTS = "SomeBot,OtherBot"  # optional: also charge these user-agent tokens
//   TOLLBOOTH_FREE_AGENTS   = "GPTBot"            # optional: exempt these (free wins over charge)
//   TOLLBOOTH_FREE_PATHS    = "/robots.txt,/feeds/*"  # optional: paths every client reads free (default: robots.txt, sitemaps, /.well-known/ and the like)
//   TOLLBOOTH_AGENT_TOP_N = "20"               # optional: unmatched user-agents shown in the stats (0 = none)
//   [[durable_objects.bindings]]               # needed to charge: the single-use record of solved tokens
//   name = "TOLLBOOTH_REPLAY"
//   class_name = "TollboothReplay"
//   [[migrations]]
//   tag = "v1"
//   new_sqlite_classes = ["TollboothReplay"]
//   # secret (required): wrangler secret put TOLLBOOTH_SECRET
//   # secret (optional): wrangler secret put TOLLBOOTH_ADMIN_TOKEN   (makes /__tollbooth private)
//   # optional: [[kv_namespaces]] binding = "TOLLBOOTH_KV"   (counts that last across isolates)
//
// A CONFIGURATION PROBLEM NEVER FAILS A REQUEST. With no secret, no Durable
// Object while charging, or a setting it cannot read, this Worker serves
// every request and charges nothing (observe behavior), logs the problem and
// shows it on /__tollbooth. People, search engines and free agents are served
// the same either way.
//
// This module exports the Worker's handler (default) and its Durable Object
// class, and two helper functions; nothing else. The Workers runtime reads
// every export of the main module as an entry point and refuses to start on
// one that is not a function, a class or a handler object.
import { edgeGateFromEnv, kvStatsSink, publicStats, isPlaceholderSecret as placeholderSecret } from "./edge.js";
import { dashboardHtml } from "./dashboard.js";
import { CLIENT_TRUST_HEADERS } from "./strip-headers.js";
import { publicLocation, publicCookie, wantsHtml, errorPageHtml } from "./forwarding.js";
import { createAdminAuth, handleAdminRequest } from "./admin-auth.js";
import { unknownEnv, readHttpUrl } from "./settings.js";

// Same rule as the CLI (index.js startCli): any value starting "change-me".
// A function, so the Workers runtime accepts it as an export.
export function isPlaceholderSecret(s) { return placeholderSecret(s); }

// Said once per isolate when a wallet is configured that this Worker cannot be paid at.
let warnedPayTo = false;

// One gate per isolate, kept for as long as its settings and bindings stay the
// same. The gate holds this isolate's counters, its per-agent counts and, when
// no replay store is bound, its single-use record of solved tokens: a gate
// made anew for every request would forget all three between requests.
const GATE_SETTINGS = ["TOLLBOOTH_SECRET", "TOLLBOOTH_POW_BITS", "TOLLBOOTH_OBSERVE", "TOLLBOOTH_PRESET", "TOLLBOOTH_CHARGE_AGENTS", "TOLLBOOTH_CHARGE_KNOWN_FREE", "TOLLBOOTH_FREE_AGENTS", "TOLLBOOTH_FREE_PATHS", "TOLLBOOTH_AGENT_TOP_N", "TOLLBOOTH_STATS_BUCKET", "TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY", "TOLLBOOTH_PAYMENT_REQUIRED", "TOLLBOOTH_ALLOW_UNKNOWN", "TOLLBOOTH_ADMIN_TOKEN", "TOLLBOOTH_STATS_TOKEN", "TOLLBOOTH_UPSTREAM"];
let kept = null; // { key, replay, kv, gate, auth }
const settingsKey = (env) => `${GATE_SETTINGS.map((k) => String(env[k] ?? "")).join("\u0000")}\u0000${unknownEnv(env).join(",")}`;
function keptState(env) {
  return kept && kept.key === settingsKey(env) && kept.replay === env.TOLLBOOTH_REPLAY && kept.kv === env.TOLLBOOTH_KV ? kept : null;
}

const kvStore = (kv) => ({
  // Best-effort claim. KV has no native compare-and-set, so this is get-then-put
  // (eventually consistent), concurrent dupes across isolates/locations can
  // both observe "unseen" and both pass. For STRICT single-use use the Durable
  // Object store below. Returns true only the first time a token is seen.
  claim: async (k, expMs) => {
    if ((await kv.get(k)) != null) return false;
    await kv.put(k, "1", { expiration: Math.ceil(expMs / 1000) });
    return true;
  },
});

// F05: strict single-use replay claim via a Durable Object. A DO instance is
// single-threaded: every request addressed to one DO id is serialized, so the
// get-then-put INSIDE it is ATOMIC across all isolates and locations (KV is
// eventually consistent and has no compare-and-set). Each token is routed to its
// own DO id, so claims only ever contend on the exact token they concern.
export class TollboothReplay {
  constructor(state) { this.state = state; }
  async fetch(request) {
    let expMs = 0;
    try { expMs = Number((await request.json()).expMs) || 0; } catch { /* */ }
    const already = await this.state.storage.get("claimed");
    if (already != null) return Response.json({ granted: false });
    await this.state.storage.put("claimed", 1);
    // Auto-expire the DO storage at the token's expiry, the token is worthless
    // after that, so the claim record can be dropped and storage stays bounded.
    if (expMs > Date.now()) { try { await this.state.storage.setAlarm(expMs); } catch { /* */ } }
    return Response.json({ granted: true });
  }
  async alarm() { try { await this.state.storage.deleteAll(); } catch { /* */ } }
}

export function durableObjectStore(namespace) { return {
  claim: async (k, expMs) => {
    const stub = namespace.get(namespace.idFromName(k));
    const resp = await stub.fetch("https://tollbooth-replay/claim", { method: "POST", body: JSON.stringify({ expMs }) });
    const { granted } = await resp.json();
    return granted === true;
  },
}; }

/** The site behind the gate: { origin } or { problem } when the setting names none. */
function readUpstream(env) {
  const raw = env.TOLLBOOTH_UPSTREAM;
  if (raw === undefined || raw === null || !String(raw).trim()) return { problem: `TOLLBOOTH_UPSTREAM is ${raw === undefined || raw === null ? "not set" : "set but empty"}, so this Worker does not know your site. Set it in the [vars] block of wrangler.toml, in full, with https://.` };
  try { return { origin: new URL(readHttpUrl(raw, "TOLLBOOTH_UPSTREAM", "https://your-origin.example")) }; } catch (e) { return { problem: e.message }; }
}

// With no usable TOLLBOOTH_UPSTREAM the request goes on as it came. On a
// Worker that sits on a route in front of a site, that is the site, so
// visitors keep it. On an address of the Worker's own there is nothing
// behind it: only then does the visitor get an error, which names the setting.
const PASS_MARK = "x-tollbooth-pass";
async function passThrough(request, env) {
  const nothing = () => new Response(`Tollbooth: ${isBlankUpstream(env) ? "set TOLLBOOTH_UPSTREAM to your origin (the [vars] block of wrangler.toml)." : "TOLLBOOTH_UPSTREAM is not an address this Worker can use. Write it in full, with https://. The Worker's log shows the value."} Without it this Worker has no site to serve.`, { status: 500, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  if (request.headers.get(PASS_MARK)) return nothing(); // it came back to us
  const headers = new Headers(request.headers);
  for (const h of CLIENT_TRUST_HEADERS) headers.delete(h);
  headers.set("x-forwarded-for", request.headers.get("cf-connecting-ip") || "");
  headers.set(PASS_MARK, "1");
  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  try {
    const answer = await fetch(request.url, init);
    // 520 to 530, and a bare "error code: 1042" (a Worker asking its own
    // address), are the network's own answers for "no server there".
    if (answer.status >= 520 && answer.status <= 530) return nothing();
    if (answer.status >= 400 && Number(answer.headers.get("content-length") || 0) < 64 && /^text\/plain/i.test(answer.headers.get("content-type") || "text/plain")) {
      const text = await answer.clone().text();
      if (/^\s*error code: 1\d{3}\s*$/.test(text)) return nothing();
    }
    return answer;
  } catch { return nothing(); }
}
const isBlankUpstream = (env) => !String(env.TOLLBOOTH_UPSTREAM ?? "").trim();

function buildState(env) {
  const site = readUpstream(env);
  // The replay store, strongest first. A Durable Object (TOLLBOOTH_REPLAY)
  // claims each token atomically across isolates and locations. KV is a
  // best-effort fallback (get-then-put: two copies of one solution arriving
  // together can both pass). With neither, the record is this isolate's own.
  let store;
  const atomicStore = Boolean(env.TOLLBOOTH_REPLAY);
  if (atomicStore) store = durableObjectStore(env.TOLLBOOTH_REPLAY);
  else if (env.TOLLBOOTH_KV) store = kvStore(env.TOLLBOOTH_KV);
  // Durable stats live in KV if a namespace is bound. Without it the counts
  // are this isolate's own: they start again with every new isolate, and each
  // isolate shows only what it served. Fine for dev, not for production.
  const statsSink = env.TOLLBOOTH_KV
    ? kvStatsSink(env.TOLLBOOTH_KV, { bucket: env.TOLLBOOTH_STATS_BUCKET || "default" })
    : undefined;
  if (env.TOLLBOOTH_PAYTO && !warnedPayTo) {
    warnedPayTo = true;
    console.warn("agent402-tollbooth: TOLLBOOTH_PAYTO is set, but the stock Worker is proof-of-work only: it has no payment verifier, so it offers no USDC quote and takes no payment. The setting is ignored here. To take USDC, run the Node proxy (npx agent402-tollbooth with TOLLBOOTH_PAYTO and TOLLBOOTH_FACILITATOR_URL) in front of the site.");
  }
  // Charging needs the atomic store: without it the gate observes and says so
  // (edgeGateFromEnv), in place of answering an error to every visitor.
  const gate = edgeGateFromEnv(env, {
    store, atomicStore, requireAtomicStore: true, statsSink,
    // A gate that does not know its site charges nobody.
    problems: site.problem ? [site.problem] : [],
    // No payTo and no verifier: this Worker is proof-of-work only, so its 402
    // quotes no price (edge.js withholds a quote that has no verifier).
    options: { payTo: null },
  });
  if (!gate.observe && !atomicStore) {
    console.warn(env.TOLLBOOTH_KV
      ? "agent402-tollbooth: charging on a KV replay store (TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY=true): two copies of one solved challenge arriving together can both pass. Bind a Durable Object as TOLLBOOTH_REPLAY for strict single-use."
      : "agent402-tollbooth: charging with no replay store (TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY=true): a solved challenge is single-use per isolate only. Bind a Durable Object as TOLLBOOTH_REPLAY for production.");
  }
  // /__tollbooth is private when a token is set: TOLLBOOTH_ADMIN_TOKEN opens
  // the page and the stats, TOLLBOOTH_STATS_TOKEN the stats.
  const auth = createAdminAuth({ admin: env.TOLLBOOTH_ADMIN_TOKEN, stats: env.TOLLBOOTH_STATS_TOKEN });
  kept = { key: settingsKey(env), replay: env.TOLLBOOTH_REPLAY, kv: env.TOLLBOOTH_KV, gate, auth };
  return kept;
}

export default {
  async fetch(request, env, ctx) {
    const { gate, auth } = keptState(env) || buildState(env);

    // Free, never-gated operator endpoints. Answered BEFORE the gate so they
    // can't be paywalled, and so the dashboard works even when the rest of
    // the origin is fully gated. Without a token the stats are counts by
    // group only: no user-agent text a visitor sent (admin-auth.js).
    const admin = await handleAdminRequest(request, {
      auth,
      page: dashboardHtml,
      stats: () => gate.snapshot(),
      publicStats,
      client: request.headers.get("cf-connecting-ip") || "",
    });
    if (admin) return admin;

    // In observe mode, a request the gate would charge is marked on its way
    // out, so the classification can be checked from outside.
    const observed = gate.observe && gate.shouldCharge(request);
    const blocked = await gate(request);
    // Flush any buffered stats to KV after we've replied, survives the response.
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(gate.flush());
    if (blocked) return blocked;

    // Allowed → proxy to the origin.
    const { origin } = readUpstream(env);
    if (!origin) return passThrough(request, env);
    const target = new URL(request.url);
    target.protocol = origin.protocol;
    target.hostname = origin.hostname;
    target.port = origin.port;
    // Strip client-forgeable trust/forwarding/client-IP headers before
    // forwarding to origin (the same list the Node proxy strips).
    const headers = new Headers(request.headers);
    for (const h of CLIENT_TRUST_HEADERS) headers.delete(h);
    headers.set("x-forwarded-for", request.headers.get("cf-connecting-ip") || "");
    // What the visitor asked for, so the origin builds its links and redirects
    // on the public address, and one that forces https sees that it has it.
    const here = new URL(request.url);
    const pub = { host: here.host, proto: here.protocol.slice(0, -1) };
    headers.set("x-forwarded-proto", pub.proto);
    headers.set("x-forwarded-host", pub.host);
    const init = { method: request.method, headers, redirect: "manual" };
    if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
    let answer;
    try { answer = await fetch(target.toString(), init); } catch (e) {
      // The origin did not answer: a 502, as the Node proxy says it.
      console.error(`agent402-tollbooth: the origin did not answer (${String(e?.message || e).slice(0, 160)})`);
      if (wantsHtml(request.headers.get("accept"))) return new Response(errorPageHtml(502), { status: 502, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      return new Response(JSON.stringify({ error: "tollbooth proxy failed: the site behind this gate did not answer" }), { status: 502, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (answer.webSocket || answer.status === 101) return answer; // a WebSocket, passed on as it is
    // A redirect or a cookie that names the origin goes back on the public address.
    const moved = answer.headers.get("location");
    const location = moved === null ? null : publicLocation(moved, origin, pub);
    const cookies = answer.headers.getSetCookie?.() || [];
    const kept = cookies.map((c) => publicCookie(c, origin, pub));
    const cookiesChanged = kept.some((c, i) => c !== cookies[i]);
    if (!observed && location === moved && !cookiesChanged) return answer;
    const marked = new Response(answer.body, answer);
    if (location !== moved) marked.headers.set("Location", location);
    if (cookiesChanged) { marked.headers.delete("Set-Cookie"); for (const c of kept) marked.headers.append("Set-Cookie", c); }
    if (observed) marked.headers.set("X-Tollbooth-Observed", "would-charge");
    return marked;
  },
};
