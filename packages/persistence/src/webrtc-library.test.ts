import { Socket } from "node:dgram";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INPUT_CHANNEL } from "@particle/server-core";
import { RTCPeerConnection, useH264 } from "werift";
import { AGREED_PAYLOAD_TYPE, desktop, packet, phone, watch, watchAndSteer } from "./integration/webrtc-ends";
import { peerConfig, webrtcLibrary } from "./webrtc-library";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((each) => each.close()));
});
const kept = <T extends { close(): unknown }>(each: T): T => (open.push(each), each);

/**
 * Hands datagrams from socket to socket inside this process, because some machines refuse to send any.
 * Only the wire is not real: ICE, DTLS, SRTP and SCTP are. `integration/webrtc.itest.ts` has the real one.
 */
function wire(): () => number {
  let carried = 0;
  const sockets = new Set<Socket>();
  const bind = Socket.prototype.bind;
  vi.spyOn(Socket.prototype, "bind").mockImplementation(function (this: Socket, ...args: unknown[]) {
    sockets.add(this);
    this.once("close", () => sockets.delete(this));
    return Reflect.apply(bind, this, args);
  });
  const send = (from: Socket, data: Uint8Array, port: number, address: string, sent?: (error: Error | null, bytes: number) => void) => {
    const bytes = Buffer.from(data);
    const { address: host, port: source, family } = from.address();
    setImmediate(() => {
      sent?.(null, bytes.length);
      for (const to of sockets) {
        const at = to.address();
        if (at.port !== port || at.address !== address) continue;
        carried += 1;
        to.emit("message", bytes, { address: host, port: source, family, size: bytes.length });
      }
    });
  };
  vi.spyOn(Socket.prototype, "send").mockImplementation(function (this: Socket, ...args: unknown[]) {
    const [data, port, address, sent] = args as [Uint8Array, number, string, ((error: Error | null, bytes: number) => void)?];
    send(this, data, port, address, sent);
  });
  return () => carried;
}

describe("werift as the WebRTC library", () => {
  it("carries input one way and the worker's packets the other, under the agreed numbers", async () => {
    const carried = wire();
    await watchAndSteer();
    expect(carried()).toBeGreaterThan(0);
  }, 20_000);

  it("notices a viewer that vanished", async () => {
    wire();
    const { heard, closed, connected } = await desktop(2_000);
    kept(connected);
    const viewer = kept(phone());
    viewer.addTransceiver("video", { direction: "recvonly" });
    const channel = viewer.createDataChannel(INPUT_CHANNEL);
    channel.onopen = () => channel.send("1");
    await watch(viewer, connected);
    await vi.waitFor(() => expect(heard).toEqual([1]), 10_000);
    await viewer.close();
    // werift takes about six seconds without an answer to call it `disconnected`, and then `lostMs` begins
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), 30_000);
  }, 45_000);

  it("outlives broken packets, and packets before and after the connection", async () => {
    const { send, connected } = await desktop();
    kept(connected);
    send(packet(1));
    send(Buffer.from([0x80])); // too short
    send(Buffer.concat([Buffer.from([0x9f]), Buffer.alloc(11)])); // more sources than it has room for
    await connected.close();
    send(packet(2));
    await new Promise((resolve) => setTimeout(resolve, 20)); // a rejection nobody handles would fail the run
  });

  it("keeps the limits it is given, and says so with a promise", async () => {
    const peer = kept(webrtcLibrary.createPeer({ iceServers: [] }));
    const viewer = kept(phone());
    viewer.addTransceiver("video", { direction: "recvonly" });
    await peer.setRemoteDescription({ type: "offer", sdp: (await viewer.createOffer()).sdp });
    const sender = peer.addTrack(webrtcLibrary.makeTrack().track);
    await peer.setLocalDescription(await peer.createAnswer());
    expect(sender.getParameters().encodings).toEqual([{}]);
    const encodings = [{ maxBitrate: 4_000_000, maxFramerate: 30 }];
    const setting = sender.setParameters({ encodings });
    expect(setting).toBeInstanceOf(Promise);
    await setting;
    expect(sender.getParameters()).toEqual({ encodings });
  });

  it("does not answer a viewer that cannot show VP8", async () => {
    const { connected } = await desktop();
    kept(connected);
    const viewer = kept(phone(useH264({ payloadType: AGREED_PAYLOAD_TYPE })));
    viewer.addTransceiver("video", { direction: "recvonly" });
    await expect(watch(viewer, connected)).rejects.toThrow("cannot be limited");
  });

  it("asks no server but its own relay, and never itself", () => {
    const relay = { urls: ["turns:turn.example:5349"], username: "u", credential: "c" };
    const { iceServers, iceUseDefaultStunServer } = kept(new RTCPeerConnection(peerConfig([relay]))).getConfiguration();
    expect(iceServers).toEqual([relay]);
    expect(iceUseDefaultStunServer).toBe(false);

    const allowed = (host: string) => peerConfig([]).iceFilterCandidatePair?.({ remoteCandidate: { host } } as never);
    expect(["192.168.0.7", "2001:db8::7"].map(allowed)).toEqual([true, true]);
    expect(["127.0.0.1", "::1", "169.254.169.254"].map(allowed)).toEqual([false, false, false]);
  });
});
