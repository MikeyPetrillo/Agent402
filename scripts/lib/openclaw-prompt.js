// What openclaw/test-real-install.js asserts about the prompt the real host
// sends on one agent turn. Its own module so the rule is read offline by
// scripts/test-openclaw-prompt-verdict.js, without installing a host.
//
// The check protects one invariant: `agent402/auto` cannot be OpenClaw's
// primary because the routed tier's input cap is smaller than what OpenClaw
// sends before the user's first word, and the primary setup writes
// (defaultPrimary, chosen at OPENCLAW_MIN_INPUT_CHARS) holds it. The prompt's
// size is the host's to change: 2026.7.1 sent about 70k chars, 2026.12.9 about
// 36k. So the rule reads the size against the caps, never a fixed figure:
//   - over the auto tier's cap: auto still cannot be primary (when a release
//     fits under it, this fails and the primary choice is reviewed);
//   - at or under OPENCLAW_MIN_INPUT_CHARS and the primary's own cap: the
//     threshold setup chooses by still covers the real prompt.

/** { pass, verdict } for the largest paid request body the turn sent. */
export function judgePromptSize({ promptChars, autoMaxInputChars, minInputChars, primaryMaxInputChars }) {
  const n = Number(promptChars), auto = Number(autoMaxInputChars), min = Number(minInputChars), prim = Number(primaryMaxInputChars);
  if (![n, auto, min, prim].every((x) => Number.isFinite(x) && x > 0)) {
    return { pass: false, verdict: `unreadable sizes (prompt=${promptChars}, auto cap=${autoMaxInputChars}, setup threshold=${minInputChars}, primary cap=${primaryMaxInputChars})` };
  }
  const overAuto = n > auto, underMin = n <= min, underPrimary = n <= prim;
  const why = [
    overAuto ? null : `fits the auto tier's ${auto}-char cap, so auto could be primary again`,
    underMin ? null : `exceeds setup's ${min}-char threshold`,
    underPrimary ? null : `exceeds the primary's ${prim}-char cap`,
  ].filter(Boolean);
  return { pass: overAuto && underMin && underPrimary, verdict: `${n} chars; auto cap ${auto}, setup threshold ${min}, primary cap ${prim}${why.length ? `: ${why.join("; ")}` : ""}` };
}
