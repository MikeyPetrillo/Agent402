#!/usr/bin/env node
// The server's V8 old-generation ceiling leaves room above its live heap.
//
// The live heap in production is 2.2-3.0 GB. Near the ceiling V8 sets the next
// full collection's trigger halfway between the live size and the ceiling, so
// at V8's default ceiling here (4 GB) the index passes that build a new copy of
// their rows before swapping it in had under 1 GB of room and ran full
// collections back to back, each one marking the whole heap on the serving
// thread: the 1.0-1.5 s event-loop stalls the serving-health check counted.
// The image raises the ceiling with a launch flag (Dockerfile NODE_OPTIONS).
//
// This reads the flag from the Dockerfile (never typed here), starts node with
// exactly the image's NODE_OPTIONS and reads the ceiling the runtime reports,
// with a control that the same probe reads the lower default without the flag.
// Offline, no server.
import { imageNodeOptions } from "./lib/dockerfile-env.js";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
const ok = (cond, msg) => { if (cond) console.log(`ok   ${msg}`); else { failed++; console.log(`FAIL ${msg}`); } };

// The production live heap's upper reading and the room a full collection's
// trigger needs above it (the largest transient pass seen, a new copy of the
// index rows plus a persisted snapshot document).
const LIVE_MB = 3000;
const PASS_MB = 1000;
// A ceiling this high would let the heap grow toward the container's memory
// for no serving gain; raise it here only with a measured reason.
const CEILING_MAX_MB = 12288;

const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
const imageOptions = imageNodeOptions(dockerfile);
ok(typeof imageOptions === "string", `the image sets NODE_OPTIONS (${imageOptions})`);
ok(/(^|\s)--max-semi-space-size=64(\s|$)/.test(imageOptions || ""), "the image keeps its 64 MB young-generation semi-space");

const probe = (nodeOptions) => {
  const r = spawnSync(process.execPath, ["-e", 'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit))'], { env: { PATH: process.env.PATH, NODE_OPTIONS: nodeOptions }, encoding: "utf8" });
  return Number(r.stdout) / 1048576;
};
const flag = /(?:^|\s)--max-old-space-size=(\d+)(?:\s|$)/.exec(imageOptions || "");
const flagMb = flag ? Number(flag[1]) : null;
ok(flagMb != null, `the image sets an old-generation ceiling (${flagMb} MB)`);

const imageLimit = probe(imageOptions || "");
const defaultLimit = probe("--max-semi-space-size=64");
// Control: without the flag the probe reads the runtime's own ceiling, lower
// than the image's, so the assertion below measures the flag and not the host.
ok(defaultLimit > 0 && imageLimit > defaultLimit, `control: the runtime reads the image's ceiling (${Math.round(imageLimit)} MB) above its default (${Math.round(defaultLimit)} MB)`);

// The room above the live heap at the ceiling's halfway rule.
const room = (limitMb) => (limitMb - LIVE_MB) / 2;
ok(room(imageLimit) >= PASS_MB * 1.5, `a full collection's trigger leaves ${Math.round(room(imageLimit))} MB above a ${LIVE_MB} MB live heap (needs ${PASS_MB * 1.5})`);
ok(room(4096) < PASS_MB, `control: V8's 4 GB default left ${Math.round(room(4096))} MB, under one pass (${PASS_MB} MB)`);
ok(flagMb != null && flagMb <= CEILING_MAX_MB, `the ceiling stays bounded (${flagMb} MB <= ${CEILING_MAX_MB} MB)`);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
