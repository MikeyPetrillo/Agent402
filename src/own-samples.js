// Code samples and install lines on a self-hosted copy: every client they
// start is pointed at this server.
//
// The published packages call the hosted service unless they are told
// otherwise (baseUrl, base_url, AGENT402_URL, AGENT402_UPSTREAM,
// AGENT402_BASE_URL), so a sample that leaves the address out sends another
// operator's customer to agent402.tools. ownSamples() puts the address in; it
// is called only on a copy (src/own-copy.js), over a page's HTML, a text
// document or a JSON string, and a sample that already names an address is
// left as it is. Single quotes throughout: they are safe inside a JSON string
// and an HTML attribute.

const JS_CLIENTS = "new Agent402|agent402(?:ToolSpecs|Toolkit|Tools|Execute|ActionProvider|Actions|FunctionSpecs|Functions|Worker)";
const PY_CLIENTS = "Agent402Toolkit|agent402_(?:tool_specs|worker_config|function_specs|functions)";
const JS_CALL = new RegExp(`(?<![\\w.])(${JS_CLIENTS})\\((\\)|\\{\\s?\\}\\)|\\{(?![^)]{0,600}\\bbaseUrl\\b))`, "g");
const PY_CALL = new RegExp(`(?<![\\w.])(${PY_CLIENTS})\\((\\)|(?![^)]{0,400}\\bbase_url\\b))`, "g");
const NAMED_DEFAULT = /\/\/ https:\/\/agent402\.tools(?:, or \{ baseUrl \} for your own server)?(?=[,\n<]|\\n|$)/g;
const ENV_DEFAULT = /(\bprocess\.env\.AGENT402_URL \|\| (?:"|&quot;))https:\/\/agent402\.tools(?="|&quot;)/g;

// The npm MCP server. Commands that never call a server keep their form.
const MCP = "npx (?:-y )?agent402-mcp(?:@\\d[\\w.]{0,20})?(?![\\w@-]|\\.\\d)";
const ADD = new RegExp(`\\b(claude|codex) mcp add agent402((?: (?!--)[^\\s<]{1,120}| -[^\\s<]{1,120}){0,8}) -- (?=${MCP})`, "g");
const RUN = new RegExp(`(?<!-- |AGENT402_URL=[^\\s<"]{1,200} |"|&quot;|&#39;)\\b(${MCP})(?! (?:wallet new|receipts|--version|with env))`, "g");
// `init` writes each app's entry without an address, so the line says what to add.
const INIT = new RegExp(`(AGENT402_URL=[^\\s<"]{1,200} ${MCP} init)(?=\\n|</code></pre>)`, "g");
const Q = "(\\\\\"|\"|&quot;)";
const ARGS = new RegExp(`${Q}args\\1:(\\s{0,8})\\[[^\\]]{0,160}agent402-mcp(?:@[\\w.]{1,20})?\\1\\s{0,20}\\](?:(,\\s{0,20}\\1env\\1:\\s{0,8}\\{)(?!\\s{0,20}\\1AGENT402_URL)|(?!,\\s{0,20}\\1env\\1))`, "g");
const TOML = /(^|\\n|\n)(args = \[[^\]]{0,160}agent402-mcp(?:@[\w.]{1,20})?(\\"|"|&quot;)\])(?:((?:\\n|\n)env = \{)(?! AGENT402_URL)|(?!(?:\\n|\n)env = ))/g;
// The elizaOS plugin's settings block.
const ELIZA = new RegExp(`(${Q}settings\\2:\\s{0,4}\\{(\\s{0,12}))(\\2AGENT402_(?!BASE_URL))`, "g");
const LOCAL = new RegExp(`${Q}command\\1:\\s{0,8}\\[[^\\]]{0,160}agent402-mcp(?:@[\\w.]{1,20})?\\1\\s{0,20}\\](?!,\\s{0,20}\\1environment\\1)`, "g");

// The model provider's proxy, and the plugin the OpenClaw gateway loads.
const PROVIDER = /(?<!AGENT402_UPSTREAM=[^\s<"]{1,200} )\bnpx agent402-model-provider (?=setup|start|proxy|doctor)/g;
const GATEWAY = /(?<!AGENT402_UPSTREAM=[^\s<"]{1,200} )\bopenclaw gateway restart\b/g;

/** `text` with this server's address (`base`) in every sample that starts a client without one. */
export function ownSamples(text, base) {
  if (!base || !/agent402/i.test(text)) return text;
  return text
    .replace(JS_CALL, (_m, call, rest) => (rest === "{" ? `${call}({ baseUrl: '${base}',` : `${call}({ baseUrl: '${base}' })`))
    .replace(PY_CALL, (_m, call, rest) => (rest === ")" ? `${call}(base_url='${base}')` : `${call}(base_url='${base}', `))
    .replace(NAMED_DEFAULT, "// this server")
    .replace(ENV_DEFAULT, (_m, before) => `${before}${base}`)
    .replace(ARGS, (m, q, gap, env) => (env ? `${m} ${q}AGENT402_URL${q}:${gap}${q}${base}${q},` : `${m}, ${q}env${q}:${gap}{ ${q}AGENT402_URL${q}:${gap}${q}${base}${q} }`))
    .replace(ELIZA, (_m, open, q, gap, first) => `${open}${q}AGENT402_BASE_URL${q}: ${q}${base}${q},${gap}${first}`)
    .replace(LOCAL, (m, q) => `${m}, ${q}environment${q}: { ${q}AGENT402_URL${q}: ${q}${base}${q} }`)
    .replace(TOML, (m, before, args, q, env) => (env ? `${m} AGENT402_URL = ${q}${base}${q},` : `${m}${before || "\n"}env = { AGENT402_URL = ${q}${base}${q} }`))
    .replace(ADD, (m, app, flags) => (flags.includes("AGENT402_URL=") ? m : `${app} mcp add agent402${flags} ${app === "codex" ? "--env" : "-e"} AGENT402_URL=${base} -- `))
    .replace(RUN, (m) => `AGENT402_URL=${base} ${m}`)
    .replace(INIT, "$1   # then add AGENT402_URL to the env of each agent402 entry it wrote")
    .replace(PROVIDER, (m) => `AGENT402_UPSTREAM=${base} ${m}`)
    .replace(GATEWAY, (m) => `AGENT402_UPSTREAM=${base} ${m}`);
}
