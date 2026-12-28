// The card path as a page about our tools prints it: add the credits connector
// to Claude, sign in by email, buy credits by card. The steps, the install link
// and the address are /start's own (startApps, src/start-page.js), so a page
// that shows them never says it differently.
//
// Offered only while creditsConnectorOn() (credits on sale and the connector
// sign-in on); a caller shows its wallet-only text otherwise.
import { startApps, connectorPaysText, START_PHONE_ID, START_TEAM_NOTE } from "./start-page.js";
import { CREDITS_CONNECTOR_PATH } from "./credits-sales.js";
import { codeBlock, esc } from "./ledger-chrome.js";
import { CLAUDE_NAME_NOTICE } from "./mark-notices.js";

export const CARD_CONNECT_HEADING = "Add it to Claude and pay by card";
/** What credits do not pay, in /credits's own words. */
export const CREDITS_NOT_PAID_TEXT = "Memory and usage calls, and calls that buy from an outside seller, are paid from a crypto wallet, not from credits.";

/** { button, steps, address, otherApps, notice } as HTML. `cls` is the class of each paragraph. */
export function cardConnect(baseUrl, { cls = "" } = {}) {
  const apps = startApps(baseUrl, { connector: true, creditsOnSale: true });
  const app = (id) => apps.find((a) => a.id === id);
  const claude = app(START_PHONE_ID);
  const p = (html) => `<p${cls ? ` class="${cls}"` : ""}>${html}</p>`;
  const block = (text, name) => codeBlock(text, { name, wrap: true, style: "margin:0 0 var(--sp-4)" });
  return {
    button: `<a class="btn btn-primary" href="${esc(claude.install)}" rel="noopener">Add to Claude</a>`,
    steps: p(`${esc(claude.step)} ${esc(claude.after)} You can buy credits right there, with no key to copy.`),
    address: `${p(esc(claude.manual))}
${block(`${baseUrl}${CREDITS_CONNECTOR_PATH}`, "the connector address")}
${p(`${esc(claude.plan)} ${esc(START_TEAM_NOTE)}`)}`,
    otherApps: `${["claude-code", "cursor"].map((id) => `${p(`${esc(app(id).name)}: ${esc(app(id).step.replace(/^./, (c) => c.toLowerCase()))}`)}
${block(app(id).copy, `${app(id).name} setup`)}`).join("\n")}
${p(`${esc(connectorPaysText())} ${esc(CREDITS_NOT_PAID_TEXT)} <a href="/start">See the steps for your app</a>.`)}`,
    notice: p(esc(CLAUDE_NAME_NOTICE)),
  };
}
