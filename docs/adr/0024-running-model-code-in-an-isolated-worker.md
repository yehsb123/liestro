# ADR 0024: Running code a model wrote, in an isolated worker only

- Status: Decided by the owner. Run for the first time on 2026-12-28 (see `docs/STATUS.md`)
- Date: 2026-12-26
- Changes: rule 1 of `CLAUDE.md`, "No model-authored code is ever executed" in ADR 0001 for this one case,
  "Unknown outcomes" in ADR 0008 for `code.run`, and "No code is run" in ADR 0020

## Decision

- **Rule 1 has one exception.** `code.run` may run files a coding agent wrote, in a `code` worker with no network
  and no credentials. The runtime and the UI still execute nothing a model wrote.
- **The isolation is checked before every run, not assumed.** `code.run` belongs to the `code` profile, whose spec
  has no network and no variables. A host hands out a worker only when the kernel or Docker reports it to be what
  the spec says, and looks again before the command starts. Otherwise the task is refused with
  `sandbox_unavailable` or `executor_not_isolated`. Nothing falls back to the host.
- **Two instructions and no shell.** `check` reads the syntax. `run main.mjs`, `run main.js` and `run main.cjs`
  start that file with node. Anything else does nothing. The program gets `PATH` and `HOME` and no other variable,
  a minute, and the limits of the worker.
- **A person approves every run,** at every autonomy level, because `code.run` stays an `external_effect`.
- **A run whose outcome is unknown may be started again,** once it has ended. ADR 0008 keeps an agent from repeating
  such an action, and one cancelled run then closed its folder for the rest of the session. Code reaches nothing
  but the session's own files, and each run is approved. A cancelled run lets go of its folder as soon as its
  worker is known to be gone; otherwise the reconciler frees it later. (Added on 2026-12-28 by decision of the owner.)
- **A coding run has a stage `running` after `checking`,** when the coder wrote one of those files. Exit code 0 is
  `done`. Anything else waits for the owner, who may have the coder asked again, within the same three rounds.

## The order that was changed

ADR 0020 wanted the tests of `pnpm test:integration:bwrap` to pass before `code.run` got a tool. The last run on
record failed 13 of 14, because the machine refused user namespaces. The owner decided to open it first. On such a
machine no worker starts, so a run is refused and not carried out unprotected. On 2026-12-28 the isolation tests
passed in Docker Desktop, the one that runs such code among them.

## Consequences

- The code can read and change every file in its session's workspace, also those outside its folder.
- What it printed goes to the model when the owner has it repaired. It may hold text from any of those files. The
  phone's page says so.
- The code shares its worker with the program that reports the result and could forge the report. A result is
  only shown and decides nothing but whether a run is `done`.
- An approval names the folder and the file and not their contents, which may change before the run.
- It can leave links and other odd files in the workspace. The export and the backup read regular files only and
  follow no link, which was already so.
- Workers share the host's kernel, as ADR 0007 says. A fault in the kernel would be a way out.
- No packages are installed, so only node's own modules and files in the workspace can be used.
