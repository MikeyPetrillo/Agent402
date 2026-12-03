// Offline: the route references the discovery self-consistency check reads out
// of our agent-facing text (scripts/lib/self-consistency-refs.js), and the
// verdict line it prints for each one.
//
// The class: a path followed by sentence punctuation ("instead of /mcp: the
// app", "sold at https://host/credits: Authorization ...") was read with the
// punctuation attached, graded as a route that does not exist, and printed as
// a failure whose message said the route "is registered".
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { referencedPaths, checkSurfaceRoutes, cleanPath } from "./lib/self-consistency-refs.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

const BASE = "https://agent402.tools";
const REGISTERED = new Set(["/credits", "/mcp", "/mcp/credits", "/api/credits/balance", "/api/x/:id", "/llms.txt"]);
const exists = async (p) => REGISTERED.has(p);

// The two lines the live check failed on (issue #2106), word for word in shape.
const text = [
  `packs are sold by card at ${BASE}/credits: Authorization: Bearer a402_<key> on any paid HTTP route`,
  "add this address as the connector instead of /mcp: the app asks you to sign in with your email",
  `connector: ${BASE}/mcp/credits; balance at ${BASE}/api/credits/balance.`,
].join("\n");
const refs = referencedPaths(text, BASE);
ok(refs.has("/credits"), "an absolute URL followed by a colon names /credits");
ok(refs.has("/mcp"), "a bare path followed by a colon names /mcp");
ok(refs.has("/mcp/credits") && refs.has("/api/credits/balance"), "a semicolon or period after a path is not part of it");
ok(![...refs].some((p) => /[.,:;!?)\]'"`]$/.test(p)), `no extracted path ends in punctuation (${[...refs].join(" ")})`);

const results = await checkSurfaceRoutes("get_payment_info", text, BASE, exists);
ok(results.length === 4 && results.every((r) => r.ok), "every route that text names is registered, so the surface passes");

// Punctuation forms, one cleaner for both the absolute and the bare form.
for (const [raw, want] of [
  ["/mcp:", "/mcp"], ["/mcp,", "/mcp"], ["/mcp)", "/mcp"], ["/mcp.", "/mcp"], ["/mcp).", "/mcp"],
  ["/mcp;", "/mcp"], ["/mcp?", "/mcp"], ["/llms.txt:", "/llms.txt"], ["/llms.txt.", "/llms.txt"],
  ["/api/extract.body", "/api/extract"], ["/api/x/:id", "/api/x/:id"], ["/api/x/:id:", "/api/x/:id"], ["/api/extract:.Then", "/api/extract"],
]) ok(cleanPath(raw) === want, `cleanPath(${JSON.stringify(raw)}) is ${want} (got ${cleanPath(raw)})`);
for (const [form, t] of [["absolute", `see ${BASE}/mcp: here`], ["bare", "see /mcp: here"], ["paren", "(see /mcp)"], ["backtick", "`/mcp`:"]]) {
  ok([...referencedPaths(t, BASE)].join() === "/mcp", `${form} form reads /mcp`);
}

// An unregistered route still fails, and its message says so.
const bad = await checkSurfaceRoutes("get_payment_info", `then open ${BASE}/nope: and /mcp: next`, BASE, async (p) => p === "/mcp");
const nope = bad.find((r) => r.path === "/nope");
ok(nope && !nope.ok, "an unregistered /nope: is graded missing (as /nope)");
ok(nope && /which is not registered/.test(nope.message) && !/which is registered/.test(nope.message), `its failure message says it is not registered: ${nope?.message}`);
ok(bad.find((r) => r.path === "/mcp")?.ok === true, "the registered /mcp beside it still passes");
ok(bad.find((r) => r.path === "/mcp")?.message.endsWith("which is registered"), "a passing line reads registered");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
