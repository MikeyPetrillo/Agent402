// The hero tools' opening words (src/hero-descriptions.js).
//
//   - a lead is added in front and nothing of the description is cut;
//   - the AI voice sentence (src/ai-voice.js) still opens a voice tool's;
//   - applying twice adds the lead once;
//   - every lead opens with a noun phrase, carries one "Use when" line, repeats
//     no word more than twice (no keyword stuffing) and keeps to US spelling
//     and no em dash; a model-backed tool's lead says model-backed;
//   - on a booted catalog every hero is listed, /api/pricing serves the lead
//     first and the tool's own text after it, and a tool that is not a hero
//     is served exactly as its kit writes it.
//
//   node scripts/test-hero-descriptions.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

const { HERO_LEADS, heroLeadText, withHeroLead, applyHeroLeads } = await import("../src/hero-descriptions.js");
const { AI_VOICE_SENTENCE } = await import("../src/ai-voice.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

ok(Object.keys(HERO_LEADS).length >= 15 && Object.keys(HERO_LEADS).length <= 25, `about twenty heroes (${Object.keys(HERO_LEADS).length})`);
for (const [slug, h] of Object.entries(HERO_LEADS)) {
  const text = heroLeadText(slug);
  ok(/^[A-Z]/.test(h.lead) && h.lead.endsWith(".") && !/^(The|A|An|Checked|Extract|Return|Run|Convert|Current)\b/.test(h.lead), `${slug}: the lead opens with the searched noun ("${h.lead.slice(0, 40)}")`);
  ok((text.match(/Use when /g) || []).length === 1, `${slug}: one "Use when" line`);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) || [];
  const counts = new Map();
  for (const w of words) if (w.length > 3) counts.set(w, (counts.get(w) || 0) + 1);
  const stuffed = [...counts.entries()].filter(([, n]) => n > 2);
  ok(!stuffed.length, `${slug}: no word repeated more than twice${stuffed.length ? ` (${stuffed.map(([w]) => w).join(", ")})` : ""}`);
  ok(!text.includes("—") && !/\b(colour|behaviour|organis|licence)\b/i.test(text), `${slug}: no em dash, US spelling`);
}
{
  const d = "Current weather conditions for any location on Earth.";
  const out = withHeroLead("weather-current", d);
  ok(out.startsWith(heroLeadText("weather-current")) && out.endsWith(d) && out.length > d.length, "the lead is added in front and the description follows whole");
  ok(withHeroLead("weather-current", out) === out, "applying twice adds the lead once");
  ok(withHeroLead("not-a-hero", d) === d, "a tool that is not a hero is unchanged");
  const v = `${AI_VOICE_SENTENCE} Convert text to speech.`;
  const vo = withHeroLead("tts", v);
  ok(vo.startsWith(`${AI_VOICE_SENTENCE} ${heroLeadText("tts")}`) && vo.endsWith("Convert text to speech."), "the AI voice sentence still opens a voice tool's description");
  const defs = [{ slug: "search", description: "Live web search." }, { slug: "other", description: "x" }, { slug: "dns" }];
  const changed = applyHeroLeads(defs);
  ok(changed.join(",") === "search" && defs[1].description === "x" && defs[2].description === undefined, "applyHeroLeads changes only heroes with a description");
}

const srv = await bootServer({ env: { FREE_MODE: "true" }, stores: "hero-descriptions" });
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const by = new Map(pricing.endpoints.map((e) => [e.slug, e]));
  for (const slug of Object.keys(HERO_LEADS)) {
    const e = by.get(slug);
    ok(!!e, `${slug} is in the catalog`);
    if (!e) continue;
    const lead = heroLeadText(slug);
    const d = e.description;
    ok(d.startsWith(lead) || d.startsWith(`${AI_VOICE_SENTENCE} ${lead}`), `${slug}: /api/pricing serves the lead first`);
    ok(d.split(lead).length === 2, `${slug}: the lead appears once`);
    if (e.modelBacked) ok(/model-backed/i.test(HERO_LEADS[slug].lead), `${slug}: a model-backed tool's lead says model-backed`);
  }
  const extract = by.get("extract");
  ok(extract && extract.description.includes("Extract the main article content from any public URL as clean markdown."), "a hero's own text follows the lead unchanged");
  // The lead says when to use render; its own text does not say the same case a second time.
  const render = by.get("render");
  ok(render && (render.description.match(/empty shell/g) || []).length === 1 && render.description.includes("is read without the browser"), "render: the use case (a plain fetch returns an empty shell) is stated once, and the rest of its text follows");
  const ctl = by.get("csv-to-json");
  ok(ctl && !Object.values(HERO_LEADS).some((h) => ctl.description.includes(h.lead)), "CONTROL: a tool that is not a hero carries no lead");
} finally {
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
