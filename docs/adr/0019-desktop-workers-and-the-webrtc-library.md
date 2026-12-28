# ADR 0019: A worker with a screen, and which WebRTC library

- Status: The worker is accepted, not yet run (see `docs/STATUS.md`). The library is proposed, not added
- Date: 2026-12-25
- Changes: ADR 0018, which had no worker with a screen

## Decision

- **A desktop is a bubblewrap worker with Xvfb, Openbox, ffmpeg and xdotool,** started by
  `BwrapDesktopWorkers`. There is one for each viewer, and it ends with them. Its home is kept.
- **It has no way out at all.** It gets no proxy, unlike a browser. `bwrapArgs` starts it only when it is asked
  for by name, so the earlier rule that a desktop is refused holds everywhere else.
- **The picture is encoded inside the worker.** Whole RTP packets of VP8 come out on its output, each behind its
  length. The server checks length and version, and ends the picture at the first one that is wrong.
- **Input goes in as lines for xdotool that the server writes.** Characters go by their number and named keys
  by a fixed list, so no line holds a word the viewer chose.
- **The library is proposed to be `werift`.** As far as is known here, it is written in TypeScript without a
  native part, so `onlyBuiltDependencies` stays as it is, and its tracks take RTP packets, which is what the
  worker gives. The other candidates, `@roamhq/wrtc` and `node-datachannel`, load native binaries.
- **It was not added.** This session could neither install nor read about packages. The above is from memory,
  and guessing its interface would leave code that looks connected.

## Before the library is added

1. Its licence, last release, open advisories and install scripts.
2. Whether its `RTCPeerConnection` fits `RtcPeer`. `getParameters` and `setParameters` of the sender are the
   likely gap. The worker already limits the bitrate and the frame rate, so an adapter may answer for them.
3. Whether it replaces the packets' SSRC and payload type with the ones that were agreed on.
4. Then `makeTrack` and `createPeer` in `server-main.ts`, `desktops` in `startServer`, and `screens` in
   `DesktopSharing`.

## Consequences

- Until then the server still answers `sandbox_unavailable` when somebody wants to watch a desktop.
- The desktop is empty: nothing is started on it but the window manager.
- A viewer may wait up to two seconds for the first whole picture, because nobody can ask ffmpeg for one.
- `desktop.*` tasks of an agent still have no executor.

## Checked (2026-12-27, by 입빈)

- `werift@0.29.4` is the latest release (published 2026-12-12), MIT licensed, and declares
  `engines.node >= 22`. The Docker images already use `node:22-bookworm-slim`, so the floor fits
  there; the root `package.json` engines (`>=20.12`) would have to rise to `>=22` when it is added.
- The published package has no `preinstall`/`install`/`postinstall`/`prepare` script, so
  `pnpm.onlyBuiltDependencies` (currently only `esbuild`) does not need a new entry for it.
  Its runtime dependencies are `buffer`, `mediabunny`, `multicast-dns` and `@types/multicast-dns`.
- It is pure TypeScript with a browser-compatible `RTCPeerConnection` and packet-level RTP
  (`track.onReceiveRtp`, `sender.sendRtp`), which matches the worker giving whole VP8 RTP packets.
- Still open before/while adding: open advisories for it and its dependencies, whether its sender
  `getParameters`/`setParameters` satisfy `RtcSender` as-is, and whether it rewrites SSRC and
  payload type to the negotiated values. Those need the package installed and a loopback test,
  not more reading.
