# LLM Gateway Models

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Typed judgment, image and speech generation, the OpenClaw provider plugin and the model lifecycle of the [[LLM Gateway (OpenAI /v1)|LLM-Gateway]]. Request options are on [[LLM Gateway Options|LLM-Gateway-Options]].

## Typed judgment

Questions your code can branch on instead of prose to parse. Model-backed, paid-only (no proof-of-work).

| Route | Price | What it does |
|---|---|---|
| `POST /v1/judge` | $0.001 | `state` (text or JSON, up to 8,000 characters) and up to 8 `questions`, each `noul` (a yes/no probability), `choice` (one of your named options, with a probability each) or `score` (a position on levels you describe). `model` picks the first backend (`jev-latest`, `jev-1.16.0`, `jev-1.14.0`, `jev-preview`, `microsoft-decision-1`, `gemini-decision-1`, `gpt-6-luna`); the others are fallbacks, and the answer names the model that served and `fallbackFrom` when the first was unavailable. A `noul` the model gave no probability for reads `noul: null` with `noProbability: true`. |
| `POST /v1/decisions` | $0.001 | The same judgment on OpenAI's Decisions wire: point an OpenAI SDK here and `decisions.create` works unchanged. |

`jev-latest` is the Jev version we have tested; every answer names the version that served it (for example `jev-1.16.0`). Name `jev-1.16.0` or `jev-1.14.0` to ask for that version. `jev-preview` follows its maker's preview alias. A request larger than one call covers is refused with nothing charged on x402.

## Image generation

`POST /v1/images/generations` speaks the OpenAI images wire: any OpenAI SDK's `images.generate()` works by changing `base_url`. Send `{"prompt": "..."}` (up to 4,000 chars) and get `{created, model, data: [{b64_json, media_type}]}` back: one image per call at a flat $0.08, `n` locked to 1, `response_format` is always inline `b64_json` (nothing is hosted). `zdr: true` works here too. The model is FLUX.2 Pro (MAI-Image-2.6 Flash as the failover), each pinned to one provider with a per-image bound and a live price re-check.

## Text-to-speech

`POST /v1/audio/speech` speaks the OpenAI TTS wire, so any OpenAI SDK's `audio.speech.create()` works by changing `base_url`. Send `{"input": "...", "voice": "alloy"}` (up to 2,000 chars) and raw audio bytes come back, `mp3` by default and `pcm` on request, at a flat $0.06 per call. `zdr: true` works here too.

There is no OpenAI TTS model on the upstream, so the tier serves a **five-model failover chain** instead, walking to the next link on *any* upstream failure including an empty audio body. The 11 OpenAI voice names (`alloy`, `ash`, `ballad`, `coral`, `echo`, `fable`, `onyx`, `nova`, `sage`, `shimmer`, `verse`) are accepted on every link and mapped to that model's closest native voice; each model's **native** voice ids (e.g. `en_paul_cheerful`) are also accepted directly and are listed per model on `GET /v1/models`. Pinning `model` moves that link to the front of the chain rather than disabling the rest.

Two request fields differ from OpenAI's:

- `instructions` is **rejected** with a self-explaining `400`: no serving model supports it. Pick an expressive native voice instead.
- `speed` is accepted anywhere in `0.25`–`4`; most serving models ignore it.

## OpenClaw provider plugin (`agent402-model-provider`)

[OpenClaw](https://openclaw.ai) talks to any OpenAI-compatible provider through one block in `openclaw.json`, and the [`agent402-model-provider`](https://www.npmjs.com/package/agent402-model-provider) npm plugin writes that block for this gateway: `AGENT402_CREDITS_KEY=a402_... npx agent402-model-provider setup --write` stores a prepaid credits key ([`/credits`](https://agent402.tools/credits) says whether packs are on sale) and starts a loopback proxy that carries it, so OpenClaw itself never holds a payment credential. `auto` (routed per prompt, flat $0.01 per call) is offered beside every id on `GET /v1/models`; explicit models ride the metered route by default (`--flat` keeps them on their flat tiers), and `setup` picks the cheapest preferred metered model whose input cap holds OpenClaw's own system prompt as the primary. A wallet can pay instead of a credits key (`AGENT402_WALLET_KEY`, an EVM key holding USDC on Base): exact by default, or `upto` after a one-time `agent402-model-provider permit2-approve`, so the wallet settles actual usage plus the per-request fixed part the quote carries; `agent402-model-provider doctor` reports which mode it is in. Full guide: [agent402.tools/guides/openclaw-model-provider](https://agent402.tools/guides/openclaw-model-provider).

## Retired model ids

A request that names a model the upstream has retired is served by its successor, and the reply says so in `agent402_model_substituted`.

Current mappings include `anthropic/claude-sonnet-4` and `anthropic/claude-sonnet-4.5` (with Anthropic's dated id `claude-sonnet-4-5-20250929`) to `anthropic/claude-sonnet-5.5`, `qwen/qwen3.5-9b` to `qwen/qwen3.7-flash`, `qwen/qwen-2.5-7b-instruct` to `mistralai/ministral-8b-2512`, the Gemini 2.5 models to their Gemini 3.x successors, the Laguna 2.1 models to Ministral, and `meta-llama/llama-3.2-1b-instruct` and `meta-llama/llama-3.2-3b-instruct` to `mistralai/ministral-3b-2512`.

`openai/gpt-5` and `openai/o3` are served by `openai/gpt-6.1-sol`, `openai/gpt-5-mini` by `openai/gpt-6.1-terra` and `openai/gpt-5-nano` by `openai/gpt-6-luna`, the successors OpenAI names, and `openai/gpt-5-pro` and `openai/o3-pro` by `openai/gpt-6.1-sol-pro`, the pro mode of OpenAI's named successor.

From 2026-12-15 a call naming `google/gemini-4-argon` is served by `google/gemini-4-neon`. From 2026-12-28 a call naming `google/gemini-3.1-flash-lite-preview` is served by `google/gemini-3.1-flash-lite`. From 2026-12-31 a call naming `mistralai/codestral-2508` is served by `mistralai/mistral-small-2603`. From 2027-01-08 a call naming `anthropic/claude-opus-4.1` is served by `anthropic/claude-opus-5.5`. From 2027-01-14 a call naming `openai/gpt-4o` is served by `openai/gpt-6.1-terra`, one naming `openai/gpt-4.1` by `openai/gpt-6.1-sol`, and one naming `openai/gpt-4o-mini` or `openai/gpt-4.1-mini` by `openai/gpt-6-luna`. From 2027-01-19 a call naming `qwen/qwen3.8-2.4t-a95b` is served by `qwen/qwen4-max`. From 2027-01-22 a call naming `anthropic/claude-opus-4.5` is served by `anthropic/claude-opus-5.5`. From 2027-01-28 a call naming `google/gemini-3.6-flash` is served by `google/gemini-3.8-flash`.

## Where a named model is served

A tier serves a model only while the model fits that tier's price. A call that names a model on a tier that does not serve it is quoted at the price of the tier that serves the model, or answered with a `400` that names the route to call instead.

- `google/gemini-3.5-flash-lite` is served on the base, auto, grounded and metered tiers. The nano tier no longer serves it: named on `POST /v1/nano/chat/completions`, it is quoted and served at the base tier's price, and `google/gemini-3.1-flash-lite` stays on nano.
- `qwen/qwen3.8-max-prime` is served on the metered tier only (`POST /v1/metered/chat/completions`, quoted per request). The base tier refuses it by name; the rest of the `qwen/` family is served on base as before.
- `qwen/qwen-2.5-coder-32b-instruct` is served on the base and metered tiers. The auto and grounded tiers no longer take it by name.

`anthropic/claude-opus-5.6` and `anthropic/claude-sonnet-5.6` are served by their own ids on the premium and pro tiers and on metered, at the tier price of the 5.5 models. Both always reason, like the 5.5 models, and take the efforts `low` to `max`. The bare names `anthropic/claude-opus` and `anthropic/claude-sonnet` serve the 5.5 models.

## Upstream service tiers

Where the upstream offers it (among them the Gemini 3.x flash families, gemini-4 carbon, hydrogen and neon, gpt-5.6-*, gpt-6 luna and sol, and gpt-6.1 sol and terra), the gateway asks for the upstream's **flex** service tier first (higher latency, lower availability) and retries the same model on the default tier if flex has no capacity, before moving to the next failover link.

Buyers see the same price either way; the response's `service_tier` field says which tier served.
