// A request header is read in time that grows with its length, whatever it
// repeats. Each reader and both gates are sent long runs of every printable
// character, and of the escapes and pairs the readers know, with a tail that
// makes a pattern anchored at the end fail. One slow header would hold up every
// visitor of a site, since a gate answers them all from one thread. Offline.
import http from "node:http";
import { once } from "node:events";
import { createTollbooth } from "../tollbooth/index.js";
import { createEdgeTollbooth } from "../tollbooth/edge.js";
import { paymentIdentity } from "../tollbooth/payment-id.js";
import { decodeCredentialHeader } from "../tollbooth/mpp-codec.js";
import { parseTempoCredential } from "../tollbooth/tempo.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const SIZE = 60_000, LIMIT_MS = 400;
const units = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), "%25", "%3D", "%253D", "%20", "%7B", "0x", "=,", ", ", "; ", "a=", "a,", '"payload', '\\"', '{"a":', "[", "-_", "Mozilla/", "compatible; ", "Payment ", "Bearer "];
const tails = ["", "x", "%2525x", " x"];
const shapes = [];
for (const u of units) for (const t of tails) shapes.push([`${JSON.stringify(u)} … ${JSON.stringify(t)}`, u.repeat(Math.floor(SIZE / u.length)) + t]);

// The best of up to three readings: a busy machine is slow once, a slow pattern always.
const timed = async (f) => { let ms = Infinity; for (let i = 0; i < 3 && ms > LIMIT_MS; i++) { const t = performance.now(); await f(); ms = Math.min(ms, performance.now() - t); } return ms; };
async function sweep(name, list, f) {
  let worst = [0, ""]; const slow = [];
  for (const [what, value] of list) { const ms = await timed(() => f(value)); if (ms > worst[0]) worst = [ms, what]; if (ms > LIMIT_MS) { slow.push(`${what} ${ms.toFixed(0)} ms`); if (slow.length > 3) break; } }
  ok(!slow.length, `${name}: ${list.length} headers of ${SIZE / 1000} KB, the slowest ${worst[0].toFixed(1)} ms (${worst[1]})${slow.length ? `; over ${LIMIT_MS} ms: ${slow.join("; ")}` : ""}`);
}

await sweep("the payment reader", shapes, (h) => paymentIdentity(h));
await sweep("the payment reader, inside base64", shapes, (h) => paymentIdentity(btoa(h)));

for (const [name, read] of [["the MPP credential reader", decodeCredentialHeader], ["the Tempo credential reader", parseTempoCredential]]) await sweep(name, shapes, (h) => read(`Payment ${h}`));

const HEADERS = {
  "payment-signature": (v) => v, "x-payment": (v) => v, authorization: (v) => `Payment ${v}`, "Authorization": (v) => `Bearer ${v}`,
  "user-agent": (v) => `Mozilla/5.0 (compatible; ${v}`, accept: (v) => v, cookie: (v) => v, "x-pow-solution": (v) => v, "accept-payment": (v) => v, "x-forwarded-for": (v) => v, "signature-agent": (v) => v,
};
let asked = 0;
const verifyX402 = async () => { asked++; return false; };
const quiet = shapes.filter(([, v]) => !/^\s|\s$/.test(v)); // a header's outer spaces are not part of it

const gate = createTollbooth({ powSecret: "a-secret-of-more-than-thirty-two-characters", replayStore: "memory", payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", price: "0.01", mode: "all", verifyX402 });
const server = http.createServer({ maxHeaderSize: 256 * 1024 }, (req, res) => gate(req, res, () => res.end("page"))).listen(0, "127.0.0.1");
await once(server, "listening");
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const statuses = {};
const send = (name, value) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: server.address().port, path: "/page", agent, headers: { "user-agent": "GPTBot/1.0", [name]: value } }, (r) => { statuses[r.statusCode] = (statuses[r.statusCode] || 0) + 1; r.resume().on("end", () => resolve(r.statusCode)); }).on("error", reject));
for (const [name, wrap] of Object.entries(HEADERS)) await sweep(`Node gate, ${name}`, quiet, (v) => send(name, wrap(v)));
ok(asked > 100, `the payment headers were read, not turned away (${asked} reached the payment check; ${JSON.stringify(statuses)})`);
agent.destroy(); server.close();

const edge = createEdgeTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", secret: "a-secret-of-more-than-thirty-two-characters", mode: "all", verifyX402 });
const handler = typeof edge === "function" ? edge : edge.handle ?? edge.fetch;
for (const [name, wrap] of Object.entries(HEADERS)) await sweep(`edge gate, ${name}`, quiet, (v) => handler(new Request("https://shop.example/page", { headers: { "user-agent": "GPTBot/1.0", [name]: wrap(v) } })));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
