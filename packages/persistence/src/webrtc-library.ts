import type { RtcLibrary } from "@particle/server-core";

/**
 * The WebRTC library this server shows desktops with. There is none yet, so watching one is refused.
 * This is the only place that changes when there is: see `docs/adr/0020-coding-runs-and-the-place-for-webrtc.md`
 * for what has to be known about the library first.
 */
export const webrtcLibrary: RtcLibrary<unknown> | undefined = undefined;
