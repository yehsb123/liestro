# ADR 0020: Coding runs, and the one place for a WebRTC library

- Status: Accepted. Run with the mock model only (see `docs/STATUS.md`). The library is still not added
- Date: 2026-12-25
- Changes: ADR 0019, whose step 4 is done except for the library itself

## Decision: coding runs

- **A run is a saved state and not a conversation.** `planning`, `writing`, `checking`, then `done`, `waiting`
  or `stopped`. It is on the disk before a task is submitted, and the names of the tasks follow from it, so a
  restart submits none twice.
- **A coder answers with whole files as data.** Paths are checked, and a hidden one or one in `node_modules` is
  refused, because the check passes over those. `MockCoder` answers on a server without a model.
- **Every step is a task of an agent,** with the approvals and the trail of any other.
- **The owner starts every repair.** A model is asked with the owner's key, which is lent to a verified owner
  only, so the server cannot ask again by itself. There are at most three rounds.
- **No code is run.** Rule 1 of `CLAUDE.md` stands and the isolation has not passed on this machine. The only
  instruction a run gives is `check`, which reads syntax. What is shown says so also when a run is `done`, and
  names the files nothing here can check, such as TypeScript and Python.
- **A check counts only when it can be read and saw at least as many files as were written.**
- Runs are a data area of their own, `coding_runs`: exported and erased with the person, not backed up.

## Decision: the place for the library

- `openDesktops` takes an `RtcLibrary`, which is `makeTrack` and `createPeer`, tries one desktop, and gives the
  screens and the list of workers the reconciler has to leave alone. `server-main.ts` uses it.
- `packages/persistence/src/webrtc-library.ts` is the only file that changes when there is a library.
- **`werift` was not added, and no adapter was written.** The npm registry and GitHub could not be read, and
  pnpm could not be run. What ADR 0019 says about it is still from memory, and none of its questions is answered.

## Consequences

- Watching a desktop is still refused, now with the reason in the server's log when it starts.
- At autonomy level 2 every file of a run is an approval of its own. From level 3 only the check is.
- To run code: the tests of `pnpm test:integration:bwrap` pass, the owner changes rule 1, and then `code.run`
  gets a tool of its own. A run would get a stage after `checking`.
