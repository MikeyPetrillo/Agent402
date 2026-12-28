// /start: one page that tells a newcomer which path to take in the app they
// already use, what they can do with no wallet, and how to fund a first wallet.
//
// Every install line is read from mcpInstallHints (src/mcp-flagship.js), the
// same object the connector's own instructions print, so a new connector URL
// or package version reaches this page with no edit here. Only apps with a
// path this server's own docs give step by step are listed (Claude desktop,
// Claude Code, Grok Build (formerly Cursor), whose card keeps the #cursor
// anchor so earlier links still land on it), plus the phone path: the same custom connector, added
// from the phone's browser and used in the Claude app. Its steps follow the
// app publisher's own connector documentation, and its first prompt runs a
// free tool, so a phone user sees the connection work with no wallet.
//
// Each offer reads the switch that sells it: the card report line only while
// the storefront is on (cardCheckoutOffered), the credits line only while
// credits are on sale (creditsSalesEnabled), and the credits connector address
// only while credits are on sale and the connector sign-in is on
// (creditsConnectorOn), and the Lightning line only while a Lightning wire is on
// (lightningFacts, src/lightning-pay-copy.js). Counts and prices come from the
// catalog and the product table at render time.
import { defaultPayerParagraph, LOCAL_WALLET_ID, TELEMETRY_OPT_OUT } from "./default-payer.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, jsSrc, ASSET_VERSION } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { mcpInstallHints, claudeCodeNpmCommand, ownMcpEnv, AGENT402_MCP_VERSION } from "./mcp-flagship.js";
import { isComputePayable } from "./pow.js";
import { creditsSalesEnabled, creditsConnectorOn, CREDITS_CONNECTOR_PATH, creditsPayPhrase, creditsPayPlain, creditsPayShort, creditsCryptoOn } from "./credits-sales.js";
import { SPEND_PATH } from "./credits-spend.js";
import { HUMAN_PRODUCTS, cardCheckoutOffered } from "./human-checkout.js";
import { cardReportPriceRange } from "./report-tiers.js";
import { BASE_NO_GAS_PLAIN } from "./base-no-gas.js";
import { WALLET_NEW_COMMAND, RECEIPTS_COMMAND } from "./get-a-wallet.js";
// The other chains and the first free call on the wallet path, each only while
// its switch is on: Solana while the offer names it (publicNetworks), Tempo
// while its MPP method is on (mppMethodsSummary), the first call while the
// allowance is on (src/buyer-offers-copy.js).
import { publicNetworks } from "./public-networks.js";
import { mppMethodsSummary } from "./mpp-offers.js";
import { firstCallLine } from "./buyer-offers-copy.js";
import { buyUsdcHtml } from "./onramp-offer.js";
import { CHAIN_PAGES } from "./market-page.js";
import { qrSvg } from "./qr-svg.js";
import { COMPANY_MAILBOXES } from "./company.js";
import { createHash } from "node:crypto";
import { FOR_YOU_LINE, PAY_BY_CARD_DOOR, CONNECTOR_SIGN_IN_LINE, FOLD_MARKER } from "./positioning.js";
import { proseHtml } from "./prose-html.js";
import { lightningFacts, LIGHTNING_PAGE_PATH } from "./lightning-pay-copy.js";

// The config files the app steps name (shown as code on the page).
const CURSOR_CONFIG = "~/.cursor/mcp.json";
const CODEX_CONFIG = "~/.codex/config.toml";
const OPENCODE_CONFIG = "~/.config/opencode/opencode.json";
export const START_PATH = "/start";
export const START_TITLE = "Start here";

const H2 = 'style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3h);"';
const H3 = 'style="font-family:var(--font-body);font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-2);"';
const P = 'style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:0 0 var(--sp-3);"';
const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';
const code = (s) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);">${esc(s)}</code>`;
// A config step says "add this agent402 entry under mcpServers", so its block is that entry alone.
const entry = (server) => `"agent402": ${JSON.stringify(server, null, 2)}`;
// A command wraps at its spaces only: each token is held whole (a browser
// would otherwise break after a hyphen, splitting --transport or -s). The
// copied text is unchanged.
// An address on its own, wider than a phone card, breaks before its last part.
// A token longer than a phone's line is not held: it breaks after its own marks (site-chrome.js).
const tok = (t) => (t.replace(/&(?:quot|amp|lt|gt|#39);/g, "'").length >= 32 ? t : `<span class="st-tok">${t}</span>`);
const tokens = (text) => (/^https:\/\/\S+\/\S+$/.test(text) ? text.replace(/^(.*\/)(.+)$/, (_, head, tail) => `${tok(head)}<wbr>${tok(tail)}`) : text.replace(/\S+/g, tok));
const block = (text, name, style = "margin:auto 0 0") => codeBlock(`<code>${tokens(esc(text))}</code>`, { html: true, name, wrap: true, style });

// The first prompt a new connection is checked with: it asks for one free tool
// (a slug on the free list, run by the hosted connector with no wallet;
// scripts/test-start-page.js runs it through a local /mcp).
export const START_FIRST_PROMPT = { slug: "hash", input: { text: "hello" }, text: "Use Agent402 to get the SHA-256 hash of the word hello." };
export const START_PHONE_ID = "phone";
export const START_NEW_HERE_ID = "new-here";
// The phone walkthrough (assets/media/, made by scripts/build-phone-walkthrough.js at this size).
export const START_VIDEO = { width: 390, height: 844, label: "Video of the phone steps on the Start here page", file: "phone-walkthrough" };
// The steps through card credits (the same script, CREDITS=on): shown while the connector takes credits.
export const START_CREDITS_VIDEO = { width: 390, height: 844, label: "Video: add Agent402 to Claude on a phone and ask for a photo", file: "phone-credits" };
// The menu path in the Claude desktop app and on claude.ai, as the app's own
// connector documentation gives it; /docs prints this step for both.
export const CONNECTOR_MENU_STEP = "In the sidebar, open Customize, then Connectors. Choose Add, then Add custom connector, name it Agent402 and paste this address:";

/**
 * The apps this page names, each with its one step, read from the install hints.
 * `connector`: credits are on sale and the connector sign-in is on, so the
 * card path comes first: the app connects to the credits connector, which asks
 * for an email sign-in and pays from the balance (free tools run there too).
 * Otherwise the step is the hosted connector, whose tools without a wallet are
 * the free ones; a wallet pays through the npm server (walletSetup).
 */
// Claude's Team and Enterprise plans: an Owner adds a custom connector for the
// organization (Organization settings, Connectors), and members connect to it.
export const START_TEAM_NOTE = "On Team and Enterprise plans, an Owner adds the connector.";
// The app publisher's own page on adding a connector by URL
// (https://claude.com/docs/connectors/custom/add-unlisted, read 2026-11-28):
// "On the Free plan, you can add one custom connector."
export const START_FREE_PLAN_NOTE = "Claude's Free plan allows one custom connector.";

// The app publisher's documented install link for a custom connector
// (https://claude.com/docs/connectors/building/directory-vs-custom, "Custom
// connector install link", read 2026-11-28): it opens the Add custom
// connector dialog with the name and address filled in, and the person still
// reviews both and chooses Confirm and add.
export const CONNECTOR_INSTALL_BASE = "https://claude.ai/customize/connectors";
export function connectorInstallLink(url, name = "Agent402") {
  return `${CONNECTOR_INSTALL_BASE}?modal=add-custom-connector&connectorName=${encodeURIComponent(name)}&connectorUrl=${encodeURIComponent(url)}`;
}

// What a working connection answers to the first prompt: the start of the
// SHA-256 hash of its input, computed here so the page and the tool agree.
export const START_FIRST_ANSWER_PREFIX = createHash("sha256").update(START_FIRST_PROMPT.input.text).digest("hex").slice(0, 8);

// The phone path's pointer to a credits key's spend view, shown only while
// credits are on sale (the view's balance and limits exist only then).
export const START_SPEND_SENTENCE = "See what your credits key spent today, against its limits, at";

/** What the credits connector's address pays for and asks for. */
export const connectorPaysText = () => `This address pays for most paid tools from a credits balance you buy by ${creditsPayPhrase()}: the app asks you to sign in with your email, and you set a daily cap. Free tools run there too.`;

export function startApps(baseUrl, { connector = false, creditsOnSale = false } = {}) {
  const install = mcpInstallHints(baseUrl);
  const credits = `${baseUrl}${CREDITS_CONNECTOR_PATH}`;
  const url = connector ? credits : install.hostedUrl;
  // Codex and OpenCode get the free address, which never spends a balance.
  const freeHere = creditsOnSale ? `This adds the free tools. To pay from credits, run the npm server instead (${install.npm}), with your credits key set as ${CREDITS_KEY_ENV} in its environment.` : null;
  return [
    {
      // The free path names no payment word until its last line (pay), the
      // one step where a person pays (scripts/test-phone-ux.js reads it).
      id: START_PHONE_ID, name: "Claude on your phone or the web", copyName: "the connector address",
      step: "In your browser, tap Add to Claude, sign in at claude.ai if asked, then choose Continue, then Confirm and add.",
      install: connectorInstallLink(url),
      plan: START_FREE_PLAN_NOTE,
      manual: "Or open Customize, then Connectors in claude.ai. Choose Add, then Add custom connector, name it Agent402 and paste this address:",
      copy: url,
      after: connector ? "Then tap Connect and sign in with your email." : null,
      qr: "Scan on your phone",
      then: `In the Claude app, select + in a chat and find Agent402 under Connectors. ${connector
        ? "A card pays for most paid tools from your credits balance, and the free tools run there too."
        : "The free tools run from your phone at no cost."}`,
      promptLabel: "Ask this to check the connection:",
      prompt: START_FIRST_PROMPT.text,
      success: `It works when Claude answers with a hash that starts with ${START_FIRST_ANSWER_PREFIX}.`,
      pay: connector ? null : creditsOnSale ? `Paid tools are paid per call from prepaid credits you buy by ${creditsPayPlain()}, or in USDC from a crypto wallet. Either one is set up once on a computer.` : "Paid tools are paid per call in USDC from a crypto wallet that you set up once on a computer.",
      spend: creditsOnSale ? `${START_SPEND_SENTENCE} ${SPEND_PATH}.` : null,
    },
    { id: "claude-desktop", name: "Claude desktop", step: CONNECTOR_MENU_STEP, copy: url, note: connector ? "Then choose Connect and sign in with your email." : null, open: true },
    { id: "cursor", name: "Grok Build (formerly Cursor)", step: "In ~/.cursor/mcp.json, add this agent402 entry under mcpServers:", copy: entry(connector ? { url: credits } : install.cursorMcpJson.mcpServers.agent402) },
    { id: "claude-code", name: "Claude Code", step: "Run this in a terminal:", copy: connector ? install.claudeCodeHosted.replace(install.hostedUrl, credits) : install.claudeCodeHosted },
    // Codex and OpenCode take the hosted address with no sign-in step, so
    // their cards keep it whatever the credits connector says.
    { id: "codex", name: "Codex", step: "Run this in a terminal:", copy: install.codexHosted, note: freeHere },
    { id: "opencode", name: "OpenCode", step: `In ${OPENCODE_CONFIG}, add this agent402 entry under mcp:`, copy: entry(install.opencodeJson.mcp.agent402), note: freeHere },
  ];
}

// The daily budget the npm server applies: none by default, for a new setup
// or an existing one (mcp/spend-ledger.js DAY_CAP_HOW, which
// scripts/test-package-readme-claims.js holds this sentence to).
export const SETUP_DAY_CAP_SENTENCE = "No daily budget is written or applied by default; setup prints one line showing how to set AGENT402_MAX_USD_PER_DAY if you want one, and the per-call cap (AGENT402_MAX_PER_CALL) still applies.";

/** The wallet path: the npm server, set up once from a terminal (it keeps the key in the OS keychain), then one config per app. */
export function walletSetup(baseUrl) {
  const install = mcpInstallHints(baseUrl);
  const npmServer = install.cursorNpmMcpJson.mcpServers.agent402;
  const config = entry({ command: npmServer.command, args: npmServer.args, ...(Object.keys(ownMcpEnv(baseUrl)).length ? { env: ownMcpEnv(baseUrl) } : {}) });
  return {
    setup: `${install.npm} setup`,
    apps: [
      { id: "wallet-claude-code", name: "Claude Code", step: "Run this in a terminal:", copy: install.claudeCodeNpm },
      { id: "wallet-claude-desktop", name: "Claude desktop", step: "In Settings, open Developer, choose Edit Config, and add this agent402 entry under mcpServers in claude_desktop_config.json, then restart Claude:", copy: config },
      { id: "wallet-cursor", name: "Grok Build (formerly Cursor)", step: "In ~/.cursor/mcp.json, add this agent402 entry under mcpServers:", copy: config },
      { id: "wallet-codex", name: "Codex", step: `In ${CODEX_CONFIG}, add:`, copy: install.codexNpmToml },
      { id: "wallet-opencode", name: "OpenCode", step: `In ${OPENCODE_CONFIG}, add this agent402 entry under mcp:`, copy: entry(install.opencodeNpmJson.mcp.agent402) },
    ],
    warning: install.walletWarning,
    // The pinned package downloads on its first start: the one step to take after a version change (the install hints' own sentence).
    afterVersionChange: install.afterVersionChange,
  };
}

// The credits key setup panel (#credits-key, shown while credits are on sale):
// step 1 copies the Claude Code line with the key's place marked, step 2 runs
// it. A key pasted in the field fills that place in the page only
// (/js/credits-setup.js reads no storage and makes no request), which the
// panel's last line says.
export const CREDITS_KEY_ENV = "AGENT402_CREDITS_KEY";
export const CREDITS_KEY_PLACEHOLDER = "a402_YOUR_KEY";
export const CREDITS_KEY_NEVER_LINE = "The key you paste stays in this page: it is never sent or saved.";
export function creditsKeyCommand(key = CREDITS_KEY_PLACEHOLDER) {
  return claudeCodeNpmCommand({ [CREDITS_KEY_ENV]: key });
}
function creditsKeyPanel() {
  const cmd = creditsKeyCommand();
  const row = (k, v, attr = "") => `<div><dt>${esc(k)}</dt><dd${attr}>${esc(v)}</dd></div>`;
  return `<section id="credits-key" style="margin-bottom:var(--section-gap);">
      <h2 ${H2}>Claude Code with a credits key</h2>
      <ol class="st-setup">
        <li class="st-step">
          <h3 class="st-step-h">Copy the command</h3>
          <div class="st-key-field"><label for="st-key">Your credits key</label><input id="st-key" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="a402_..." aria-describedby="st-key-err"><p id="st-key-err" class="st-key-err" aria-live="polite"></p></div>
          <div data-st-cmd data-placeholder="${esc(CREDITS_KEY_PLACEHOLDER)}">${block(cmd, "the Claude Code command", "margin:0")}</div>
        </li>
        <li class="st-step">
          <h3 class="st-step-h">Paste it in a terminal</h3>
          <p ${P}>Run it, then start Claude Code.</p>
        </li>
      </ol>
      <dl class="st-state">
        ${row("Package", `agent402-mcp@${AGENT402_MCP_VERSION}`)}
        ${row("Free tools", "Run with no key")}
        ${row("Paid tools", "Need your key in the command", ' data-st-keystate data-on="Most are paid from your key"')}
      </dl>
      <p class="st-never">${esc(CREDITS_KEY_NEVER_LINE)}</p>
    </section>`;
}

/**
 * The page. `catalog` gives the proof-of-work count; `credits`, `connector`
 * and `storefront` default to this boot's switches, and a test passes them to
 * render each variant.
 */
export function startPage(baseUrl, catalog = {}, { credits = creditsSalesEnabled(), connector = creditsConnectorOn(), storefront = cardCheckoutOffered() } = {}) {
  const canonical = `${baseUrl}${START_PATH}`;
  const title = "Start here - add Agent402 to Claude, Codex, Grok Build or OpenCode";
  // The card clause reads the same switches as the body's card offers.
  const description = `Add Agent402 to Claude (desktop or phone), Claude Code, Codex, Grok Build or OpenCode. See what runs with no wallet, then pay ${storefront || credits ? "by card or " : ""}with USDC on Base.`;
  const tools = Object.values(catalog || {}).filter((d) => d && d.slug);
  const powCount = tools.filter(isComputePayable).length;
  const reportRange = storefront ? cardReportPriceRange(HUMAN_PRODUCTS) : null;
  const viaCredits = Boolean(credits && connector);
  const apps = startApps(baseUrl, { connector: viaCredits, creditsOnSale: Boolean(credits) });
  const phone = apps.find((a) => a.id === START_PHONE_ID);
  const wallet = walletSetup(baseUrl);
  const explorer = CHAIN_PAGES.base.explorerUrl;
  const hosted = mcpInstallHints(baseUrl).hostedUrl;
  const stepHtml = (a) => [CURSOR_CONFIG, CODEX_CONFIG, OPENCODE_CONFIG, "claude_desktop_config.json"].reduce((h, p) => h.replace(esc(p), code(p)), esc(a.step));
  const CARD = 'class="st-card ml-card"';
  // An app card's block follows its sentence; a wallet card's block sits on the row's shared baseline.
  // The phone card: an install link, the address with a thumb-size copy
  // button (shown by start-phone.js; with no script the address is plain,
  // selectable text), a QR code of the install link for a desktop screen,
  // the first prompt and what its answer looks like, the pay step, then, under
  // both columns, a Contact link to the footer's mailbox.
  const card = (a, blockStyle) => a.prompt ? `<div id="${esc(a.id)}" ${CARD}>
        <h3 ${H3}>${esc(a.name)}</h3>
        <div class="st-cols">
          <div>
            <div class="st-head">
              <div>
                <p ${P}>${esc(a.step)}</p>
                <p class="st-act" style="margin:0 0 var(--sp-4);"><a class="btn btn-primary" href="${esc(a.install)}" rel="noopener" data-st-install>Add to Claude</a></p>
                ${a.plan ? `<p style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:0 0 var(--sp-4);">${esc(a.plan)}</p>` : ""}
              </div>
              <figure class="st-qr" data-st-qr>${qrSvg(a.install, { label: "QR code that opens Add to Claude with the Agent402 address filled in" })}<figcaption>${esc(a.qr)}</figcaption></figure>
            </div>
            <p ${P}>${esc(a.manual)}</p>
            <div class="st-url"><code id="st-connector-url">${esc(a.copy)}</code><button type="button" class="btn btn-secondary st-copy" data-st-copy="st-connector-url" aria-describedby="st-copy-say" hidden>Copy address</button></div>
            <span id="st-copy-say" class="st-say" role="status" aria-live="polite"></span>
          </div>
          <div>
            <p ${P}>${a.after ? `<span data-st-after>${esc(a.after)}</span> ` : ""}${esc(a.then)}</p>
            <p class="st-ask" style="color:var(--ink);font-size:var(--fs-base);font-weight:600;line-height:1.6;margin:0 0 var(--sp-2);">${esc(a.promptLabel)}</p>
            ${block(a.prompt, "the first prompt", "margin:0 0 var(--sp-3)")}
            <p ${P} data-st-success>${esc(a.success)}</p>
            ${a.pay ? `<p ${P} data-pay-step>${esc(a.pay).replace("crypto wallet", `<a href="#fund" ${A}>crypto wallet</a>`)}</p>` : ""}
            ${a.spend ? `<p ${P} data-st-spend>${esc(START_SPEND_SENTENCE)} <a href="${SPEND_PATH}" ${A}>${SPEND_PATH}</a>.</p>` : ""}
          </div>
        </div>
        <p class="st-contact" style="margin:0;"><a href="mailto:${esc(COMPANY_MAILBOXES.operator)}" data-st-contact>Contact</a></p>
      </div>` : `<details id="${esc(a.id)}" ${CARD}${a.open ? " open" : ""}>
        <summary><h3 ${H3}>${esc(a.name)}</h3></summary>
        <p ${P}>${stepHtml(a)}</p>
        ${block(a.copy, `${a.name} setup`, blockStyle)}${a.note ? `
        <p style="color:var(--muted);font-size:var(--fs-sm);line-height:1.6;margin:var(--sp-3) 0 0;">${esc(a.note)}</p>` : ""}
      </details>`;
  // The phone steps on video, under the phone card: no autoplay and
  // preload="none", so nothing but the poster loads before a tap. The
  // captions track is not marked default (a browser fetches a default track
  // with the page); start-phone.js shows it on the first play. Width and
  // height reserve the box before the poster loads.
  const media = (f) => `/media/${f}?v=${ASSET_VERSION}`;
  const vid = viaCredits ? START_CREDITS_VIDEO : START_VIDEO;
  const phoneVideo = `<div id="${START_PHONE_ID}-video" class="st-video"><video controls muted playsinline preload="none" width="${vid.width}" height="${vid.height}" poster="${media(`${vid.file}.jpg`)}" aria-label="${esc(vid.label)}"><source src="${media(`${vid.file}.webm`)}" type="video/webm"><source src="${media(`${vid.file}.mp4`)}" type="video/mp4"><track kind="captions" src="${media(`${vid.file}.vtt`)}" srclang="en" label="English"></video>${viaCredits ? `<p class="st-video-note">The photo in this video is AI-generated. Agent402 is not affiliated with or endorsed by Anthropic.</p>` : ""}</div>`;
  const appCards = apps.map((a) => card(a, "margin:0") + (a.id === START_PHONE_ID ? `\n      ${phoneVideo}` : "")).join("\n      ");
  const walletCards = wallet.apps.map((a) => card(a)).join("\n      ");

  const appsLead = (viaCredits
    ? `<p class="ml-measure" ${P}>${connectorPaysText()} To use only the free tools, give the app ${code(hosted)} instead.</p>`
    : `<p class="ml-measure" ${P}>This connector runs the free tools with no signup.${credits ? " Paid tools take a credits key (below)." : ""}</p>`)
    .replace("</p>", ` ${esc(START_TEAM_NOTE)}</p>`);

  const noWallet = [
    powCount ? `<li><strong>Free tools.</strong> ${powCount} tools run free on the connector above, rate-limited, with no wallet and no signup. <a href="/tools" ${A}>Browse the tools</a> or <a href="/recipes" ${A}>things you can do</a>.</li>` : "",
    reportRange ? `<li><strong>Reports by card.</strong> Finished, model-backed reports at <a href="/reports" ${A}>/reports</a>, ${esc(reportRange.text)} by card.</li>` : "",
    credits ? `<li><strong>Credits by ${creditsPayShort()}.</strong> Prepaid credits at <a href="/credits" ${A}>/credits</a>: ${viaCredits ? "the connector above pays from your balance after an email sign-in, and " : ""}a credits key pays for most paid tools with no wallet.</li>` : "",
  ].filter(Boolean).join("\n        ");

  // Lightning, only while one of its wires is on (null otherwise).
  const ln = lightningFacts();
  // Solana, Tempo and the first free call, each only while its switch is on.
  const tempoRail = mppMethodsSummary().tempo;
  const firstCall = firstCallLine(catalog);
  const otherWalletLines = [
    firstCall ? `<p class="ml-measure" ${P} data-st-first-call>${esc(firstCall)}</p>` : "",
    publicNetworks().includes("solana") ? `<p class="ml-measure" ${P} data-st-solana><strong>Holding USDC on Solana?</strong> Put a new Solana wallet's secret key in the npm server's ${code("env")} block as ${code("SOLANA_AGENT_KEY")}, in place of the setup command: it pays in USDC on Solana. More: <a href="/solana" ${A}>Solana</a>.</p>` : "",
    tempoRail ? `<p class="ml-measure" ${P} data-st-tempo><strong>Holding ${esc(tempoRail.currencies.map((c) => c.label).join(" or "))} on Tempo?</strong> Pay over MPP from a script with the ${code("mppx")} client: <a href="/tempo" ${A}>pay over Tempo</a>.</p>` : "",
  ].filter(Boolean).join("\n      ");
  // The one-time Buy USDC line, only while its route is on (src/onramp-offer.js).
  const buyLine = buyUsdcHtml({ link: (href, label) => `<a href="${esc(href)}" ${A}>${esc(label)}</a>` });
  const walletSection = `<section id="fund" style="margin-bottom:var(--sp-5);">
      <h2 ${H2}>Pay from a wallet</h2>
      <p class="ml-measure" ${P}>A wallet pays through the Agent402 npm server, which runs on your computer and needs Node.js. ${esc(wallet.warning)}</p>
      <p class="ml-measure" ${P}>No wallet yet? Run ${code(WALLET_NEW_COMMAND)} on your computer: it makes one, stores the key (never shown) and prints the address to fund.</p>
      ${buyLine ? `<p class="ml-measure" ${P} data-buy-usdc>${buyLine}</p>` : ""}
      <ol class="ml-measure" style="padding-left:var(--sp-5);margin:0 0 var(--sp-4);color:var(--ink);font-size:var(--fs-base);line-height:1.6;">
        <li style="margin:0 0 var(--sp-2);">Create a new wallet in a wallet app and copy its private key.</li>
        <li style="margin:0 0 var(--sp-2);">Buy USDC on Base and send it to that wallet's address. Where you buy it, choose Base as the network.</li>
        <li style="margin:0 0 var(--sp-2);">Check the balance: open ${code(`${explorer}/address/<your address>`)} and find USDC under the token holdings.</li>
        <li style="margin:0 0 var(--sp-2);">Run this once in a terminal. It asks for the key (the input is hidden), keeps it in your system's keychain, and prints the setup for each app:</li>
      </ol>
      ${block(wallet.setup, "Wallet setup")}
      <p class="ml-measure" ${P}>${proseHtml(SETUP_DAY_CAP_SENTENCE, esc)}</p>
      <p class="ml-measure" style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:var(--sp-4) 0 var(--sp-3);">Then add the npm server to your app:</p>
      <div class="st-grid ml-grid" style="margin-bottom:var(--sp-4);">
      ${walletCards}
      </div>
      <p class="ml-measure" ${P} data-st-version-change>${proseHtml(mcpInstallHints(baseUrl).afterVersionChange, esc)}</p>
      <p class="ml-measure" ${P}>${esc(BASE_NO_GAS_PLAIN)}</p>
      ${otherWalletLines}
      <h3 id="${LOCAL_WALLET_ID}" style="font-size:var(--fs-lg);font-weight:600;margin:var(--sp-5) 0 var(--sp-2);color:var(--ink);">Pay other x402 sellers from the same wallet</h3>
      <p class="ml-measure" ${P}>${esc(defaultPayerParagraph({ credits }))}</p>
      <p class="ml-measure" ${P}>Every payment is logged on your computer, and this lists them. ${code(TELEMETRY_OPT_OUT)} turns off the anonymous install id.</p>
      ${block(RECEIPTS_COMMAND, "List local payments")}
      ${ln ? `<p class="ml-measure" ${P} data-st-lightning><strong>Bitcoin over Lightning.</strong> Most of our own tools priced ${esc(ln.floor)} or more also take sats, paid before the tool runs: <a href="${LIGHTNING_PAGE_PATH}" ${A}>pay in bitcoin over Lightning</a>.</p>` : ""}
      <p class="ml-measure" ${P}>More on paying from a wallet: <a href="/how-to-pay" ${A}>how to pay</a>. From a script: <a href="/docs/scripts" ${A}>examples in curl, Python and Node</a>.</p>
    </section>`;

  // The newcomer's path: everyday words until the step where a person pays,
  // which names card credits while they are on sale and otherwise only links
  // the wallet section (no payment word before the phone card's pay step:
  // scripts/test-phone-ux.js).
  const newHere = {
    steps: [
      `Add Agent402 to the AI app you already use. On a phone, tap Add to Claude in the <a href="#${START_PHONE_ID}" ${A}>phone steps</a>.`,
      "Ask the test prompt shown there. When the answer comes back, it works.",
      `Try <a href="/recipes" ${A}>things you can do</a>, or <a href="/tools?phone=1#filter" ${A}>tools that work on a phone</a>. Free tools need nothing more.`,
    ],
    after: [
      credits ? `For paid tools, buy <a href="/credits" ${A}>credits</a>${creditsCryptoOn() ? "" : " by card"}${viaCredits ? " and sign in to the connector with the same email" : ""}.` : `Paid tools are paid per call: <a href="#fund" ${A}>how to pay</a>.`,
      `Questions? Read the <a href="/faq" ${A}>answers</a>.`,
    ],
  };

  const pageLd = { "@context": "https://schema.org", "@type": "HowTo", name: title, description, url: canonical, author: siteOrgRef(baseUrl),
    step: [...apps, ...wallet.apps].map((a) => ({ "@type": "HowToStep", name: a.name, text: (a.prompt ? [a.step, a.manual, a.copy, a.after, a.then, a.promptLabel, a.prompt, a.success, a.pay, a.spend] : [a.step, a.copy]).filter(Boolean).join(" ") })) };

  const body = `
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
    <h1 class="ml-h1-display">${esc(START_TITLE)}</h1>
    <p class="ml-measure st-foryou" style="color:var(--ink);font-size:var(--fs-lg);line-height:1.55;margin:0 0 ${credits ? 16 : 32}px;text-wrap:wrap;">${esc(FOR_YOU_LINE)}</p>

    ${credits ? `<p class="ml-measure st-card-path" style="color:var(--ink);font-size:var(--fs-base);line-height:1.6;margin:0 0 var(--sp-6);text-wrap:wrap;"><strong>${esc(PAY_BY_CARD_DOOR)}.</strong> ${esc(viaCredits ? CONNECTOR_SIGN_IN_LINE : "Prepaid credits pay for most paid tools.")} <a href="/credits" ${A}>${viaCredits ? "Go to credits" : "Buy credits"}</a></p>` : ""}
    <nav class="st-choose" aria-labelledby="st-choose-h">
      <h2 id="st-choose-h" ${H2}>Which app do you use?</h2>
      <ul>${apps.map((a) => `<li><a class="btn btn-secondary" href="#${esc(a.id)}" data-st-choose="${esc(a.id)}">${esc(a.name)}</a></li>`).join("")}</ul>
    </nav>
    <div class="st-first">
      <p class="st-act" style="margin:0;"><a class="btn btn-primary" href="${esc(phone.install)}" rel="noopener" data-st-install>Add to Claude</a></p>
      ${phone.after ? `<p ${P}>${esc(phone.after)}</p>` : ""}
    </div>
    ${FOLD_MARKER}

    <section id="${START_NEW_HERE_ID}" style="margin-bottom:var(--sp-8);">
      <h2 ${H2}>New here?</h2>
      <ol class="ml-measure st-steps" style="padding-left:var(--sp-5);margin:0 0 var(--sp-3);color:var(--ink);font-size:var(--fs-base);line-height:1.6;">
        ${newHere.steps.map((li) => `<li style="margin:0 0 var(--sp-2);">${li}</li>`).join("\n        ")}
      </ol>
      ${newHere.after.map((t) => `<p class="ml-measure" ${P}>${t}</p>`).join("\n      ")}
    </section>

    <section id="apps" data-credits-connector="${viaCredits ? "on" : "off"}" style="margin-bottom:var(--sp-8);">
      <h2 ${H2}>${viaCredits ? `Add Agent402 and pay by ${creditsPayShort()}` : "Add Agent402 to your app"}</h2>
      ${appsLead}
      <div class="st-grid ml-grid ml-grid-2">
      ${appCards}
      </div>
    </section>

    ${noWallet ? `<section id="no-wallet" style="margin-bottom:var(--sp-8);">
      <h2 ${H2}>Without a wallet</h2>
      <ul class="ml-ticks ml-measure" style="font-size:var(--fs-base);line-height:1.6;">
        ${noWallet}
      </ul>
    </section>` : ""}

    ${credits ? creditsKeyPanel() : ""}

    ${walletSection}
  </div>
  ${ledgerFooterCompact()}
  <script src="${jsSrc("start-phone.js")}" defer></script>${credits ? `\n  <script src="${jsSrc("credits-setup.js")}" defer></script>` : ""}`;

  // The copy buttons are this page's only body buttons, and a newcomer taps them
  // on a phone: each is a 44px target, as is the phone card's Contact link. The phone card is the first row, its
  // browser steps beside its app steps; its video stands beside the other apps'
  // cards, one under the other, so no card is pushed out of line by it. At phone
  // width everything stacks.
  const extraCss = `main [id]{scroll-margin-top:90px}.st-choose{margin:0 0 var(--sp-7)}.st-choose ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:var(--sp-2)}.st-choose .btn{min-height:44px}details.st-card{align-self:start}details.st-card>summary{cursor:pointer;display:flex;align-items:center;justify-content:space-between;min-height:44px;list-style:none}details.st-card>summary::-webkit-details-marker{display:none}details.st-card>summary::after{content:"+";font-family:var(--font-mono);font-size:var(--fs-lg);color:var(--muted)}details.st-card[open]>summary::after{content:"\\2212"}details.st-card>summary h3{margin:0!important}.st-card.ml-card{gap:0}main .ml-code-copy{min-height:44px;min-width:44px}.st-contact a{display:inline-flex;align-items:center;min-height:44px;color:var(--ink);font-size:var(--fs-base);text-decoration:underline;text-decoration-color:var(--accent);text-underline-offset:3px}.st-tok{white-space:nowrap}#${START_PHONE_ID},#${START_PHONE_ID}-video,#claude-code,#codex,#opencode{grid-column:1/-1}.st-video-note{color:var(--muted);font-size:var(--fs-sm);line-height:1.5;margin:var(--sp-2) 0 0;max-width:280px}@media (min-width:901px){#apps .st-grid{grid-template-columns:280px minmax(0,1fr);grid-template-rows:repeat(${apps.length},auto) minmax(0,1fr)}#${START_PHONE_ID}-video{grid-column:1;grid-row:2/span ${apps.length}}#apps .st-grid>details{grid-column:2}}.st-video video{display:block;width:100%;max-width:280px;height:auto;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card-zebra)}.st-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 var(--sp-6)}@media (max-width:1100px){.st-cols{grid-template-columns:minmax(0,1fr)}.st-cols>div{max-width:var(--measure)}}`
    // The address and its copy button: one row, the button a 48px thumb
    // target that reads Copied after a copy; stacked full width on a phone.
    // The QR code is for a desktop screen, so a phone or a tablet (1100px and
    // under, where it would narrow the steps beside it) does not show it, and
    // there the phone card's two columns stack at a reading measure: without
    // the QR the columns' heights part by more than a line (the sign-in step
    // of the credits connector made the second column two lines longer).
    + `.st-url{display:flex;align-items:stretch;gap:var(--sp-2);margin:0}.st-url code{flex:1 1 auto;min-width:0;display:flex;align-items:center;font-family:var(--font-mono);font-size:var(--fs-md);color:var(--ink);background:var(--card-zebra);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-2) var(--sp-3);overflow-wrap:anywhere}.st-copy{min-height:48px;min-width:132px}.st-copy[hidden]{display:none}.st-copy.is-done{border-color:var(--accent);color:var(--accent)}.st-act .btn{min-height:48px}.st-first{display:none}@media (max-width:600px){.st-first{display:grid;gap:var(--sp-3);margin:0 0 var(--sp-7)}}.st-say{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.st-head{display:flex;align-items:flex-start;gap:var(--sp-4h)}.st-head>div{flex:1 1 auto;min-width:0}.st-qr{flex:0 0 132px;margin:0 0 var(--sp-4)}.st-qr svg{display:block;width:132px;height:132px;border-radius:var(--radius)}.st-qr figcaption{color:var(--muted);font-size:var(--fs-sm);line-height:1.4;margin-top:var(--sp-1);white-space:nowrap}@media (max-width:1100px){.st-qr{display:none}.st-url{margin-bottom:var(--sp-3)}}@media (max-width:600px){.st-url{flex-direction:column}.st-copy{width:100%}.st-act .btn{width:100%}}`;
  // The credits key panel: two numbered steps, the state as label and value, the key's field above its command.
  const setupCss = `.st-setup{list-style:none;counter-reset:st;margin:0 0 var(--sp-4);padding:0;display:grid;gap:var(--sp-3h);max-width:var(--measure)}.st-step{counter-increment:st;position:relative;padding:var(--sp-4h) var(--sp-5) var(--sp-4h) calc(var(--sp-8) + var(--sp-2));border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card)}.st-step::before{content:counter(st);position:absolute;left:var(--sp-5);top:var(--sp-4h);width:28px;height:28px;display:flex;align-items:center;justify-content:center;border-radius:50%;background:var(--ink);color:var(--paper);font-family:var(--font-mono);font-size:var(--fs-sm);font-weight:600}.st-step-h{font-family:var(--font-body);font-weight:600;font-size:var(--fs-lg);line-height:1.25;margin:var(--sp-1) 0 var(--sp-3);color:var(--ink)}.st-step p:last-child{margin-bottom:0}.st-key-field{display:flex;flex-direction:column;gap:var(--sp-2);margin:0 0 var(--sp-3);max-width:520px}.st-key-field label{font-size:var(--fs-sm);font-weight:500;color:var(--ink)}.st-key-field input{min-height:44px;font-family:var(--font-mono);font-size:var(--fs-md);padding:var(--sp-2) var(--sp-3);border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink)}.st-key-err{margin:0;font-size:var(--fs-sm);color:var(--bad)}.st-key-err:empty{display:none}.st-state{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--sp-3);margin:0 0 var(--sp-3);padding:0;max-width:var(--measure)}.st-state>div{border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-3) var(--sp-3h);min-width:0}.st-state dt{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin:0 0 var(--sp-1)}.st-state dd{margin:0;font-size:var(--fs-md);color:var(--ink)}.st-state dd.is-set{color:var(--ok)}.st-never{color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:0;max-width:76ch}@media (max-width:600px){.st-step{padding:var(--sp-4) var(--sp-4) var(--sp-4) var(--sp-8)}.st-step::before{left:var(--sp-4);top:var(--sp-4)}.st-state{grid-template-columns:minmax(0,1fr)}}`;
  return ledgerShell({ title, description, canonical, baseUrl, activePath: START_PATH, jsonLd: [pageLd], extraCss: extraCss + setupCss, body });
}
