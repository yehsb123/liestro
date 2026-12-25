# ADR 0016: Presence that fails closed, one user per surface, and egress per session

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-25

## Decision

- **No proof of presence, no yes.** Without `confirmPresence` the API refuses every approval and every new
  device. Before, it let both through. Rejecting and cutting a device off need no proof.
- **A yes names its question.** The card carries the approval's digest. The request sends it back, the
  device has to have been unlocked for that digest, and the engine compares it again as it saves. A new
  device has no digest, so the server hands out a challenge that is good once, for two minutes.
- **The device list grants nothing.** Access is decided by the credential and the ledger, as before. The list
  is there so that a person can see and cut off their devices. Codes a device made go with it.
- **A session's browser and desktop have one user at a time,** reading included. A lock in the process is
  taken before a worker is opened, and the task stays queued when it is taken. The ledger's claim covers
  the same thing between processes. A viewer who may type holds the desktop; one who watches does not.
- **Each session has its own list of hosts and its own proxy.** The list starts empty, only the owner sets
  it, and it is read for each connection. The proxy cannot tell sessions apart by itself and a password
  in a worker's settings is ruled out, so the network a proxy listens on has to belong to one session.
- **An attempt is written down before it is dialled,** and one that cannot be is not made. This is a file per
  session and not the audit trail, because one page makes dozens.

## Consequences

- `server-main.ts` has no `confirmPresence`, so the server now approves nothing. That is intended while
  deployment is on hold. A WebAuthn check has to come before anything else that needs an approval.
- `LIESTRO_PAIR_OWNER` still adds a device without a proof. Whoever can set it already runs the machine.
- Nothing starts a proxy per session yet. `ChromiumHost` asks for one through `checkProxy(sessionId)`.
- A connector's way out is not on the list: it leads to the one host its approved request is for. It is on
  the record, in `server-main.ts`.
- A connection that is open when its host is taken off the list goes on until it ends.
- Two processes on one session can still both open a browser before the ledger turns one away. Its task then
  fails with nothing done. One server process, which is how it is installed, does not get there.
