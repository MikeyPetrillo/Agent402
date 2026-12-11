// /integrations/<slug> for coding agents that take a custom model base URL:
// one setup page per agent, each pointing it at the agent402-model-provider
// proxy (openclaw/), which runs on the user's machine and pays each model call
// from a local spending wallet over x402.
//
// The list of agents, their names and one-line copy are in
// src/platform-integrations.js (the integrations index, the sitemaps and
// /llms.txt read it); this module holds each page's setup. Every config key a
// page prints is the agent's own documented one, from the page linked as
// `docs` (read 2026-12-10). A harness is named only as what the proxy works
// with (nominative use), with its owner's mark notice under the H1.
//
// What the pages say about the proxy is the package's own behavior: the wires
// it serves (proxy.js), the "default" model alias, the caps and their flags
// (spend.js, cli.js). The cap defaults are pinned against the package by
// scripts/test-coding-harness-pages.js. The pages carry no style attribute:
// every rule is a class in HARNESS_CSS.
import { siteOrgRef } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { failedCallFootnote } from "./settlement-footnote.js";
import { PLATFORM_INTEGRATIONS } from "./platform-integrations.js";
import { articleDates } from "./page-dates.js";
import { CLAUDE_CODE_MARK_NOTICE, CODEX_MARK_NOTICE, AIDER_NAME_NOTICE, OPENCODE_NAME_NOTICE } from "./mark-notices.js";

export const PROVIDER_PACKAGE = "agent402-model-provider";
// The package's defaults, as its own constants state them (openclaw/spend.js
// DEFAULT_MAX_PER_CALL_USD, openclaw/index.js DEFAULT_DAILY_LIMIT_USD and
// DEFAULT_PORT in openclaw/provider.js); the page test reads both sides.
export const PROXY_DEFAULTS = Object.freeze({ perCallUsd: 5, dailyUsd: 10, port: 8412 });
const LOCAL = `http://127.0.0.1:${PROXY_DEFAULTS.port}`;

// Per agent: the wire it speaks, the steps that point it at the proxy and the
// documentation page those steps follow.
const HARNESS_SETUP = Object.freeze({
  "claude-code": {
    notice: CLAUDE_CODE_MARK_NOTICE,
    wire: "Anthropic Messages",
    docs: "https://code.claude.com/docs/en/llm-gateway-connect",
    docsLabel: "Connect Claude Code to an LLM gateway",
    steps: [
      { p: "In the shell you start it from, set the base URL to the proxy and a gateway token. The proxy reads no credential and never forwards one; the token only has to be set, so Claude Code sends it in place of a saved login.", code: `export ANTHROPIC_BASE_URL=${LOCAL}\nexport ANTHROPIC_AUTH_TOKEN=agent402-local\nclaude` },
      { p: "To keep it for every session, put the same two values in the env block of your user settings file, ~/.claude/settings.json:", code: `{\n  "env": {\n    "ANTHROPIC_BASE_URL": "${LOCAL}",\n    "ANTHROPIC_AUTH_TOKEN": "agent402-local"\n  }\n}` },
      { p: "Run /status in Claude Code: the Anthropic base URL line shows the proxy. Claude Code names its own Claude model ids; the proxy sends each call to the gateway's metered Messages route, which serves the Claude ids listed at /v1/models." },
    ],
  },
  "codex-cli": {
    notice: CODEX_MARK_NOTICE,
    wire: "OpenAI Responses",
    docs: "https://learn.chatgpt.com/docs/config-file/config-advanced",
    docsLabel: "Codex advanced configuration",
    steps: [
      { p: "Codex speaks the Responses wire, which the proxy serves at /v1/responses. Add a model provider to the user file ~/.codex/config.toml (a project's .codex/config.toml cannot set providers):", code: `model = "default"\nmodel_provider = "agent402"\n\n[model_providers.agent402]\nname = "Agent402"\nbase_url = "${LOCAL}/v1"\nwire_api = "responses"` },
      { p: "Then run codex as usual. The model \"default\" is the proxy's alias for the gateway's default metered model; any id from the proxy's /v1/models works in its place. The gateway's Responses route serves function tools; server-side tools are not served there." },
    ],
  },
  aider: {
    notice: AIDER_NAME_NOTICE,
    wire: "OpenAI chat completions",
    docs: "https://aider.chat/docs/llms/openai-compat.html",
    docsLabel: "Aider with an OpenAI compatible API",
    steps: [
      { p: "Point Aider's OpenAI compatible endpoint at the proxy. The key only has to be set; the proxy reads none. Aider takes the model with an openai/ prefix:", code: `export OPENAI_API_BASE=${LOCAL}/v1\nexport OPENAI_API_KEY=agent402-local\naider --model openai/default` },
      { p: "The model \"default\" is the proxy's alias for the gateway's default metered model; any id from the proxy's /v1/models works in its place, after the same openai/ prefix." },
    ],
  },
  opencode: {
    notice: OPENCODE_NAME_NOTICE,
    wire: "OpenAI chat completions",
    docs: "https://opencode.ai/docs/providers/",
    docsLabel: "OpenCode providers",
    steps: [
      { p: "Add a provider on the OpenAI compatible runtime to ~/.config/opencode/opencode.json (or a project's opencode.json), and make its model the default:", code: `{\n  "$schema": "https://opencode.ai/config.json",\n  "providers": {\n    "agent402": {\n      "name": "Agent402",\n      "package": "@opencode/ai/providers/openai-compatible",\n      "settings": { "baseURL": "${LOCAL}/v1" },\n      "models": { "default": { "name": "Agent402 default" } }\n    }\n  },\n  "model": "agent402/default"\n}` },
      { p: "The model \"default\" is the proxy's alias for the gateway's default metered model; add any id from the proxy's /v1/models to the models map to choose another." },
    ],
  },
});

export const CODING_HARNESS_SLUGS = Object.freeze(Object.keys(HARNESS_SETUP));
export const isCodingHarnessSlug = (slug) => Object.prototype.hasOwnProperty.call(HARNESS_SETUP, String(slug || ""));

export const HARNESS_CSS = `
.hp-wrap{max-width:980px;margin:0 auto;padding:50px 30px 64px;}
.hp-h1{font-family:var(--font-display);font-weight:400;letter-spacing:-.01em;font-size:var(--fs-4xl);line-height:1.02;margin:0 0 10px;}
.hp-notice{color:var(--faint);font-size:var(--fs-xs);margin:0 0 18px;max-width:760px;}
.hp-lead{color:var(--muted);font-size:var(--fs-lg);line-height:1.7;margin:0 0 34px;max-width:760px;}
.hp-sec{margin-bottom:34px;}
.hp-h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 12px;}
.hp-p{color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 14px;max-width:760px;}
.hp-list{list-style:none;padding:0;margin:0;}
.hp-li{color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 8px;}
.hp-a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);}
.hp-code{font-family:var(--font-mono);font-size:var(--fs-code-inline);}
.hp-wrap .ml-code{margin:0 0 14px;}
`;

const code = (s) => `<code class="hp-code">${esc(s)}</code>`;
const pre = (text) => codeBlock(text);
const para = (text) => `<p class="hp-p">${esc(text)}</p>`;
const link = (href, label, external = false) => `<a href="${esc(href)}"${external ? ' rel="noopener"' : ""} class="hp-a">${esc(label)}</a>`;

/** The page for one coding agent, or null for any other slug. */
export function codingHarnessPage(baseUrl, slug) {
  const setup = isCodingHarnessSlug(slug) ? HARNESS_SETUP[slug] : null;
  const platform = PLATFORM_INTEGRATIONS.find((p) => p.slug === slug);
  if (!setup || !platform) return null;
  const path = `/integrations/${slug}`;
  const canonical = `${baseUrl}${path}`;
  const title = `Agent402 models in ${platform.name}, paid per call`;
  const description = `Use Agent402's metered model routes from ${platform.name}. A local proxy pays each call in USDC over x402 from a spending wallet it creates, under a per-call and a daily cap.`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Integrations", "/integrations"], [platform.name, path]]);
  const pageLd = { "@context": "https://schema.org", "@type": "TechArticle", headline: title, description, url: canonical, author: siteOrgRef(baseUrl) };
  const steps = setup.steps.map((s) => `${para(s.p)}${s.code ? pre(s.code) : ""}`).join("\n");

  const body = `
  <div class="hp-wrap ml-col">
    ${crumbs.nav}
    <h1 class="hp-h1">Agent402 models in ${esc(platform.name)}</h1>
    <p class="hp-notice ml-mark-notice">${esc(setup.notice)}</p>
    <p class="hp-lead">${esc(`${platform.name} takes a custom ${setup.wire} base URL. Point it at ${PROVIDER_PACKAGE}, a proxy on your own machine: it pays each model call to Agent402's metered routes in USDC over x402, from a spending wallet it creates on first run, under a per-call and a daily cap.`)}</p>

    <section id="start" class="hp-sec">
      <h2 class="hp-h2">Start the proxy</h2>
      ${para("Install it with its wallet packages in one folder and start it from there:")}
      ${pre(`mkdir -p ~/agent402 && cd ~/agent402\nnpm i ${PROVIDER_PACKAGE} @x402/fetch @x402/evm viem\nnpx ${PROVIDER_PACKAGE} start`)}
      ${para(`On first run it generates a new spending key on this machine, stores it with file mode 0600 in your config directory (~/.config/agent402/wallet.key; AGENT402_HOME moves it) and prints the wallet's address. It never asks for an existing key. Send that address a small USDC balance on Base; every call is paid from it. The proxy listens on ${LOCAL} (loopback only) and refuses requests from a browser page, so only programs on this machine reach it. Requires Node.js 22 or later.`)}
    </section>

    <section id="connect" class="hp-sec">
      <h2 class="hp-h2">Point ${esc(platform.name)} at it</h2>
      ${steps}
      <p class="hp-p">These keys follow ${link(setup.docs, setup.docsLabel, true)}.</p>
    </section>

    <section id="caps" class="hp-sec">
      <h2 class="hp-h2">Spending caps</h2>
      ${para(`The proxy holds every payment to a per-call cap (default $${PROXY_DEFAULTS.perCallUsd}) and a daily cap (default $${PROXY_DEFAULTS.dailyUsd} per UTC day), checked on the amount the wallet signs before the payment leaves the machine. A call over either cap is answered with a 402 that names the cap, and nothing is paid. Set them when you start it:`)}
      ${pre(`npx ${PROVIDER_PACKAGE} start --max-per-call 0.5 --daily-limit 3`)}
      ${para("0 or off removes a cap. The day's total counts every payment signed, so it reads at or above what settles. The wallet's balance is the last bound: the proxy spends only what you sent it.")}
    </section>

    <section id="cost" class="hp-sec">
      <h2 class="hp-h2">What a call costs</h2>
      <p class="hp-p">The metered routes are model-backed: each answer comes from the model the call names. Each call is priced from its own request, input and requested output, and paid when it is made; the floor and the models are on ${link("/pricing", "pricing")} and in the proxy's ${code("/v1/models")}. A coding agent sends its whole context on every turn, so a long session pays for each turn it takes.</p>
      ${para(failedCallFootnote())}
    </section>

    <section class="hp-sec">
      <h2 class="hp-h2">Links</h2>
      <ul class="hp-list">
        <li class="hp-li">${link("/integrations/openclaw", `${PROVIDER_PACKAGE}: the package, its commands and its OpenClaw plugin`)}</li>
        <li class="hp-li">${link(setup.docs, setup.docsLabel, true)}</li>
        <li class="hp-li">${link("/how-to-pay", "How to pay")}</li>
        <li class="hp-li">${link("/integrations", "All integrations")}</li>
      </ul>
    </section>
  </div>
  ${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "__none__", jsonLd: [crumbs.ld, pageLd], extraCss: HARNESS_CSS, body, article: articleDates(path) });
}
