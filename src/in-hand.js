/**
 * Wait `ms` at most for a reading a page can do without. Answers
 * `{ value, late }`: the value null when it failed or is not in yet, `late`
 * true only while it is not in. The reading itself goes on, and the answer
 * follows it: once it lands, `value` and `late` say so. A builder that has more
 * to wait for reads both together, at the moment it uses them.
 */
export async function inHandWithin(promise, ms) {
  let timer = null;
  const answer = { value: null, late: true };
  const landed = Promise.resolve(promise).then((value) => value ?? null, () => null).then((value) => { answer.value = value; answer.late = false; });
  await Promise.race([landed, new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
  return answer;
}
