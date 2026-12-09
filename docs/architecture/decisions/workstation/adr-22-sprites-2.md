# ADR-22: The Sprites provider runs on Sprites 2

📌

The `sprite` provider runs on Sprites 2 and replaces the Sprites 1 implementation. It has its own small API client, keeps a Sprite awake through the guest's own `sprite-env` command with no token on the guest, grows storage only behind the restart consent gate, and serves its URL through a proxy that reports it as HTTPS.

- Status: `Accepted`, supersedes the Sprites 1 parts of [ADR-20](adr-20-storage-capability.md) and [ADR-21](adr-21-idle-governor-background-work.md)
- Date: `2026-12-23`

## 🎯 Motivation

Sprites 2 is Fly's current Sprites version, and Sprites 1 is legacy and will not be served. A user whose Sprites organization creates Sprites 2 machines runs `open-agent setup` and cannot create a workstation: the Sprites 1 provider speaks the old API and its token shape, and the guest route its keep-awake adapter relies on is gone. Without the `sprite` provider on Sprites 2, these users cannot use open-agent at all.

Two behaviours Sprites 2 changed would also break a workstation if the Sprites 1 approach were carried over. The agent runs long background work, and a Sprite that suspends mid-turn freezes it. And the disk of a Sprite that fills cannot be grown by calling the API and carrying on: the new size does not appear until the machine restarts, which would silently end the user's running sessions.

## 🧭 Context

Providers differ through declared capability axes and a typed driver ([ADR-9](adr-9-typed-driver-catalog.md)); a driver never imports another concrete driver. The idle governor decides how long a workstation stays awake and hands each new deadline to a small provider adapter, run as the agent account ([ADR-21](adr-21-idle-governor-background-work.md)). Storage is a declared capability, and a provider that can grow on request declares `hostExtend` ([ADR-20](adr-20-storage-capability.md)). Management credentials never leave the user's computer.

A probe of Sprites 2 on 2026-12-09 established the facts the design rests on:

- Every call names the API version it speaks in the `sprites-api-version: 2026-12-01` header. A Sprites 2 key (`fm2_…`) has the same prefix as a Fly organization token, so the two cannot be told apart without calling the API.
- A Sprite created with `auto_idle: suspend` keeps its processes across suspend and resume. A lease from the keep-awake call holds it running with no connection open; outbound traffic alone does not.
- The guest-local `/.sprite/api.sock` is writable by every account and no longer serves the Sprites 1 `/v1/tasks` route. The guest command `/.sprite/bin/sprite-env keep-awake --for <duration> | --release` reaches the keep-awake lease through it with no token, from an unprivileged account, in about 100 ms. The lease is at most an hour.
- A larger `max_disk_gb` is accepted at once, but a running Sprite keeps its old disk. A cold stop and start boots with the larger disk and a filesystem already grown. Shrinking is refused. This differs from a Fly Machine volume, which grows online.
- Suspend falls back to a warm stop for a Sprite with more than 16 GiB of memory.
- The guest runs systemd as PID 1, so a package's own service unit starts on install. An unmasked vendor `cron.service` holds cron's pidfile and makes the supervised cron service fail.
- The root filesystem is a network block device reached over the Sprite's own link network in `172.16.0.0/12`. An exit node that captures that link freezes the disk and every exec.
- The Sprite URL answers only over HTTPS, yet the platform forwards each request to the guest with `X-Forwarded-Proto: http`, and passes on a caller's own value unchanged. T3 Code checks that a desktop client's proof of possession names the URL the request reached, rebuilt from that header, so every desktop pairing over the URL fails with "The environment credential is invalid", while a browser session and a tailnet connection work.
- A service's process may listen on loopback and still be reached through the URL; a service definition change starts or restarts its process.

## ✅ Decision

**One provider on Sprites 2.** `sprite` ("Fly Sprite") is implemented on Sprites 2, and the Sprites 1 implementation is removed with no migration, alias or compatibility path. It reads `SPRITES_API_KEY`, stored as `sprites`, and asks for a new `fm2_…` token. It refuses, offline, Fly API tokens (`FlyV1 …`, `fo1_…`) and the older Sprites token shape: once an organization is on Sprites 2 its new tokens take the `fm2_` shape, so an older token is a cheap signal that its organization may not create Sprites 2 machines. The e2e suite reads `TEST_SPRITES_API_KEY`. An `fm2_` key and a Fly organization token look the same, so that one confusion is left for the API to reject.

**Its own client.** The driver talks to the API through a typed `fetch` client and a global-WebSocket client in `src/adapters/drivers/providers/sprite/`, which also holds its labels, privilege and machine offers. It adds no SDK and no runtime dependency.

**One machine, offered for suspend.** A Sprite is 8 CPU and 16 GB, the most that still suspends, and is created with `auto_idle: suspend`. The provider declares `172.16.0.0/12` as a transport network, as Fly Machines do, so the link to the root disk always bypasses an exit node. The range is wider than the observed /30 links, and its other addresses also bypass the exit node.

**The URL goes through a proxy.** The built-in `http` service runs `guest/drivers/providers/sprite/url-proxy.sh`, a small Node proxy on loopback port 37730, and the URL points at that port. The proxy forwards every request and WebSocket to the agent port with `X-Forwarded-Proto` set to `https` and every other header as received, and holds a request that arrives while the agent is starting until it listens, for up to a minute. It runs as the Sprite's login account, since it needs no privilege, and is installed with the other guest programs through the provider's optional `exposureAsset`. Service control leaves the `http` service out of its listing, so setup never manages, replaces or removes it; exposure alone defines it.

**Vendor units stay masked.** A system tool's check also requires its vendor service units to be masked, so a package installed earlier with its unit running, as cron is by bootstrap, is masked and stopped before its supervised service starts. On providers without systemd, or where the unit is already masked, the check passes as before; elsewhere it converges once on the next setup.

**Keep-awake without a token.** The provider declares `native-deadline` with a 60-minute maximum. Its guest adapter, `guest/drivers/providers/sprite/awake.sh`, runs as the agent account. For a deadline still ahead it runs `sprite-env keep-awake --for <seconds>s`, capped at one hour; for one already passed it runs `sprite-env keep-awake --release`.

**Growth restarts, so it asks.** Storage defaults to 100 GB, up to 1024 GB, and only grows. The provider declares `hostExtend` and no automatic growth, and an optional `growthRestarts` flag on the storage capability. `setup --storage` sets `max_disk_gb` and then cold-restarts the Sprite. Because that ends running sessions, growth uses the consent gate a restarting resize uses: a warning, `--yes` to skip it, a refusal when the terminal is not interactive, and a confirmation that defaults to no. Growth is judged by the size the Sprite actually runs with, never the configured one: a request that size already meets neither asks nor calls the provider, while a Sprite that reports no applied size always gets the restart prompt. A configured size above the request, left by an earlier growth that broke off, is refused before any restart.

## 🔀 Alternatives considered

- **Keep both providers**, Sprites 1 as `sprite` and Sprites 2 beside it. Rejected because Sprites 1 is legacy and will not be served: a second provider would keep a client, a token shape and a keep-awake mechanism alive for machines no new user can create.
- **Use an official SDK.** Rejected for a new dependency tied to a header-pinned API version; a small typed client with its own failure mapping is easier to keep aligned with it.
- **A per-Sprite token stored on the guest for keep-awake.** The host would mint a token for each Sprite, narrow it to the start action, put it on the guest and revoke it on delete. It works, but it places a credential on the guest, needs an organization-admin key and, since deleting a Sprite does not revoke its token, explicit revocation and reconciliation. `sprite-env` achieves the same lease with nothing to store, mint or revoke.
- **Warn-only growth**, where the disk is enlarged and the new space is reported as usable after the next restart. The user then does not know when the restart that applies it will end their session.
- **Fix the size at creation.** It avoids the restart but strands a workstation whose disk fills, the failure ADR-20 exists to prevent.
- **Point the URL straight at the agent and fix the header in the agent.** T3 Code trusts only that header and has no setting to override it, and changing it would serve one agent; the proxy serves every agent.
- **Make the URL private instead.** A private URL needs the Sprites login in a browser, which a desktop client cannot pass, and a request it refuses does not wake a suspended Sprite, so nothing reaches the agent at all.
- **Offer larger machines.** Rejected because a Sprite above 16 GiB of memory warm-stops instead of suspending, which ends its processes.

## 🤝 Accepted Trade Offs

- A Sprites 1 workstation and token no longer work with open-agent. This buys one Sprites provider with one client, one token shape and one keep-awake mechanism.
- Growing a disk ends running sessions and processes, and storage never shrinks. This buys a size change the user chose and consented to.
- An `fm2_` key that is really a Fly organization token is accepted until the API rejects it.
- The `sprite-env keep-awake` command and the socket that serves it are platform facts that may change. This buys a keep-awake path with no credential on the guest.
- The guest socket is open to every account on the Sprite, so any local account can already hold the lease and manage the Sprite's services. That is a platform property; open-agent adds no exposure.
- Every URL request passes through one more process on the guest, and port 37730 is not free for an agent. This buys desktop pairing over the URL until the platform reports the scheme it received.

## ⚖️ Consequences

A workstation on `sprite` suspends at idle, keeps its processes, and wakes on a request to its URL. The governor needs no change, because the adapter honours the same `apply-deadline` contract as before. `setup --storage` on a Sprite warns first, and stops for a user who declines or a terminal that cannot ask. A guest-reachable provider that grows only at a restart declares `growthRestarts` and receives the same gate.

If Sprites changes the guest command, the `sprite` adapter and its e2e spec are what change. If the platform starts reporting `https`, the proxy becomes a no-op and can be removed by pointing `http` back at the agent port. A new API version is a change to the one version constant in the client and the behaviour it pins.
