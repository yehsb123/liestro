import { BwrapDesktopWorkers, type BwrapDesktopDeps, type RtpTrack } from "./bwrap-desktop";
import type { IceServer } from "./desktop-network";
import { RtcDesktopScreens, type RtcPeer } from "./desktop-peer";
import type { DesktopScreens } from "./desktop-share";
import { SandboxUnavailable } from "./sandbox";

/** The two things a WebRTC library is needed for. An adapter for one gives both, and nothing else knows it. */
export type RtcLibrary<Track> = {
  /** video that takes whole RTP packets of VP8 */
  makeTrack: () => RtpTrack<Track>;
  createPeer: (config: { iceServers: IceServer[] }) => RtcPeer<Track>;
};

export type Desktops = {
  /** for `DesktopSharing` */
  screens: DesktopScreens;
  /** for `startServer`, or the reconciler would end a desktop that somebody watches */
  workers: { keptWorkers(): readonly string[] };
};

/**
 * Puts the desktop workers and a WebRTC library together. It rejects with the reason when there is no
 * library or when this machine cannot show a desktop, which it finds out by starting one.
 */
export async function openDesktops<Track>(deps: {
  host: BwrapDesktopDeps<Track>["host"];
  library: RtcLibrary<Track> | undefined;
  iceServers?: () => IceServer[];
  firstPictureMs?: number;
}): Promise<Desktops> {
  const { host, library, iceServers, firstPictureMs } = deps;
  if (!library) throw new SandboxUnavailable("this server has no WebRTC library");
  const { makeTrack, createPeer } = library;
  const workers = new BwrapDesktopWorkers<Track>({ host, makeTrack, firstPictureMs });
  await workers.check();
  return { workers, screens: new RtcDesktopScreens<Track>({ desktops: workers, createPeer, iceServers }) };
}
