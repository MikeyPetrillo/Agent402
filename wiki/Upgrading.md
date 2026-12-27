# Upgrading a self-hosted server

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

1. **Read what changed.** [CHANGELOG.md](https://github.com/MikeyPetrillo/Agent402/blob/main/CHANGELOG.md) lists the recent versions' changes and [CHANGELOG-archive.md](https://github.com/MikeyPetrillo/Agent402/blob/main/CHANGELOG-archive.md) the older ones, and each version has a [GitHub release](https://github.com/MikeyPetrillo/Agent402/releases) cut from its changelog section.
2. **Pull and install with the lockfile.**

   ```bash
   git pull
   npm ci
   ```

   Check the `engines` field in `package.json` first: it names the Node version the server needs.
3. **Check your settings.** Settings are read at boot. A new feature stays off until its key or switch is set, and the [configuration reference](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/configuration.md) lists every variable with its default.
4. **Restart and verify.**
   ```bash
   curl -s localhost:3000/health          # { ok, meta: { toolCount, build } }
   TARGET_URL=http://localhost:3000 node scripts/test-all.js
   ```

## State

- With `STATE_DATABASE_URL` (Postgres), two containers can overlap during a deploy, so an upgrade has no gap.
- Without it, state is SQLite and files in the data directory: `AGENT402_DATA_DIR` when you set it, else the `/data` volume when one is mounted, else the temp directory under `NODE_ENV=production` (a container's own, so it does not outlive the container), else `data/` inside your checkout. The first line the server logs names the directory in use. Keep it across the upgrade, and copy it first: [[Self-Hosting]] has the safe way under "Backing up a self-hosted server".

## Retired routes

A retired route answers `410` with its replacement, so a caller learns where it moved instead of meeting a `404`.

See also [[Troubleshooting]] and [[Self-Hosting]].
