# ADR-22: Sprites 2 as a separate provider

📌

Fly's Sprites 2 beta is a new provider, `sprite2`, beside the unchanged `sprite` provider. It has its own small API client, keeps a Sprite awake through the guest's own `sprite-env` command with no token on the guest, grows storage only behind the restart consent gate, serves its URL through a proxy that reports it as HTTPS, and reuses three v1 driver files through a declared exception to the driver-isolation rule.

- Status: `Accepted`
- Date: `2026-12-09`

## 🎯 Motivation

A user whose Sprites account is on the Sprites 2 beta runs `open-agent setup` and has no provider that can create a workstation for them. The `sprite` provider speaks the Sprites 1 API and its token shape; it refuses the token shape a Sprites 2 key takes, and the guest route its keep-awake adapter relies on is gone from the beta. Without a Sprites 2 provider these users cannot use open-agent at all.

Two behaviours the beta changed would also break a workstation if v1's approach were carried over. The agent runs long background work, and a Sprite that suspends mid-turn freezes it. And the disk of a Sprite that fills cannot be grown by calling the API and carrying on: the new size does not appear until the machine restarts, which would silently end the user's running sessions.

## 🧭 Context

Providers differ through declared capability axes and a typed driver ([ADR-9](adr-9-typed-driver-catalog.md)); a driver never imports another concrete driver. The idle governor decides how long a workstation stays awake and hands each new deadline to a small provider adapter, run as the agent account ([ADR-21](adr-21-idle-governor-background-work.md)). Storage is a declared capability, and a provider that can grow on request declares `hostExtend` ([ADR-20](adr-20-storage-capability.md)). Management credentials never leave the user's computer.

A probe of the beta on 2026-12-09 established the facts the design rests on:

- Every call carries the `Sprites-Api-Beta: 2026-12-01` header. A Sprites 2 key (`fm2_…`) has the same prefix as a Fly organization token, so the two cannot be told apart without calling the API.
- A Sprite created with `auto_idle: suspend` keeps its processes across suspend and resume. A lease from the keep-awake call holds it running with no connection open; outbound traffic alone does not.
- The guest-local `/.sprite/api.sock` is writable by every account and no longer serves the v1 `/v1/tasks` route that the v1 adapter used. The guest command `/.sprite/bin/sprite-env keep-awake --for <duration> | --release` reaches the same lease through it with no token, from an unprivileged account, in about 100 ms. The lease is at most an hour.
- A larger `max_disk_gb` is accepted at once, but a running Sprite keeps its old disk. A cold stop and start boots with the larger disk and a filesystem already grown. Shrinking is refused. This differs from a Fly Machine volume, which grows online.
- Suspend falls back to a warm stop for a Sprite with more than 16 GiB of memory.
- The guest runs systemd as PID 1, so a package's own service unit starts on install. An unmasked vendor `cron.service` holds cron's pidfile and makes the supervised cron service fail.
- The root filesystem is a network block device reached over the Sprite's own link network in `172.16.0.0/12`. An exit node that captures that link freezes the disk and every exec.
- The Sprite URL answers only over HTTPS, yet the platform forwards each request to the guest with `X-Forwarded-Proto: http`, and passes on a caller's own value unchanged. T3 Code checks that a desktop client's proof of possession names the URL the request reached, rebuilt from that header, so every desktop pairing over the URL fails with "The environment credential is invalid", while a browser session and a tailnet connection work.
- A service's process may listen on loopback and still be reached through the URL; a service definition change starts or restarts its process.

## ✅ Decision

**A separate provider.** `sprite2` ("Fly Sprite 2") is a new driver and the `sprite` provider is not changed. It reads `SPRITES2_API_KEY`, stored as `sprites2`, accepts `fm2_…` keys and refuses, offline, Fly tokens (`FlyV1 …`, `fo1_…`) and the Sprites 1 token shape. The e2e suite reads `TEST_SPRITES2_API_KEY`. An `fm2_` key and a Fly organization token look the same, so that one confusion is left for the API to reject.

**Its own client.** The driver talks to the API through a typed `fetch` client and a global-WebSocket client in `src/adapters/drivers/providers/sprite2/`. It adds no SDK and no runtime dependency.

**One machine, offered for suspend.** A Sprite is 8 CPU and 16 GB, the most that still suspends, and is created with `auto_idle: suspend`. The provider declares `172.16.0.0/12` as a transport network, as Fly Machines do, so the link to the root disk always bypasses an exit node. The range is wider than the observed /30 links, and its other addresses also bypass the exit node.

**The URL goes through a proxy.** The built-in `http` service runs `guest/drivers/providers/sprite2/url-proxy.sh`, a small Node proxy on loopback port 37730, and the URL points at that port. The proxy forwards every request and WebSocket to the agent port with `X-Forwarded-Proto` set to `https` and every other header as received, and holds a request that arrives while the agent is starting until it listens, for up to a minute. It runs as the Sprite's login account, since it needs no privilege, and is installed with the other guest programs through the provider's new optional `exposureAsset`. Service control leaves the `http` service out of its listing, so setup never manages, replaces or removes it; exposure alone defines it.

**Vendor units stay masked.** A system tool's check now also requires its vendor service units to be masked, so a package installed earlier with its unit running, as cron is by bootstrap, is masked and stopped before its supervised service starts. On providers without systemd, or where the unit is already masked, the check passes as before; elsewhere it converges once on the next setup.

**Keep-awake without a token.** The provider declares `native-deadline` with a 60-minute maximum. Its guest adapter, `guest/drivers/providers/sprite2/awake.sh`, runs as the agent account. For a deadline still ahead it runs `sprite-env keep-awake --for <seconds>s`, capped at one hour; for one already passed it runs `sprite-env keep-awake --release`.

**Growth restarts, so it asks.** Storage defaults to 100 GB, up to 1024 GB, and only grows. The provider declares `hostExtend` and no automatic growth, and a new optional `growthRestarts` flag on the storage capability. `setup --storage` sets `max_disk_gb` and then cold-restarts the Sprite. Because that ends running sessions, growth uses the consent gate a restarting resize uses: a warning, `--yes` to skip it, a refusal when the terminal is not interactive, and a confirmation that defaults to no. Growth is judged by the size the Sprite actually runs with, never the configured one: a request that size already meets neither asks nor calls the provider, while a Sprite that reports no applied size always gets the restart prompt. A configured size above the request, left by an earlier growth that broke off, is refused before any restart.

**An import exception.** `sprite2` imports `sprite/labels.ts`, `sprite/privilege.ts` and `sprite/machines.ts` from the v1 driver folder. This is the one sanctioned exception to ADR-9's rule that a driver never imports another concrete driver, and it runs one way: `sprite` never imports `sprite2`.

## 🔀 Alternatives considered

- **Upgrade the `sprite` provider in place.** One provider fewer, but it would carry two token shapes, two API generations and two keep-awake mechanisms behind one name, and a v1 user would be broken by a beta.
- **Use an official SDK.** Rejected for a new dependency tied to a beta contract; a small typed client with its own failure mapping is easier to keep aligned with the header-pinned API.
- **A per-Sprite token stored on the guest for keep-awake.** The host would mint a token for each Sprite, narrow it to the start action, put it on the guest and revoke it on delete. It works, but it places a credential on the guest, needs an organization-admin key and, since deleting a Sprite does not revoke its token, explicit revocation and reconciliation. `sprite-env` achieves the same lease with nothing to store, mint or revoke.
- **Warn-only growth**, where the disk is enlarged and the new space is reported as usable after the next restart. The user then does not know when the restart that applies it will end their session.
- **Fix the size at creation.** It avoids the restart but strands a workstation whose disk fills, the failure ADR-20 exists to prevent.
- **Move the shared files to `providers/shared/sprites/`.** It keeps ADR-9's rule intact but moves v1 files and imports for three small files. The owner chose the one-way exception.
- **Point the URL straight at the agent and fix the header in the agent.** T3 Code trusts only that header and has no setting to override it, and changing it would serve one agent; the proxy serves every agent.
- **Make the URL private instead.** A private URL needs the Sprites login in a browser, which a desktop client cannot pass, and a request it refuses does not wake a suspended Sprite, so nothing reaches the agent at all.
- **Offer larger machines.** Rejected because a Sprite above 16 GiB of memory warm-stops instead of suspending, which ends its processes.

## 🤝 Accepted Trade Offs

- Two providers for one product line, so a fix to shared behaviour may need two edits. This buys a v1 provider that cannot be broken by the beta.
- Growing a disk ends running sessions and processes, and storage never shrinks. This buys a size change the user chose and consented to.
- An `fm2_` key that is really a Fly organization token is accepted until the API rejects it.
- The `sprite-env keep-awake` command, the socket that serves it and the beta header are beta facts that may change. This buys a keep-awake path with no credential on the guest.
- The guest socket is open to every account on the Sprite, so any local account can already hold the lease and manage the Sprite's services. That is a platform property; open-agent adds no exposure.
- The v1 files are shared by import, so changing them can affect `sprite2`.
- Every URL request passes through one more process on the guest, and port 37730 is not free for an agent. This buys desktop pairing over the URL until the platform reports the scheme it received.

## ⚖️ Consequences

A workstation on `sprite2` suspends at idle, keeps its processes, and wakes on a request to its URL. The governor needs no change, because the adapter honours the same `apply-deadline` contract as the v1 one. `setup --storage` on a Sprites 2 workstation warns first, and stops for a user who declines or a terminal that cannot ask. A guest-reachable provider that grows only at a restart declares `growthRestarts` and receives the same gate.

Nothing else may cross between concrete drivers: the three named v1 files are the whole exception. If the beta changes the guest command, the `sprite2` adapter and its e2e spec are what change. If the platform starts reporting `https`, the proxy becomes a no-op and can be removed by pointing `http` back at the agent port. If more providers come to share v1 code, that is the point to move the files to a shared folder and retire the exception.
