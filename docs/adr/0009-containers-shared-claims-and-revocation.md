# ADR 0009: Real containers, claims in a shared database, and access that can be withdrawn

- Status: Accepted
- Date: 2026-12-24

## Context

ADR 0008 checked isolation on paper, kept the grant ledger in memory, looked for a revoked credential
only at the login, and left a task whose runner died `running` until somebody cancelled it.

## Decision

- **Containers.** `DockerSandboxHost` starts one container per task from `workerSpec`, reads it back
  with `docker inspect`, and signs an isolation report only when nothing differs. Without Docker, or
  with any difference, the task is refused as `sandbox_unavailable` and stays queued. There is no
  fallback. Only the `code` profile can start, because `proxy-only` needs an egress proxy.
- **Claims.** `PgSessionStore` and `PgGrantLedger` live in `@particle/persistence/server`, a path of
  its own so that the existing runtime does not load them. The idempotency key is the action id and
  the primary key of `server_executions`. Claims are never deleted. A second unique index lets one
  claim at a time hold a resource, until its container is known to be gone.
- **Decisions stay in `server-core`.** Both ledgers judge a claim with `leaseAnswer`, `redeemAnswer`
  and `accessAnswer`. The Postgres one adds the transaction, the row lock and the constraints.
- **Leases.** The runner sends a heartbeat every 2 seconds for a lease of 30, on the database's
  clock. It stops its executor when the claim no longer stands, when the task was cancelled, or when
  it could not reach the database for half the lease.
- **Fencing token.** Every claim gets a number from one sequence, signed into its grant. A claim that
  has been overtaken on its resource is refused at every step.
- **Withdrawal.** `revokeAccess` covers a person, a device, a session and an agent, for good. The
  ledger blocks first, then the sessions cancel what depends on the subject and write it down. An
  identity is checked again on every use, not only at the login.
- **Cleaning up.** `reconcile` ends lapsed claims, removes containers and gives tasks an ending. A
  task that may have acted becomes `unknown`; one that never reached a worker becomes `failed`. It
  starts nothing again and never deletes a session, an audit record or a volume.

## Consequences

- `GrantLedger` and `SessionStore` have more methods, and `isRevoked` is also given the subjects.
- Whoever may use the Docker command may do anything on the host. Only the control area may have it.
- A running task notices a withdrawal at its next heartbeat. Until its container is removed it can
  still write to its own volume. Secrets, results and new claims are out of reach at once.
- The files in a volume know nothing of the token. They are kept safe by holding the resource until
  the container is gone. Two actions on overlapping paths count as two resources.
- A new volume is handed to the worker by a short container that runs as root with `CHOWN` and no
  other capability, no network and only that volume.
- Nothing calls `reconcile` yet, because no server process exists. It has to run at every start and
  every so often after that; until then a resource held by a dead runner stays held.
- A container shares the host's kernel, as ADR 0007 already says.
