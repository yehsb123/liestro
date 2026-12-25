import { describe, expect, it, vi } from "vitest";
import {
  DESKTOP_VIDEO,
  RtcDesktopScreens,
  type DesktopInput,
  type IceServer,
  type RtcChannel,
  type RtcPeer,
} from "./index";

// the order of a connection and what it leaves behind; no WebRTC library and no screen is behind it

const OFFER = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
const ADDRESS = "a=candidate:1 1 udp 2122260223 192.168.0.2 50000 typ host\r\n";

class FakePeer implements RtcPeer<string> {
  connectionState = "new";
  iceGatheringState = "new";
  localDescription: { sdp: string } | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  ondatachannel: ((event: { channel: RtcChannel }) => void) | null = null;
  readonly log: string[] = [];
  encodings: { maxBitrate?: number; maxFramerate?: number }[] = [{}];
  setRemoteDescription = async () => void this.log.push("offer");
  addTrack = (track: string) => {
    this.log.push(`track ${track}`);
    return {
      getParameters: () => ({ encodings: this.encodings }),
      setParameters: async (set: { encodings: { maxBitrate?: number; maxFramerate?: number }[] }) => void (this.encodings = set.encodings),
    };
  };
  createAnswer = async () => ({ type: "answer" as const, sdp: OFFER });
  setLocalDescription = async ({ sdp }: { sdp: string }) => {
    this.log.push("answer");
    this.localDescription = { sdp };
  };
  addIceCandidate = async () => undefined;
  close = () => void this.log.push("close");

  gather(lines: string): void {
    this.localDescription = { sdp: OFFER + lines };
    this.iceGatheringState = "complete";
    this.onicegatheringstatechange?.();
  }
  become(state: string): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

async function setup(times: { gatherMs?: number; lostMs?: number } = {}) {
  const peer = new FakePeer();
  const typed: DesktopInput[] = [];
  const heard: unknown[] = [];
  const closed = vi.fn();
  const closeDesktop = vi.fn(async () => undefined);
  const configs: { iceServers: IceServer[] }[] = [];
  const relay: IceServer = { urls: ["turns:turn.example"], username: "u", credential: "c" };
  const screens = new RtcDesktopScreens<string>({
    desktops: { open: async () => ({ track: "screen", input: (event) => void typed.push(event), close: closeDesktop }) },
    createPeer: (config) => (configs.push(config), peer),
    iceServers: () => [relay],
    ...times,
  });
  const connected = await screens.connect("s", { input: (raw) => void heard.push(raw), closed }, DESKTOP_VIDEO);
  const channel = (label: string): RtcChannel => {
    const made: RtcChannel = { label, onmessage: null };
    peer.ondatachannel?.({ channel: made });
    return made;
  };
  return { peer, typed, heard, closed, closeDesktop, configs, relay, connected, channel };
}

describe("a desktop over WebRTC", () => {
  it("answers once its addresses are known, with a picture that is limited", async () => {
    const { peer, connected, configs, relay } = await setup();
    const answering = connected.answer(OFFER);
    await vi.waitFor(() => expect(peer.onicegatheringstatechange).not.toBeNull());
    peer.gather(ADDRESS);
    expect(await answering).toBe(OFFER + ADDRESS);
    expect(peer.log).toEqual(["offer", "track screen", "answer"]);
    expect(peer.encodings).toEqual([{ maxBitrate: 4_000_000, maxFramerate: 30 }]);
    expect(configs).toEqual([{ iceServers: [relay] }]);
    await connected.close();
  });

  it("does not answer without an address, or when the picture cannot be limited", async () => {
    const nowhere = await setup({ gatherMs: 5 });
    await expect(nowhere.connected.answer(OFFER)).rejects.toThrow("no address");
    await nowhere.connected.close();
    const unlimited = await setup();
    unlimited.peer.encodings = [];
    await expect(unlimited.connected.answer(OFFER)).rejects.toThrow("cannot be limited");
    await unlimited.connected.close();
  });

  it("passes on what comes as JSON on the one channel for input, and nothing else", async () => {
    const { heard, connected, channel } = await setup();
    const other = channel("files");
    expect(other.onmessage).toBeNull();
    const input = channel("input");
    input.onmessage?.({ data: '{"type":"move","x":0.5,"y":0.5}' });
    input.onmessage?.({ data: "{" });
    input.onmessage?.({ data: new ArrayBuffer(4) });
    input.onmessage?.({ data: JSON.stringify("x".repeat(2_000)) });
    expect(heard).toEqual([{ type: "move", x: 0.5, y: 0.5 }]);
    expect(channel("input").onmessage).toBeNull();
    await connected.close();
    expect(input.onmessage).toBeNull();
  });

  it("lets go of what is held down when it closes, once", async () => {
    const { peer, typed, connected, closeDesktop } = await setup();
    connected.input({ type: "key", key: "Shift", down: true });
    connected.input({ type: "key", key: "a", down: true });
    connected.input({ type: "key", key: "a", down: false });
    connected.input({ type: "button", x: 0.1, y: 0.1, button: "left", down: true });
    connected.input({ type: "move", x: 0.4, y: 0.6 });
    typed.length = 0;
    await Promise.all([connected.close(), connected.close()]);
    expect(typed).toEqual([
      { type: "key", key: "Shift", down: false },
      { type: "button", x: 0.4, y: 0.6, button: "left", down: false },
    ]);
    connected.input({ type: "move", x: 0, y: 0 });
    expect(typed).toHaveLength(2);
    expect(peer.log).toEqual(["close"]);
    expect(closeDesktop).toHaveBeenCalledTimes(1);
  });

  it("says that the viewer is gone when they never come, fail or stay away, and not when they return", async () => {
    const never = await setup({ lostMs: 5 });
    await vi.waitFor(() => expect(never.closed).toHaveBeenCalled());

    const failed = await setup();
    failed.peer.become("failed");
    expect(failed.closed).toHaveBeenCalledTimes(1);
    await failed.connected.close();

    const back = await setup({ lostMs: 40 });
    back.peer.become("connected");
    back.peer.become("disconnected");
    back.peer.become("connected");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(back.closed).not.toHaveBeenCalled();
    back.peer.become("disconnected");
    await vi.waitFor(() => expect(back.closed).toHaveBeenCalledTimes(1));
  });

  it("closes the desktop when no connection could be made for it", async () => {
    const close = vi.fn(async () => undefined);
    const screens = new RtcDesktopScreens<string>({
      desktops: { open: async () => ({ track: "screen", input: () => undefined, close }) },
      createPeer: () => {
        throw new Error("no library");
      },
    });
    await expect(screens.connect("s", { input: () => undefined, closed: () => undefined }, DESKTOP_VIDEO)).rejects.toThrow("no library");
    expect(close).toHaveBeenCalled();
  });
});
