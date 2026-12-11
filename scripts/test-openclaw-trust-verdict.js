// The trust verdict the real-install test accepts from OpenClaw's
// `plugins inspect` (scripts/lib/openclaw-trust.js), read offline from fixed
// lines in the host's own format. 2026.12.6 labels an archive install
// origin-path (the scheduled latest-host check read it on its first run against
// that release); that label passes for an archive install only, and every
// other reason, or a line naming another install source, still fails.
//   node scripts/test-openclaw-trust-verdict.js
import { judgeTrust, TRUST_REASONS } from "./lib/openclaw-trust.js";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const line = (reason, src, origin = "global") => `Agent402\nStatus: loaded\nTrust: reason=${reason}; registryPath="/x"; ${origin === null ? "" : `origin="${origin}"; `}installSource="${src}"; installSpec=null\n`;

ok(judgeTrust(line("origin-path", "archive"), "archive").pass, "2026.12.6: an archive install read origin-path passes");
ok(judgeTrust(line("provenance-invalid", "archive"), "archive").pass, "an archive install read provenance-invalid passes, as before");
ok(judgeTrust(line("third-party-npm", "npm"), "npm").pass && judgeTrust(line("provenance-invalid", "npm"), "npm").pass, "an npm install reads either of its two labels");
ok(judgeTrust(line("provenance-invalid", "clawhub"), "clawhub").pass, "a ClawHub install reads provenance-invalid");
// Controls: origin-path is an archive's label only; on npm or ClawHub it means a local override.
ok(!judgeTrust(line("origin-path", "npm"), "npm").pass && !judgeTrust(line("origin-path", "clawhub"), "clawhub").pass, "control: origin-path on an npm or ClawHub install fails");
for (const r of ["install-path-mismatch", "record-missing", "owner-ambiguous", "provenance-missing", "trusted-official-ish"]) {
  ok(!judgeTrust(line(r, "archive"), "archive").pass, `control: an archive install read ${r} fails`);
}
ok(!judgeTrust(line("origin-path", "npm"), "archive").pass, "control: a line naming another install source fails");
// The host labels a workspace-loaded plugin origin-path too: origin-path
// passes only with origin="global"; global stays the passing control.
ok(!judgeTrust(line("origin-path", "archive", "workspace"), "archive").pass, "origin=workspace with installSource=archive read origin-path fails");
ok(!judgeTrust(line("origin-path", "archive", "bundled"), "archive").pass && !judgeTrust(line("origin-path", "archive", null), "archive").pass, "origin-path with any other origin, or none, fails");
ok(judgeTrust(line("origin-path", "archive", "global"), "archive").pass && /origin=global/.test(judgeTrust(line("origin-path", "archive"), "archive").verdict), "control: origin=global with installSource=archive read origin-path passes, and the verdict names the origin");
ok(judgeTrust(line("provenance-invalid", "archive", "workspace"), "archive").pass, "control: the origin rule reads origin-path only (provenance-invalid passes from any origin, as before)");
ok(judgeTrust("Status: loaded\n", "archive").verdict === "no trust line on this host", "a host that prints no trust line is not judged");
ok(Object.isFrozen(TRUST_REASONS) && Object.isFrozen(TRUST_REASONS.archive), "the accepted reasons are frozen");
// The caller path: the real-install test judges with this module, and its pin is the host this rule was read on.
const real = readFileSync(new URL("../openclaw/test-real-install.js", import.meta.url), "utf8");
ok(/import \{ judgeTrust \} from "\.\.\/scripts\/lib\/openclaw-trust\.js";/.test(real) && !/const judgeTrust = /.test(real) && !/TRUST_REASONS = /.test(real), "openclaw/test-real-install.js reads the verdict from this module, with no copy of its own");
ok(/OPENCLAW_SPEC = process\.env\.OPENCLAW_SPEC \|\| "openclaw@2026\.12\.6"/.test(real), "the real-install pin is the host whose archive label this rule reads");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
