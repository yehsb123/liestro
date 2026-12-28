# ADR 0008: Nobody acts on a name, and nothing runs without an isolated worker

- Status: Accepted
- Date: 2026-12-24

## Context

LS-011 found four gaps in what ADR 0006 and ADR 0007 built. The host passed in the caller's identity
and nothing checked where it came from. An approval was tied to an action but not to the policy or
to one submission. The secret broker trusted whoever reached it. An executor was a plain object that
nobody had to isolate.

## Decision

- **Identity.** `authenticate` turns a signed, short-lived credential into an actor. `dispatch`
  accepts only the object it handed out, so a copy with the same fields is nobody. A person, an
  agent, the server and a worker each have their own signing key. An agent or a worker belongs to one
  session, and a worker can send no command.
- **Approval.** An approval is tied to the submission, the target, a hash of the arguments, the
  policy version, the approver and the expiry. If any of them differ, the task has to be submitted
  and approved again.
- **Execution grant.** After `task.start` is saved, `ExecutionAuthority` issues one grant per
  submission, good for 60 seconds and for one worker. The worker redeems it with its own identity
  right before it acts, and the saved session is checked again at that moment.
- **Credentials.** A secret names the tools and uses it is for. The broker lends it once per redeemed
  grant, on an allowed origin. A secret without a scope is lent to no tool.
- **Isolation.** An executor needs a report signed by the `ServerHost`, and the container in it has
  to equal the spec this package works out. Otherwise `runTask` refuses before the task starts.
- **Unknown outcomes.** An action that may have taken effect is not repeated by the agent. The owner
  may submit it again. ADR 0024 makes an exception for `code.run`.
- **Failed checks.** A check or an audit write that fails stops the task.

Plain actors and executors without isolation work only behind a switch that the package does not
export. The earlier tests use it, and `security-gate.test.ts` turns it off.

## Consequences

- No `ServerHost` exists, so nothing can sign an isolation report and no real task can run yet.
- Isolation is checked on paper. Keeping a container away from the host, the Docker socket and the
  database still has to be tried against real containers.
- The grant ledger is in memory. One that is shared needs a conditional write for each method.
- Revoking a credential takes effect at the next `authenticate`, so the transport has to call it for
  every request.
- A task whose runner died stays `running` until somebody cancels it, and until then the agent may
  not submit the same action again.
- `memory.*` actions have no worker profile and are refused outside the tests.
