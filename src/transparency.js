// Transparency — public disclosures around the project, with on-chain receipts.
// First entry: the community-launched $AGENT402 token on Robinhood Chain
// (launched by a community member, not the team). Every factual claim on this
// page links to an immutable on-chain record so readers verify, not trust.
import { ledgerShell, ledgerFooterCompact } from "./ledger-chrome.js";
import { MAX_CALL_USD } from "./revenue-live.js";
import { pageLastmod } from "./page-dates.js";

import { REPO_URL, REPO_SLUG, repoUrl } from "./repo-link.js";
const TOKEN_CA = "0x380344a48378df060EB24fF6B8Acb511E14B8BA3";
const LAUNCHER = "0x7cC76f7c351e341b50FA60012b4ABC886868A945";
const CLAIM_WALLET = "0x6bf262e27ac17e8fa4416bd5d01cc7fb7715775e";
const CREATION_TX = "0x6cf72dd5caf166c2a5c595b100b3a4ca51e0453489caa1636820bc2313e23c50";
const CLAIM_TX = "0xf843a85897343ba1888760ecf07398b99d73d4acb4aee84b4c35ef8411d43605";
const SCOUT = "https://robinhoodchain.blockscout.com";

// GitHub adoption numbers for the "who is taking the code" section. The
// traffic API needs push-level access, so this is env-gated on
// GITHUB_TRAFFIC_TOKEN (a fine-grained PAT with repository Administration
// read, or a classic repo-scope token); unset or under-scoped, the getter
// returns null and the section is simply omitted - never an error, never a
// fabricated zero. 1h cache; GitHub's window is a rolling 14 days.
let trafficCache = { at: 0, data: null };
export async function repoTraffic() {
  const token = (process.env.GITHUB_TRAFFIC_TOKEN || "").trim();
  if (!token) return null;
  const now = Date.now();
  if (now - trafficCache.at < 3600_000) return trafficCache.data;
  try {
    const hdrs = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10", "User-Agent": "agent402-transparency" };
    const [c, v] = await Promise.all([
      fetch(`https://api.github.com/repos/${REPO_SLUG}/traffic/clones`, { headers: hdrs, signal: AbortSignal.timeout(10000) }),
      fetch(`https://api.github.com/repos/${REPO_SLUG}/traffic/views`, { headers: hdrs, signal: AbortSignal.timeout(10000) }),
    ]);
    if (!c.ok || !v.ok) throw new Error(`traffic ${c.status}/${v.status}`);
    const cj = await c.json(); const vj = await v.json();
    trafficCache = { at: now, data: {
      clones: cj.count, uniqueCloners: cj.uniques,
      views: vj.count, uniqueVisitors: vj.uniques,
      asOf: new Date(now).toISOString().slice(0, 10),
    } };
  } catch (e) {
    console.warn(`[transparency] repo traffic unavailable: ${String(e?.message || e).slice(0, 80)}`);
    trafficCache = { at: now, data: trafficCache.data }; // keep stale rather than flap
  }
  return trafficCache.data;
}

export function transparencyPage(baseUrl, traffic = null) {
  // The page's own last change, the same date its sitemap entry carries.
  const updated = pageLastmod("/transparency");
  const title = "Transparency - Agent402";
  const description =
    "Public disclosures with on-chain receipts: the community-launched $AGENT402 token on Robinhood Chain, its contract, claiming wallet and our commitments.";
  const canonical = `${baseUrl}/transparency`;

  const extraCss = `
.tp-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.tp-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-4h)}
.tp-updated{font-size:var(--fs-sm);color:var(--faint);margin:0 0 var(--sp-6)}
.tp-body p,.tp-body li{font-size:var(--fs-base);line-height:1.55;color:var(--muted)}
.tp-body p{margin:0 0 var(--sp-3h)}
.tp-body ul{margin:0 0 var(--sp-4h);padding:0 0 0 var(--sp-5)}
.tp-body li{margin-bottom:var(--sp-2)}
.tp-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:var(--sp-7) 0 var(--sp-3h);color:var(--ink)}
.tp-body h3{font-family:var(--font-body);font-weight:600;font-size:var(--fs-xl);letter-spacing:-.01em;margin:var(--sp-6) 0 var(--sp-2);color:var(--ink)}
.tp-body a{color:var(--accent);text-decoration:none}
.tp-body a:hover{text-decoration:underline}
.tp-body b,.tp-body strong{color:var(--ink);font-weight:600}
.tp-body code{font-family:var(--font-mono);font-size:var(--fs-sm);background:var(--panel);color:var(--on-panel);padding:var(--sp-0h) var(--sp-2);border:1px solid var(--hairline);border-radius:var(--radius);}
.tp-ca{font-family:var(--font-mono);font-size:var(--fs-md);word-break:break-all;background:var(--panel);color:var(--on-panel);border:1px solid var(--hairline);padding:var(--sp-3h) var(--sp-4);margin:0 0 var(--sp-2);border-radius:var(--radius);}
.tp-ca-label{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);margin:var(--sp-4h) 0 var(--sp-1)}
.tp-receipts{width:100%;border-collapse:collapse;margin:var(--sp-3h) 0 var(--sp-5);font-family:var(--font-mono);font-size:var(--fs-sm)}
.tp-receipts th{text-align:left;font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);font-weight:600;padding:var(--sp-1) var(--sp-2) var(--sp-1) 0;border-bottom:1px solid var(--hairline)}
.tp-receipts td{padding:var(--sp-2) var(--sp-2) var(--sp-2) 0;border-bottom:1px solid var(--hairline);color:var(--muted);vertical-align:top}
.tp-receipts td a{word-break:break-all}
.tp-note{border:1px solid var(--hairline);background:var(--card);padding:var(--sp-4) var(--sp-4h);margin:var(--sp-5) 0;border-radius:var(--radius);}
.tp-note p{margin:0}
.tp-fold{border:1.5px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4h);margin:0 0 var(--sp-5);border-radius:var(--radius);}
.tp-fold summary{cursor:pointer;font-size:var(--fs-base);color:var(--ink)}
.tp-fold[open]{padding-bottom:var(--sp-4h)}
.tp-fold h3{font-size:var(--fs-lg) !important;margin:var(--sp-5) 0 var(--sp-2) !important}
`;

  const body = `
<div class="tp-wrap ml-col">
<section>
<div class="tp-eyebrow">$ GET /transparency</div>
<h1 class="ml-h1-display tp-h1">Disclosures</h1>
<p style="font-size:var(--fs-base);color:var(--muted);">What the company publishes about itself, in one place: uptime from two outside observers at <a href="/status">/status</a>, external payments and revenue by rail, with every settled transaction beside them, at <a href="/revenue">/revenue</a>, metered receipts against their quotes at <a href="/proof">/proof</a>, and how the service is secured at <a href="/security">/security</a>. The material disclosures below are kept verbatim, with on-chain receipts.</p>
<p class="tp-updated">Agent402 (agent402.tools)${updated ? ` · last updated ${updated}.` : ""}</p>
</section>

<section>
<div class="tp-body">
<p>Agent402.Tools is an <a href="${REPO_URL}" rel="noopener">open-source</a> x402 + MCP
tool server. When something material happens around the project, on-chain or off, it gets documented
here, with receipts a reader can verify independently. Every claim in the token disclosure below links to an
immutable on-chain record, and the revenue figures link to the pages and JSON that publish them.</p>

${traffic ? `<h2>GitHub adoption</h2>
<p>The code is AGPL and anyone may clone it without forking - and they do. From GitHub's traffic API
(rolling 14-day window, refreshed hourly, as of ${traffic.asOf}):</p>
<ul>
<li><b>${Number(traffic.uniqueCloners).toLocaleString()} unique cloners</b> made ${Number(traffic.clones).toLocaleString()} clones of the repository.</li>
<li>${Number(traffic.uniqueVisitors).toLocaleString()} unique visitors viewed the repository ${Number(traffic.views).toLocaleString()} times.</li>
</ul>
<p>Honest caveat: clone counts include CI systems and crawlers, so the unique-cloner figure is the
steadier signal, and none of these numbers identify anyone - GitHub reports counts only. The license
terms that travel with every clone are in the
<a href="${repoUrl("blob/main/LICENSE")}" rel="noopener">AGPL-3.0 license</a>:
run a modified copy as a network service and you must publish your source.</p>` : ""}

<h2 class="sr-section">Disclosures in full</h2>

<details class="tp-fold">
<summary>A community member independently launched a token using the project's name ($AGENT402, on Robinhood Chain). It was not created, issued, endorsed, or controlled by Agent402. Full record and on-chain receipts.</summary>
<h3>The community-launched $AGENT402 token (Robinhood Chain)</h3>

<p>On 2026-07-07, a community member with no relation to the Agent402.Tools team
launched an ERC-20 token named <code>AGENT402</code> on Robinhood Chain using
<a href="https://bankr.bot" rel="noopener">Bankr</a>'s token-launch infrastructure, in the spirit of this project.
The Agent402.Tools team did not create, commission, request, or endorse this token. We did not discover
that it existed, or that this launch capability existed on Bankr at all, until 2026-07-14.</p>

<div class="tp-ca-label">Contract address (created by the community, not by the Agent402.Tools team)</div>
<div class="tp-ca">${TOKEN_CA}</div>
<p style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin:0 0 var(--sp-4h)">Verify, don't trust:
<a href="${SCOUT}/token/${TOKEN_CA}" rel="noopener">token on Blockscout</a> ·
<a href="${SCOUT}/tx/${CREATION_TX}" rel="noopener">creation transaction</a> ·
launched by <a href="${SCOUT}/address/${LAUNCHER}" rel="noopener">${LAUNCHER.slice(0, 10)}…${LAUNCHER.slice(-4)}</a></p>

<h3>The fee claim (one-time viability test)</h3>

<p>Bankr's launch mechanics designate a fee recipient, and because the token was pointed at this project,
accrued trading fees became claimable by a project wallet. At the time we reviewed it, the token had
accrued roughly $17 in trading fees (0.0101 WETH) plus a token allocation of about
81.48M AGENT402.</p>

<p>On 2026-07-15, as a one-time test to determine whether the claim mechanism was viable,
we executed the claim function. It worked: both amounts moved into the claiming wallet in a single
transaction, linked below.</p>

<h3>Full-transparency wallet view</h3>

<p>Every movement of these funds, past and future, is publicly auditable. This is the claiming wallet,
and these are the receipts:</p>

<table class="tp-receipts">
<tr><th>What</th><th>Record</th></tr>
<tr><td>Claiming wallet</td><td><a href="${SCOUT}/address/${CLAIM_WALLET}" rel="noopener">${CLAIM_WALLET}</a></td></tr>
<tr><td>All token movements</td><td><a href="${SCOUT}/address/${CLAIM_WALLET}?tab=token_transfers" rel="noopener">Blockscout token-transfer history</a></td></tr>
<tr><td>Claim transaction (2026-07-15)</td><td><a href="${SCOUT}/tx/${CLAIM_TX}" rel="noopener">${CLAIM_TX.slice(0, 18)}…</a></td></tr>
<tr><td>Token creation (2026-07-07)</td><td><a href="${SCOUT}/tx/${CREATION_TX}" rel="noopener">${CREATION_TX.slice(0, 18)}…</a></td></tr>
</table>

<h3>Where we stand</h3>

<ul>
  <li>Not an official token. $AGENT402 is not a product of Agent402.Tools or Havok Holdings LLC.
  We have no roadmap, no expectations, and no commitments regarding the token or any use of it.</li>
  <li>No involvement. We do not own, operate, control, or participate in the token, its
  liquidity, or its market, and we claim no authority over what the community does with it. We do not plan
  to do anything with the token.</li>
  <li>No further claims, no commitments. The fee claim documented above was a one-time test.
  We do not intend to claim further fees, and we make no commitments regarding the amounts
  already claimed; the claiming wallet above remains publicly auditable, so anyone can verify that inactivity.</li>
  <li>No expectation of growth. There should be no expectation of token growth,
  in price, liquidity, adoption, or anything else. The token's market activity is entirely community-driven
  and outside our control.</li>
  <li>Not investment advice. Nothing on this page is an offer, endorsement, or recommendation.
  Do not purchase the token with any expectation of profit, utility, or effort from the Agent402.Tools team.</li>
  <li>Why we acknowledged it publicly. We acknowledged the token publicly at the time so that a confusing
  or misleading narrative could not form if people found a token profile resembling agent402.tools carrying
  the wrong logo, the wrong description, or the wrong idea of what this product is about. Acknowledging it and
  publishing this page keeps the record straight.</li>
  <li>Why this page exists. We publish this to support and protect our users: to make what
  happened independently verifiable, and to leave no room for impersonation or misinformation.</li>
  <li>Our focus is unchanged. The project remains about the x402 payment protocol and building
  curated tools that serve agents.</li>
</ul>
</details>

<h2 id="revenue-figures">How the revenue figures are counted</h2>
<p>The <a href="/revenue">transactions page</a> shows two kinds of number and keeps them apart on purpose.</p>
<ul>
  <li><strong>Revenue</strong> is external only, and external payments lead the page. A payment counts as external when it comes from a wallet that is
  not ours (canary, test and funding wallets are excluded) and is per-call sized, at most $${MAX_CALL_USD}.
  A bigger transfer counts only when it is matched to a purchase; any other is left out. The total
  also includes card payments (reports, monitor invoices, credit packs, seller ads and tool calls paid by card), each
  once, less anything refunded or disputed; they have no on-chain record, so they come from our sale records. A call paid from credits is not
  counted again. The chart's "Internal" filter shows the excluded traffic
  explicitly rather than hiding it.</li>
  <li><strong>Throughput</strong> is every settled transaction through our pay rails, our own included. We run
  our own money through the same gates buyers use, continuously: a daily paid canary on every rail, Tempo MPP
  settlements through the day, and weekly full-catalog sweeps. Those are real on-chain transactions, which is the
  point, but they are ours, so they prove the plumbing and never count as earnings.</li>
  <li><strong>MPP</strong> settlements on Base and Celo are the same on-chain USDC transfer as x402 (the shim
  translates the credential), so they are already inside the on-chain count. MPP payments on Tempo are added
  on top, and MPP payments by card are added to the external total. The sales ledger began recording the wire on 2026-07-24, so earlier days read as x402 because
  the wire was not recorded, not because no MPP traffic existed.</li>
  <li><strong>Self-funded (SOR)</strong> revenue is settled to the dedicated spending wallet that buys from outside
  sellers and upstream data for resale. It is real revenue from others and the chart can split it out
  by receiving wallet.</li>
  <li><strong>Public x402 explorers</strong> index our settlements independently. Their totals count all traffic
  to our wallets, our own canary and test buys included, and a seller row there can group the spending wallet
  with the treasury, so part of what appears there as demand is our own self-funding loop. Both figures are
  correct; the external-only series on /revenue is the one that answers "did someone else pay for this".</li>
  <li>Rails are read best effort from public RPCs and cached for an hour: a flaky RPC marks that rail
  unreachable without hiding the others. Wallet balances are float, never counted as revenue, and not
  published: <a href="/api/revenue">/api/revenue</a> lists each receiving wallet's address, and anyone can read
  its holdings on that chain's explorer.</li>
</ul>

<h2>Questions</h2>
<p>Contact <a href="https://x.com/Agent402Tools" rel="noopener">@Agent402Tools on X</a> for further details.</p>
</div>
</section>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/transparency", extraCss, body });
}
