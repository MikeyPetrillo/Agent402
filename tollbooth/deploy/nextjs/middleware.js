// Drop-in for Next.js: open pay-per-crawl in front of every page (works on Vercel).
// Copy this file to your Next.js project root, then: npm i agent402-tollbooth
//
//   Next.js 16 and later:    name it `proxy.js`       (or `proxy.ts`)
//   Next.js 15 and earlier:  name it `middleware.js`  (or `middleware.ts`)
//
// The file is the same under either name; keep one of them, not both.
//
// Humans pass through; AI crawlers get a 402 and solve a free proof-of-work.
// The gate is built on Web Crypto + Fetch, so it runs in the Edge runtime and in
// Node's, with no Node dependencies.
//
// PROOF-OF-WORK ONLY AS SHIPPED: this file passes no payment verifier, so the
// gate cannot take USDC and its 402 quotes no price. To be paid, add `payTo`
// and a `verifyX402` of your own (one that verifies AND settles the payment)
// to the createEdgeTollbooth call below, or run the Node proxy
// (npx agent402-tollbooth) in front of the site.
//
// OBSERVE-ONLY: set TOLLBOOTH_OBSERVE="true" to *measure* bot traffic for a
// week without ever returning 402, every request still gets classified and
// counted, but they all pass through, and a request that would be charged
// carries the response header X-Tollbooth-Observed: would-charge. Remove the
// variable (or set it to "false") to start charging. The dashboard counters
// (wouldCharge) show what would have been charged.
//
// DURABLE STATS on Vercel: edge middleware runs across cold-starting isolates
// so in-memory counters are useless across instances. To survive that, point
// `statsSink` at a shared store, e.g. httpStatsSink(VERCEL_KV_REST_URL, ...)
// or a tiny route handler that proxies to Vercel KV / Upstash. See
// app/%5F_tollbooth/stats/route.js below.
import { NextResponse } from "next/server";
import { edgeGateFromEnv, httpStatsSink } from "agent402-tollbooth/edge";

// A stable secret is REQUIRED to charge at the edge (PoW tokens are
// HMAC-signed and must verify across stateless invocations). Set
// TOLLBOOTH_SECRET in your Vercel project env (Settings → Environment
// Variables): any long random string.
//
// A CONFIGURATION PROBLEM NEVER FAILS A REQUEST. A middleware that answers an
// error answers it to every visitor, people included. So with no secret, the
// template's placeholder secret, or a setting it cannot read, the gate still
// classifies and counts, serves every request and charges nothing (observe
// behavior), and logs the problem on each cold start. People, search engines
// and free agents are served the same either way. The log line starts
// "agent402-tollbooth: NOT CHARGING": watch for it after a deploy.
//
// STATS NEVER FAIL OR SLOW A PAGE EITHER. A stats address the gate cannot use
// (a token over plain http, a misspelt address) is one line in the log, and
// the counts are sent after the answer, not before it.
const statsSink = process.env.TOLLBOOTH_STATS_URL
  ? httpStatsSink(process.env.TOLLBOOTH_STATS_URL, { token: process.env.TOLLBOOTH_STATS_TOKEN })
  : undefined; // falls back to per-isolate in-memory (fine for dev)

// The settings. `...process.env` is what lets the gate see a misspelt name
// (TOLLBOOTH_OBSERV) and say so in place of charging: a name close to a real
// one charges nobody and is named in the log. Each setting is also named here,
// because Next.js writes a variable read by name into the build, which is all
// a host that does not list its variables to the edge runtime would see.
const gate = edgeGateFromEnv({
  ...process.env,
  TOLLBOOTH_SECRET: process.env.TOLLBOOTH_SECRET,
  TOLLBOOTH_OBSERVE: process.env.TOLLBOOTH_OBSERVE,
  // Who pays (all optional): the groups of AI agents the list charges
  // (training | training+search | all; default training+search), tokens to charge as well, and
  // tokens to leave free. A free entry wins over a charge entry.
  TOLLBOOTH_PRESET: process.env.TOLLBOOTH_PRESET,
  TOLLBOOTH_CHARGE_AGENTS: process.env.TOLLBOOTH_CHARGE_AGENTS,
  TOLLBOOTH_FREE_AGENTS: process.env.TOLLBOOTH_FREE_AGENTS,
  // Paths every client reads free (default: robots.txt, sitemaps,
  // /.well-known/, favicon.ico, ads.txt, security.txt, llms.txt).
  TOLLBOOTH_FREE_PATHS: process.env.TOLLBOOTH_FREE_PATHS,
  TOLLBOOTH_AGENT_TOP_N: process.env.TOLLBOOTH_AGENT_TOP_N,
  TOLLBOOTH_POW_BITS: process.env.TOLLBOOTH_POW_BITS,
  TOLLBOOTH_ALLOW_UNKNOWN: process.env.TOLLBOOTH_ALLOW_UNKNOWN,
}, {
  statsSink,
  // Note: serverless edge invocations don't share memory, so proof-of-work
  // replay protection is best-effort here. For strict single-use, pass a
  // `store` backed by a durable KV (e.g. Vercel KV / Upstash).
});

// The default export is what both names (proxy.js, middleware.js) are run by.
export default async function tollbooth(request, event) {
  // In observe mode a request the gate would charge is marked on its way
  // out, so the classification can be checked from outside.
  const observed = gate.observe && gate.shouldCharge(request);
  const blocked = await gate(request);
  // Send the counts after the answer has gone out: a collector that hangs
  // holds up nobody.
  try { event.waitUntil(gate.flush()); } catch { /* counts are not worth a page */ }
  if (blocked) return blocked;
  const pass = NextResponse.next();
  if (observed) pass.headers.set("X-Tollbooth-Observed", "would-charge");
  return pass;
}

// Charge crawlers everywhere except Next internals, static assets, AND the
// tollbooth's own stats/dashboard routes (so the dashboard is always reachable
// and never tries to gate itself).
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|__tollbooth).*)"],
};

// ---- companion route handler (drop into app/%5F_tollbooth/stats/route.js) ----
//
// THE FOLDER NAME IS %5F_tollbooth. Next.js keeps a folder that starts with "_"
// private and serves nothing from it, so app/__tollbooth answers 404. "%5F" is
// how Next.js spells a leading underscore: app/%5F_tollbooth is /__tollbooth.
//
//   // app/%5F_tollbooth/stats/route.js: JSON stats for the dashboard.
//   // Uses Vercel KV (or Upstash) as the shared counter; see sinks.js for the
//   // delta-log format. This route is the *snapshot* side; the middleware is
//   // the *writer* side via httpStatsSink → TOLLBOOTH_STATS_URL pointing here.
//   import { NextResponse } from "next/server";
//   import { kv } from "@vercel/kv";
//
//   export const runtime = "edge";
//
//   // Whitelist of known counters. The POST body is attacker-controlled (anyone
//   // who knows the URL + token can call it), so NEVER interpolate the raw
//   // field name into the KV key, that'd let a misbehaving caller pollute
//   // the namespace with arbitrary keys (e.g. "../" or "rm -rf"). Also clamp
//   // deltas to non-negative integers so they can't be used to zero out
//   // a real counter or write floats.
//   const FIELDS = ["requests", "freeAllowed", "wouldCharge", "charged", "powSolved", "x402Paid", "mppPaid", "paymentUnavailable", "outcomeUnknown", "outcomeResolved",
//     "asked", "paidServed", "paymentRefused", "paymentReused", "paymentPending"];
//
//   function ctEq(a, b) {           // constant-time compare on the bearer token
//     a = String(a || ""); b = String(b || "");
//     if (a.length !== b.length) return false;
//     let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
//     return r === 0;
//   }
//
//   export async function POST(req) {
//     const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
//     if (!process.env.TOLLBOOTH_STATS_TOKEN || !ctEq(auth, process.env.TOLLBOOTH_STATS_TOKEN)) {
//       return new NextResponse("unauthorized", { status: 401 });
//     }
//     const { incr = {} } = await req.json();
//     await Promise.all(FIELDS
//       .filter((f) => Number(incr[f]) > 0)
//       .map((f) => kv.incrby(`tb:stats:${f}`, Math.max(0, Math.floor(Number(incr[f]))))));
//     return NextResponse.json({ ok: true });
//   }
//
//   export async function GET() {
//     const values = await kv.mget(...FIELDS.map((f) => `tb:stats:${f}`));
//     return NextResponse.json(Object.fromEntries(FIELDS.map((f, i) => [f, Number(values[i] || 0)])));
//   }
//
// And drop in app/%5F_tollbooth/route.js, the dashboard page itself:
//   import { dashboardHtml } from "agent402-tollbooth/dashboard.js";
//   export const dynamic = "force-static";
//   export function GET() {
//     return new Response(dashboardHtml(), { headers: { "content-type": "text/html; charset=utf-8" } });
//   }
//
// Both answer anyone who asks: counts only, no visitor's text. Put your own
// sign-in in front of them to keep them private.
