# ADR 0012: The way in over HTTP, models, agents, schedules, Spaces and contracts for the outside

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-25

## Decision

- **HTTP decides nothing.** `createApiHandler` says who is calling and hands on what they want. Only
  people come in: a worker's or an agent's credential is refused. A stranger gets the same answer for
  somebody else's session as for none. Chat and notices are server-sent events.
- **A phone becomes a device by a code.** The code is good once and for ten minutes. The credential
  lasts a day and is renewed while it is good.
- **A model's key belongs to a person.** The broker lends it to one provider's origin, for a scope
  that names the provider and `model.call`. The adapters live in `server-core`: `ChatModel` streams,
  which the providers in `@particle/intelligence` do not, and no dependency was to be added.
- **An agent is a plan and an identity.** A planner answers with actions as data, checked by the
  schema. Each agent submits its own steps through `dispatch`, so the gate and the approvals apply.
  `createTaskPump` runs one agent's steps in order and different agents side by side.
- **A schedule asks every time.** Its task comes from the agent `scheduler`, not from the person who
  set it up, so a risky one waits for a new approval at each run.
- **Spaces are static.** They are packed in a worker, served from an origin of their own and run no
  script. `code.run` checked syntax and ran nothing until
  [ADR 0024](0024-running-model-code-in-an-isolated-worker.md) let it run code in an isolated worker.
- **Calls to services are a fixed list.** A connector action names an operation and typed fields,
  never an address or a header. Each one needs an approval, reading included.
- **The outside is a contract where nothing could be installed.** `BrowserLauncher`,
  `ConnectorTransport` and `DesktopScreens` say what an implementation owes. Without one, the task is
  refused and stays in the queue. The pump tries it again at every sweep, and the trail says why it
  could not start once for each reason and not each time. `createEgressProxy` is code, but no worker
  network uses it yet.

## Consequences

- Every browser task gets a new browser. What one task typed into a form is gone at the next, so a
  form cannot yet be filled and sent in two steps.
- A Space goes offline with its session: a stopped one takes no `space.delete`, so its links would have
  stayed public for good. That includes a session that a restore brought back, which is stopped.
- The page keeps its credential in the browser's storage. Nothing else may be served from its origin.
- Notices reach a page that is open. There is no web push and no installable app.
- Presence is only a hook, `confirmPresence`. Until WebAuthn is behind it, an unlocked phone approves.
- The server listens on loopback without TLS, and reaching it from a phone takes a private network
  or a TLS proxy.
- The process still lives in `@particle/persistence`. ADR 0011 wanted it moved once it had HTTP; that
  takes a new package and an install.
