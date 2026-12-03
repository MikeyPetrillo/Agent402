#!/usr/bin/env node
// The AI-assistant referrer list (src/ai-referrers.js), offline.
//
//   node scripts/test-ai-referrers.js
//
//   - an assistant is matched by its exact host (or www.), never a look-alike
//     or a subdomain, and only its name comes back
//   - the browser copy (assets/js/referrer-class.js) carries the same list
//     and classifies document.referrer the same way, storing and sending nothing
//   - both page counters read it only after consent, by name only, and the
//     shell loads it before them
//   - the paid-route funnel's "assistant" class reads the same list
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { AI_ASSISTANT_HOSTS, aiAssistantOfHost, aiAssistantOfUrl } from "../src/ai-referrers.js";
import { referrerClassOf } from "../src/funnel-sources.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// ---- the module ----------------------------------------------------------------
ok(aiAssistantOfUrl("https://chatgpt.com/c/123?x=1") === "chatgpt", "chatgpt.com reads chatgpt");
ok(aiAssistantOfUrl("https://claude.ai/chat/abc") === "claude", "claude.ai reads claude");
ok(aiAssistantOfUrl("https://www.perplexity.ai/search?q=x402") === "perplexity", "www. is the same host");
ok(aiAssistantOfUrl("https://gemini.google.com/app") === "gemini", "gemini.google.com reads gemini");
ok(aiAssistantOfUrl("https://copilot.microsoft.com/") === "copilot", "copilot.microsoft.com reads copilot");
for (const bad of ["https://chatgpt.com.evil.example/", "https://evilchatgpt.com/", "https://x.claude.ai/", "https://www.google.com/search?q=claude", "javascript:alert(1)", "ftp://claude.ai/", "not a url", "", null, 7, { toString: () => "https://claude.ai/" }]) {
  ok(aiAssistantOfUrl(bad) === null, `not an assistant: ${JSON.stringify(bad)}`);
}
ok(aiAssistantOfHost("constructor") === null && aiAssistantOfHost("__proto__") === null, "an inherited key is no assistant");
ok(Object.values(AI_ASSISTANT_HOSTS).every((n) => /^[a-z][a-z-]{1,19}$/.test(n)), "every name is a short lower-case word");
ok(Object.keys(AI_ASSISTANT_HOSTS).every((h) => h === h.toLowerCase() && !h.startsWith("www.") && /^[a-z0-9.-]+$/.test(h)), "every host is lower case, bare and plain");

// ---- the browser copy ----------------------------------------------------------
const BROWSER = readFileSync(new URL("../assets/js/referrer-class.js", import.meta.url), "utf8");
const classify = (referrer) => {
  const sandbox = { document: { referrer }, URL };
  sandbox.window = sandbox;
  vm.runInNewContext(BROWSER, sandbox, { filename: "referrer-class.js" });
  return sandbox.a402ReferrerClass();
};
{
  const sandbox = { document: { referrer: "" }, URL };
  sandbox.window = sandbox;
  vm.runInNewContext(BROWSER.replace("window.a402ReferrerClass =", "window.__hosts = HOSTS; window.a402ReferrerClass ="), sandbox);
  ok(JSON.stringify(Object.entries(sandbox.__hosts).sort()) === JSON.stringify(Object.entries(AI_ASSISTANT_HOSTS).sort()), "the browser file carries exactly the module's list");
}
for (const ref of ["https://chatgpt.com/c/1", "https://www.claude.ai/", "https://gemini.google.com/app", "https://chatgpt.com.evil.example/", "https://www.google.com/", "", "garbage"]) {
  ok(classify(ref) === (aiAssistantOfUrl(ref) || ""), `the browser reads ${JSON.stringify(ref)} as the module does`);
}
ok(!/localStorage|sessionStorage|document\.cookie|fetch\(|XMLHttpRequest|sendBeacon/.test(BROWSER), "the browser file stores and sends nothing");

// ---- the counters and the shell ------------------------------------------------
const PH = readFileSync(new URL("../assets/js/posthog-loader.js", import.meta.url), "utf8");
const GA = readFileSync(new URL("../assets/js/ga-loader.js", import.meta.url), "utf8");
const phGrant = PH.indexOf("consent.whenGranted(");
const phReg = PH.indexOf('posthog.register({ referrer_class: "ai_assistant", ai_assistant: assistant })');
ok(phGrant > 0 && phReg > phGrant, "PostHog registers the assistant's name only inside the consent grant");
const gaLoad = GA.indexOf("function load()");
const gaSet = GA.indexOf('config.referrer_class = "ai_assistant"; config.ai_assistant = assistant;');
ok(gaLoad > 0 && gaSet > gaLoad && gaSet < GA.indexOf('gtag("config", cfg.id, config)'), "Google Analytics sets the parameters inside its consented load, before its config call");
{
  process.env.POSTHOG_API_KEY = "phc_test";
  process.env.GA_MEASUREMENT_ID = "G-TEST1234";
  const { analyticsSnippets } = await import("../src/ledger-chrome.js");
  const html = analyticsSnippets("https://agent402.tools", "https://agent402.tools/");
  const order = ["analytics-consent.js", "referrer-class.js", "posthog-loader.js", "ga-loader.js"].map((f) => html.indexOf(f));
  ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `the shell loads the referrer class after consent and before both counters (${order})`);
  delete process.env.POSTHOG_API_KEY; delete process.env.GA_MEASUREMENT_ID;
  ok(analyticsSnippets("https://agent402.tools", "https://agent402.tools/") === "", "no counter configured, no referrer class either");
}

// ---- the funnel ----------------------------------------------------------------
ok(referrerClassOf("https://gemini.google.com/app") === "assistant", "the funnel reads gemini.google.com as an assistant, not a search engine");
ok(referrerClassOf("https://chat.openai.com/") === "assistant" && referrerClassOf("https://openai.com/") === "other", "the funnel's assistant class is the exact host list");
ok(referrerClassOf("https://www.google.com/search?q=x") === "search", "a search engine still reads search");

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
