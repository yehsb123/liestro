import { expect, vi } from "vitest";
import { DESKTOP_VIDEO, INPUT_CHANNEL, RtcDesktopScreens, type DesktopPeer } from "@particle/server-core";
import { RTCPeerConnection, RtpHeader, RtpPacket, useVP8, type RTCRtpCodecParameters } from "werift";
import { webrtcLibrary } from "../webrtc-library";

/** Both ends of a watched desktop in one process: the server's as it runs, and werift in the phone's place. */

const WORKER = { ssrc: 0x11223344, payloadType: 96 };
/** Not the worker's 96, so that a packet passed on as it is would be seen. */
export const AGREED_PAYLOAD_TYPE = 120;

/** What the worker's encoder would send. */
export function packet(sequenceNumber: number): Buffer {
  const header = new RtpHeader({ ...WORKER, sequenceNumber, timestamp: 90_000 + sequenceNumber * 3_750, marker: sequenceNumber % 2 === 0 });
  // the first byte of VP8's own header, and then anything
  return new RtpPacket(header, Buffer.from([0x10, sequenceNumber & 0xff, 1, 2, 3])).serialize();
}

export function phone(codec: RTCRtpCodecParameters = useVP8({ payloadType: AGREED_PAYLOAD_TYPE })): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, codecs: { audio: [], video: [codec] } });
}

/** `lostMs` is how long a viewer may be out of reach, as in `RtcDesktopDeps`. */
export async function desktop(lostMs?: number) {
  const { track, send } = webrtcLibrary.makeTrack();
  const heard: unknown[] = [];
  const closed = vi.fn();
  const screens = new RtcDesktopScreens({
    desktops: { open: async () => ({ track, input: () => undefined, close: async () => undefined }) },
    createPeer: webrtcLibrary.createPeer,
    lostMs,
  });
  const connected = await screens.connect("s", { input: (raw) => void heard.push(raw), closed }, DESKTOP_VIDEO);
  return { send, heard, closed, connected };
}

/** What the phone's page does. */
export async function watch(peer: RTCPeerConnection, connected: DesktopPeer): Promise<string> {
  await peer.setLocalDescription(await peer.createOffer());
  const sdp = await connected.answer(peer.localDescription?.sdp ?? "");
  if (typeof sdp !== "string") throw new Error("no answer");
  await peer.setRemoteDescription({ type: "answer", sdp });
  return sdp;
}

/** Input goes one way and the worker's packets the other, and a viewer who is there does not count as gone. */
export async function watchAndSteer(): Promise<void> {
  const lostMs = 3_000;
  const { send, heard, closed, connected } = await desktop(lostMs);
  const peer = phone();
  try {
    const got: RtpPacket[] = [];
    peer.ontrack = ({ track }) => void track.onReceiveRtp.subscribe((rtp) => void got.push(rtp));
    peer.addTransceiver("video", { direction: "recvonly" });
    const channel = peer.createDataChannel(INPUT_CHANNEL);
    channel.onopen = () => channel.send('{"type":"move","x":0.5,"y":0.25}');
    const sdp = await watch(peer, connected);
    await vi.waitFor(() => expect(heard).toEqual([{ type: "move", x: 0.5, y: 0.25 }]), 10_000);

    const sent = [1, 2, 3, 4].map(packet);
    for (const each of sent) send(each);
    await vi.waitFor(() => expect(got).toHaveLength(sent.length), 5_000);

    const agreed = Number(/^a=ssrc:(\d+) /m.exec(sdp)?.[1]);
    expect(agreed).not.toBe(WORKER.ssrc);
    expect(new Set(got.map(({ header }) => header.ssrc))).toEqual(new Set([agreed]));
    expect(new Set(got.map(({ header }) => header.payloadType))).toEqual(new Set([AGREED_PAYLOAD_TYPE]));
    // all the rest is the worker's
    const rest = ({ header, payload }: RtpPacket) => ({
      sequenceNumber: header.sequenceNumber,
      timestamp: header.timestamp,
      marker: header.marker,
      payload: payload.toString("hex"),
    });
    expect(got.map(rest)).toEqual(sent.map((each) => rest(RtpPacket.deSerialize(each))));

    // it would have been told by now, had `connected` not reached the server's end
    await new Promise((resolve) => setTimeout(resolve, lostMs));
    expect(closed).not.toHaveBeenCalled();
  } finally {
    await peer.close();
    await connected.close();
  }
}
