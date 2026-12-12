// The prompt-size rule the real-install test applies to OpenClaw's real agent
// turn (scripts/lib/openclaw-prompt.js), read offline. The rule is that auto's
// cap is under the prompt and setup's threshold and the primary's cap are over
// it; a release that sends a smaller prompt passes while that holds (2026.12.9
// sent 36,493 chars, failing the earlier fixed 40k floor with the invariant
// intact), and each control breaks one side of it.
//   node scripts/test-openclaw-prompt-verdict.js
import { judgePromptSize } from "./lib/openclaw-prompt.js";
import { readFileSync } from "node:fs";
import { OPENCLAW_MIN_INPUT_CHARS } from "../openclaw/models.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const caps = { autoMaxInputChars: 16_000, minInputChars: OPENCLAW_MIN_INPUT_CHARS, primaryMaxInputChars: 200_000 };

ok(judgePromptSize({ promptChars: 36_493, ...caps }).pass, "2026.12.9's 36,493-char turn passes: over auto's cap, under setup's threshold");
ok(judgePromptSize({ promptChars: 70_000, ...caps }).pass, "2026.7.1's ~70k-char turn passes");
// Controls: each side of the invariant broken alone fails.
const small = judgePromptSize({ promptChars: 15_000, ...caps });
ok(!small.pass && /auto could be primary/.test(small.verdict), "control: a prompt that fits auto's cap fails and says auto could be primary");
ok(!judgePromptSize({ promptChars: 16_000, ...caps }).pass, "control: a prompt exactly at auto's cap fails (auto holds it)");
ok(judgePromptSize({ promptChars: 16_001, ...caps }).pass, "control: one char over auto's cap passes");
const big = judgePromptSize({ promptChars: OPENCLAW_MIN_INPUT_CHARS + 1, ...caps });
ok(!big.pass && /setup's/.test(big.verdict), "control: a prompt over setup's threshold fails (setup could choose a primary that overflows)");
ok(!judgePromptSize({ promptChars: 50_000, ...caps, primaryMaxInputChars: 40_000 }).pass, "control: a prompt over the primary's own cap fails");
ok(!judgePromptSize({ promptChars: 0, ...caps }).pass && !judgePromptSize({ promptChars: 36_000, ...caps, autoMaxInputChars: undefined }).pass, "control: an unreadable size or cap fails, never passes by default");

// The real-install test reads the rule from this module, with auto's cap from
// the catalog it served, and carries no fixed size floor of its own.
const real = readFileSync(new URL("../openclaw/test-real-install.js", import.meta.url), "utf8");
ok(/import \{ judgePromptSize \} from "\.\.\/scripts\/lib\/openclaw-prompt\.js"/.test(real) && /judgePromptSize\(\{/.test(real), "test-real-install.js judges the turn with judgePromptSize");
ok(/v1-chat-auto/.test(real) && /autoMaxInputChars:/.test(real), "test-real-install.js reads auto's cap from the catalog it served");
ok(!/chars > \d/.test(real), "test-real-install.js carries no fixed prompt-size floor");

// The package README states no fixed size for OpenClaw's prompt: the size
// changes between OpenClaw releases (36,493 chars in 2026.12.9, about 70k in
// 2026.7.1), and the rule above is what holds. Its sentence about the prompt
// carries no figure, and no line gives a character count or an approximate
// "Nk" size.
export function readmePromptSizeFindings(text) {
  const flat = String(text).replace(/\s+/g, " ");
  const found = [];
  const m = /OpenClaw sends (.*?) before your first word/.exec(flat);
  if (!m) found.push("the sentence on what OpenClaw sends before your first word is missing");
  else if (/\d/.test(m[1])) found.push(`it states a size: "${m[1]}"`);
  for (const x of flat.matchAll(/\b\d[\d,.]*\s*k?\s*(?:chars|characters)\b|(?:roughly|about|around|nearly|over|~)\s*\d[\d,.]*\s*k\b/gi)) found.push(`a fixed size: "${x[0]}"`);
  return found;
}
const readme = readFileSync(new URL("../openclaw/README.md", import.meta.url), "utf8");
const findings = readmePromptSizeFindings(readme);
ok(findings.length === 0, `openclaw/README.md states no fixed prompt size${findings.length ? `: ${findings.join("; ")}` : ""}`);
const planted = readme.replace("OpenClaw sends tens of thousands of", "OpenClaw sends roughly 70k");
ok(planted !== readme && readmePromptSizeFindings(planted).length > 0, "control: the README with \"roughly 70k\" put back fails");
ok(readmePromptSizeFindings(readme.replace("OpenClaw sends tens of thousands of\ncharacters", "OpenClaw sends 36,493\ncharacters")).length > 0 || readmePromptSizeFindings(readme.replace(/OpenClaw sends tens of thousands of\s+characters/, "OpenClaw sends 36,493 characters")).length > 0, "control: an exact character count fails");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
