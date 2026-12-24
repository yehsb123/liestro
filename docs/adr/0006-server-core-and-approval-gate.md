# ADR 0006: Server sessions change through one engine, and risky work always asks

- Status: Accepted
- Date: 2026-12-24

## Context

v2 gives each user a server where an agent works while nobody is watching
(`docs/DESIGN_V2_VIRTUAL_SERVER.md`). ADR 0004 lets `external_effect` run by itself at level 4,
which assumed a person in front of the interface.

## Decision

`@particle/server-core` holds the session, task and approval state. `applyCommand` is a pure
function and the only way to change it. It returns the new state together with the audit records
that explain it, and a store saves both or neither.

- Actions are a fixed, validated list. Risk comes from the action kind, never from the asker.
- On a server, `external_effect` and `destructive` need a person's approval at every level.
  ADR 0004 still holds for the existing runtime.
- The caller's identity comes from the transport, not from the command, and only the session's
  owner can approve.
- An approval covers one task and one exact action, for 15 minutes. It is checked again at the
  moment the task starts.
- Refused commands are audited too. Content is left out of the trail.

The package depends on `contracts` and `permission-engine`. Machines, browsers, desktops and
coding agents are interfaces in `ports.ts` with nothing behind them.

## Consequences

- An executor is reached only through a task that was allowed to start and saved as running.
- Every new ability means a new action kind and a risk for it.
- Opening each web address asks a person until a list of allowed sites exists.
- Finished tasks stay in the state. Moving them out belongs with the durable store.
