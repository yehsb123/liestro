# ADR 0007: Secrets, the audit chain and isolation are contracts before there is a server

- Status: Accepted
- Date: 2026-12-24

## Context

ADR 0006 put sessions, tasks and approvals behind one engine. The next steps of Doom add a
database, a browser and containers. Each of them could get around the engine, and their limits are
cheaper to fix before a driver depends on them.

## Decision

`@particle/server-core` also holds these, still without a machine, a browser or a disk behind them:

- **Secrets.** A vault stores sealed rows only. A broker lends a secret to one running,
  approved task on one origin, and has no method that returns it.
- **Approvals.** The question carries a digest, and an approval is marked when a task starts on
  it. A changed, used or lapsed approval starts nothing. Private addresses cannot be approved.
- **Audit.** Stores chain records by hash in the same write as the state. The chain lives in the
  store and not in the engine, so the engine's state and its existing tests stay as they were.
  A signed checkpoint kept elsewhere is needed to notice a cut end or a rewritten chain.
- **Browser plugins.** A plugin is called through an executor that reads the saved session again.
- **Workers.** A container spec is a strict list of what is allowed. The Docker socket and host
  paths cannot be written in it.
- **Restoring.** The live deletion ledger, held outside backups, is applied to every restore.

Hashing and encryption use `node:crypto`; no package was added.

## Consequences

- `server-core` runs on Node only and must not be imported by a browser bundle.
- `SessionStore` gained `listAuditChain`, which the Postgres store has to implement.
- A saved approval now needs a digest. Nothing durable exists yet, so nothing has to be migrated.
- The approval digest has no key. Somebody who can write the database can compute it again, and is
  noticed only by comparing the state with a checkpointed audit chain.
- The worker spec is a check, not enforcement, until a `ServerHost` starts containers from it.

The reasons and the limits of each part are in `docs/DATA_SECURITY_V2.md`.
