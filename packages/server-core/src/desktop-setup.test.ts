import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { DESKTOP_VIDEO, openDesktops, type RtcLibrary, type RtcPeer, type StartedWorker } from "./index";

/** One RTP packet of twelve bytes behind its length, as the worker sends it. */
const PACKET = Buffer.concat([Buffer.from([0, 12, 0x80]), Buffer.alloc(11)]);

function setup(picture: boolean) {
  const running = new Set<string>();
  const host = {
    image: async () => `bwrap.local/system@sha256:${"a".repeat(64)}`,
    startIsolated: async (workerId: string): Promise<StartedWorker> => {
      running.add(workerId);
      const output = new PassThrough();
      if (picture) output.write(PACKET);
      return { pid: 2, talk: () => ({ input: new PassThrough(), output }), run: () => Promise.reject(new Error("not used")) };
    },
    remove: async (workerId: string) => void running.delete(workerId),
    directoryOf: (volume: string) => `/nonexistent/${volume}`,
  };
  const peer = { close: vi.fn() } as unknown as RtcPeer<string>;
  const library = {
    makeTrack: vi.fn(() => ({ track: "screen", send: () => undefined })),
    createPeer: vi.fn(() => peer),
  } satisfies RtcLibrary<string>;
  return { host, library, peer, running };
}

describe("the desktops of a server", () => {
  it("are not there without a library, and no worker is started to find out", async () => {
    const { host, running } = setup(true);
    await expect(openDesktops({ host, library: undefined })).rejects.toThrow("no WebRTC library");
    expect(running.size).toBe(0);
  });

  it("are not there when a desktop shows no picture, and nothing is left of the try", async () => {
    const { host, library, running } = setup(false);
    await expect(openDesktops({ host, library, firstPictureMs: 20 })).rejects.toThrow("too long");
    expect(running.size).toBe(0);
    expect(library.createPeer).not.toHaveBeenCalled();
  });

  it("are tried once, and after that shown through the library and kept from the reconciler", async () => {
    const { host, library, peer, running } = setup(true);
    const iceServers = [{ urls: ["turn:relay.example:3478"] }];
    const { screens, workers } = await openDesktops({ host, library, iceServers: () => iceServers });
    expect(running.size).toBe(0);
    expect(workers.keptWorkers()).toEqual([]);

    const watching = await screens.connect("s", { input: () => undefined, closed: () => undefined }, DESKTOP_VIDEO);
    expect(library.createPeer).toHaveBeenCalledWith({ iceServers });
    expect(workers.keptWorkers()).toEqual([...running]);
    expect(running.size).toBe(1);
    await watching.close();
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(running.size).toBe(0);
    expect(workers.keptWorkers()).toEqual([]);
  });
});
