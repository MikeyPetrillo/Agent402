// Our EU and UK data protection representatives (src/privacy-representatives.js):
// /privacy and /dpa print each one only while its setting is set (never a
// placeholder), escaped; the printed date moves to its "since" once reached;
// the operator view of /api/gateway-status reads attention while either is
// unset and the public view carries no word for it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { stripTags } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const R = await import("../src/privacy-representatives.js");
const { privacyPage } = await import("../src/privacy.js");
const { dpaPage } = await import("../src/dpa.js");
const BASE = "https://agent402.tools";
// The pages' reading text: style and script blocks (the shell's CSS comments) are not copy.
const text = (html) => stripTags(html.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, " "), "").replace(/\s+/g, " ");
const EU = { name: "Example EU Rep Ltd", address: "1 Example Street, Dublin, Ireland", email: "eu-rep@example.com", since: "2026-12-20" };
const UK = { name: "Example UK Rep Ltd", address: "2 Example Road, London, United Kingdom", email: "uk-rep@example.com" };
const KEYS = ["PRIVACY_EU_REPRESENTATIVE", "PRIVACY_UK_REPRESENTATIVE"];
const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const setEnv = (eu, uk) => {
  if (eu === null) delete process.env.PRIVACY_EU_REPRESENTATIVE; else process.env.PRIVACY_EU_REPRESENTATIVE = eu;
  if (uk === null) delete process.env.PRIVACY_UK_REPRESENTATIVE; else process.env.PRIVACY_UK_REPRESENTATIVE = uk;
};

// Unset: nothing about a representative, and the word reads attention.
setEnv(null, null);
{
  const p = text(privacyPage(BASE)), d = text(dpaPage(BASE));
  ok(!/representative/i.test(p) && !/representative/i.test(d), "unset: neither page says anything about a representative");
  ok(!/placeholder|to be appointed|TBD|\{name\}/i.test(p + d), "unset: no placeholder text");
  const st = R.privacyRepresentativesStatus();
  ok(st.status === "attention" && st.missing.join() === "eu,uk", "unset: the operator word reads attention and names both");
}
// Set: both lines print, escaped, on both pages.
setEnv(JSON.stringify(EU), Buffer.from(JSON.stringify(UK)).toString("base64"));
{
  const p = text(privacyPage(BASE)), d = text(dpaPage(BASE));
  for (const [where, r] of [["the European Union", EU], ["the United Kingdom", UK]]) {
    const line = `Our representative in ${where} is ${r.name}, ${r.address}, ${r.email}.`;
    ok(p.includes(line), `set: /privacy names the representative in ${where}`);
    ok(d.includes(line), `set: /dpa names the representative in ${where}`);
  }
  ok(R.privacyRepresentativesStatus().status === "ok", "set: the operator word reads ok");
  ok(/Your rights[\s\S]*Our representative in the European Union/.test(p), "the lines sit in Your rights");
}
// One set: only that one prints; the word still reads attention.
setEnv(JSON.stringify(EU), null);
{
  const p = text(privacyPage(BASE));
  ok(p.includes("Our representative in the European Union") && !p.includes("Our representative in the United Kingdom"), "one set: only that representative prints");
  const st = R.privacyRepresentativesStatus();
  ok(st.status === "attention" && st.missing.join() === "uk", "one set: attention names the missing one");
}
// Unreadable or incomplete values print nothing and count as unset.
for (const bad of ["not json", JSON.stringify({ name: "X", address: "Y" }), JSON.stringify({ name: "X", address: "Y", email: "not-an-email" }), JSON.stringify(["x"])]) {
  ok(R.representativeOf(bad) === null, `an unreadable or incomplete value is unset (${bad.slice(0, 30)})`);
}
// Markup in a value is escaped, never rendered.
setEnv(JSON.stringify({ name: "<script>x</script>Rep", address: "A & B", email: "a@example.com" }), null);
{
  const html = privacyPage(BASE);
  ok(!html.includes("<script>x</script>") && html.includes("&lt;script&gt;x&lt;/script&gt;Rep") && html.includes("A &amp; B"), "a value's markup is escaped");
}
// The printed date moves to "since" once reached, never before.
setEnv(JSON.stringify(EU), JSON.stringify(UK));
{
  const page = "<p>last updated 2026-12-01.</p>";
  ok(R.withRepresentativesDate(page, process.env, "2026-12-10") === page, "before since: the date stays");
  ok(R.withRepresentativesDate(page, process.env, "2026-12-21").includes("last updated 2026-12-20."), "after since: the date moves to it");
  setEnv(null, null);
  ok(R.withRepresentativesDate(page, process.env, "2027-01-01") === page, "unset: the date never moves");
}
// The word is in the operator view only.
{
  const server = serverSource();
  ok(/\.\.\.\(full \? \{ privacyRepresentatives: privacyRepresentativesStatus\(\) \} : \{\}\)/.test(server), "the gateway-status word is in the operator view only");
}

for (const k of KEYS) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
