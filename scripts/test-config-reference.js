// The configuration reference covers every environment variable the server reads.
//   - every name src/ reads (scripts/lib/env-reads.js) has a purpose line in
//     docs/configuration.json, or is listed there as not a setting (notEnv);
//   - every purpose line and notEnv entry names something the code still has;
//   - every name built at run time has its pattern listed;
//   - docs/configuration.md is what scripts/gen-config-reference.js writes now;
//   - no purpose line carries a dollar figure or an em dash.
// Controls: planted sources prove the scan sees each read shape and ignores a
// name that is only mentioned in a comment.
//
//   node scripts/test-config-reference.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSource, scanTree, envNames, stripComments } from "./lib/env-reads.js";
import { buildReference, CONFIG_PATH, DOC_PATH, defaultOf, isCostShapedName, WITHHELD_DEFAULT_TEXT } from "./gen-config-reference.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const list = (a) => (a.length ? `:\n  ${a.slice(0, 40).join("\n  ")}${a.length > 40 ? `\n  ... and ${a.length - 40} more` : ""}` : "");

const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
const { text, scan, names } = buildReference({ config });

ok(names.length >= 500, `the scan sees the server's settings (${names.length} names)`);
const undocumented = names.filter((n) => !String(config.vars[n] || "").trim());
ok(undocumented.length === 0, `every environment variable src/ reads has a purpose line in docs/configuration.json (add it, then node scripts/gen-config-reference.js --write)${list(undocumented)}`);
const stale = Object.keys(config.vars).filter((n) => !scan.vars.has(n));
ok(stale.length === 0, `every purpose line names a variable src/ still reads (delete the others)${list(stale)}`);
const staleNot = Object.keys(config.notEnv || {}).filter((n) => !scan.vars.has(n));
ok(staleNot.length === 0, `every notEnv entry is a literal src/ still has${list(staleNot)}`);
const both = Object.keys(config.notEnv || {}).filter((n) => n in config.vars);
ok(both.length === 0, `no name is both a setting and not one${list(both)}`);
const missingPatterns = [...scan.templates.keys()].filter((t) => !String(config.patterns?.[t] || "").trim());
const stalePatterns = Object.keys(config.patterns || {}).filter((t) => !scan.templates.has(t));
ok(missingPatterns.length === 0 && stalePatterns.length === 0, `every name built at run time has its pattern listed, and no listed pattern is gone${list([...missingPatterns, ...stalePatterns])}`);
const dollars = Object.entries(config.vars).filter(([, d]) => /\$\s?\d|—/.test(d)).map(([n]) => n);
ok(dollars.length === 0, `no purpose line carries a dollar figure or an em dash${list(dollars)}`);
// A purpose that ends in a bare "(on)" reads as the setting's default. A switch says how it is turned on and what it is unset.
const bareState = Object.entries(config.vars).filter(([, d]) => /\((?:on|off)\)\.?$/.test(String(d).trim())).map(([n]) => n);
ok(bareState.length === 0, `no purpose line ends in a bare (on) or (off): say "Set to on to ..." and "(off by default)"${list(bareState)}`);
{
  const { mediaMeterEnabled } = await import("../src/gateway-meter.js");
  const { webBotAuthEnabled } = await import("../src/web-bot-auth.js");
  for (const [n, read] of [["METERED_MEDIA", mediaMeterEnabled], ["WEB_BOT_AUTH", webBotAuthEnabled]]) ok(read({}) === false && read({ [n]: "on" }) === true && /^Set to on to .*\(off by default\)\.$/.test(config.vars[n]), `${n} is off unless set to on, and its purpose line says so`);
}
// A default that reads as a cost (a gas, fee, query or relayer figure, a
// margin or markup, an exchange rate the server prices gas with) is never
// printed: the variable is listed in docs/configuration.json `withheldDefaults`
// and its row reads WITHHELD_DEFAULT_TEXT.
{
  const rowCells = (n) => { const line = text.split("\n").find((l) => l.startsWith(`| \`${n}\` |`)); return line ? line.split(" | ") : []; };
  const printed = (n) => { const c = rowCells(n); return c.length >= 4 && /^`[^`]+`$/.test(c[2].trim()); };
  const costShaped = names.filter((n) => isCostShapedName(n) && printed(n));
  ok(costShaped.length === 0, `no documented default reads as a cost (add the name to withheldDefaults, then node scripts/gen-config-reference.js --write)${list(costShaped)}`);
  const withheld = Object.keys(config.withheldDefaults || {});
  const unknownWithheld = withheld.filter((n) => !(n in config.vars));
  ok(unknownWithheld.length === 0, `every withheldDefaults entry names a documented variable${list(unknownWithheld)}`);
  const leaked = withheld.filter((n) => printed(n) || (config.defaults && n in config.defaults) || rowCells(n)[2]?.trim() !== WITHHELD_DEFAULT_TEXT);
  ok(leaked.length === 0, `every withheld default reads "${WITHHELD_DEFAULT_TEXT}" and has no defaults entry${list(leaked)}`);
  for (const n of ["ATTEST_MAX_GAS_USD", "ATTEST_SCHEMA_MAX_GAS_USD", "ATTEST_ETH_USD", "DATABENTO_MAX_QUERY_USD", "ROBINHOOD_RELAYER_MIN_PRICE_USD", "INK_RELAYER_MIN_PRICE_USD", "PLANTED_MARKUP_BPS", "PLANTED_VENDOR_COST_USD"]) ok(isCostShapedName(n), `control: ${n} reads as a cost-shaped name`);
  for (const n of ["MAX_CALL_USD", "EXTERNAL_MAX_UNSETTLED_USD", "TEMPO_UPSTREAM_BUYER_LOW_USD", "PRICE_WEBHOOK_MAX", "DATABENTO_COST_TIMEOUT_MS", "FACILITATOR_GAS_CHECK_MS"]) ok(!isCostShapedName(n), `control: ${n} does not read as a cost-shaped name`);
  // Nor does a withheld figure appear beside its variable's name in the wiki,
  // docs/ or the changelogs (CHANGELOG.md, src/changelog.js). Each figure is
  // read from the code; only names are printed here.
  const figureOf = async (n) => {
    if (n === "ROBINHOOD_RELAYER_MIN_PRICE_USD") return String((await import("../src/network-floors.js")).robinhoodRelayerMinPriceUsd({}));
    if (n === "INK_RELAYER_MIN_PRICE_USD") return String((await import("../src/network-floors.js")).inkRelayerMinPriceUsd({}));
    const files = [...(scan.vars.get(n)?.files || [])];
    return defaultOf(n, files.map((f) => stripComments(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"))));
  };
  const figures = [];
  for (const n of withheld) { const v = await figureOf(n); if (v !== null && Number(v) !== 0) figures.push([n, v]); }
  ok(figures.length === withheld.length, `every withheld default has a figure read from the code (${figures.length} of ${withheld.length})`);
  const walkMd = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkMd(join(d, e.name)) : /\.(md|json|txt)$/.test(e.name) ? [join(d, e.name)] : []));
  const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
  const surfaces = [...walkMd(join(ROOT_DIR, "wiki")), ...walkMd(join(ROOT_DIR, "docs")), join(ROOT_DIR, "CHANGELOG.md"), join(ROOT_DIR, "CHANGELOG-archive.md"), join(ROOT_DIR, "src", "changelog.js")];
  // The figure as a number token within 240 characters after a mention of the name.
  const figureNear = (body, n, v) => {
    const num = new RegExp(String.raw`(?<![\d.])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\d])`);
    let i = body.indexOf(n);
    while (i !== -1) { if (num.test(body.slice(i, i + n.length + 240))) return true; i = body.indexOf(n, i + 1); }
    return false;
  };
  const shown = [];
  for (const f of surfaces) {
    const body = readFileSync(f, "utf8");
    for (const [n, v] of figures) if (figureNear(body, n, v)) shown.push(`${f.slice(ROOT_DIR.length)}: ${n}`);
  }
  ok(shown.length === 0, `no withheld default's figure appears beside its name in wiki/, docs/ or the changelogs${list(shown)}`);
  ok(figures.length > 0 && figureNear(`set ${figures[0][0]} (default ${figures[0][1]}) here`, figures[0][0], figures[0][1]) && !figureNear(`set ${figures[0][0]} to change it`, figures[0][0], figures[0][1]), "control: a figure beside the name is seen, a sentence without it is not");
  // Control: the same build with the withheld list emptied prints the figures, and the guard sees them.
  const bare = buildReference({ config: { ...config, withheldDefaults: {} } }).text;
  const bareRow = (n) => (bare.split("\n").find((l) => l.startsWith(`| \`${n}\` |`)) || "").split(" | ")[2]?.trim() || "";
  ok(/^`[^`]+`$/.test(bareRow("ATTEST_MAX_GAS_USD")) && /^`[^`]+`$/.test(bareRow("DATABENTO_MAX_QUERY_USD")), "control: without the withheld list the reference would print these defaults");
}
let cur = ""; try { cur = readFileSync(DOC_PATH, "utf8"); } catch { /* missing */ }
ok(cur === text, "docs/configuration.md is current (node scripts/gen-config-reference.js --write)");
ok(!/—/.test(text), "the generated reference has no em dash");

// Controls: each read shape is seen; a name in a comment is not.
const planted = scanSource([
  "const a = process.env.PLANTED_MEMBER || 5;",
  "const b = env[\"PLANTED_BRACKET\"];",
  "const { PLANTED_DESTRUCTURED, other } = process.env;",
  "const c = envMs(\"PLANTED_HELPER\", 1000);",
  "const d = process.env?.PLANTED_OPTIONAL;",
  "// PLANTED_COMMENT_ONLY is mentioned here",
  "/* process.env.PLANTED_BLOCK_COMMENT */",
  "const e = env[`PLANTED_TEMPLATE_${id}`];",
].join("\n"));
for (const n of ["PLANTED_MEMBER", "PLANTED_BRACKET", "PLANTED_DESTRUCTURED", "PLANTED_HELPER", "PLANTED_OPTIONAL"]) ok(planted.names.has(n), `control: the scan sees ${n}`);
ok(!planted.names.has("PLANTED_COMMENT_ONLY") && !planted.names.has("PLANTED_BLOCK_COMMENT"), "control: a name only in a comment is not a read");
ok(planted.templates.includes("PLANTED_TEMPLATE_<X>"), "control: a name built at run time is reported by its template");
// Comment markers inside a string, a template or a regular expression are
// text, not comments: the read after them is still seen, and a real comment
// after a quote-bearing comment still hides its name.
const literals = scanSource([
  "const accept = \"image/*\";",
  "const a = process.env.PLANTED_AFTER_STRING_STAR;",
  "const glob = 'a//b', b = process.env.PLANTED_AFTER_STRING_SLASHES;",
  "const t = `x/*${process.env.PLANTED_IN_TEMPLATE_EXPR}/*`, u = `${ { k: 1 }.k }//`;",
  "const c = process.env.PLANTED_AFTER_TEMPLATE;",
  "const re = /\\/*x/g, re2 = /[/*]/;",
  "const d = process.env.PLANTED_AFTER_REGEX;",
  "const q = n / 2 / 3; const e = process.env.PLANTED_AFTER_DIVISION;",
  "// it's a comment with a quote and process.env.PLANTED_QUOTED_COMMENT",
  "const f = process.env.PLANTED_AFTER_QUOTED_COMMENT; /* ' \" ` */",
  "const g = process.env.PLANTED_AFTER_BLOCK; /* closes */ x = 1;",
].join("\n"));
for (const n of ["PLANTED_AFTER_STRING_STAR", "PLANTED_AFTER_STRING_SLASHES", "PLANTED_IN_TEMPLATE_EXPR", "PLANTED_AFTER_TEMPLATE", "PLANTED_AFTER_REGEX", "PLANTED_AFTER_DIVISION", "PLANTED_AFTER_QUOTED_COMMENT", "PLANTED_AFTER_BLOCK"]) ok(literals.names.has(n), `a comment marker inside a string, template or regex hides no read: the scan sees ${n}`);
ok(!literals.names.has("PLANTED_QUOTED_COMMENT"), "control: a comment that holds a quote character is still a comment");
ok(stripComments("const s = \"/*\"; /* gone */ const t = 1; // gone too").replace(/\s+/g, " ").trim() === "const s = \"/*\"; const t = 1;", "stripComments keeps string text and removes only real comments");
ok(defaultOf("PLANTED_MEMBER", ["const a = process.env.PLANTED_MEMBER || 5;"]) === "5" && defaultOf("PLANTED_HELPER", ["envMs(\"PLANTED_HELPER\", 10_000)"]) === "10000", "control: the default is read from both fallback shapes");
// Arithmetic binds tighter than the fallback: the default is the product, not
// its first factor; a tail naming a constant or a call has no plain value.
ok(defaultOf("PLANTED_MUL", ["const a = Number(process.env.PLANTED_MUL || 24 * 3600_000);"]) === "86400000", "a multiplied default is the product (24 * 3600_000 reads 86400000)");
ok(defaultOf("PLANTED_MUL2", ["envMs(\"PLANTED_MUL2\", 10 * 60_000)"]) === "600000" && defaultOf("PLANTED_EXP", ["envMs(\"PLANTED_EXP\", 3 * 864e5)"]) === "259200000", "the helper shape and exponent literals are evaluated too");
ok(defaultOf("PLANTED_SCALED", ["Number(process.env.PLANTED_SCALED || 10) * 1000"]) === "10", "a factor outside the fallback's parentheses is not part of the default");
ok(defaultOf("PLANTED_NAMED", ["process.env.PLANTED_NAMED || 24 * HOUR_MS"]) === null && defaultOf("PLANTED_CALL", ["process.env.PLANTED_CALL || 60 * 1000 * Math.max(1, 2)"]) === null, "a tail that names a constant or a call prints no default");
// A name that is itself another setting's fallback does not own the chain's
// literal (POW_SECRET read as TRAFFIC_HASH_SALT's fallback printed "traffic",
// the traffic salt's last resort, while its own unset value is a random secret).
ok(["process.env.PLANTED_A || process.env.PLANTED_B || \"x\"", "env.PLANTED_A ?? env.PLANTED_B ?? 'x'", "process.env[\"PLANTED_A\"] || process.env[\"PLANTED_B\"] || 5"].every((t) => defaultOf("PLANTED_B", [t]) === null), "a fallback name in a chain is given no default from the chain's literal");
ok(defaultOf("PLANTED_A", ["process.env.PLANTED_A || \"x\""]) === "x" && defaultOf("PLANTED_B", ["const n = a || 1; const b = process.env.PLANTED_B || \"y\";"]) === "y", "control: a chain's first name and a plain fallback still read their literal");
{
  const cell = (n) => text.split("\n").find((l) => l.startsWith(`| \`${n}\` |`))?.split(" | ")[2]?.trim();
  ok(cell("HANGUP_FORGIVE_WINDOW_MS") === "`86400000`" && cell("SANCTIONS_LIST_TIMEOUT_MS") === "`600000`", "the reference prints multiplied defaults whole (HANGUP_FORGIVE_WINDOW_MS, SANCTIONS_LIST_TIMEOUT_MS)");
  ok(cell("POW_SECRET") === "", `POW_SECRET prints no default (its unset value is a random secret per process; got ${cell("POW_SECRET")})`);
  const shortMs = names.filter((n) => /_MS$/.test(n) && /^`([1-9]\d?)`$/.test(cell(n) || ""));
  ok(shortMs.length === 0, `no millisecond default reads as a bare one- or two-digit number (a first factor printed alone)${list(shortMs)}`);
}

// A default that is not a plain literal at the read site (a named constant,
// an expression, a branch) is given in docs/configuration.json `defaults`,
// and each one must equal what the code falls back to with the variable
// unset, read here from the code itself. A name the literal scan already
// reads takes no entry, and an entry with no check here fails.
{
  const srcText = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  const unset = async (names, fn) => {
    const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    try { return await fn(); } finally { for (const n of names) if (before[n] !== undefined) process.env[n] = before[n]; }
  };
  const CODE_DEFAULTS = {
    COINGECKO_UNSETTLED_PER_CALLER_HOUR: async () => {
      const m = await import("../src/tools/coingecko-rate.js");
      // The read falls back to the module's exported constant.
      return /COINGECKO_UNSETTLED_PER_CALLER_HOUR\);\s*return [^;]*\?\s*n\s*:\s*CG_UNSETTLED_PER_CALLER_HOUR_DEFAULT;/.test(srcText("src/tools/coingecko-rate.js")) ? String(m.CG_UNSETTLED_PER_CALLER_HOUR_DEFAULT) : null;
    },
    // Unset reads as on: only "off" leaves the build to an operator.
    CREDITS_INDEXES: async () => (/String\(process\.env\.CREDITS_INDEXES \|\| ""\)\.toLowerCase\(\) !== "off"/.test(srcText("src/credits.js")) ? "on" : null),
    // Public credits terms (/terms prints both): the cents the read answers with the variable unset.
    CREDITS_BALANCE_MAX_USD: async () => unset(["CREDITS_BALANCE_MAX_USD"], async () => String((await import("../src/credits-sales.js")).creditsBalanceMaxCents() / 100)),
    CREDITS_DAILY_MAX_USD: async () => unset(["CREDITS_DAILY_MAX_USD"], async () => String((await import("../src/credits-sales.js")).creditsDailyMaxCents() / 100)),
    FUNNEL_FOUND_CAP: async () => unset(["FUNNEL_FOUND_CAP"], async () => String((await import("../src/funnel-sources.js?cap")).FOUND_CAP)),
    FUNNEL_FOUND_WINDOW_MS: async () => unset(["FUNNEL_FOUND_WINDOW_MS"], async () => String((await import("../src/funnel-sources.js?window")).FOUND_WINDOW_MS)),
    // Seller ads at once with the variable unset.
    SELLER_ADS_MAX: async () => unset(["SELLER_ADS_MAX"], async () => String((await import("../src/sponsored-switch.js")).sellerAdsMax())),
    // The sponsored first call's per-address count with the variable unset.
    SPONSORED_ADDRESS_DAILY_MAX: async () => unset(["SPONSORED_ADDRESS_DAILY_MAX"], async () => String((await import("../src/sponsored-listing.js")).addressDailyMax())),
    // The EVM validity floor's mode on a paid server with the variable unset.
    EVM_VALIDITY_FLOOR: async () => (await import("../src/evm-validity.js")).evmValidityMode({}),
    // The task and job run bound the loopback dispatcher's waits are derived from (src/run-limits.js).
    AGENT402_MCP_TASK_RUN_MS: async () => unset(["AGENT402_MCP_TASK_RUN_MS"], async () => String((await import("../src/run-limits.js")).taskRunMs())),
    // The Tempo tokens offered with the variable unset: the names the shared reader falls back to (src/tempo-currencies.js).
    TEMPO_CURRENCY: async () => {
      const m = await import("../src/tempo-currencies.js");
      const names = m.tempoCurrencyList({}).map((a) => m.TEMPO_DOLLAR_TOKENS.find((t) => t.address === a)?.alias).join(",");
      return names === m.TEMPO_DEFAULT_CURRENCY && m.tempoCurrencyList({ TEMPO_CURRENCY: " " }).join() === m.tempoCurrencyList({}).join() ? names : null;
    },
    // With no keyed lane configured, the first Solana endpoint read (src/rpc-terms.js).
    SOLANA_RPC_URL: async () => unset(["SOLANA_RPC_URL", "ALCHEMY_API_KEY"], async () => (await import("../src/rpc-terms.js")).defaultSolanaRpcs({})[0] ?? null),
  };
  const explicit = config.defaults || {};
  const texts = new Map();
  const literalOf = (n) => defaultOf(n, [...(scan.vars.get(n)?.files || [])].map((f) => { if (!texts.has(f)) texts.set(f, stripComments(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"))); return texts.get(f); }));
  const unknown = Object.keys(explicit).filter((n) => !(n in config.vars));
  ok(unknown.length === 0, `every defaults entry names a documented variable${list(unknown)}`);
  const shadow = Object.keys(explicit).filter((n) => literalOf(n) !== null);
  ok(shadow.length === 0, `no defaults entry stands in for a literal the scan reads at the read site${list(shadow)}`);
  const unchecked = Object.keys(explicit).filter((n) => !CODE_DEFAULTS[n]);
  ok(unchecked.length === 0, `every defaults entry has a check against the code here${list(unchecked)}`);
  for (const [n, read] of Object.entries(CODE_DEFAULTS)) {
    const code = await read();
    ok(code !== null && explicit[n] === code, `${n}: the documented default is what the code falls back to (doc ${JSON.stringify(explicit[n])}, code ${JSON.stringify(code)})`);
  }
  // The rows the code gives a default carry it in the reference.
  const rowDefault = (n) => { const line = text.split("\n").find((l) => l.startsWith(`| \`${n}\` |`)); const cells = line ? line.split(" | ") : []; return cells.length >= 4 ? cells[2].trim() : null; };
  const blank = [...Object.keys(CODE_DEFAULTS), "CREDITS_INDEX_DELAY_MS"].filter((n) => !/^`[^`]+`$/.test(rowDefault(n) || ""));
  ok(blank.length === 0, `each of these rows carries its default in docs/configuration.md${list(blank)}`);
  ok(rowDefault("FUNNEL_FOUND_CAP") === "`50000`", `the rows read the code's values (${rowDefault("FUNNEL_FOUND_CAP")})`);
}

// Control: a planted tree with a new read fails the coverage check.
const dir = mkdtempSync(join(tmpdir(), "a402-config-ref-"));
try {
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.js"), "export const x = process.env.PORT || 3000; export const y = process.env.PLANTED_NEW_SETTING;\n");
  const t = scanTree(join(dir, "src"), dir);
  const miss = envNames(t, config).filter((n) => !config.vars[n]);
  ok(miss.length === 1 && miss[0] === "PLANTED_NEW_SETTING", `control: a new variable with no purpose line is reported (${miss.join(", ")})`);
} finally { rmSync(dir, { recursive: true, force: true }); }

// The subsystem rules name the settings their modules added, with the
// default each module holds (the rules file is what a session reads first).
{
  const ops = readFileSync(new URL("../.claude/rules/ops.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const [name, dflt, file, inSrc] of [
    ["SOLANA_ACTIVITY_STUCK_SCANS", "3", "src/revenue-live.js", /SOLANA_ACTIVITY_STUCK_SCANS\) \|\| 3\)/],
    ["UPSTREAM_CALL_DAYS_FLUSH_MS", "60000", "src/upstream-call-days.js", /UPSTREAM_CALL_DAYS_FLUSH_MS\) \|\| 60_000\)/],
    ["UPSTREAM_CALL_DAYS_FILE", "/data/upstream-call-days.json", "src/upstream-call-days.js", /UPSTREAM_CALL_DAYS_FILE \|\| join\(dataRoot\(\), "upstream-call-days\.json"\)/],
  ]) {
    ok(inSrc.test(read(file)) && new RegExp(`\`${name}\`[^.;]{0,60}default \`?${dflt.replace(/[./]/g, (c) => `\\${c}`)}`).test(ops), `.claude/rules/ops.md names ${name} with the default ${file} holds (${dflt})`);
  }
}

// The same for .claude/rules/payments.md: the per-day floor of the
// returning-wallet bar, the three Tempo gas sponsorship caps and the upto
// Permit2 sponsorship's day cap and per-wallet share.
{
  const pay = readFileSync(new URL("../.claude/rules/payments.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const [name, dflt, file, inSrc] of [
    ["RETURNING_WALLET_MIN_DAY_SPEND_USD", "0.05", "src/returning-wallet.js", /minDaySpendUsd: 0\.05\b/],
    ["TEMPO_GAS_SPONSOR_DAILY_MAX_USD", "5", "src/tempo-charge-sponsor.js", /dailyMaxUsd: 5\b/],
    ["TEMPO_GAS_SPONSOR_PAYER_DAILY_MAX_USD", "1", "src/tempo-charge-sponsor.js", /payerDailyMaxUsd: 1\b/],
    ["TEMPO_GAS_SPONSOR_MAX_FEE_USD", "0.01", "src/tempo-charge-sponsor.js", /maxFeeUsd: 0\.01\b/],
    ["X402_UPTO_GAS_SPONSOR_DAILY_MAX", "500", "src/upto-gas-budget.js", /dailyMax: 500\b/],
    ["X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY", "20", "src/upto-gas-budget.js", /perPayerDaily: 20\b/],
  ]) {
    ok(inSrc.test(read(file)) && new RegExp(`\`${name}\`[^.;]{0,60}default \`?${dflt.replace(/[./]/g, (c) => `\\${c}`)}`).test(pay), `.claude/rules/payments.md names ${name} with the default ${file} holds (${dflt})`);
  }
  // The upto Permit2 sponsorship's two caps: the public variable table
  // (wiki) and the configuration reference say the default the code holds.
  const { UPTO_GAS_SPONSOR_DEFAULTS: D } = await import("../src/upto-gas-budget.js");
  const wiki = read("wiki/Self-Hosting-Variables.md");
  for (const [name, dflt] of [["X402_UPTO_GAS_SPONSOR_DAILY_MAX", D.dailyMax], ["X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY", D.perPayerDaily]]) {
    const row = wiki.split("\n").find((l) => l.startsWith(`| \`${name}\` |`)) || "";
    ok(new RegExp(`\\(default ${dflt}[;)]`).test(row) && new RegExp(`\\(default ${dflt}[;)]`).test(String(config.vars[name] || "")), `wiki/Self-Hosting-Variables.md and docs/configuration.json give ${name} the default src/upto-gas-budget.js holds (${dflt})`);
  }
}

// The funnel's settings are each named, with their defaults, in the
// path-scoped rules the funnel's readers load (.claude/rules/): a narrow
// named prefix, read from src/funnel.js and src/funnel-sources.js.
{
  const { readFileSync: rf, readdirSync: rd } = await import("node:fs");
  const src = ["src/funnel.js", "src/funnel-sources.js"].map((f) => { try { return rf(new URL(`../${f}`, import.meta.url), "utf8"); } catch { return ""; } }).join("\n");
  const vars = [...new Set([...src.matchAll(/\benv\.(FUNNEL_[A-Z0-9_]+)/g)].map((m) => m[1]))];
  const rules = rd(new URL("../.claude/rules/", import.meta.url)).filter((f) => f.endsWith(".md")).map((f) => rf(new URL(`../.claude/rules/${f}`, import.meta.url), "utf8")).join("\n");
  const missing = vars.filter((v) => !new RegExp(`\`${v}\`[^\\n]{0,40}\\(default`).test(rules));
  ok(vars.length >= 4 && missing.length === 0, `every FUNNEL_* setting is named with its default in .claude/rules (${vars.length} read${missing.length ? `; missing: ${missing.join(", ")}` : ""})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
