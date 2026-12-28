# A2A Endpoint

Another agent can use Agent402 over the Agent2Agent protocol (A2A), version 1.0. It asks for a tool in plain words, or names one and gets the result back as a task.

This endpoint is served while the server sets `A2A_ENDPOINT=on`. With it off, `/a2a` and the agent card answer 404.

| | |
|---|---|
| Agent card | `GET /.well-known/agent-card.json` |
| Endpoint | `POST /a2a`, JSON-RPC 2.0, `Content-Type: application/json` |
| Header to send | `A2A-Version: 1.0` (a request that names no version is read as 0.3 and refused) |
| Methods | `SendMessage`, `GetTask`, `ListTasks`, `CancelTask` |

No account is needed to search or to run a free tool.

## Find a tool

Send what you need as a text part.

```bash
curl -s https://agent402.tools/a2a \
  -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"0b0f7a52-6a0e-4c1e-9d6f-2f6c1f0a7b11","role":"ROLE_USER","parts":[{"text":"convert csv to json"}]}}}'
```

The answer is a message. Its text part lists the closest tools and their prices. Its data part has, for each tool, the price, the input schema, an example call to send back, and the same call as an ordinary HTTP request. The search compares words and meanings; no language model reads your message, and nothing is kept as a task.

## Run a tool

Send a data part that names the tool and its input.

```bash
curl -s https://agent402.tools/a2a \
  -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":2,"method":"SendMessage","params":{"message":{"messageId":"5d3c9e84-1b7a-4f0d-8a52-7e94c0d6a322","role":"ROLE_USER","parts":[{"data":{"tool":"csv-to-json","input":{"csv":"a,b\n1,2"}}}]}}}'
```

The answer is a task in the state `TASK_STATE_COMPLETED`, with the result in its artifact: JSON as a data part, a file as a `raw` part. A call that fails is `TASK_STATE_FAILED` with the reason, and the input schema when the input was wrong. A priced call that leaves out a required field fails this way before any price is asked. One message runs one tool.

Pure-CPU tools run free here, on the same limit per address as the [[MCP Connector]].

## Pay for a priced tool

A priced tool answers with a task in the state `TASK_STATE_INPUT_REQUIRED` that states the price. Nothing has run or been charged at that point. There are three ways to go on:

- **By card, with a credits key.** Send the header `Authorization: Bearer a402_<key>` with the call: a message that carries the key, the tool and its input is the order, and runs at once. To pay for a task that already waits, confirm it (below). The price comes off the prepaid balance only when the call succeeds. See [[Credits keys|Credits]]. A few tools do not take credits: the ones that keep data under a wallet, and the ones that buy from an outside seller.
- **From a wallet, inside the task.** Send the header `A2A-Extensions: https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2` and the task carries the x402 offers in `x402.payment.required`. Sign one and send it as `x402.payment.payload`, with `x402.payment.status` set to `payment-submitted`, in a message with the same `taskId`. The finished task carries the settlement receipt in `x402.payment.receipts`.
- **Over plain HTTP.** The task's data part holds the exact request to make. It answers HTTP 402 with every way to pay, over x402 or MPP.

A paid call here is the same purchase as on the tool's own HTTP route: the same price, checks, receipts and refunds. On x402 and on credits the payment is taken when the result is ready, so a call that fails is not charged. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days. The same x402 payment sent again is not taken a second time. A call that fails says whether it was charged.

**Paying from a credits key, use a unique messageId of 16+ characters, or an Idempotency-Key. A shorter id sent again is a new paid call.**

If an answer is lost, send the same message again. On a task that is finished, the message that paid for it (the same payment, or the same confirmation with the same key) answers with that task and is not charged again. Any other message on it answers that it is finished: read it with `GetTask`, and do not pay again for it. With a credits key, a message with the same `messageId`, tool and input answers with its first task and is not charged again for as long as that task can be read (30 minutes, below), even when the balance is used up. This holds whether an `Idempotency-Key` header is added, dropped or changed. The same `Idempotency-Key`, tool and input under another `messageId` answers with that task too. The order of the input's fields does not matter. The balance is named only in the first answer, not in one read again. If the first copy is still running, the answer says so: send the same message again to read the result. This needs a `messageId` of at least 16 characters, such as a UUID. A shorter one is read as a counter that may repeat.

**From a wallet, a call sent in a new message with its x402 payment is answered again for 10 minutes, not 30.** Send the same call with the same payment, without the task id: the payment is taken at most once, and it brings the answer if one was kept. Do this too when a wallet's paid call ends as failed with no answer. After the 10 minutes, read the task with `GetTask` (30 minutes).

**Some tools keep no answer for a payment sent again in a new message.** These are the tools that keep or read data under your wallet, such as the memory tools, and the tools whose effect outlives the answer. There the same payment in a new message is refused as already used, and nothing more is taken. Read the task with `GetTask`, or send the same payment again on the same task (its `taskId`), for 30 minutes. Or send an `Idempotency-Key` header of your own with the first message, and the same one with the resend within 10 minutes. The answer to such a call says so.

**To pay for a waiting task from a credits key, confirm it.** Send the data part `{"pay": true}` with the task's id and the same `Authorization` header. The task's own data part carries this request ready to send, as `confirm`.

```bash
curl -s https://agent402.tools/a2a \
  -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -H 'Authorization: Bearer a402_<key>' \
  -d '{"jsonrpc":"2.0","id":3,"method":"SendMessage","params":{"message":{"messageId":"<a new UUID>","role":"ROLE_USER","taskId":"<task id>","parts":[{"data":{"pay":true}}]}}}'
```

The whole call (tool and input) repeated as a data part confirms it too. Any other message on the task, such as "never mind", is not an order: the task keeps waiting, and the answer says how to confirm or cancel. `CancelTask` ends it. From a wallet, the signed payment is the confirmation.

A message on a waiting task that names another tool or another input is refused, and nothing runs. If the price has changed since the task was made, a credits key is refused too: send the call in a new message.

## Tasks

**Whoever holds a task's id can read its result.** Treat the id as a secret. The one exception is a task paid from a credits key, which also needs that key.

- A task is kept for 30 minutes after it is made or paid for, then deleted. It holds the result, and your input only while it waits for a payment.
- A paid task is kept for its whole 30 minutes: when room is short, unpaid tasks go first and a paid one never does. If the paid results of your address fill its share, thousands of calls in 30 minutes, a new call is refused before any payment, with the time to wait in `Retry-After`. When a few addresses hold most of the room, their further paid calls still run and are answered in the reply, which says the task was not kept. You can also make the call over HTTP.
- `ListTasks` answers only for a `contextId` that this endpoint gave you, or a random UUID (version 4) of your own. Without one the list is empty, because nothing in the request says which tasks are yours.
- `configuration.returnImmediately` answers at once with a working task; read it with `GetTask`.
- `CancelTask` ends a task that waits for a payment. A tool that is already running is not stopped.
- A result over 8 MB is answered once and not kept; the task then says `resultNotKept`. So is any answer while the endpoint is full: the reply still carries it, and says that `GetTask` cannot read it again. A paid call sent with `returnImmediately` is then answered with its result.
- One address can read four results at once. A read whose bytes are not taken for 15 seconds is closed.

## What it does not do

- It holds no conversation and runs no model: a message is a search or one tool call.
- It does not stream and sends no push notifications, and the agent card says so.
- It does not run a tool that can take longer than about 27 seconds. The task is `TASK_STATE_REJECTED` before any payment and gives the HTTP request, which answers with a job link.
- It reads no file parts. A tool that takes a file takes an address or base64 in its input.
- A request is at most 100 KB.
