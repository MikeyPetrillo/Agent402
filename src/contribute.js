import { ledgerShell, ledgerFooterCompact } from "./ledger-chrome.js";

import { repoUrl } from "./repo-link.js";
export function contributePage(baseUrl) {
  const canonical = `${baseUrl}/contribute`;
  const title = "Contribute to Agent402 - add tools, guides, and skill packs";
  const description =
    "A contributor guide for Agent402: how to add a tool kit, write a guide, or submit a skill pack.";

  const extraCss = `
.ct-wrap{max-width:860px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.ct-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-4h)}
.ct-subtitle{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-7)}

.ct-section{margin-bottom:var(--sp-7)}
.ct-section h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--ink)}
.ct-section h3{font-family:var(--font-body);font-weight:600;font-size:var(--fs-lg);margin:var(--sp-5) 0 var(--sp-2);color:var(--ink)}
.ct-section p{color:var(--muted);margin:0 0 var(--sp-3);font-size:var(--fs-base);line-height:1.55}
.ct-section ul,.ct-section ol{margin:0 0 var(--sp-4);padding:0 0 0 var(--sp-5);font-size:var(--fs-base);line-height:1.55;color:var(--muted)}
.ct-section li{margin-bottom:var(--sp-1)}
.ct-section li code{font-family:var(--font-mono);background:var(--panel);color:var(--on-panel);padding:var(--sp-0h) var(--sp-2);font-size:var(--fs-sm);border:1px solid var(--hairline);border-radius:var(--radius);}


.ct-label{display:inline-block;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin-bottom:var(--sp-2)}

.ct-note{background:var(--card);border:1px solid var(--hairline);padding:var(--sp-4h) var(--sp-5);margin:var(--sp-4) 0 var(--sp-5);font-size:var(--fs-md);line-height:1.55;color:var(--muted);border-radius:var(--radius);}
.ct-note strong{color:var(--accent);font-weight:700}

.ct-divider{border:none;border-top:1px solid var(--hairline);margin:var(--sp-7) 0}

.ct-bottom{background:var(--card);border:1px solid var(--hairline);padding:var(--sp-6);text-align:center;margin-top:var(--sp-7);border-radius:var(--radius);}
.ct-bottom h3{font-family:var(--font-body);font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-3);color:var(--ink)}
.ct-bottom p{color:var(--muted);font-size:var(--fs-base);line-height:1.55;margin:0 0 var(--sp-1)}
.ct-bottom a{color:var(--accent);text-decoration:none}
.ct-bottom a:hover{text-decoration:underline}

`;

  const body = `
<div class="ct-wrap ml-col">

<div class="ct-eyebrow">$ GET /contribute</div>
<h1 class="ml-h1 ct-title">Contribute to Agent402</h1>
<p class="ct-subtitle">Add a tool kit, write a guide, or submit a skill pack. Every contribution ships in a catalog of 500+ tools that agents pay for per call.</p>

<!-- Section 1: Add a tool kit -->
<div class="ct-section">
<h2>Add a tool kit</h2>
<p>A tool kit is a JavaScript file in <code>src/tools/</code> that exports an array of tool objects. Each utility tool is a self-contained, deterministic function - no LLM in the serving path (the model-backed gateway and report kits are the exception and say so on their tool page).</p>

<h3>Step 1 - Create the file</h3>
<p>Add a file in <code>src/tools/</code> that exports a named array of tool objects:</p>

<span class="ct-label">src/tools/my-kit.js</span>
<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code>// my-kit.js - example tool kit
export const MY_TOOLS = [
  {
    route: "POST /api/reverse-string",
    name: "Reverse string",
    slug: "reverse-string",
    category: "text",
    price: "$0.001",
    description:
      "Reverse the characters in a string. Deterministic, pure-CPU.",
    tags: ["text", "string", "reverse"],
    discovery: {
      bodyType: "json",
      input: { text: "hello world" },
      inputSchema: {
        properties: {
          text: {
            type: "string",
            description: "The string to reverse",
          },
        },
        required: ["text"],
      },
      output: {
        example: { reversed: "dlrow olleh" },
      },
    },
    handler: (input) =&gt; {
      if (typeof input.text !== "string" || !input.text) {
        const err = new Error('Missing "text"');
        err.statusCode = 400;
        throw err;
      }
      return { reversed: [...input.text].reverse().join("") };
    },
  },
];</code></pre></div>

<h3>Step 2 - Wire it into the server</h3>
<p>Open <code>src/server.js</code>, add the import, and spread the array into <code>ALL_KIT</code>:</p>

<span class="ct-label">src/server.js</span>
<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code>import { MY_TOOLS } from "./tools/my-kit.js";

const ALL_KIT = [...KIT, ...KIT2, /* ... existing kits ... */ ...MY_TOOLS];</code></pre></div>

<h3>Step 3 - Test</h3>
<p>Every tool must answer its own example in CI. Run the suite locally:</p>

<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code># Boot the server in free mode
FREE_MODE=true PORT=3000 node src/server.js

# In another terminal, run all tool tests
TARGET_URL=http://localhost:3000 node scripts/test-all.js</code></pre></div>

<h3>Step 4 - Record the route</h3>
<p>Every route ever published is recorded so a retired one can answer 410 with its replacement. Record the new route, then run the two guards CI runs on it.</p>

<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code>node scripts/published-slugs.js --write
node scripts/sync-count.js --check
node scripts/test-retired-routes.js</code></pre></div>

<div class="ct-note">
<strong>Key rules:</strong> Utility tools must be deterministic: same input, same output. New tools are wallet-only by default. To offer a pure-CPU tool free (no network, no API key, no model), add its slug to <code>FREE_TIER_SLUGS</code> in <code>src/free-tier.js</code>; <code>scripts/test-free-tier-egress.js</code> proves it makes no outbound calls. <code>WALLET_ONLY_SLUGS</code> in <code>src/pow.js</code> is a reviewed override that keeps a listed slug wallet-only.
</div>

<h3>Tool object shape</h3>
<ul>
  <li><code>route</code> - HTTP method and path, e.g. <code>"POST /api/my-tool"</code></li>
  <li><code>name</code> - human-readable name</li>
  <li><code>slug</code> - URL-safe identifier, unique across the catalog</li>
  <li><code>category</code> - one of the existing categories (text, data, web, finance, etc.)</li>
  <li><code>price</code> - USDC price string, e.g. <code>"$0.001"</code></li>
  <li><code>description</code> - what the tool does, one or two sentences</li>
  <li><code>tags</code> - array of lowercase keyword strings for discovery</li>
  <li><code>discovery.inputSchema</code> - JSON Schema describing the input</li>
  <li><code>discovery.input</code> - example input (used by CI to test the tool)</li>
  <li><code>handler(input)</code> - function that returns JSON or throws an <code>Error</code> with <code>.statusCode</code></li>
</ul>
</div>

<hr class="ct-divider">

<!-- Section 2: Write a guide -->
<div class="ct-section">
<h2>Write a guide</h2>
<p>A guide is an entry in <code>src/guides.js</code> with a <code>slug</code>, <code>title</code>, <code>description</code>, and <code>md</code> (Markdown content), rendered as a page on the site. The <code>wiki/</code> directory holds the GitHub wiki source, which CI syncs.</p>

<h3>Adding a guide</h3>
<ol>
  <li>Add an entry to the <code>GUIDES</code> array in <code>src/guides.js</code>.</li>
  <li>For the GitHub wiki too, create a matching <code>wiki/Your-Guide-Title.md</code> file and add it to <code>wiki/_Sidebar.md</code>.</li>
  <li>Use standard Markdown: headings, code blocks (with language tags), inline code, lists, links.</li>
  <li>Link to tools by path: <code>/tools/hash</code>. Link to other guides: <code>/guides/your-slug</code>.</li>
</ol>

<span class="ct-label">Guide format in src/guides.js</span>
<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code>{
  slug: "my-guide",
  title: "How to do X with Agent402",
  description: "A practical walkthrough of doing X.",
  md: \`
## Introduction

Your Markdown content goes here.

\\\`\\\`\\\`bash
curl -X POST https://agent402.tools/api/my-tool \\\\
  -H "Content-Type: application/json" \\\\
  -d '{"text":"hello"}'
\\\`\\\`\\\`
  \`,
}</code></pre></div>

<span class="ct-label">wiki/ file format</span>
<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code># Your Guide Title

Standard Markdown. CI syncs this to the GitHub wiki automatically.

## Sections

Use ## for top-level sections within the guide.

## See also

- [[Getting Started]]
- [[Tool Catalog]]</code></pre></div>
</div>

<hr class="ct-divider">

<!-- Section 3: Submit a skill pack -->
<div class="ct-section">
<h2>Submit a skill pack</h2>
<p>A skill pack is a curated, multi-tool workflow that solves a job no single tool covers.</p>

<h3>How skill packs work</h3>
<p>Skill packs are defined in <code>src/skills.js</code> in the <code>SKILL_PACKS</code> array. Each pack works three ways: a server-rendered page at <code>/skills/&lt;slug&gt;</code>; an MCP prompt template that agents discover via <code>prompts/list</code>, which is free, with each tool the agent then calls paid on its own; and a server-side run at <code>POST /api/skill/&lt;slug&gt;</code>, where <code>src/tools/skill-runner.js</code> runs every step for one payment. That price is generated, never typed: it is the sum of the pack's tools less a bundle discount, written into <code>PACK_PRICES</code> by <code>scripts/pack-prices.js</code>.</p>

<h3>Pack shape</h3>
<ul>
  <li><code>slug</code> - URL-safe identifier, e.g. <code>"security-audit"</code></li>
  <li><code>title</code> - human-readable name</li>
  <li><code>tagline</code> - one-sentence summary of what the pack solves</li>
  <li><code>useCase</code> - when to reach for this pack</li>
  <li><code>promptArgs</code> - the prompt arguments, each an object with <code>name</code>, <code>description</code>, <code>required</code> and <code>substitute</code></li>
  <li><code>toolSlugs</code> - ordered array of tool slugs the pack orchestrates</li>
  <li><code>workflow</code> - array of strings, one per step, describing what each tool contributes</li>
  <li><code>claudePrompt</code> - a copy-pastable Claude prompt that exercises the pack</li>
</ul>

<span class="ct-label">Example skill pack in src/skills.js</span>
<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code>{
  slug: "domain-health",
  title: "Domain health check",
  tagline:
    "Quick health check on a domain: DNS, TLS cert, HTTP headers.",
  useCase:
    "You want to verify a domain is properly configured before launch.",
  promptArgs: [
    {
      name: "domain",
      description: "Domain to check (e.g. example.com)",
      required: true,
      substitute: "example.com",
    },
  ],
  toolSlugs: ["dns-lookup", "tls-cert", "http-headers"],
  workflow: [
    "Resolve DNS records (A, AAAA, MX, NS) to confirm the domain is live.",
    "Inspect the TLS certificate for expiry, SANs, and chain issues.",
    "Fetch HTTP response headers and score security posture.",
  ],
  claudePrompt:
    "Check the health of example.com. Use Agent402 to: (1) resolve DNS, "
    + "(2) inspect the TLS cert, (3) check HTTP security headers. "
    + "Summarize any issues found.",
}</code></pre></div>

<h3>Testing skill packs</h3>
<p>Skill packs are validated by <code>scripts/test-mcp-all.js</code>, which checks that <code>prompts/list</code> returns all packs and <code>prompts/get</code> renders each one without errors. The underlying tools are covered by the standard <code>test-all.js</code> suite.</p>

<div class="ml-code" style="margin:0 0 var(--sp-5)"><pre><code># Boot the server and run the MCP test suite
FREE_MODE=true PORT=3000 node src/server.js
TARGET_URL=http://localhost:3000 node scripts/test-mcp-all.js

# Generate the pack's price from its tools, and record its route
TARGET_URL=http://localhost:3000 node scripts/pack-prices.js --write
node scripts/published-slugs.js --write</code></pre></div>

<div class="ct-note">
<strong>Tip:</strong> Every tool slug in <code>toolSlugs</code> must exist in the catalog. CI fails a dead reference. Use <code>/api/find?q=&lt;task&gt;</code> to discover existing tool slugs.
</div>
</div>

<hr class="ct-divider">

<!-- Bottom: Questions? -->
<div class="ct-bottom">
<h3>Questions?</h3>
<p>Open an issue on <a href="${repoUrl("issues")}">GitHub Issues</a> for bugs, feature requests, or contribution questions.</p>
</div>

</div>
${ledgerFooterCompact()}
`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/contribute", extraCss, body });
}
