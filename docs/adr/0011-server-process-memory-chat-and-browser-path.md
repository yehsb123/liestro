# ADR 0011: A server process, memory workers, chat streams and the way to a browser

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-24

## Decision

- **Memory has a worker profile of its own.** `memory` has no network and a volume per session that
  the `code` profile does not see, so code a model wrote cannot read memories. The tool is a node
  program that this package hands to the worker. Its files are those of `MemoryFiles`.
- **A search ends in `task_output`.** What the tool prints goes through `saveOutput`, and the task
  carries an `outputRef`. The words that were found are in no session state and no audit record.
- **A server starts closed.** `startServer` chooses a sandbox and then reconciles. When either fails
  it rejects and runs nothing. After that it reconciles once a minute; a pass that fails is reported
  and tried again, because every task is still checked by itself.
- **It stops in under ten seconds.** On SIGTERM it takes nothing new, waits 4 seconds for running
  tasks, ends their workers and waits 4 more. A task stopped that way has an unknown outcome. What is
  still left is cleared away by the next server to start.
- **Chat can only produce text.** `streamChat` checks the caller, the owner and the session in plain
  code before a model is asked, and records a refusal. An answer cannot submit a task. The first token
  is measured from the moment of asking against a target of one second, and a miss does not end it.
- **A browser is opened only for a task that may start.** `runInBrowser` tries the start first and
  leaves an unapproved task without a browser. The browser's worker needs a signed report for the
  same session, as any other worker does.

## Consequences

- The memory tool needs `node` in the worker. Under bubblewrap that is the host's, and it has to be in
  `/usr`; one installed by nvm is not seen. The default worker image is now a node image.
- The format of a memory is written down twice, in `memory-files.ts` and in the program in
  `memory-tool.ts`. `memory-tool.test.ts` compares the two.
- Memories belong to a session. Two sessions of one person do not share them.
- A cleanup that fails for good, such as one damaged session, keeps a server from starting.
- The process lives in `@particle/persistence`, because that package already has both Postgres and
  `server-core`. It should move to an app of its own when it gets HTTP.
