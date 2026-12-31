import {
  isViewerCandidate,
  type IceServer,
  type RtcChannel,
  type RtcLibrary,
  type RtcPeer,
  type RtcSender,
} from "@particle/server-core";
import { MediaStreamTrack, RTCPeerConnection, RtpPacket, useVP8, type RTCRtpSender } from "werift";

type PeerConfig = NonNullable<ConstructorParameters<typeof RTCPeerConnection>[0]>;

/** What differs from werift's defaults, and has to. See `docs/adr/0019-desktop-workers-and-the-webrtc-library.md`. */
export function peerConfig(iceServers: IceServer[]): PeerConfig {
  return {
    iceServers,
    // on by default, and Google's: it would learn who watches a desktop and when
    iceUseDefaultStunServer: false,
    // otherwise `setLocalDescription` waits for a silent relay, longer than `RtcDesktopScreens` allows
    iceGatheringCompletion: "standard",
    // the only thing the worker's encoder makes
    codecs: { audio: [], video: [useVP8()] },
    // once more, because a `.local` name says only now which address it stands for
    iceFilterCandidatePair: ({ remoteCandidate: { host } }) => isViewerCandidate(`candidate:0 1 udp 1 ${host} 1 typ host`),
  };
}

/** `werift` behind the names of `RtcPeer`. */
class WeriftPeer implements RtcPeer<MediaStreamTrack> {
  onconnectionstatechange: RtcPeer<MediaStreamTrack>["onconnectionstatechange"] = null;
  onicegatheringstatechange: RtcPeer<MediaStreamTrack>["onicegatheringstatechange"] = null;
  ondatachannel: RtcPeer<MediaStreamTrack>["ondatachannel"] = null;
  private readonly peer: RTCPeerConnection;

  constructor(iceServers: IceServer[]) {
    this.peer = new RTCPeerConnection(peerConfig(iceServers));
    this.peer.onconnectionstatechange = () => this.onconnectionstatechange?.();
    this.peer.onicegatheringstatechange = () => this.onicegatheringstatechange?.();
    this.peer.ondatachannel = ({ channel }) => {
      const passed: RtcChannel = { label: channel.label, onmessage: null };
      channel.onmessage = ({ data }) => passed.onmessage?.({ data });
      this.ondatachannel?.({ channel: passed });
    };
  }

  get connectionState(): string {
    return this.peer.connectionState;
  }
  get iceGatheringState(): string {
    return this.peer.iceGatheringState;
  }
  get localDescription(): { readonly sdp: string } | null {
    return this.peer.localDescription;
  }

  setRemoteDescription(description: { type: "offer"; sdp: string }): Promise<void> {
    return this.peer.setRemoteDescription(description);
  }
  addTrack(track: MediaStreamTrack): RtcSender {
    return senderOf(this.peer.addTrack(track));
  }
  async createAnswer(): Promise<{ type: "answer"; sdp: string }> {
    return { type: "answer", sdp: (await this.peer.createAnswer()).sdp };
  }
  async setLocalDescription(description: { type: "answer"; sdp: string }): Promise<void> {
    await this.peer.setLocalDescription(description);
  }
  addIceCandidate(candidate: Parameters<RtcPeer<MediaStreamTrack>["addIceCandidate"]>[0]): Promise<void> {
    return this.peer.addIceCandidate(candidate);
  }
  close(): void {
    // it counts as closed at once; only its goodbyes to the viewer come after
    void this.peer.close().catch(() => undefined);
  }
}

/**
 * werift keeps the limits it is given and enforces none: it sends packets as they come and has no
 * encoder. What holds them is the worker's ffmpeg, which `BwrapDesktopWorkers` starts with the same
 * `DesktopVideo`. Without an agreed codec there is no picture, and so no encoding to limit.
 */
function senderOf(sender: RTCRtpSender): RtcSender {
  return {
    getParameters: () => ({ encodings: sender.codec ? sender.getParameters().encodings : [] }),
    setParameters: async (parameters) => sender.setParameters(parameters),
  };
}

/** The WebRTC library this server shows desktops with. Nothing outside this file knows which one it is. */
export const webrtcLibrary: RtcLibrary<MediaStreamTrack> = {
  makeTrack() {
    const track = new MediaStreamTrack({ kind: "video" });
    return {
      track,
      send(packet) {
        let parsed: RtpPacket;
        try {
          parsed = RtpPacket.deSerialize(packet);
        } catch {
          return; // it comes from the worker, and a broken one may not end the server
        }
        // the sender puts the agreed SSRC and payload type in; until there is a viewer it goes nowhere
        track.writeRtp(parsed);
      },
    };
  },
  createPeer: ({ iceServers }) => new WeriftPeer(iceServers),
};
