// A market bot on one paid call per cycle: perp-signal answers named states,
// your rule decides. After the first answer the cursor brings only what changed.
// Every 15 minutes is 96 calls a day, inside the daily limit set below.
//
//   npm install agent402-client
//   AGENT402_CREDITS_KEY=... node perp-signal-bot.js BTC
//
// Paying from a wallet instead: pass { x402Client } or { mppClient } in place
// of creditsKey (the agent402-client README shows both).
import { Agent402 } from "agent402-client";

const coin = process.argv[2] || "BTC";
const agent = new Agent402({ baseUrl: process.env.AGENT402_URL, creditsKey: process.env.AGENT402_CREDITS_KEY, maxPerCallUsd: 0.01, dailyLimitUsd: 1 });
const state = {};
let cursor;
for (;;) {
  try {
    const answer = await agent.call("perp-signal", { coin, ...(cursor && { cursor }) });
    cursor = answer.cursor;
    for (const [name, signal] of Object.entries(answer.signals)) state[name] = signal.state;
    const changed = Object.keys(answer.signals);
    // Your rule: this one steps aside when longs are crowded into a falling book.
    const act = state.crowding === "crowded-long" && state.bookPressure === "ask-heavy" ? "reduce" : "hold";
    if (changed.length) console.log(answer.generatedAt, coin, answer.markPx, act, JSON.stringify(state));
  } catch (e) { console.error("skipped a cycle:", e.message); }
  await new Promise((r) => setTimeout(r, Number(process.env.CYCLE_MS) || 900_000));
}
