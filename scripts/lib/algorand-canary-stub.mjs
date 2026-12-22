// Loaded with `--import` by scripts/test-algorand-canary-run.js: every request
// scripts/algorand-rail-canary.js makes is answered here, and one this file
// does not know throws, so the real script runs whole with no network and no
// money. CANARY_STUB names the scenario:
//   ok        both chain nodes answer
//   switch    the first node starts refusing after the first tool is bought
//   refused   both nodes refuse from the start
//   late      both nodes start refusing after the first tool is bought
//   offline   neither node can be reached
import algosdk from "algosdk";
const SCENARIO = process.env.CANARY_STUB;
const GENESIS = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const PAYTO = algosdk.generateAccount().addr.toString();
const NODES = ["mainnet-api.4160.nodely.dev", "backup.example"];
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refusing = new Set(SCENARIO === "refused" ? NODES : []);
const paid = [], via = [];
let round = 50_000_000;
const tools = ["t1", "t2", "t3"].map((slug) => ({ slug, method: "GET", path: `/api/${slug}`, price: "$0.01" }));
tools.push({ slug: "keyed", method: "POST", path: "/api/keyed", price: "$0.25", paymentMethods: ["credits"] });
const challenge = (slug) => Buffer.from(JSON.stringify({x402Version:2,accepts:[{scheme:"exact",network:"algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k",asset:"31566704",amount:"10000",payTo:PAYTO,maxTimeoutSeconds:300,extra:{name:"USDC",decimals:6}}],resource:{url:`https://agent402.tools/api/${slug}`}})).toString("base64");
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url || input.href), host = url.host, path = url.pathname;
  // The second node is reached under a path; asked at its root it knows no network.
  if (host === NODES[1] && !path.startsWith("/algorand/stub-node-key-000/v2/")) return json({ message: "Network not found" }, 400);
  if (NODES.includes(host)) {
    if (path.includes("/assets/")) return json({ "asset-holding": { amount: 99e6 } });
    if (SCENARIO === "offline") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    if (refusing.has(host)) return json({ message: `Forbidden: ${path} is over its plan` }, 403);
    if (path.includes("/transactions/params")) { via.push(NODES.indexOf(host)); return json({ "consensus-version": "future", fee: 0, "genesis-hash": GENESIS, "genesis-id": "mainnet-v1.0", "last-round": round++, "min-fee": 1000 }); }
  }
  if (host === "agent402.tools") {
    if (path === "/api/pricing") return json({ tools });
    if (path === "/api/rails") return json({});
    if (path === "/openapi.json") return json({ paths: {} });
    const slug = path.split("/").pop(), headers = new Headers(init?.headers || {});
    if (!(headers.get("payment-signature") || headers.get("x-payment"))) return json({}, 402, { "payment-required": challenge(slug) });
    paid.push(slug);
    if (SCENARIO === "switch") refusing.add(NODES[0]);
    if (SCENARIO === "late") NODES.forEach((n) => refusing.add(n));
    return json({ ok: 1 }, 200, { "payment-response": Buffer.from(JSON.stringify({ transaction: "T" })).toString("base64") });
  }
  throw new Error(`the stub does not answer ${host}${path}`);
};
process.on("exit", () => console.log(`#stub ${JSON.stringify({ paid, via: [...new Set(via)] })}`));
