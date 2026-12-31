# ADR 0018: Browsers that outlive a task, and the WebRTC end of a desktop

- Status: Accepted. A browser was run, a desktop peer was not (see `docs/STATUS.md`)
- Date: 2026-12-25
- Changes: ADR 0017, where every browser task got a new Chromium

## Decision

- **A session's browser is kept between its tasks.** Filling in a name, filling in a password and pressing a
  button are three tasks with three approvals. They have to reach one page, or nobody can sign in anywhere.
- **Only the browser is kept, no permission is.** Each task still has its own approval, grant and worker
  identity. The worker is read back from the kernel before each task and gets a new isolation proof. If it is
  not what the spec says any more, it is ended and a new one is started.
- **A browser is kept only when it is known what its task did.** After a timeout, a crash, a cancellation or
  a lost lease it is ended, as before.
- **A waiting browser is ended** after ten minutes, when its session is stopped or cannot be read, when a
  third one would wait, before a person's data is erased, and when the server stops.
- **While one does not go, its session gets no other.** Two Chromiums on one profile would damage it. The
  reconciler leaves kept workers alone, except one that could not be ended.
- **The server's end of a desktop's connection is written against the W3C interface.** `RtcDesktopScreens`
  takes any library with that `RTCPeerConnection`. It limits the bitrate and the frame rate, answers only
  when it has an address to offer, and lets go of held keys and buttons when the viewer leaves.
- **The phone's page can show and steer a desktop.** Input goes over a data channel of the same connection.
- **`code.run` stays closed.** The condition was to confirm the isolation first. The last run on record failed
  9 of 10 cases, and it could not be repeated here. Rule 1 of `CLAUDE.md` also still forbids it.

## Consequences

- A page goes on running while its browser waits. What it can reach is still the session's list of hosts,
  read again for every connection.
- Cookies that last only as long as the browser are gone when it is ended. They are not copied out of the
  worker, because they are as good as a password.
- Which browsers are kept is known to one process. Two servers must not share a state directory.
- No desktop could be watched with this alone. The worker with a screen and the WebRTC library came later, see
  ADR 0019. A server that cannot start such a worker still answers `sandbox_unavailable`.
