#!/usr/bin/env node
// A route quoted from its body answers an unpaid caller about THAT caller's
// request. On a booted PAID server (stub facilitator; nothing leaves the
// machine), for every row /api/pricing marks `quoted`, a body of the caller's
// own gets a 402 whose:
//   - payment.price is the Base accept's amount (the quote for that body);
//   - payment.quote states what the quote read from the body (characters,
//     units, a tier or depth word, the output cap), never the caller's text;
//   - howToCall says to resend the same request and carries no example body
//     (the example is quoted on its own, so its body beside this price misleads);
//   - Bazaar extension still carries the published example, and the listing
//     description still reads "from $X" (the listing is not per caller).
// A caller that sent nothing still gets the example to copy.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { quoteInputs, quoteBasis, MAX_BASIS_KEYS } from "../src/payment-guide.js";
import { howToCall402Field, SAME_REQUEST_NOTE, FILE_KEY_NOTE } from "../src/how-to-call.js";

let pass = 0, failed = 0, srv = null, facilitator = null;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const BASE_NET = "eip155:8453";

// ---- pure ---------------------------------------------------------------------
{
  ok(JSON.stringify(quoteBasis({ characters: 17, tier: "hd" })) === JSON.stringify({ characters: 17, tier: "hd" }), "a basis keeps counts and short option words");
  ok(JSON.stringify(quoteBasis({ seconds: 6, audio: false })) === JSON.stringify({ seconds: 6, audio: false }), "a basis keeps an on/off option, false included");
  ok(JSON.stringify(quoteBasis({ text: "Hello Buyer", n: -1, f: 1.5, model: "x", requestBytes: 9, o: { a: 1 }, "bad key": 3, up: "A<b>" })) === "{}", "caller text, non-counts, reserved names and odd keys are left out");
  ok(Object.keys(quoteBasis({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 })).length === MAX_BASIS_KEYS && JSON.stringify(quoteBasis(null)) === "{}" && JSON.stringify(quoteBasis([1])) === "{}", "a basis is bounded and a non-object is empty");
  ok(JSON.stringify(quoteInputs({ max_tokens: 5 }, 10, { units: 2 })) === JSON.stringify({ requestBytes: 10, maxOutputTokens: 5, units: 2 }), "the basis rides beside the model, size and cap");
  ok(quoteInputs({ generationConfig: { maxOutputTokens: 77 } }, 10).maxOutputTokens === 77, "the output cap is read under the Gemini wire's name too");
  const def = { route: "POST /api/x", slug: "x", discovery: { bodyType: "json", input: { a: 1 } } };
  const same = howToCall402Field(def, { sameRequest: true }).howToCall;
  if (same) {
    ok(same.sameRequest === true && same.note === SAME_REQUEST_NOTE && !("body" in same) && !("alternate" in same) && same.method === "POST", "the same-request call names method and URL and no example body");
  } else ok(JSON.stringify(howToCall402Field(def)) === "{}", "an unconfigured helper yields no call (the served check below covers the field)");
}

// ---- served -------------------------------------------------------------------
facilitator = createServer((req, res) => {
  req.on("data", () => {}); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }, { x402Version: 2, scheme: "upto", network: BASE_NET }], extensions: [], signers: {} });
    return reply(500, { error: "stub facilitator: nothing is paid in this suite" });
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const SERVER_ENV = {
  FREE_MODE: "", NODE_ENV: "test", STATE_DATABASE_URL: "", REDIS_URL: "", DECIDE_CONFIG: "",
  WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base", X402_UPTO_NETWORKS: BASE_NET,
  FACILITATOR_URL: FAC, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", PAYAI_FACILITATOR_URL: FAC,
  OPENROUTER_API_KEY: "test-key-never-called", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
  DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "quoted-own-request-token-0123456789",
  FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
  SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true",
};
const TEXT = "Buyer words that must never be echoed";
// One body of the caller's own per quoted route, with the basis its quote reads.
const OWN = {
  "tts": { body: { text: TEXT }, basis: { characters: TEXT.length } },
  "tts-hd": { body: { text: TEXT }, basis: { characters: TEXT.length } },
  "dub": { body: { text: TEXT, targetLanguage: "es", tier: "hd" }, basis: { tier: "hd" } },
  "decide": { body: { task: TEXT, depth: "quick" }, basis: { depth: "quick" } },
  "decide-execute": { body: { task: TEXT }, basis: {} },
  "html-frames": { body: { html: "<p>x</p>", times: [0] }, basis: { renders: 1 } },
  "image-describe": { body: { question: TEXT, imageUrls: ["https://a.example/1.png", "https://a.example/2.png"] }, basis: { images: 2 } },
  "site-crawl-large": { body: { url: "https://a.example", maxPages: 37 }, basis: { pages: 37 } },
  "policy-finder": { body: { url: "https://a.example/", maxPages: 3 }, basis: { pages: 3 } },
  "room-types-batch": { body: { urls: ["https://a.example/rooms/1", "https://a.example/rooms/2", "https://a.example/rooms/3"], question: TEXT }, basis: { pages: 3 } },
  "v1-chat-metered": { body: { messages: [{ role: "user", content: TEXT }], max_tokens: 7 }, basis: { maxOutputTokens: 7 } },
  "v1-chat-metered-messages": { body: { messages: [{ role: "user", content: TEXT }], max_tokens: 7 }, basis: { maxOutputTokens: 7 } },
  "v1-chat-metered-responses": { body: { input: TEXT, max_output_tokens: 16 }, basis: { maxOutputTokens: 16 } },
  "v1-chat-metered-gemini": { body: { contents: [{ role: "user", parts: [{ text: TEXT }] }], generationConfig: { maxOutputTokens: 9 } }, basis: { maxOutputTokens: 9 } },
  "weather-risk-brief": { body: { sites: [{ lat: 41.88, lon: -87.63 }, { lat: 29.76, lon: -95.37 }] }, basis: { units: 2 } },
  "filings-brief": { body: { tickers: ["MSFT", "AAPL", "NVDA"] }, basis: { units: 3 } },
  "token-diligence": { body: { coins: ["bitcoin", "chainlink"] }, basis: { units: 2 } },
  "v1-videos": { body: { prompt: TEXT, seconds: 6, audio: true }, basis: { seconds: 6, audio: true } },
  "image-animate": { body: { prompt: TEXT, image: "https://a.example/frame.png", duration: "8", generate_audio: false }, basis: { seconds: 8, audio: false } },
};
const ask = async (row, body) => {
  const r = await fetch(`${srv.url}${row.path}`, { method: row.method, headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  const h = r.headers.get("payment-required");
  let pr = null; try { pr = h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null; } catch { /* not a 402 */ }
  // The Base exact accept, or the upto accept on a route that offers only upto
  // for the body (room-types-batch, src/tools/room-types-multi.js).
  const a = (pr?.accepts || []).find((x) => x.scheme === "exact" && x.network === BASE_NET && !x.extra?.verifyingContract) || (pr?.accepts || []).find((x) => x.scheme === "upto" && x.network === BASE_NET);
  let json = null; try { json = await r.json(); } catch { /* no body */ }
  return { status: r.status, micro: a ? Number(a.amount) : null, pr, json };
};
const microOf = (usd) => Math.round(Number(String(usd ?? "").replace(/[^0-9.]/g, "")) * 1e6);

try {
  srv = await bootServer({ env: SERVER_ENV, stores: "quoted-own-request" });
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const quoted = pricing.endpoints.filter((e) => e.quoted && e.method === "POST");
  ok(quoted.length >= 8, `the quoted routes are listed (${quoted.map((e) => e.slug).join(", ")})`);
  for (const row of quoted) {
    const own = OWN[row.slug];
    ok(!!own, `${row.slug}: a quoted route has a body of the caller's own in this suite (add one with its basis)`);
    if (!own) continue;
    const r = await ask(row, own.body);
    const b = r.json || {};
    ok(r.status === 402 && r.micro > 0 && microOf(b.payment?.price) === r.micro, `${row.slug}: payment.price is the quote for the body sent (${b.payment?.price})`);
    const q = b.payment?.quote || {};
    ok(Object.entries(own.basis).every(([k, v]) => q[k] === v), `${row.slug}: payment.quote states what the quote read from that body (${JSON.stringify(q)})`);
    ok(b.howToCall?.sameRequest === true && [SAME_REQUEST_NOTE, `${SAME_REQUEST_NOTE} ${FILE_KEY_NOTE}`].includes(b.howToCall.note) && !("body" in b.howToCall) && !("alternate" in b.howToCall) && b.howToCall.url === `${srv.url}${row.path}`, `${row.slug}: howToCall is the caller's own request, with no example body`);
    ok(!JSON.stringify({ p: b.payment, h: b.howToCall }).includes("Buyer words"), `${row.slug}: none of the caller's text is echoed in either block`);
    const info = r.pr?.extensions?.bazaar?.info?.input;
    ok(info && !JSON.stringify(info).includes("Buyer words") && JSON.stringify(b.extensions?.bazaar?.info?.input) === JSON.stringify(info), `${row.slug}: the Bazaar extension keeps the published example`);
    // A caller that sent nothing is shown the example to copy.
    const empty = await ask(row, {});
    ok(empty.status !== 402 || (empty.json?.howToCall && empty.json.howToCall.sameRequest === undefined), `${row.slug}: an empty body still gets the example call`);
  }
  // The listing text is not per caller.
  const tts = quoted.find((e) => e.slug === "tts");
  // Inside the route's text cap: a longer text is refused 400 before any quote (the pre-payment input check).
  const big = await ask(tts, { text: "word".repeat(475) });
  const small = await ask(tts, { text: "hi" });
  ok(big.micro > small.micro && big.json.payment.quote.characters === 1900 && small.json.payment.quote.characters === 2 && big.pr.resource.description === small.pr.resource.description, "a larger request quotes more and says so, while the listing description is the same for both");
  // A flat tool keeps its example whatever the caller sent.
  const flat = pricing.endpoints.find((e) => !e.quoted && e.method === "POST" && e.slug === "summarize") || pricing.endpoints.find((e) => !e.quoted && e.method === "POST" && !e.path.startsWith("/v1"));
  const fr = await ask(flat, { text: TEXT });
  ok(fr.status === 402 && fr.json?.howToCall && fr.json.howToCall.sameRequest === undefined, `${flat.slug}: a flat-priced tool's 402 keeps the example call`);
} catch (e) { failed++; console.error("FAIL - crashed:", e?.stack || e); }
finally { await srv?.stop().catch(() => {}); facilitator?.close(); }
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
