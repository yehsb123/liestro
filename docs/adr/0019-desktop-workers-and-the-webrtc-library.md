# ADR 0019: A worker with a screen, and which WebRTC library

- Status: Accepted. The worker was run and the library was added on 2026-12-30 (see "Added" below). No phone or
  browser has watched a desktop yet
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
- **The library is `werift`.** It is written in TypeScript without a native part, so `onlyBuiltDependencies`
  stays as it is, and its tracks take RTP packets, which is what the worker gives. The other candidates,
  `@roamhq/wrtc` and `node-datachannel`, load native binaries.

## What had to be known before it was added

1. Its licence, last release, open advisories and install scripts.
2. Whether its `RTCPeerConnection` fits `RtcPeer`. `getParameters` and `setParameters` of the sender are the
   likely gap. The worker already limits the bitrate and the frame rate, so an adapter may answer for them.
3. Whether it replaces the packets' SSRC and payload type with the ones that were agreed on.
4. Then `makeTrack` and `createPeer` in `server-main.ts`, `desktops` in `startServer`, and `screens` in
   `DesktopSharing`.

## Consequences

- A server that cannot start a desktop answers `sandbox_unavailable` when somebody wants to watch one.
- Node 22 is the oldest that runs this repository, because `werift` asks for it.
- The server's image has Xvfb, Openbox, ffmpeg and xdotool. In Docker a phone needs a TURN relay, because the
  container's address is not reachable from other machines.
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
- Left open by this check: advisories, the sender's parameters, and the SSRC and payload type. See below.

## Added (2026-12-30)

`werift` is pinned to 0.29.4 in `@particle/persistence`, and `webrtc-library.ts` puts it behind `RtcLibrary`.

- `pnpm audit --prod` lists no advisory for it or for what it brings along.
- Its sender keeps the limits it is given and enforces none. The worker's ffmpeg is what holds them. The adapter
  makes `setParameters` a promise, and gives no encodings when no codec was agreed on, so such a viewer is refused.
- It puts the agreed SSRC and payload type into the packets and leaves the rest as it was.
- Three defaults are changed: Google's STUN server is off, gathering does not wait for a silent relay, and VP8 is
  the only codec. An address that `isViewerCandidate` refuses is refused again when a `.local` name is resolved.
- It takes `turn:` and `turns:` relays, and passes over `turns:` with `?transport=udp`.
- The unit tests run ICE, DTLS, SRTP and SCTP between two ends in one process, with the datagrams handed over in
  memory. `integration/webrtc.itest.ts` does the same over real UDP.
