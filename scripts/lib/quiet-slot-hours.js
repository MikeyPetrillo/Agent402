// Board slot hours placed away from a clock, for a suite that boots the
// server and must not see a board's slot pass during its run
// (src/board-refresh-slots.js boardSlotHours reads them from
// BOARD_SLOT_HOURS_TEST). Each board's first slot is at least three hours
// after `nowMs` and its last at least seven hours before, whatever the hour,
// so the suite's result never depends on the time of day it runs.
import { nextSlotAt, lastSlotAt } from "../../src/board-refresh-slots.js";

const OFFSETS = { base: [4, 16], solana: [5, 17], mpp: [6, 18], evm: [7, 19] };

/** { base: [h, h], solana: [...], mpp: [...], evm: [...] } for the UTC hour of nowMs. */
export function quietSlotHours(nowMs = Date.now()) {
  const h = new Date(nowMs).getUTCHours();
  return Object.fromEntries(Object.entries(OFFSETS).map(([b, offs]) => [b, offs.map((o) => (h + o) % 24)]));
}

/** The BOARD_SLOT_HOURS_TEST value for those hours. */
export function quietSlotEnv(nowMs = Date.now()) {
  return Object.entries(quietSlotHours(nowMs)).map(([b, hs]) => `${b}=${hs.join(",")}`).join(";");
}

/** The nearest slot of any board to nowMs, before or after (ms). */
export function slotDistanceMs(hoursByBoard, nowMs) {
  let min = Infinity;
  for (const hs of Object.values(hoursByBoard)) {
    min = Math.min(min, nextSlotAt(hs, nowMs) - nowMs, nowMs - lastSlotAt(hs, nowMs));
  }
  return min;
}
