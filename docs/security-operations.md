# Security operations

How fast a known problem is patched, what faces the internet, and the evidence
kept for a release. The steps during an incident are in
[runbook.md](runbook.md); the controls in the code are in
[security-checklist.md](security-checklist.md). Every system here is run by
Havok Holdings LLC, whose owner can restrict or stop each one.

## Patch targets

Hours from the moment the warning reaches this repository to the fix running in
production.

| Severity | Target | What holds it |
| --- | --- | --- |
| Critical dependency alert | 48 hours | `scripts/dependabot-alert-check.js` reads the open alerts on the heartbeat's schedule and opens an issue past the target |
| High dependency alert | 168 hours | The same check |
| Private security report | Answered or accepted within 24 hours | `scripts/advisory-triage-check.js` opens an issue past it |
| Medium and low | No fixed target; taken with the next release | Nothing pages |

A critical one known to be exploited, on a path the server answers, is not left
to wait for its fix: the affected tool or service is switched off first. A fix
ships through the same checks as any change (`runbook.md`, "Ship a change").

## Internet-facing systems

| System | Address | What it accepts | Code |
| --- | --- | --- | --- |
| API, site, MCP connector and operator console | agent402.tools | Free and paid calls; operator routes answer 404 without a credential | `src/`, behind Cloudflare |
| Payments view | live.agent402.tools | Reads only; holds no key and no buyer data | `services/live/` |
| Status Worker | Cloudflare, on a 5-minute schedule | Reads production from outside and files issues | `workers/status-probe/` |
| RPC relays | Cloudflare | Chain reads that carry the relay's own token | `workers/algorand-relay/`, `workers/sei-rpc-relay/` |
| Packages | npm and PyPI | Published by this repository's workflows; names on /company | `mcp/`, `client/`, `tollbooth/`, `adapters/`, `openclaw/` |
| Repository and its workflows | GitHub | Pull requests, issues, private advisories | `.github/` |

These are called by the server and not meant for anyone else. Each asks for its
own credential, and the host's list of public domains is read against this table
at each review:

| System | What asks for a credential | Code |
| --- | --- | --- |
| Browser and media worker | A shared token on every call; holds no other secret | `worker/` |
| Planner | A shared token | `services/decide/` |
| Bitcoin Lightning wallet | A signature on every request; holds the wallet's seed | `services/lightning-wallet/` |
| Stellar facilitator | A token on verify, settle and supported | `facilitator/` |
| Backup vault | Serves nothing; a scheduled job | `services/backup-vault/` |

Outside parties a call can depend on (settlement facilitators, model and data
providers, the card processor, the host) are named on /trust and /privacy.

## Release evidence summary

One per release, kept privately: it lists what is still open. Write only what
was read. "Not checked" is an answer; a plan or an accepted risk is not a pass.

```
Release:            version, date
Commit:             full SHA on main
Running build:      /health meta.build, when read
CI:                 link to the push run on that commit, result
Image check:        docker-build-check run or local smoke, result
Security review:    reviewed SHA, counts by severity, open findings
Legal and claims:   reviewed SHA, blockers, open findings
Mutation checks:    fixes re-checked on the merged tree, caught / missed
Secret scan:        history and tree, result
Status words:       each word on /api/gateway-status not at its normal value, and why
Listings:           validation step on the new build; routes still missing
First paid call:    daily paid check after the deploy, result
Switches changed:   names only, who, when
Open alerts:        dependency, code scanning, secret scanning: counts and oldest age in hours
Open risks:         each with its owner and the date it is read again
Rollback:           the commit to return to; what would trigger it
Not checked:        everything above that was not read
Decision:           ship / hold, by whom, when
```
