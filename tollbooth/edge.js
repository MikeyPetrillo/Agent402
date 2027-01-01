// Edge / runtime-agnostic tollbooth, the same pay-per-crawl gate, built on the
// Web Crypto + Fetch APIs so it runs anywhere: Cloudflare Workers, Next.js
// middleware (edge), Deno, Bun, and Node 22+. No node:* imports.
//
//   const gate = createEdgeTollbooth({ secret: env.TOLLBOOTH_SECRET });
//   const blocked = await gate(request);   // Response(402) if must pay, else null
//
// See worker.js for a Cloudflare Worker entry, and the README for Next.js.
import { makeBotMatcher, makeBotFinder, makeKnownFreeFinder, AI_BOTS, isHealthPath, asksForAnother, resolveAgentLists, chargesKnownFreeNotice, defaultPresetNotice, presetName, parseFreePaths, makeFreePathMatcher, makeStrictRule } from "./bots.js";
import { memorySink, withUncounted, AGENT_PART } from "./sinks.js";
import { createAgentTally, agentLabel, NO_USER_AGENT, agentField, agentTopN, isNonBrowserAgent, limitAgents } from "./agents.js";
import { EDGE_OPTIONS, KNOWN_ENV, unknownOptions, unknownEnv, describeUnknown, isNearMiss, readAgentTopN, readBool, readMode, readPrice, readPayTo, readPowBits, readTimeLimit, isBlank, withoutBlanks, readObserve, readHealthPaths, blankNote } from "./settings.js";
import { createOutcomes, withTimeLimit, readRefusal, readsAsAlreadyUsed, VERIFY_TIMEOUT_DEFAULT_MS } from "./payment-outcomes.js";
import { paymentOfHeaders, hashText, notTakenUp, plainRefusal, rememberUntil } from "./payment-id.js";
import { createPaymentAlert } from "./alerts.js";
import { mintEdgeChallenge, translateEdgeCredential, isMppCredential } from "./edge-mpp.js";

// The paths an empty-User-Agent health check may read free (healthPaths).
export const DEFAULT_HEALTH_PATHS = Object.freeze(["/healthz", "/health"]);

export { memorySink, kvStatsSink, httpStatsSink } from "./sinks.js";
export { publicStats } from "./agents.js";
export { DEFAULT_FREE_PATHS } from "./bots.js";

/** What a 402 says by default, from what this gate can take: a payment, a
 *  proof-of-work, both, or neither. Shared with the Node gate (index.js). */
export function describe402({ pow, paid, asset = "USDC" }) {
  const lead = "This resource charges automated / AI clients per request. Humans browse free; ";
  if (paid && pow) return `${lead}bots pay in ${asset} via x402 or by solving a proof-of-work.`;
  if (paid) return `${lead}bots pay in ${asset} per request. A payment is required: no proof-of-work is offered.`;
  if (pow) return "This resource asks automated / AI clients for a proof-of-work per request. Humans browse free; solve the challenge in this response and resend.";
  return "This resource does not serve automated / AI clients: this gate offers no payment method and no proof-of-work. Humans browse free.";
}

const te = new TextEncoder();

function b64url(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
function leadingZeroBits(bytes) {
  let n = 0;
  for (const b of bytes) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; }
  return n;
}
async function hmac(secret, payload) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, te.encode(payload)));
}
const sha256 = async (str) => new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(str)));
function constEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/**
 * Web Crypto proof-of-work. `secret` is required (edge runtimes can't keep a
 * random per-process secret across invocations). `store` is an optional
 * single-use replay backend: { claim(token, expMs) => bool|Promise<bool> } that
 * atomically returns true only the first time a token is seen, e.g. a Cloudflare
 * KV wrapper; defaults to in-isolate memory.
 */
export function createEdgePow({ secret, difficulty = 18, ttlMs = 5 * 60 * 1000, store } = {}) {
  if (!secret) throw new Error("createEdgePow requires a stable `secret` string");
  const mem = new Map();
  const MAX = 50_000; // bound memory: edge runtimes have no timer to sweep, so prune on write
  const used = store || {
    // Atomic single-use claim. The body is synchronous (no await), so two
    // concurrent claims of the same token cannot both win within an isolate,
    // closing the TOCTOU that a separate has()+add() would open.
    claim: (k, exp) => {
      const e = mem.get(k);
      if (e && e >= Date.now()) return false; // a still-valid entry => already used
      if (mem.size >= MAX) {
        const now = Date.now();
        for (const [kk, ee] of mem) if (ee < now) mem.delete(kk);          // drop expired first
        if (mem.size >= MAX) mem.delete(mem.keys().next().value);          // hard cap: evict oldest
      }
      mem.set(k, exp);
      return true;
    },
  };

  async function challenge(resource) {
    const rnd = new Uint8Array(16);
    crypto.getRandomValues(rnd);
    const chal = toHex(rnd);
    const exp = Date.now() + ttlMs;
    const payload = `${chal}.${exp}.${difficulty}.${resource}`;
    const token = `${payload}.${await hmac(secret, payload)}`;
    return {
      algorithm: "sha256",
      challenge: chal,
      difficulty,
      expires: exp,
      token,
      rule: `Find an integer nonce so sha256("${chal}:" + nonce) has >= ${difficulty} leading zero bits, then resend with header  X-Pow-Solution: ${token}:<nonce>`,
    };
  }

  async function verify(headerValue, resource) {
    if (!headerValue || typeof headerValue !== "string") return { ok: false, reason: "missing solution" };
    const cut = headerValue.lastIndexOf(":");
    if (cut < 0) return { ok: false, reason: "malformed solution" };
    const token = headerValue.slice(0, cut);
    const nonce = headerValue.slice(cut + 1);
    const parts = token.split(".");
    if (parts.length < 5) return { ok: false, reason: "malformed token" };
    const sig = parts.pop();
    const [chal, expStr, diffStr] = parts;
    const res = parts.slice(3).join("."); // resource may itself contain dots (e.g. /post.html?v=1.2)
    const expected = await hmac(secret, parts.join("."));
    if (!constEq(sig, expected)) return { ok: false, reason: "bad signature" };
    if (res !== resource) return { ok: false, reason: "wrong resource" };
    if (Date.now() > Number(expStr)) return { ok: false, reason: "expired" };
    // Hold every solution to the configured difficulty too, not only the one the
    // token claims (same rule as pow.js), so a token minted under a lower
    // setting, or by another gate sharing the secret, buys no discount.
    const claimedBits = Number(diffStr);
    if (!Number.isFinite(claimedBits) || claimedBits < difficulty) return { ok: false, reason: "difficulty below policy" };
    const h = await sha256(`${chal}:${nonce}`);
    if (leadingZeroBits(h) < claimedBits) return { ok: false, reason: "insufficient work" };
    // Atomically claim single-use only AFTER the work is validated, so an invalid
    // attempt never consumes the token and concurrent dupes can't both pass.
    // F05: FAIL CLOSED, if the claim store is unavailable, deny rather than let
    // the exception propagate (or, worse, grant). Strict single-use needs an
    // atomic store (Durable Object); see worker.js durableObjectStore + the
    // wrangler template. A get-then-put KV store is best-effort only.
    let claimed;
    try { claimed = await used.claim(token, Number(expStr)); }
    catch { return { ok: false, reason: "replay store unavailable" }; }
    if (!claimed) return { ok: false, reason: "already used" };
    return { ok: true };
  }

  return { challenge, verify, difficulty };
}

/**
 * Create the edge gate. Returns `async (request) => Response | null`:
 * a 402 `Response` when the client must pay, or `null` to allow the request
 * through (proxy it, or `NextResponse.next()`).
 */
let saidDefaultPreset = false; // once an isolate, however many gates it makes
export function createEdgeTollbooth(given = {}) {
  // An option set to nothing reads as not given, but for `observe`, where
  // nothing means watch (settings.js readObserve).
  const { config, blank } = withoutBlanks(given);
  const {
    price = "$0.001",
    payTo = null,
    network = "base",
    asset = "USDC",
    pow: powOption = true,
    // true: a charged client must pay; the proof-of-work is not offered. The
    // default (false) leaves it on offer, so a charged client can pass by
    // solving it in place of paying.
    paymentRequired = false,
    powDifficulty,
    secret,
    store,
    // Same contract as the Node build's verifyX402: (request, requirements) =>
    // boolean | Promise<boolean>. Without it this build has NO way to accept a
    // payment, which is why the accepts block below is withheld when it is
    // absent - see the note there.
    verifyX402 = null,
    // MPP (the "Payment" HTTP auth scheme) on the same verifier: default ON
    // whenever the USDC quote is live (payTo + verifyX402 + secret). The 402
    // gains a WWW-Authenticate: Payment challenge and an Authorization: Payment
    // credential is translated to PAYMENT-SIGNATURE and handed to verifyX402.
    // See edge-mpp.js. `mppAssetAddress`/`mppAssetName` name a token the
    // built-in USDC table does not know (the domain name is what a facilitator
    // verifies the EIP-3009 signature under).
    // This is the `evm` method only. The edge gate mints no `tempo/charge`
    // challenge in any token (USDC.e, pathUSD or OUSD): a Tempo payment is
    // broadcast only after the response is known, and this gate answers null
    // (allow) without ever seeing it. Tempo is the Node build's rail (tempo.js).
    mpp = true,
    mppAssetAddress,
    mppAssetName,
    mppRealm,
    // The user-agents the gate charges. Unset: the preset's agents; `preset`
    // is "training", "training+search" or "all" (unset: "training+search", as
    // in every build; "all" is the same agents as AI_BOTS). The Worker entry passes TOLLBOOTH_PRESET here.
    botUserAgents,
    preset,
    // Tokens charged on top of that list, and tokens exempt from the charge in
    // every mode (arrays or comma lists; free wins over charge). The Worker
    // entry passes TOLLBOOTH_CHARGE_AGENTS and TOLLBOOTH_FREE_AGENTS here.
    chargeAgents,
    // The owner's yes to charging search engines, link previews and monitors.
    chargeKnownFree = false,
    freeAgents,
    // "bots" (default, charge AI crawler UAs) | "all" (charge all but free()) |
    // "strict" (charge listed bots and anything that is not a browser; search
    // engines, link previews and monitors stay free). An explicit
    // charge()/free() still wins. Default preserves the original behavior.
    mode = "bots",
    // Paths a health check reads with no User-Agent: an empty-UA GET or HEAD
    // of one passes free in "bots" and "strict" modes ([] for none).
    healthPaths: healthPathsOption,
    // Paths every client reads free with GET or HEAD, in every mode: the
    // files a crawler needs to behave (robots.txt, sitemaps, /.well-known/
    // and the like; bots.js DEFAULT_FREE_PATHS). An array or a comma list;
    // [] or "off" for none.
    freePaths,
    charge,
    free,
    resourceBaseUrl = "",
    // Observe-only mode: count what would have been charged but never 402. Lets
    // operators run the gate on a live site for a week before flipping on enforcement.
    // "true" and "off" are read as the CLI reads them; a value that is no yes
    // or no watches and says so.
    observe: observeOption,
    // Pluggable durable-stats sink. Default = in-memory (per-isolate, so on the
    // edge it dies with the isolate, pass kvStatsSink(env.TOLLBOOTH_KV) for
    // cross-isolate aggregation).
    statsSink,
    // How many unmatched non-browser user-agents the stats show (default 20,
    // at most 100; 0 keeps none). The Worker passes TOLLBOOTH_AGENT_TOP_N.
    agentTopN: agentTopNOption,
    // What the 402 says. Unset: a sentence that names what this gate takes
    // (describe402): a payment, a proof-of-work, or both.
    message: messageOption,
    // Things an operator should know about this gate, shown with the stats
    // (the Worker passes its configuration problems here).
    notices: noticesOption,
    // How long verifyX402 gets. Past it the client is told the outcome is not
    // known (that callback may also settle), never "not charged".
    verifyTimeoutMs = VERIFY_TIMEOUT_DEFAULT_MS,
    // Called when payments keep failing (alerts.js), at most once an hour.
    onPaymentAlert,
    // true: an option this version does not read is a warning, not an error.
    allowUnknown = false,
  } = config;

  // A misspelt option ("observ") must not pass silently: the gate would
  // charge when its owner asked it to watch.
  const unknown = unknownOptions(config, EDGE_OPTIONS);
  if (unknown.length) {
    const text = `createEdgeTollbooth: unknown option${unknown.length > 1 ? "s" : ""} ${describeUnknown(unknown, EDGE_OPTIONS)}`;
    if (!allowUnknown) throw new TypeError(`${text}. Pass allowUnknown: true to start anyway.`);
    console.warn(`agent402-tollbooth: ${text} (ignored)`);
  }
  const pow = Boolean(powOption) && !paymentRequired;
  const healthPaths = readHealthPaths(healthPathsOption, DEFAULT_HEALTH_PATHS);
  const watching = readObserve(observeOption);
  // A value the gate cannot use is an error naming it (settings.js).
  readMode(mode, "mode");
  readPrice(price, "price");
  for (const [name, fn] of [["free", free], ["charge", charge]]) if (fn !== undefined && fn !== null && typeof fn !== "function") throw new TypeError(`${name} is a function: it is called with each request and answers true or false. To name agents or paths use ${name === "free" ? "freeAgents or freePaths" : "chargeAgents"}.`);
  if (payTo) readPayTo(payTo, "payTo", network);
  if (powDifficulty !== undefined) readPowBits(powDifficulty, "powDifficulty");
  const verifyLimit = readTimeLimit(verifyTimeoutMs, "verifyTimeoutMs");
  const outcomes = createOutcomes();
  const alerts = createPaymentAlert({ onAlert: typeof onPaymentAlert === "function" ? onPaymentAlert : null, prefix: "agent402-tollbooth:" });
  const message = messageOption ?? describe402({ pow, paid: Boolean(payTo && verifyX402), asset });
  const notices = Array.isArray(noticesOption) ? noticesOption.map((n) => String(n).slice(0, 400)).slice(0, 20) : [];
  const note = (text) => { notices.push(text); console.warn(`agent402-tollbooth: ${text}`); };
  if (watching.note) note(watching.note);
  if (blank.length) note(`${blank.join(", ")}: set to nothing in code, so read as not set.`);
  // No secret, no signed challenge. Throwing here would answer an error to
  // every visitor of an edge app, so the gate watches and says why.
  const noSecret = pow && !secret && !watching.observe;
  if (noSecret) note("no secret is set, so no proof-of-work challenge can be signed: this gate only watches and charges nobody. Set a long random value (openssl rand -hex 32).");
  const observe = watching.observe || noSecret;

  // Say it at construction, not when a buyer gives up. An operator who sets a
  // payTo here reasonably believes they are charging; without a verifier this
  // build can only ever serve proof-of-work, and the price would be fiction.
  if (payTo && !verifyX402) {
    console.warn(
      "agent402-tollbooth: payTo is set but no verifyX402 was supplied, so this edge build cannot accept a USDC payment. " +
      "The USDC quote is being WITHHELD from the 402 (proof-of-work still works). Pass verifyX402 to charge, or drop payTo to stop implying it."
    );
  }

  const mppOn = Boolean(mpp && secret && payTo && verifyX402);
  if (botUserAgents && preset) throw new TypeError("createEdgeTollbooth: pass botUserAgents (a list of your own) or preset (one of the built-in groups), not both");
  const agentLists = resolveAgentLists({ botUserAgents, preset, chargeAgents, chargeKnownFree, freeAgents });
  const ownList = chargesKnownFreeNotice(botUserAgents);
  if (ownList) { notices.push(ownList); console.warn(`agent402-tollbooth: ${ownList}`); }
  const presetSaid = defaultPresetNotice({ botUserAgents, preset, mode, charge, lists: agentLists });
  if (presetSaid) {
    notices.push(presetSaid);
    if (!saidDefaultPreset) console.warn(`agent402-tollbooth: ${presetSaid}`);
    saidDefaultPreset = true;
  }
  const isBot = makeBotMatcher(agentLists.charged);
  const isFreeAgent = agentLists.free.length ? makeBotMatcher(agentLists.free) : () => false;
  const freePathList = parseFreePaths(freePaths);
  const isFreePath = makeFreePathMatcher(freePathList);
  // Observe mode never mints or checks a token, so it needs no secret.
  const powEngine = pow && !(observe && !secret) ? createEdgePow({ secret, difficulty: powDifficulty, store }) : null;
  const mem = memorySink();
  const sink = statsSink || mem;
  const writeThrough = statsSink && statsSink !== mem;
  // Stats must never break a request path, a buggy custom sink can throw
  // synchronously; we shrug and continue.
  const incr = (k, n = 1) => {
    try { mem.incr(k, n); } catch { /* ignore */ }
    if (writeThrough) { try { sink.incr(k, n); } catch { /* ignore */ } }
  };

  // Per-agent counts (agents.js): which listed agents make up the traffic, and
  // which non-browser user-agents no list entry matches. Aggregate only, in
  // bounded maps; `agentTopN` (TOLLBOOTH_AGENT_TOP_N, default 20, at most 100)
  // is how many unmatched user-agents a snapshot shows, and 0 turns that list
  // off (no unmatched user-agent text is kept at all).
  const topN = agentTopN(agentTopNOption);
  const tally = createAgentTally();
  const findCharged = makeBotFinder(agentLists.charged);
  const findKnown = makeBotFinder([...agentLists.free, ...AI_BOTS]);
  const findKnownFree = makeKnownFreeFinder();
  const noteAgent = (kind, name) => {
    tally.add(kind, name);
    if (writeThrough && sink.agentFields) { try { sink.incr(agentField(kind, name)); } catch { /* ignore */ } }
  };
  const countAgent = (userAgent, charges) => {
    try {
      const ua = String(userAgent || "");
      // No User-Agent at all: charged, unless it reads a free path.
      if (!ua.trim() && charges) { noteAgent("charged", NO_USER_AGENT); return NO_USER_AGENT; }
      const listed = findCharged(ua);
      if (listed && !isFreeAgent(ua)) { noteAgent("charged", listed); return listed; }
      const known = findKnown(ua);
      if (known) return noteAgent("notCharged", known);
      // Search engines, link previews and monitors: named in groups of their
      // own, never in the unmatched list.
      const free = findKnownFree(ua);
      if (free) return noteAgent(free.group, free.name);
      if (topN > 0 && isNonBrowserAgent(ua)) noteAgent("unmatched", ua);
    } catch { /* counts never break a request */ }
  };
  const nameOf = (request) => { const ua = request.headers.get("user-agent") || ""; return findCharged(ua) || findKnown(ua) || findKnownFree(ua)?.name || agentLabel(ua); };

  // Heuristic only: a bot can send a browser's headers and pass (bots.js
  // looksLikeBrowser). `strict` charges what does NOT look like a browser, it
  // is not proof of a person. For that use mode:"all" or a `charge:` predicate.
  const strictCharges = makeStrictRule({ charged: agentLists.charged, usesPreset: !Array.isArray(botUserAgents) });
  const healthSet = new Set(healthPaths);
  const targetOf = (request) => { const u = new URL(request.url); return u.pathname + u.search; };
  const readsWhatItNames = (request) => !asksForAnother(targetOf(request), (name) => request.headers.get(name));
  const isHealthCheck = (request) => {
    if (!healthSet.size || String(request.headers.get("user-agent") || "").trim()) return false;
    const m = String(request.method || "GET").toUpperCase();
    if (m !== "GET" && m !== "HEAD") return false;
    // A Request URL is already normalized, and the Worker forwards that same
    // URL to the origin; the shared rule still holds it to the exact path.
    try { return readsWhatItNames(request) && isHealthPath(targetOf(request), healthSet); } catch { return false; }
  };
  const isFreeRead = (request) => {
    const m = String(request.method || "GET").toUpperCase();
    if (m !== "GET" && m !== "HEAD") return false;
    try { return isFreePath(targetOf(request)) && readsWhatItNames(request); } catch { return false; }
  };
  const shouldCharge = (request) => {
    try {
      if (typeof free === "function" && free(request)) return false;
      // An exempt agent (freeAgents) is not charged in any mode.
      if (isFreeAgent(request.headers.get("user-agent") || "")) return false;
      // robots.txt and the other free paths are read free in every mode.
      if (isFreeRead(request)) return false;
      if (typeof charge === "function") return Boolean(charge(request));
    } catch { return true; /* fail closed: charge on predicate error */ }
    if (mode === "all") return true;
    // A health check with no User-Agent passes free (healthPaths).
    if (isHealthCheck(request)) return false;
    // strict: a listed AI crawler pays even when it sends a browser-like UA and
    // an HTML Accept; anything else that is not a browser, a search engine, a
    // link preview or a monitor pays too (bots.js makeStrictRule). A Request
    // may carry no Host header: its URL names the host.
    if (mode === "strict") return strictCharges((name) => request.headers.get(name) || (name === "host" ? hostOf(request) : null));
    // "bots" (default): a listed AI crawler pays, and so does a request with
    // no User-Agent at all (no browser sends none: the strict-mode rule).
    const ua = request.headers.get("user-agent") || "";
    return !ua.trim() || isBot(ua);
  };

  const hostOf = (request) => { try { return new URL(request.url).host; } catch { return ""; } };

  // What verifyX402 says of a payment, once for each payment, whatever path or
  // header it comes on (payment-id.js). `took` is:
  //   paid     it bought this request's page
  //   refused  the check refused it
  //   unknown  no answer in time, or none that is a verdict: it may have been
  //            taken. The same one sent again is served if it was, and is not
  //            handed to the verifier twice while that check is running
  //   used     it already bought a page; other: it was sent for another one
  //   busy     another request with it is being answered
  // This isolate's memory holds all of that, and `store`, when there is one,
  // which payments bought their page, for every isolate.
  // A payment left unknown is counted once, and once more as resolved when its
  // verdict comes. The verifier answers yes or no, and a no may come from this
  // payment's own earlier settlement (its nonce is used), or from another
  // isolate's: so a no is never told as "not charged", and it ends no doubt.
  async function takePayment(header, powResource, request, requirements) {
    const who = paymentOfHeaders(request.headers.get("payment-signature"), request.headers.get("x-payment"));
    if (notTakenUp(who)) return { took: "refused", nothing: true, why: notTakenUp(who) };
    const key = who ? who.id : `${powResource} ${header}`;
    const names = who ? [who.id, ...(who.also || [])] : [key]; // the same payment as any that shares one
    const stop = Date.now() + verifyLimit;
    // Every way to a page asks the store first: another isolate may have sent it.
    const firstToServe = async (e) => {
      if (!who || e.shared || typeof store?.claim !== "function") return true;
      for (const name of names) {
        const got = await withTimeLimit(Promise.resolve().then(() => store.claim(`paid:${name}`, rememberUntil(who.expires))), 2000).catch(() => null);
        if (got?.value === false) return false;
      }
      return (e.shared = true);
    };
    let entry = null;
    for (;;) {
      const at = who ? outcomes.place(names, hashText(`${who.id} ${who.proof}`), who.proof) : key;
      const e = outcomes.get(at === key ? outcomes.known(names) : at);
      if (!e) { entry = who ? outcomes.open(at, "checking", { names, also: at === key ? who.also : undefined, request: powResource, proof: who.proof, keepUntil: rememberUntil(who.expires) }) : null; break; }
      const mine = !who || (e.request === powResource && e.proof === who.proof);
      if (e.state === "used") return { took: "used" };
      if (e.state === "pending" && !mine) return { took: "other" };
      if (e.state === "pending" || e.state === "checking" || e.state === "serving") {
        const now = Date.now();
        if (e.state === "pending" && e.retryAt <= now) { entry = e; e.again(); break; }
        if (now >= stop) return e.state === "pending" ? { took: "unknown", entry: e } : { took: "busy" };
        await withTimeLimit(e.done, Math.max(1, Math.min(stop, (e.state === "pending" && e.retryAt) || stop) - now));
        continue;
      }
      if (!mine) return { took: "other" };
      if (e.state === "settled") {
        e.serve();
        if (!(await firstToServe(e))) { e.end("used"); return { took: "used" }; }
        delivered(e, key, who, request);
        return { took: "paid" };
      }
      entry = e; e.again(); break;
    }
    const doubt = Boolean(entry?.doubt);
    const letGo = () => { if (entry) outcomes.forget(entry.key, entry); };
    const resolved = () => { if (entry?.counted) { entry.counted = false; incr("outcomeResolved"); } };
    // Its page went to a copy with another signature: it buys none.
    const second = () => { resolved(); entry.end("used"); return { took: "used" }; };
    const settledOnce = () => { resolved(); noteAgent("paid", nameOf(request)); alerts.good(); };
    const leftUnknown = (state) => {
      entry ||= outcomes.open(key);
      if (state === "pending") entry.pend(); else entry.end("unknown");
      if (!entry.counted) { entry.counted = true; incr("outcomeUnknown"); }
      alerts.fail("unknown", state === "pending" ? `no answer in ${verifyLimit} ms` : "the payment check gave no answer");
      return { took: "unknown", entry };
    };
    // Once the money is known to have moved: the page goes to the first
    // isolate that says so.
    const paid = async () => {
      if (!outcomes.take(entry)) return second();
      if (who && !(await firstToServe(entry))) { entry.end("used"); return { took: "used" }; }
      if (entry) entry.doubt = entry.lost = false;
      settledOnce();
      delivered(entry, key, who, request);
      return { took: "paid" };
    };
    const ac = new AbortController();
    const work = Promise.resolve().then(() => verifyX402(request, { ...requirements, signal: ac.signal }));
    let r;
    try {
      r = await withTimeLimit(work, verifyLimit);
      ac.abort();
    } catch (e) {
      ac.abort();
      if (entry?.landed) return paid(); // an earlier check settled it meanwhile
      // Fail CLOSED: a verifier that throws must not open the gate.
      // It was sent before and that answer was lost: it is what used it.
      if (entry?.lost && readsAsAlreadyUsed(e?.message)) return paid();
      const said = readRefusal(e?.message);
      if (said !== "refused" && said !== "used" && (who || said === "none")) { const out = leftUnknown("unknown"); entry.lost = true; return out; }
      if (doubt) return leftUnknown("unknown");
      letGo();
      if (who) alerts.fail("refused", e?.message);
      return { took: "refused", usedBefore: said === "used", why: `The payment was not accepted: ${plainRefusal(e?.message)}. It may have been charged before: check the wallet's transfers before signing a new one.` };
    }
    if (!r.value && entry?.landed) return paid(); // an earlier check settled it while this one waited
    if (r.timedOut) {
      const out = leftUnknown("pending");
      const { turn } = entry;
      // A late no says nothing once an earlier check has settled it.
      const open = () => entry.turn === turn && entry.state === "pending";
      work.then((ok) => {
        // Asked again since: only the news that it was taken still matters.
        if (ok && !outcomes.take(entry)) return void second();
        if (ok) { if (entry.state === "pending" || entry.state === "unknown") { settledOnce(); entry.end("settled"); } else if (entry.state === "checking") entry.landed = true; return; }
        if (open()) entry.end("unknown");
      }, () => { if (open()) entry.end("unknown"); });
      return out;
    }
    if (!r.value) {
      if (doubt) return leftUnknown("unknown");
      letGo();
      if (who) alerts.fail("refused", "the payment check refused it");
      return { took: "refused", why: "The payment was not accepted: the payment check refused it. Nothing was taken for this request. If you sent this same payment before, it may have been charged then: check the wallet's transfers before signing a new one." };
    }
    return paid();
  }
  // This gate answers before the page is made, so it cannot see whether the
  // page arrived: a payment is used once its request is let through. Where the
  // runtime tells the request its client has gone (request.signal), the page
  // is owed again to the same request with the same payment.
  function delivered(entry, key, who, request) {
    if (!who) { outcomes.forget(key); return; }
    entry.sent = (entry.sent || 0) + 1;
    entry.end("used");
    const { turn } = entry;
    const cut = () => { if (entry.turn === turn && entry.state === "used" && entry.sent < 5) entry.end("settled"); };
    try { if (request.signal?.aborted) cut(); else request.signal?.addEventListener("abort", cut, { once: true }); } catch { /* no signal on this runtime */ }
  }
  const RETRY_SECONDS = 30;
  const comeBack = (entry) => {
    const now = Date.now();
    if (entry && !(entry.retryAt > now)) entry.retryAt = now + RETRY_SECONDS * 1000;
    const seconds = entry ? Math.max(1, Math.ceil((entry.retryAt - now) / 1000)) : RETRY_SECONDS;
    return new Response(JSON.stringify({
      error: entry ? "Payment outcome unknown" : "Payment in progress",
      message: entry
        ? `Your payment was sent to be checked and settled and no answer came back in time, so it may have been charged. Do not sign a new payment yet: send this same request, with the same payment, again in ${seconds} seconds.`
        : `Another request with this same payment is being answered. One payment buys one page. If that answer does not reach you, send this same request, with the same payment, again in ${seconds} seconds.`,
      charged: "unknown",
      retryAfterSeconds: seconds,
    }), { status: 503, headers: { "content-type": "application/json", "x-tollbooth": "pay-per-crawl", "x-tollbooth-error": entry ? "x402-outcome-unknown" : "x402-in-progress", "retry-after": String(seconds), "cache-control": "no-store" } });
  };

  async function gate(request) {
    incr("requests");
    const charges = shouldCharge(request);
    const agentName = countAgent(request.headers.get("user-agent"), charges);
    // What became of this request: counted once, in one of REQUEST_PARTS, and
    // under the agent's name.
    const part = (k) => { incr(k); if (agentName) { try { noteAgent(`split.${AGENT_PART[k]}`, agentName); } catch { /* counts never break a request */ } } };
    if (!charges) { part("freeAllowed"); return null; }
    if (observe) { part("wouldCharge"); return null; }
    const u = new URL(request.url);
    // F18: bind the canonical ORIGIN, not just path+query, otherwise a proof
    // for /x transfers to any other site sharing the secret. On the edge the
    // request URL already carries the real origin; prefer an explicit
    // resourceBaseUrl when configured.
    const origin = resourceBaseUrl ? resourceBaseUrl.replace(/\/$/, "") : u.origin;
    const resource = origin + u.pathname + u.search;
    // Additionally bind the HTTP METHOD in the PoW challenge (x402 `resource`
    // stays a plain URL for wire compatibility).
    const powResource = `${String(request.method || "GET").toUpperCase()} ${resource}`;

    // An x402 payment presented on either header name. @x402/core emits
    // PAYMENT-SIGNATURE while older clients send X-PAYMENT, and a gate that
    // reads only one of them refuses buyers who did everything right.
    // A HEAD answer has no page in it, so no payment is taken for one.
    const head = request.method === "HEAD";
    const paymentHeader = head ? null : request.headers.get("payment-signature") || request.headers.get("x-payment");
    let turned = null; // a payment that bought nothing: what the 402 says of it
    const settle = (t, counter) => {
      if (t.took === "paid") { incr("paid"); incr(counter); part("paidServed"); return { answer: null }; }
      if (t.took === "unknown" || t.took === "busy") { part("paymentPending"); return { answer: comeBack(t.took === "unknown" ? t.entry : null) }; }
      turned = t.took === "used" ? { as: "paymentReused", charged: "earlier", reason: "This payment already paid for a page. One payment buys one page: sign a new payment for this one." }
        : t.took === "other" ? { as: "paymentReused", charged: "earlier", reason: "This payment was sent with another request, and it may have been taken for that one. One payment buys one page: send that same request again to get its page, or sign a new payment for this one." }
          : { as: t.usedBefore ? "paymentUsedBefore" : "paymentRefused", charged: t.nothing ? false : "unknown", reason: t.why || "The payment was not accepted." };
      return null;
    };
    if (paymentHeader && verifyX402) {
      const done = settle(await takePayment(paymentHeader, powResource, request, { price, network, asset, payTo, resource }), "x402Paid");
      if (done) return done.answer;
    } else if (mppOn && !head && isMppCredential(request.headers.get("authorization"))) {
      // MPP inbound: only a credential whose challenge id HMAC-verifies as
      // OURS, unexpired, and minted for THIS resource (a credential for /a
      // must not pay for /b - the challenge carries the resource it was minted
      // for). The verifier sees the same request with PAYMENT-SIGNATURE in
      // place of Authorization, exactly as an x402 client would have sent it.
      let took = { took: "refused", why: "The MPP credential is not one this page asked for, or its time ran out." };
      try {
        const t = await translateEdgeCredential(request.headers.get("authorization"), { secret });
        if (t && t.resource === resource) {
          const headers = new Headers(request.headers);
          headers.set("payment-signature", t.paymentSignature);
          headers.delete("authorization");
          took = await takePayment(t.paymentSignature, powResource, new Request(request, { headers }), { price, network, asset, payTo, resource, accepted: t.accepted });
        }
      } catch { /* refused */ }
      const done = settle(took, "mppPaid");
      if (done) return done.answer;
    }

    let powError = "";
    const sol = request.headers.get("x-pow-solution");
    if (powEngine && sol) {
      const r = await powEngine.verify(sol, powResource);
      if (r.ok) { part("powSolved"); return null; }
      powError = r.reason;
    }

    incr("charged");
    part(turned ? turned.as : "asked");
    const body = {
      error: "Payment Required",
      message,
      ...(turned ? { payment: { accepted: false, charged: turned.charged, reason: turned.reason } } : {}),
      // Only advertise USDC when this build can actually ACCEPT it. Emitting an
      // accepts block with no verifier configured published a price that no
      // code path could honour: a crawler that paid correctly was 402'd
      // forever, money never moved, and the operator believed they were
      // charging. Quoting a price you cannot take is worse than quoting none.
      accepts: (payTo && verifyX402) ? [{ scheme: "exact", network, maxAmountRequired: String(price), asset, payTo, resource }] : [],
    };
    if (powEngine) body.proofOfWork = await powEngine.challenge(powResource);
    // Never stored: a cached 402 would be handed to a person.
    const headers = { "content-type": "application/json", "x-tollbooth": "pay-per-crawl", "cache-control": "no-store" };
    // Why a solution was not taken, as the Node gate says it.
    if (powError) headers["x-pow-error"] = powError;
    if (mppOn) {
      // One evm/charge challenge for the gate's quote (never a price the
      // x402 path would not honour - both are built from the same fields).
      try {
        const minted = await mintEdgeChallenge({ secret, realm: mppRealm || u.host, price, network, asset, assetAddress: mppAssetAddress, assetName: mppAssetName, payTo, resource });
        if (minted) headers["www-authenticate"] = minted.header;
      } catch { /* a quote MPP cannot express is still a valid x402 402 */ }
    }
    return new Response(JSON.stringify(body), { status: 402, headers });
  }

  // Operator surface: in-process mirror (sync), durable snapshot (async),
  // and an explicit flush() for edge runtimes, the Worker should call this
  // inside ctx.waitUntil so buffered KV writes actually happen.
  gate.observe = observe;
  gate.shouldCharge = shouldCharge;
  gate.pow = powEngine;
  gate.freePaths = [...freePathList];
  gate.notices = notices;
  // What this gate takes from a charged client.
  gate.rails = { pow: Boolean(powEngine), x402: Boolean(payTo && verifyX402), mpp: mppOn, tempo: false };
  gate.agents = { charged: [...agentLists.charged], free: [...agentLists.free], preset: botUserAgents ? null : presetName(preset) };
  gate.mode = mode;
  gate.stats = () => ({ ...withUncounted(mem.snapshot()), agents: tally.snapshot(topN), alert: alerts.state(), observe, notices: [...notices] });
  // A sink that keeps the per-agent counts itself (kvStatsSink) answers with
  // them, summed across isolates; any other sink's snapshot gets this
  // isolate's own tally.
  gate.snapshot = async () => {
    const s = await sink.snapshot();
    return { ...withUncounted(s), agents: s && s.agents ? limitAgents(s.agents, topN) : tally.snapshot(topN), alert: alerts.state(), observe, notices: [...notices] };
  };
  // flush() is typically wired to ctx.waitUntil, swallow errors so a sink
  // outage can't surface as an unhandled rejection after the response.
  gate.flush = async () => { try { if (sink.flush) await sink.flush(); } catch { /* ignore */ } };
  return gate;
}

// Same rule as the CLI (index.js startCli): any value starting "change-me".
export const isPlaceholderSecret = (s) => /^change-me/i.test(String(s || ""));

/**
 * The edge gate from TOLLBOOTH_* settings, for a runtime that cannot refuse to
 * start (a Cloudflare Worker, a Next.js middleware): there, a gate that
 * answers an error answers it to every visitor. So a configuration problem
 * never fails a request. The gate is still made; with a problem it runs in
 * observe behavior (it classifies and counts, and charges nothing), every
 * problem is logged once and carried in the stats as `notices`, and people,
 * search engines and free agents are served exactly as before.
 *
 * Problems: no TOLLBOOTH_SECRET, or the template's placeholder; a list or an
 * on/off value that cannot be read; a setting name one or two letters away
 * from a real one; `requireAtomicStore` with no `atomicStore` while charging;
 * TOLLBOOTH_PAYMENT_REQUIRED without `canTakePayment`.
 *
 * @param {Record<string, any>} env the settings (a Worker's env, or an object built from process.env)
 * @param {object} [opts]
 * @param {object} [opts.store] single-use replay store for solved tokens
 * @param {boolean} [opts.atomicStore] whether `store` claims atomically (a Durable Object)
 * @param {boolean} [opts.requireAtomicStore] charging needs an atomic store (the stock Worker)
 * @param {object} [opts.statsSink]
 * @param {boolean} [opts.canTakePayment] the options below hold a verifier that takes a payment
 * @param {boolean} [opts.checkNames] look for misspelt TOLLBOOTH_* names in `env` (default true)
 * @param {string[]} [opts.problems] problems the caller found itself: with one, the gate observes
 * @param {object} [opts.options] further createEdgeTollbooth options (payTo, verifyX402, ...)
 * @returns the gate; `gate.problems` lists what was found (empty when all is well)
 */
export function edgeGateFromEnv(env = {}, { store, atomicStore = false, requireAtomicStore = false, statsSink, canTakePayment = false, checkNames = true, problems: found = [], options = {}, log = (m) => console.error(m) } = {}) {
  const problems = [...found];
  // A setting set to nothing reads as not set, and is named in the log.
  const text = (v) => (v === undefined || v === null || !String(v).trim() ? undefined : String(v));
  const blanks = blankNote(env, "worker");
  if (blanks) console.warn(`agent402-tollbooth: ${blanks}`);
  const bool = (name) => { try { return readBool(env[name], name); } catch (e) { problems.push(e.message); return false; } };
  const allowUnknown = bool("TOLLBOOTH_ALLOW_UNKNOWN");
  if (checkNames && !allowUnknown) {
    const unknown = unknownEnv(env);
    const slips = unknown.filter((n) => isNearMiss(n, KNOWN_ENV));
    if (slips.length) problems.push(`unknown setting ${describeUnknown(slips, KNOWN_ENV)}. Fix the name, or set TOLLBOOTH_ALLOW_UNKNOWN=true to ignore it.`);
    const rest = unknown.filter((n) => !slips.includes(n));
    if (rest.length) console.warn(`agent402-tollbooth: no setting is named ${rest.join(", ")} (ignored).`);
  }
  const secret = text(env.TOLLBOOTH_SECRET) || "";
  if (!secret) problems.push(`TOLLBOOTH_SECRET is ${isBlank(env.TOLLBOOTH_SECRET) ? "set but empty" : "not set"}, so no proof-of-work challenge can be signed. Set a long random value (openssl rand -hex 32).`);
  else if (isPlaceholderSecret(secret)) problems.push("TOLLBOOTH_SECRET is the public placeholder from the deploy template, so anyone can forge a solved challenge. Set a long random value (openssl rand -hex 32).");
  const watch = readObserve(undefined, env);
  if (watch.note) problems.push(watch.note);
  const wantsObserve = watch.observe && !watch.note;
  const paymentRequired = bool("TOLLBOOTH_PAYMENT_REQUIRED");
  if (paymentRequired && !canTakePayment) problems.push("TOLLBOOTH_PAYMENT_REQUIRED is set, but this gate takes no payment (it is proof-of-work only), so a charged agent would have no way through. Unset it here, or run the Node proxy to take payments.");
  if (requireAtomicStore && !wantsObserve && !atomicStore && !bool("TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY")) {
    problems.push("no Durable Object is bound as TOLLBOOTH_REPLAY, so a solved proof-of-work could be used more than once. Add the [[durable_objects.bindings]] and [[migrations]] blocks from deploy/cloudflare/wrangler.toml and deploy again (or set TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY=true to charge without it).");
  }
  const chargeKnownFree = bool("TOLLBOOTH_CHARGE_KNOWN_FREE");
  // Each list is read on its own, so one that cannot be read falls back to
  // its default and the others still apply.
  const lists = {};
  for (const [key, name, read] of [
    ["preset", "TOLLBOOTH_PRESET", (v) => resolveAgentLists({ preset: v })],
    ["chargeAgents", "TOLLBOOTH_CHARGE_AGENTS", (v) => resolveAgentLists({ chargeAgents: v, chargeKnownFree })],
    ["freeAgents", "TOLLBOOTH_FREE_AGENTS", (v) => resolveAgentLists({ freeAgents: v })],
    ["freePaths", "TOLLBOOTH_FREE_PATHS", (v) => parseFreePaths(v, "TOLLBOOTH_FREE_PATHS")],
  ]) {
    const v = text(env[name]);
    if (v === undefined || v === "") continue;
    try { read(v); lists[key] = v; } catch (e) { problems.push(`${String(e?.message || e).slice(0, 300)} (the default is used until it is fixed)`); }
  }
  let powDifficulty;
  if (text(env.TOLLBOOTH_POW_BITS)) {
    try { powDifficulty = readPowBits(env.TOLLBOOTH_POW_BITS, "TOLLBOOTH_POW_BITS"); }
    catch (e) { problems.push(`${e.message} The default is used until it is fixed.`); }
  }
  // How many rows the stats show is no reason to stop charging.
  let topRows = text(env.TOLLBOOTH_AGENT_TOP_N);
  if (topRows !== undefined) { try { readAgentTopN(topRows, "TOLLBOOTH_AGENT_TOP_N"); } catch (e) { console.warn(`agent402-tollbooth: ${e.message} The default is used until it is fixed.`); topRows = undefined; } }
  // Read by the Node gate only: an owner who sets it here should know.
  if (text(env.TOLLBOOTH_MODE) && String(env.TOLLBOOTH_MODE).trim().toLowerCase() !== "bots") console.warn("agent402-tollbooth: TOLLBOOTH_MODE is not read here: this gate runs in bots mode (it charges the listed AI agents). The Node proxy reads it, and so does createEdgeTollbooth({ mode }) in code of your own.");
  const usableSecret = secret && !isPlaceholderSecret(secret) ? secret : undefined;
  const observe = wantsObserve || problems.length > 0;
  const notices = problems.map((p) => `Not charging: ${p}`);
  if (problems.length && !wantsObserve) notices.unshift("This gate is set to charge, but it is only observing: it has a configuration problem. Every request is served and no 402 is sent.");
  for (const p of problems) log(`agent402-tollbooth: NOT CHARGING (observe behavior, every request is served): ${p}`);
  const gate = createEdgeTollbooth({
    ...options,
    secret: usableSecret,
    ...lists,
    chargeKnownFree: Boolean(chargeKnownFree),
    powDifficulty,
    // A gate with a problem takes no payment either: it only observes.
    paymentRequired: paymentRequired && canTakePayment && !problems.length,
    store,
    observe,
    statsSink,
    agentTopN: topRows,
    notices,
  });
  gate.problems = problems;
  // What the owner asked for, as distinct from what the gate is doing.
  gate.observeRequested = wantsObserve;
  return gate;
}
