import { candidatesIn, type IceServer } from "./desktop-network";
import type { DesktopInput, DesktopPeer, DesktopScreens, DesktopVideo, IceCandidate } from "./desktop-share";

/** Less than `DesktopSharing` gives the whole answer. A relay that is silent is not waited for longer. */
const GATHER_MS = 5_000;
/** How long a viewer may be out of reach before they count as gone. */
const LOST_MS = 30_000;
/** Far above the longest `DesktopInput`. */
const MAX_INPUT_CHARS = 1_000;
/** The name the phone's page gives the channel it sends input on. */
export const INPUT_CHANNEL = "input";

/** The screen of one session's desktop worker. `Track` is whatever the WebRTC library takes as video. */
export interface Desktop<Track> {
  readonly track: Track;
  input(event: DesktopInput): void;
  /** Stops the capture. Resolves when it has. */
  close(): Promise<void>;
  /** Resolves when it stopped by itself, or the viewer would look at its last picture for ever. */
  readonly ended?: Promise<void>;
}

/** What finds a session's desktop. `BwrapDesktopWorkers` is one. */
export interface DesktopWorkers<Track> {
  /** The picture is no larger and no faster than `video` says. */
  open(sessionId: string, video: DesktopVideo): Promise<Desktop<Track>>;
}

type Encoding = { maxBitrate?: number; maxFramerate?: number };
export interface RtcSender {
  getParameters(): { encodings: Encoding[] };
  setParameters(parameters: { encodings: Encoding[] }): Promise<void>;
}
export interface RtcChannel {
  readonly label: string;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/**
 * The parts of a W3C `RTCPeerConnection` that are used, under their own names, so that a library with
 * that interface can be handed over as it is. None is a dependency here.
 */
export interface RtcPeer<Track> {
  readonly connectionState: string;
  readonly iceGatheringState: string;
  readonly localDescription: { readonly sdp: string } | null;
  onconnectionstatechange: (() => void) | null;
  onicegatheringstatechange: (() => void) | null;
  ondatachannel: ((event: { channel: RtcChannel }) => void) | null;
  setRemoteDescription(description: { type: "offer"; sdp: string }): Promise<void>;
  addTrack(track: Track): RtcSender;
  createAnswer(): Promise<{ type: "answer"; sdp: string }>;
  setLocalDescription(description: { type: "answer"; sdp: string }): Promise<void>;
  addIceCandidate(candidate: IceCandidate): Promise<void>;
  close(): void;
}

export type RtcDesktopDeps<Track> = {
  desktops: DesktopWorkers<Track>;
  createPeer: (config: { iceServers: IceServer[] }) => RtcPeer<Track>;
  /** the relay for this end of the connection; without it, direct connections only */
  iceServers?: () => IceServer[];
  gatherMs?: number;
  lostMs?: number;
};

/** Shows desktops over WebRTC. Who may watch, and what counts as input, is decided by `DesktopSharing`. */
export class RtcDesktopScreens<Track> implements DesktopScreens {
  constructor(private readonly deps: RtcDesktopDeps<Track>) {}

  async connect(sessionId: string, on: Parameters<DesktopScreens["connect"]>[1], video: DesktopVideo): Promise<DesktopPeer> {
    const { desktops, createPeer, iceServers, gatherMs = GATHER_MS, lostMs = LOST_MS } = this.deps;
    const desktop = await desktops.open(sessionId, video);
    try {
      return new RtcDesktopPeer(desktop, createPeer({ iceServers: iceServers?.() ?? [] }), on, video, gatherMs, lostMs);
    } catch (error) {
      await desktop.close();
      throw error;
    }
  }
}

class RtcDesktopPeer<Track> implements DesktopPeer {
  private closing?: Promise<void>;
  private lost?: ReturnType<typeof setTimeout>;
  private channel?: RtcChannel;
  private pointer = { x: 0, y: 0 };
  private readonly keys = new Set<string>();
  private readonly buttons = new Set<"left" | "middle" | "right">();

  constructor(
    private readonly desktop: Desktop<Track>,
    private readonly peer: RtcPeer<Track>,
    private readonly on: Parameters<DesktopScreens["connect"]>[1],
    private readonly video: DesktopVideo,
    private readonly gatherMs: number,
    private readonly lostMs: number,
  ) {
    peer.onconnectionstatechange = () => this.follow();
    peer.ondatachannel = ({ channel }) => this.listen(channel);
    this.expect(); // a viewer who never arrives is gone as well
    void desktop.ended?.then(() => (this.closing ? undefined : on.closed()));
  }

  async answer(offer: string): Promise<unknown> {
    const { peer, video } = this;
    await peer.setRemoteDescription({ type: "offer", sdp: offer });
    // after the offer, so that it takes the place the viewer made for a picture
    const sender = peer.addTrack(this.desktop.track);
    await peer.setLocalDescription(await peer.createAnswer());

    const parameters = sender.getParameters();
    if (parameters.encodings.length === 0) throw new Error("the picture cannot be limited");
    for (const encoding of parameters.encodings) {
      encoding.maxBitrate = video.maxKbps * 1_000;
      encoding.maxFramerate = video.maxFps;
    }
    await sender.setParameters(parameters);

    await this.gathered();
    const sdp = peer.localDescription?.sdp ?? "";
    // there is no way to send one later, so the viewer could never connect
    if (candidatesIn(sdp).length === 0) throw new Error("this machine has no address to offer");
    return sdp;
  }

  addCandidate(candidate: IceCandidate): Promise<void> {
    return this.peer.addIceCandidate(candidate);
  }

  input(event: DesktopInput): void {
    if (this.closing) return;
    if (event.type === "move" || event.type === "button") this.pointer = { x: event.x, y: event.y };
    if (event.type === "button") mark(this.buttons, event.button, event.down);
    if (event.type === "key") mark(this.keys, event.key, event.down);
    this.desktop.input(event);
  }

  close(): Promise<void> {
    this.closing ??= this.finish();
    return this.closing;
  }

  private async finish(): Promise<void> {
    clearTimeout(this.lost);
    this.peer.onconnectionstatechange = null;
    this.peer.ondatachannel = null;
    if (this.channel) this.channel.onmessage = null;
    try {
      // or the desktop is left with them held down
      for (const key of this.keys) this.desktop.input({ type: "key", key, down: false });
      for (const button of this.buttons) this.desktop.input({ type: "button", ...this.pointer, button, down: false });
      this.peer.close();
    } finally {
      await this.desktop.close();
    }
  }

  private follow(): void {
    const { connectionState } = this.peer;
    if (connectionState === "connected") {
      clearTimeout(this.lost);
      this.lost = undefined;
    } else if (connectionState === "disconnected") {
      this.expect(); // a phone that changes its network comes back
    } else if (connectionState === "failed" || connectionState === "closed") {
      this.on.closed();
    }
  }

  private expect(): void {
    this.lost ??= setTimeout(() => this.on.closed(), this.lostMs);
  }

  private listen(channel: RtcChannel): void {
    if (this.channel || channel.label !== INPUT_CHANNEL) return;
    this.channel = channel;
    channel.onmessage = ({ data }) => {
      if (typeof data !== "string" || data.length > MAX_INPUT_CHARS) return;
      let raw: unknown;
      try {
        raw = JSON.parse(data);
      } catch {
        return;
      }
      this.on.input(raw);
    };
  }

  private gathered(): Promise<void> {
    const { peer } = this;
    if (peer.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        peer.onicegatheringstatechange = null;
        resolve();
      };
      const timer = setTimeout(done, this.gatherMs);
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === "complete") done();
      };
    });
  }
}

function mark<T>(held: Set<T>, what: T, down: boolean): void {
  if (down) held.add(what);
  else held.delete(what);
}
