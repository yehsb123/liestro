# ADR 0023: Screen runs, the judge, and the place for Skydive

- Status: Run for the first time on 2026-12-28, with a stand-in for the model (see `docs/STATUS.md`). Skydive is
  not connected
- Date: 2026-12-25

The request named three things: a judge contract, `ScreenRuns`, and preparing for Skydive. No earlier document
describes any of them, so what follows is this session's reading and has to be confirmed.

## Decision: the judge

- **A judge compares one page with one goal and answers with data:** `met`, `act` or `stuck`. It gets no
  session, no key and no way to act. `MockJudge` answers `stuck` on a server without a model.
- **An answer is checked against the page.** `met` needs words that stand on the page, and an action needs an
  element that is there. A quote shows that it was not made up. It does not prove that the goal is met.
- **It may ask to open, click and fill, and for nothing else.** Passwords stay with the person.

## Decision: screen runs

- **Built like coding runs (ADR 0020):** the state is saved before a task is submitted, and the name of a task
  follows from the run, so a restart submits none twice. Every step is a task of an agent behind the gate.
- **The owner has each page judged,** because a model is asked with the owner's key. With the approval of the
  action itself that is two taps for each step. A run has at most 15 steps, and a session has one run at a time.
- **An action that certainly did nothing leads to another look.** One whose outcome is unknown ends the run.
  An address counts as the first only when the proxy never let this browser through to its host, let nothing
  else through meanwhile, and Chromium told of no redirect. One may come out of the profile's cache.
- **A run does not hold the page,** only the `outputRef` of the last reading. The page is loaded while a judge
  looks at it. A model is shown at most 20,000 characters of text and 40,000 of elements.
- Runs are a data area of their own, `screen_runs`: exported and erased with the person, not backed up.

## Decision: the place for Skydive

- `packages/persistence/src/skydive.ts` is the only file that changes. It is `undefined`, so the server's model
  judges. This assumes that Skydive is something that judges a screen. If it drives a browser instead, its place
  is `BrowserHost`, and this file goes away.
- To be known first: what Skydive is and where its documentation is; whether it runs on this machine or
  outside; how it is signed in to; whether it takes the text of a page or a picture; what it keeps.
- If it runs outside, pages of a signed-in person go to it. That needs consent, a host on the list of allowed
  connections, and a key in the vault with a scope of its own.

## Consequences

- Only the server's browser is covered. A desktop has no reading with elements yet, so it has no runs.
- Without `LIESTRO_CHROMIUM` and bubblewrap the runs are off, and the page says so.
