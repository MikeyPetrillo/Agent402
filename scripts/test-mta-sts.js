#!/usr/bin/env node
// The MTA-STS policy text is well-formed for any configuration, and absent
// without mail hosts. Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mtaStsPolicy } from "../src/mta-sts.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const lines = (t) => t.split("\r\n").filter(Boolean);
const MX = "mx1.example, MX2.example ,mx3.example";
const d = mtaStsPolicy({ MTA_STS_MX: MX });
ok(lines(d)[0] === "version: STSv1" && lines(d)[1] === "mode: testing", "defaults: STSv1 in testing mode");
ok(lines(d).filter((l) => l.startsWith("mx: ")).length === 3 && d.includes("mx: mx1.example\r\nmx: mx2.example\r\n"), "hosts are trimmed, lowercased and listed in order");
ok(/max_age: 604800\r\n$/.test(d), "defaults: one week max_age, CRLF line endings");
ok(mtaStsPolicy({}) === null && mtaStsPolicy({ MTA_STS_MX: "bad host" }) === null, "no hosts (or only malformed ones) means no policy");
ok(lines(mtaStsPolicy({ MTA_STS_MX: MX, MTA_STS_MODE: "enforce" }))[1] === "mode: enforce", "mode comes from the environment");
ok(lines(mtaStsPolicy({ MTA_STS_MX: MX, MTA_STS_MODE: "bogus" }))[1] === "mode: testing", "an unknown mode falls back to testing, never enforce");
ok(!mtaStsPolicy({ MTA_STS_MX: "a.example,bad host" }).includes("bad host"), "a malformed host is dropped, the rest kept");
ok(/max_age: 604800\r\n$/.test(mtaStsPolicy({ MTA_STS_MX: MX, MTA_STS_MAX_AGE: "60" })) && /max_age: 604800\r\n$/.test(mtaStsPolicy({ MTA_STS_MX: MX, MTA_STS_MAX_AGE: "86400" })) && /max_age: 1209600\r\n$/.test(mtaStsPolicy({ MTA_STS_MX: MX, MTA_STS_MAX_AGE: "1209600" })) && /max_age: 31557600\r\n$/.test(mtaStsPolicy({ MTA_STS_MX: MX, MTA_STS_MAX_AGE: "999999999" })), "max_age is held between one week and the RFC's one year (a one-day setting reads one week; two weeks stays two weeks)");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
