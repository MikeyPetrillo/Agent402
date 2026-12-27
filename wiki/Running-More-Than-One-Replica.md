# Running More Than One Replica

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

What a self-hosted deployment needs before a second server process answers on the same address. Part of [[Self-Hosting]].

A single server keeps its state in its own files and its own memory, and that is complete for one process. A second process shares none of it unless you give both a shared store. There are two: a Postgres state database for what must last, and Redis for the fast counters and claims.

## What goes wrong with two replicas and no shared store

- **State splits in two.** Each server has its own data directory, so each has its own sales and refund ledgers, credit balances, memory namespaces and statistics. A buyer who writes memory through one replica does not find it through the other, and a prepaid balance spent on one is still whole on the other. Pointing two servers at one directory is not a fix: the stores are built for one process per directory.
- **A proof-of-work solution is accepted once per replica.** The table of used challenges is a local file, so the same solved challenge can be redeemed on each replica. Without a shared `POW_SECRET`, the opposite also happens: a challenge issued by one replica is rejected by the other, and callers see failures that depend on where the load balancer sent them.
- **Rate limits multiply.** The limiters count in each process's memory, so two replicas allow twice the configured rate, the bound on operator credential guesses included.
- **One payment can run a tool twice.** The claim that stops a signed payment being used twice at the same moment is held per process. Sent to two replicas at once, the same payment runs the handler on each. The chain accepts an x402 payment once, so it settles once, but a tool with an upstream cost has spent it twice.
- **Breakers and budgets see half the picture.** A settle-failure breaker or a spend ceiling counts only what its own replica saw.
- **Scheduled work runs once per replica.** Without the state database there are no leases, so each replica runs each scheduled loop on its own, the nightly backup among them.
- **Decide stays off.** With `RATE_LIMIT_REPLICAS` above 1 and no state database, the decide ledger has no single writer and the server logs that it is off.

## The settings

Give each replica the same environment. These are the settings that matter for more than one:

| Setting | What to set | What it shares |
|---|---|---|
| `STATE_DATABASE_URL` | One Postgres connection string, the same on each replica | Documents, records, ledgers, logs, memory namespaces, used proof-of-work challenges, and the leases each scheduled loop runs under. `STATE_DB_SCHEMA` renames the schema (default `state`). The file stores are imported once, on the first boot with it set |
| `REDIS_URL` | One Redis, the same on each replica | Rate limits, breakers and budgets; the payment replay claim and the idempotency store; the response cache. A plain `redis://` URL to a public host is refused at boot: use `rediss://` |
| `RATE_LIMIT_REPLICAS` | The number of replicas you run | Each replica enforces its share of the in-memory limits (the limit divided by this number), so the total stays what you configured. It also tells the server that another replica may be serving, which makes the shared payment claim required. Keep it in step with the real count: set too low, limits loosen |
| `STATE_DB_REPLICAS` | Optional | The replica count used for leases and for the shared payment claim, when it should differ from `RATE_LIMIT_REPLICAS` |
| `POW_SECRET` | One long random string, the same on each replica | Signs proof-of-work challenges. Unset, each process makes its own at start and the replicas do not accept each other's challenges |
| `MPP_SECRET_KEY` | The same on each replica, when MPP is on | Signs MPP challenges, so a challenge from one replica is honored by another |
| `SHARED_LIMITS` | Leave unset | `off` keeps the rate-limit counters in process memory even with `REDIS_URL` set |
| `SHARED_LIMITS_PREFIX` | Only when two deployments share one Redis | A key prefix that keeps their counters apart |
| `BASE_URL` | Your one public origin | Each replica builds the same links and the same resource URL in its 402s |
| `TRUST_PROXY_HOPS` | The number of proxies in front, usually `1` | Per-client limits see the real client address and not the load balancer's |

`DEPLOY_OVERLAP_SECONDS` (default 120) is the window after a server starts in which it assumes an older one may still be serving, as in a rolling deploy. It applies with one replica too.

## What still stays per replica

- The data directory, when you keep one. With `STATE_DATABASE_URL` set the durable state is in Postgres, and what is left on local disk is scratch space and short journals of writes waiting for the database. Do not point two replicas at one directory.
- The seller index, which each replica holds in memory and refreshes from the rows another replica wrote, on the `INDEX_PULL_MS` timer (default 30000).

## When the shared store is down

With more than one replica configured and Redis set but not answering, a paid call that needs the shared payment claim is refused with `503` before any payment is settled. Rate limiters fall back to each process's own counter until Redis answers again.

## Check it

`GET /api/gateway-status` reports each store as one word:

- `stateDb`: `on` with the state database connected, `off` without one, `idle` before its first use, `degraded` on a fault.
- `sharedLimits`: `on` when Redis answers, `memory` when no Redis is configured, `degraded` when it is configured and failing.

Call it several times through your load balancer, so each replica answers at least once. Then solve one proof-of-work challenge and redeem it twice: the second attempt is refused whichever replica it lands on ([[Paying with Compute]]).

See also: [[Self-Hosting]], [[Self-Hosting Variables|Self-Hosting-Variables]], [[Configuration]] and [[Upgrading]].
