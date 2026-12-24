# ADR 0014: Workers that call Gmail and GitHub, and backups of one person's data

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-25
- Fills two contracts: `ConnectorHost` (ADR 0012), and `backup` and `restore` in `data-lifecycle.ts`

## Decision

- **A connector's worker has no network, only a socket file.** `BwrapConnectorHost` starts a bubblewrap
  worker with a loopback of its own and puts one socket into its directory. The server passes bytes from
  it to port 443 of the one host the request is for, after the checks of the egress proxy.
- **TLS ends in the worker.** curl speaks it there and checks the certificate, so what carries the bytes
  sees no token. The token reaches curl on its input, not in its arguments or a variable.
- **Only with bubblewrap.** When Docker was chosen, calls are refused: the reconciler asks one sandbox
  what is left over and would not find the workers of the other.
- **A backup is one encrypted file per person.** Each item is sealed with its place in the file and the
  manifest comes last, so a part that is missing, moved or changed stops the restore before it begins.
- **Deletions are read from the sessions.** `enterDeletions` copies finished `file.delete` tasks into the
  ledger whenever a backup or a restore runs. A deletion with an unknown outcome counts as one.
- **A restore only adds.** What is there is kept. Sessions come back stopped, in the same write.
- **With the server stopped.** The commands refuse to run while there are records of workers.

## Consequences

- The spec of a connector still says `proxy-only`, although its worker gets less than that.
- Every bubblewrap worker can now read the machine's list of trusted certificates, which is public.
- The path of the state directory may be 39 bytes long, because the name of a socket has 107 at most.
- Files deleted after the last backup can come back when the database is lost, because the ledger did not
  hear of them. Entering them while the server runs would close that gap.
- Schedules and browser profiles are not in a backup. With Docker there is no backup yet.
- Gmail has no sign-in, so its token has to be pasted and runs out within the hour.
