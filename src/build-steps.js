// A long build cut in steps. The build is a generator that pauses (a bare
// `yield`) between its parts, so one piece of code serves both callers: a
// request that needs the value now runs it through (stepsDone), and a build
// ahead of any reader runs it in short turns (stepsInTurns) with the event loop
// given back between them, so no request and no health check waits for it.

/** Runs the build to its end in this turn; its return value. */
export function stepsDone(steps) {
  for (;;) { const s = steps.next(); if (s.done) return s.value; }
}

/** Runs the build in turns of about `sliceMs`; a promise of { value, turns,
 *  longestMs }. `stop()` true ends it between turns with a value of undefined. */
export async function stepsInTurns(steps, { sliceMs = 8, stop = () => false, turn = () => new Promise((r) => setTimeout(r, 0)), now = () => performance.now() } = {}) {
  let turns = 0, longestMs = 0;
  for (;;) {
    if (stop()) return { value: undefined, turns, longestMs };
    const from = now();
    let s;
    do s = steps.next(); while (!s.done && now() < from + sliceMs);
    turns++;
    longestMs = Math.max(longestMs, now() - from);
    if (s.done) return { value: s.value, turns, longestMs };
    await turn();
  }
}

/** JSON.stringify(doc) of an object whose member `big` holds most of it, one
 *  entry of that member at a time: the same text, handed to `take` in pieces.
 *  `each` maps every value first. */
export function* jsonSteps(doc, big, { each = (v) => v, take }) {
  let first = true;
  const member = (k) => { const lead = first ? "" : ","; first = false; return `${lead}${JSON.stringify(k)}:`; };
  take("{");
  for (const [k, v] of Object.entries(doc)) {
    if (k !== big || !v || typeof v !== "object" || Array.isArray(v)) {
      const text = JSON.stringify(each({ [k]: v })[k]);
      if (text !== undefined) take(`${member(k)}${text}`);
      yield;
      continue;
    }
    take(`${member(k)}{`);
    let one = true;
    for (const [name, value] of Object.entries(v)) {
      const text = JSON.stringify(each({ [name]: value })[name]);
      if (text !== undefined) { take(`${one ? "" : ","}${JSON.stringify(name)}:${text}`); one = false; }
      yield;
    }
    take("}");
  }
  take("}");
}
