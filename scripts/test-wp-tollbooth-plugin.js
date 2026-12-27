#!/usr/bin/env node
// Static checks on the WordPress tollbooth plugin. CI has no PHP runtime, so
// this asserts the shape of the logic in the PHP source and its README:
//   1. should_skip() decides from what WordPress serves (is_admin(), the
//      login script), never from a prefix of the raw REQUEST_URI.
//   2. A verifier pass must carry an HMAC bound to this request (kind,
//      resource, a fresh nonce, the credential), compared with hash_equals;
//      a bare {"ok": true} is not a pass.
//   3. The verifier is used only with a shared secret configured.
//   4. The README documents that contract (same domain string) and does not
//      promise a /verify route on the Cloudflare Worker.
//   5. The plugin header version and the VERSION constant agree.
//   6. A Verifier URL with no usable secret (an upgrade from before the
//      secret) keeps failing closed and raises an escaped, administrators-only
//      notice on every admin page; the README carries an Upgrading note.
//   7. The plugin's AI_BOTS list is tollbooth/bots.js AI_BOTS, entry for entry.
//   8. The plugin run in PHP, when there is one here: a free path is free, and
//      one with a query, an odd path or a rewrite header is charged.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AI_BOTS, AI_USER_FETCHERS, KNOWN_FREE_GROUPS, DEFAULT_FREE_PATHS } from "../tollbooth/bots.js";
import { createHmac, createHash } from "node:crypto";

const php = readFileSync(new URL("../tollbooth/deploy/wordpress/agent402-tollbooth.php", import.meta.url), "utf8");
const readme = readFileSync(new URL("../tollbooth/deploy/wordpress/README.md", import.meta.url), "utf8");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

// Body of a PHP method: from its signature to the matching closing brace.
function methodBody(name) {
  const start = php.search(new RegExp(`function\\s+${name}\\s*\\(`));
  if (start < 0) return "";
  const open = php.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < php.length; i++) {
    if (php[i] === "{") depth++;
    else if (php[i] === "}" && --depth === 0) return php.slice(open + 1, i);
  }
  return "";
}
const code = (s) => s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

// 1. skip rule
const skip = code(methodBody("should_skip"));
ok(skip.length > 0, "should_skip() exists");
ok(/is_admin\(\)/.test(skip), "should_skip() uses is_admin()");
ok(!/REQUEST_URI/.test(skip), "should_skip() does not read the raw REQUEST_URI");
ok(!/strpos\s*\(\s*\$uri/.test(php), "no prefix match on a raw URI anywhere in the plugin");
const login = code(methodBody("is_login_request"));
ok(/pagenow/.test(login) && /SCRIPT_FILENAME/.test(login) && !/REQUEST_URI/.test(login), "the login skip reads the running script, not the URI");
const uriReaders = [...php.matchAll(/function\s+(\w+)\s*\(/g)].map((m) => m[1]).filter((n) => /REQUEST_URI/.test(code(methodBody(n))));
ok(uriReaders.sort().join() === "canonical_resource,is_free_path", `only canonical_resource() and the exact-match is_free_path() read REQUEST_URI (found: ${uriReaders.join(", ") || "none"})`);

// 2. bound verifier answer
const verify = code(methodBody("verify_with_worker"));
ok(/random_bytes\(\s*16\s*\)/.test(verify) && /'nonce'\s*=>\s*\$nonce/.test(verify), "each verifier call sends a fresh 16-byte nonce");
ok(!/!empty\(\$j\['ok'\]\)/.test(php), "no bare {\"ok\": true} acceptance");
ok(/return\s+self::verifier_answer_ok\(/.test(verify), "verify_with_worker() returns the bound-answer check");
const answer = code(methodBody("verifier_answer_ok"));
ok(/\(\$j\['ok'\]\s*\?\?\s*null\)\s*!==\s*true/.test(answer), "ok must be literal true");
ok(/hash_equals\(\s*\$nonce\s*,\s*\$j\['nonce'\]\s*\)/.test(answer), "nonce echoed back, compared with hash_equals");
ok(/hash_hmac\(\s*'sha256'\s*,\s*self::verify_message\(\s*\$kind\s*,\s*\$resource\s*,\s*\$nonce\s*,\s*\$token\s*\)\s*,\s*\$secret\s*\)/.test(answer), "sig = HMAC-SHA256(secret, verify_message(kind, resource, nonce, token))");
ok(/hash_equals\(\s*\$expected\s*,/.test(answer), "sig compared with hash_equals");
const msg = code(methodBody("verify_message"));
ok(/self::VERIFY_DOMAIN\s*\.\s*"\\n"\s*\.\s*\$kind\s*\.\s*"\\n"\s*\.\s*\$resource\s*\.\s*"\\n"\s*\.\s*\$nonce\s*\.\s*"\\n"\s*\.\s*hash\('sha256',\s*\(string\)\$token\)/.test(msg), "message = domain \\n kind \\n resource \\n nonce \\n sha256(token)");
const domain = (php.match(/const VERIFY_DOMAIN\s*=\s*'([^']+)'/) || [])[1];
ok(domain === "agent402-tollbooth-verify.v1", `domain string pinned (${domain})`);

// 3. secret gate
const ready = code(methodBody("verifier_ready"));
ok(/verifier_url/.test(ready) && /strlen\(\$opts\['verifier_secret'\]\)\s*>=\s*self::MIN_SECRET_LEN/.test(ready), "verifier used only with a URL and a long enough secret");
const gate = code(methodBody("gate"));
ok((gate.match(/self::verifier_ready\(\$opts\)/g) || []).length === 2 && !/!empty\(\$opts\['verifier_url'\]\)/.test(gate), "both rails require verifier_ready()");
ok(/'verifier_secret'\s*=>\s*''/.test(code(methodBody("defaults"))), "verifier_secret defaults to empty");
ok(/value=""/.test(php.slice(php.indexOf("att-verifier-secret"), php.indexOf("att-verifier-secret") + 400)), "the settings form never echoes the saved secret");

// 4. README contract
ok(!/exposes a `POST \/verify`/.test(readme), "README no longer promises a /verify route on the Worker");
ok(readme.includes(domain) && /HMAC-SHA256/.test(readme) && /"nonce"/.test(readme) && /bare `\{"ok": true\}`/.test(readme), "README documents the signed-answer contract");
// The documented message, computed here, is what a verifier produces; the PHP
// builds the same five lines (asserted above).
const doc = [domain, "pow", "https://site.test/p", "ab".repeat(16), createHash("sha256").update("tok").digest("hex")].join("\n");
ok(/^[0-9a-f]{64}$/.test(createHmac("sha256", "s".repeat(32)).update(doc).digest("hex")), "documented message signs to a 64-hex sig");

// 5. version agreement
const header = (php.match(/\*\s*Version:\s*([0-9.]+)/) || [])[1];
const constant = (php.match(/const VERSION\s*=\s*'([0-9.]+)'/) || [])[1];
ok(header && header === constant, `plugin header version (${header}) matches VERSION (${constant})`);
ok(header !== "0.1.0", "plugin version bumped past 0.1.0");

// 6. upgrade notice for a Verifier URL without a secret
ok(/add_action\('admin_notices',\s*\[__CLASS__,\s*'admin_notice_verifier_secret'\]\)/.test(code(methodBody("init"))), "init() registers the verifier-secret admin notice");
const missing = code(methodBody("verifier_secret_missing"));
ok(/!empty\(\$opts\['verifier_url'\]\)\s*&&\s*!self::verifier_ready\(\$opts\)/.test(missing), "the notice condition is a Verifier URL set and the verifier not ready (no secret, or too short)");
const notice = code(methodBody("admin_notice_verifier_secret"));
const firstLine = notice.split("\n").map((l) => l.trim()).find(Boolean) || "";
ok(/^if \(!current_user_can\('manage_options'\)\) return;$/.test(firstLine), "the notice is for administrators only (manage_options checked first)");
ok(/if \(!self::verifier_secret_missing\(\$opts\)\) return;/.test(notice), "the notice shows only while the secret is missing");
ok(!/get_current_screen|\$hook|\$_GET\['page'\]|pagenow/.test(notice), "the notice is not limited to the plugin's own screen (shows on every admin page)");
ok(!/\becho\b/.test(notice) && /printf\(/.test(notice), "the notice prints through one printf");
// The printf call's top-level arguments (commas inside nested calls and
// quoted strings do not split).
function topLevelArgs(src, at) {
  const args = []; let depth = 0, cur = "", quote = null;
  for (let i = src.indexOf("(", at) + 1; i < src.length; i++) {
    const c = src[i];
    if (quote) { cur += c; if (c === "\\") { cur += src[++i]; } else if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === "(") depth++;
    if (c === ")") { if (depth === 0) { args.push(cur.trim()); return args; } depth--; }
    if (c === "," && depth === 0) { args.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  return args;
}
const printfArgs = topLevelArgs(notice, notice.indexOf("printf(")).slice(1);
ok(printfArgs.length === 4 && printfArgs.every((a) => /^esc_(html|url|attr)(__)?\(/.test(a)), `every printed value is escaped (${printfArgs.map((a) => a.slice(0, 12)).join(" | ")})`);
ok(/Verifier secret/.test(notice) && /crawlers that pay \(x402\) are refused with a 402/.test(notice) && /needs this secret/.test(notice), "the notice says the verifier needs the new secret and that paying crawlers are refused until it is set");
ok(/notice notice-error/.test(notice), "the notice is an error notice");
ok(!/'note'/.test(code(methodBody("send_402"))) && /verifier_ready\(\$opts\) && !empty\(\$opts\['pay_to'\]\)/.test(code(methodBody("message_402"))), "the 402 reads the same readiness as the rails, so a URL without a secret is not advertised as verifying");
ok((gate.match(/self::verifier_ready\(\$opts\)/g) || []).length === 2, "the gate still fails closed without the secret (both rails require verifier_ready())");
const upgrading = readme.slice(readme.indexOf("## Upgrading"), readme.indexOf("\n## ", readme.indexOf("## Upgrading") + 5));
ok(upgrading.length > 40 && /0\.1\.1/.test(upgrading) && /fails closed/.test(upgrading) && /notice/.test(upgrading) && /Verifier secret/.test(upgrading), "the README has an Upgrading note for sites with a Verifier URL and no secret");
ok(!/\u2014/.test(upgrading) && !/\u2014/.test(notice), "no em dash in the notice or the Upgrading note");

// 6b. the notice for an owner who has not chosen whether assistants pay
{
  const b = code(methodBody("admin_notice_user_fetchers"));
  ok(/add_action\('admin_notices',\s*\[__CLASS__,\s*'admin_notice_user_fetchers'\]\)/.test(code(methodBody("init"))), "init() registers the assistants notice");
  ok(/current_user_can\('manage_options'\)/.test(b) && /has_filter\('agent402_tollbooth_charge_user_fetchers'\)\) return;/.test(b), "it is for administrators, and gone once the owner sets the filter either way");
  ok(/implode\(', ', self::USER_FETCHERS\)/.test(b) && /__return_true/.test(b) && /__return_false/.test(b), "it names the assistants and both choices");
  const args = topLevelArgs(b, b.indexOf("printf(")).slice(1);
  ok(args.length === 6 && args.every((a) => /^esc_html(__)?\(/.test(a)), "every printed value is escaped");
}

// 7. the bot list mirrors tollbooth/bots.js
{
  const block = (php.match(/const AI_BOTS = \[([\s\S]*?)\];/) || [])[1] || "";
  const phpBots = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  ok(phpBots.length > 20 && JSON.stringify(phpBots) === JSON.stringify(AI_BOTS), `the plugin's AI_BOTS is tollbooth/bots.js AI_BOTS (${phpBots.length} vs ${AI_BOTS.length})`);
}

// 8. robots.txt and the other discovery files are free; the 402 says what
// the site takes; a mode the plugin does not know charges nobody.
{
  const block = (php.match(/const FREE_PATHS = \[([\s\S]*?)\];/) || [])[1] || "";
  const phpPaths = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  ok(JSON.stringify(phpPaths) === JSON.stringify([...DEFAULT_FREE_PATHS]), `the plugin's FREE_PATHS is tollbooth/bots.js DEFAULT_FREE_PATHS (${phpPaths.length} vs ${DEFAULT_FREE_PATHS.length})`);
  const gateBody = code(methodBody("gate"));
  ok(gateBody.indexOf("self::is_free_path()") > 0 && gateBody.indexOf("self::is_free_path()") < gateBody.indexOf("self::should_charge("), "the gate lets a free path through before it decides who pays, in every mode");
  const fp = code(methodBody("is_free_path"));
  ok(/\$method !== 'GET' && \$method !== 'HEAD'/.test(fp), "only GET and HEAD read a free path");
  ok(/strpbrk\(\$path, "%\\\\;&#"\)/.test(fp) && /\$seg === '\.' \|\| \$seg === '\.\.'/.test(fp) && /\$seg === '' && \$i < \$last/.test(fp), "a path with a % escape, a backslash, a semicolon, a dot segment or an empty segment is not a free path");
  ok(/\$entry === \$path/.test(fp) && /'#\^' \. implode\('\[\^\/\]\*', \$parts\)/.test(fp) && /'\$#D'/.test(fp) && /preg_quote\(\$part, '#'\)/.test(fp) && !/strpos\s*\(\s*\$(raw|path)/.test(fp), "the match is exact or an anchored pattern with each part quoted, never a prefix");
  ok(/apply_filters\('agent402_tollbooth_free_paths', self::FREE_PATHS\)/.test(fp) && readme.includes("agent402_tollbooth_free_paths"), "the list is changed with the agent402_tollbooth_free_paths filter, and the README says so");
  const msg = code(methodBody("message_402"));
  ok(/verifier_ready\(\$opts\)/.test(msg) && (msg.match(/return '/g) || []).length === 4 && /if \(\$paid && \$pow\)/.test(msg) && /USDC via x402/.test(msg) && /offers no payment method and no proof-of-work/.test(msg), "the 402 message names a payment only when a wallet is set and a verifier can check it");
  const send = code(methodBody("send_402"));
  ok(/'message' => self::message_402\(\$opts\)/.test(send) && /\(empty\(\$opts\['pay_to'\]\) \|\| !self::verifier_ready\(\$opts\)\) \? \[\]/.test(send), "the 402 quotes no price while nothing can verify a payment");
  ok(/in_array\(\$opts\['mode'\], self::MODES, true\) \? \$opts\['mode'\] : 'observe'/.test(gateBody), "a saved mode the plugin does not know is read as observe: it charges nobody");
  const sc = code(methodBody("should_charge"));
  ok(/if \(self::is_known_bot\(\$ua\)\) return true;\s*if \(self::matches\(\$ua, self::KNOWN_FREE\) \|\| self::matches\(\$ua, self::AI_BOTS\)\) return false;\s*return !self::looks_human/.test(sc), "strict mode charges a listed crawler whatever it looks like, leaves search engines, previews, monitors and assistants free, and charges the rest unless it is a browser, as the Node gate does");
  const lh = code(methodBody("looks_human"));
  ok(/HTTP_SEC_FETCH_MODE/.test(lh) && /HTTP_SEC_FETCH_SITE/.test(lh) && /HTTP_REFERER/.test(lh) && /text\/css\|image/.test(lh), "a browser's own requests for a page's files (Sec-Fetch headers, a style sheet or image Accept, a same-site Referer) read as a browser");
  ok(/robots\.txt/.test(readme) && /## Free paths/.test(readme), "the README documents the free paths");
}

// 9. the lists mirror bots.js, and an assistant fetching for a person is free
// by default, as in every build.
{
  const listOf = (name) => [...((php.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`)) || [])[1] || "").matchAll(/'([^']+)'/g)].map((m) => m[1]);
  ok(JSON.stringify(listOf("USER_FETCHERS")) === JSON.stringify(AI_USER_FETCHERS), "the plugin's USER_FETCHERS is tollbooth/bots.js AI_USER_FETCHERS");
  ok(JSON.stringify(listOf("KNOWN_FREE")) === JSON.stringify(Object.values(KNOWN_FREE_GROUPS).flat()), "the plugin's KNOWN_FREE is tollbooth/bots.js KNOWN_FREE_GROUPS");
  ok(/array_diff\(self::AI_BOTS, self::USER_FETCHERS\)/.test(code(methodBody("is_known_bot"))) && /agent402_tollbooth_charge_user_fetchers/.test(readme), "user-triggered fetchers are free unless the filter charges them, and the README names it");
}

// 10. The proof-of-work is issued and checked by the plugin itself (run in
// PHP by hand; here, the shape): signed, bound to method and address, held to
// the difficulty, and claimed once by one atomic insert, claimed last.
{
  const check = code(methodBody("pow_check"));
  const order = ["hash_equals", "wrong resource", "expired", "difficulty below policy", "insufficient work", "pow_claim"].map((t) => check.indexOf(t));
  ok(order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), "a solution is checked signature first and claimed last, so a bad one never uses up a token");
  ok(/INSERT IGNORE INTO/.test(code(methodBody("pow_claim"))) && /if \(\$n === false\) return null;/.test(code(methodBody("pow_claim"))) && /=== null\) return 'replay store unavailable'/.test(check), "a solved token is claimed by one INSERT IGNORE, and a database that gives no answer refuses it");
  ok(/strtoupper\(\$_SERVER\['REQUEST_METHOD'\]/.test(code(methodBody("pow_resource"))), "the challenge is bound to the method and the address");
  ok(/pow_challenge\(\)/.test(code(methodBody("send_402"))) && /'proofOfWork'\]/.test(code(methodBody("send_402"))), "the 402 holds the challenge");
  ok(/Cache-Control: no-store/.test(code(methodBody("no_store"))) && /self::no_store\(\)/.test(code(methodBody("send_402"))) && /self::no_store\(\)/.test(code(methodBody("send_unknown"))), "every 402, and the unknown-outcome answer, is Cache-Control: no-store");
}

// 11. A verifier that gives no answer about a payment is not "not charged".
{
  ok(/is_wp_error\(\$resp\)\) return 'unknown'/.test(verify) && /\$code >= 500\) return 'unknown'/.test(verify) && /'timeout'\s*=>\s*8/.test(verify), "the verifier call has a time limit, and no answer or a 5xx is 'unknown'");
  const un = code(methodBody("send_unknown"));
  ok(/503/.test(un) && /'charged' => 'unknown'/.test(un) && /may have been charged/.test(un) && !/not charged/.test(un), "an unanswered payment gets a 503 that says it may have been charged");
  ok(/=== 'ok'/.test(gate) && /=== 'unknown'/.test(gate), "only 'ok' lets a request through");
}

// 12. The top of the file and the README say the same about the verifier.
{
  const top = php.slice(0, php.indexOf("*/"));
  ok(/it takes no money/.test(top) && /None ships with this plugin/.test(top) && /Cloudflare Worker template is not one/.test(top.replace(/\s*\n \*\s*/g, " ")), "the header says what the plugin does by itself, and that the Worker is not a verifier");
  ok(/takes no money by itself/.test(readme.replace(/\s+/g, " ")), "and so does the README");
}

// 10. The plugin itself, run in PHP with stand-ins for WordPress.
{
  const dir = mkdtempSync(join(tmpdir(), "wp-gate-"));
  const stub = String.raw`<?php
define('ABSPATH', '/x/'); $actions = []; $opts = ['enabled' => 1, 'mode' => 'all', 'pow' => 1, 'price' => '0.001'];
function add_action($h, $f, $p = 10) { $GLOBALS['actions'][$h][] = $f; } function add_filter(...$a) {} function apply_filters($n, $v, ...$r) { return $v; }
function get_option($k, $d = false) { return is_array($d) ? array_merge($d, $GLOBALS['opts']) : $GLOBALS['opts']; } function update_option(...$a) { return true; } function is_admin() { return false; }
function wp_parse_args($a, $b) { return array_merge($b, (array) $a); } function status_header($c) { echo "STATUS $c"; } function nocache_headers() {} function home_url($p = '') { return 'https://site.example' . $p; }
function wp_json_encode($x, $f = 0) { return json_encode($x, $f); } function wp_salt($s = '') { return 'salt'; } function __($s, $d = '') { return $s; } function register_activation_hook(...$a) {} function register_deactivation_hook(...$a) {}
function plugin_basename($f) { return $f; } function get_transient($k) { return false; } function set_transient(...$a) { return true; } function wp_cache_get(...$a) { return false; } function wp_cache_delete(...$a) { return true; } function wp_unslash($x) { return $x; }
class Db { public $options = 'o'; function query($q) { return 1; } function prepare($q, ...$a) { return $q; } function esc_like($s) { return $s; } function get_var($q) { return str_repeat('ab', 32); } } $wpdb = new Db();
$_SERVER = array_merge($_SERVER, ['REQUEST_METHOD' => 'GET', 'HTTP_HOST' => 'site.example', 'HTTP_USER_AGENT' => 'GPTBot/1.0', 'HTTP_ACCEPT' => '*/*', 'SCRIPT_FILENAME' => '/x/index.php'], json_decode($argv[2], true));
require $argv[1]; foreach ($actions['init'] as $f) call_user_func($f); echo 'FREE';`;
  writeFileSync(join(dir, "stub.php"), stub);
  const plugin = fileURLToPath(new URL("../tollbooth/deploy/wordpress/agent402-tollbooth.php", import.meta.url));
  const run = (uri, more = {}) => spawnSync("php", ["-d", "display_errors=stderr", join(dir, "stub.php"), plugin, JSON.stringify({ REQUEST_URI: uri, ...more })], { encoding: "utf8", timeout: 60_000 });
  const first = run("/robots.txt");
  if (first.error) console.log(`ok - (no php here: the plugin was read, not run: ${first.error.code})`);
  else {
    const says = (uri, more) => { const r = run(uri, more); return /STATUS 402/.test(r.stdout) ? "402" : r.stdout.trim() === "FREE" ? "free" : `${r.status} ${r.stdout}${r.stderr}`.slice(0, 200); };
    const each = (list, want) => list.map((a) => [a, says(...[a].flat())]).filter(([, got]) => got !== want).map((x) => JSON.stringify(x)).join("; ");
    let odd = each(["/robots.txt", "/llms.txt", "/.well-known/security.txt", "/wp-sitemap-posts-post-1.xml", ["/robots.txt", { HTTP_X_ORIGINAL_URL: "/robots.txt" }], ["/robots.txt", { HTTP_X_ORIGINAL_URI: "/blog/robots.txt" }]], "free");
    ok(!odd, `PHP: free paths are free (${odd || "all"})`);
    odd = each(["/a-post/", "/robots.txt?rest_route=/wp/v2/posts", "/llms.txt?p=1", "/.well-known/x?pagename=premium", "/.well-known/x&p=1", "/.well-known/index.php/premium", "/.well-known/%2e%2e/premium", "/.well-known/x;/premium", "/robots.txt/premium", ["/robots.txt", { HTTP_X_REWRITE_URL: "/premium" }], ["/robots.txt", { HTTP_X_HTTP_METHOD_OVERRIDE: "POST" }], ["/robots.txt", { HTTP_X_ORIGINAL_URI: "/premium" }], ["/robots.txt", { HTTP_X_ORIGINAL_URI: "/a.php/robots.txt" }], ["/robots.txt", { HTTP_X_ORIGINAL_URL: "/premium/robots.txt" }]], "402");
    ok(!odd, `PHP: a free path with a query, an odd path or a rewrite header is charged (${odd || "all"})`);
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
