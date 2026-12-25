import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  BwrapDesktopWorkers,
  DESKTOP_VIDEO,
  RtcDesktopScreens,
  bwrapArgs,
  splitPackets,
  workerSpec,
  xdotoolLine,
  type RtcPeer,
  type StartedWorker,
  type WorkerSpec,
} from "./index";

// What can be checked without a screen. A real one is in `integration/desktop.itest.ts`.

const IMAGE = `bwrap.local/system@sha256:${"a".repeat(64)}`;
const SCREEN = { width: 101, height: 51 };

const rtp = (size: number) => Buffer.concat([Buffer.from([0x80]), Buffer.alloc(size - 1, 7)]);
function framed(packet: Buffer): Buffer {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(packet.length);
  return Buffer.concat([length, packet]);
}

describe("a worker with a screen", () => {
  it("is started only when it is asked for, without a network", () => {
    const spec = workerSpec({ profile: "desktop", image: IMAGE, sessionId: "s" });
    const system = [{ path: "/usr" }];
    expect(() => bwrapArgs(spec, system, (v) => v)).toThrow();
    const args = bwrapArgs(spec, system, (v) => `/state/${v}`, false, true);
    expect(args).toContain("--unshare-net");
    expect(args[args.indexOf("DISPLAY") + 1]).toBe(":99");
    // asking for a desktop opens nothing for a browser
    expect(() => bwrapArgs(workerSpec({ profile: "browser", image: IMAGE, sessionId: "s" }), system, (v) => v, false, true)).toThrow();
  });

  function setup() {
    const input = new PassThrough();
    const output = new PassThrough();
    const sent: Buffer[] = [];
    const started: WorkerSpec[] = [];
    const remove = vi.fn(async (_workerId: string) => undefined);
    const talk = vi.fn((_argv: readonly string[]) => ({ input, output }));
    const worker: StartedWorker = { pid: 2, talk, run: () => Promise.reject(new Error("not used")) };
    const workers = new BwrapDesktopWorkers<string>({
      host: {
        image: async () => IMAGE,
        startIsolated: async (_workerId, spec) => (started.push(spec), worker),
        remove,
        directoryOf: (volume) => `/nowhere/${volume}`,
      },
      makeTrack: () => ({ track: "screen", send: (packet) => void sent.push(packet) }),
      firstPictureMs: 50,
    });
    return { workers, input, output, sent, started, remove, talk };
  }

  it("is handed out with its first picture, and is left alone until it is closed", async () => {
    const { workers, input, output, sent, started, remove, talk } = setup();
    output.write(framed(rtp(20)));
    const desktop = await workers.open("s", { ...DESKTOP_VIDEO, maxFps: 5, maxWidth: 640 });
    expect(started[0]?.profile).toBe("desktop");
    expect(JSON.parse(talk.mock.calls[0]?.[0][3] ?? "")).toEqual({ width: 640, height: 720, fps: 5, kbps: 4_000 });
    expect(desktop.track).toBe("screen");
    expect(sent).toEqual([rtp(20)]);
    expect(workers.keptWorkers()).toHaveLength(1);

    desktop.input({ type: "key", key: "a", down: true });
    expect(String(input.read())).toBe("keydown U0061\n");

    await desktop.close();
    desktop.input({ type: "key", key: "a", down: true });
    expect(input.read()).toBeNull();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(workers.keptWorkers()).toEqual([]);
  });

  it("is ended when no picture comes, or when it stops before one does", async () => {
    const silent = setup();
    await expect(silent.workers.open("s", DESKTOP_VIDEO)).rejects.toThrow("too long");
    const broken = setup();
    broken.output.end();
    await expect(broken.workers.open("s", DESKTOP_VIDEO)).rejects.toThrow("Xvfb");
    for (const { workers, remove } of [silent, broken]) {
      expect(remove).toHaveBeenCalledTimes(1);
      expect(workers.keptWorkers()).toEqual([]);
    }
  });

  it("is given to the reconciler when it does not go", async () => {
    const { workers, output, remove } = setup();
    output.write(framed(rtp(20)));
    const desktop = await workers.open("s", DESKTOP_VIDEO);
    remove.mockRejectedValueOnce(new Error("still there"));
    await expect(desktop.close()).rejects.toThrow("still there");
    expect(workers.keptWorkers()).toEqual([]);
  });

  it("tells the viewer when it stops by itself", async () => {
    const { workers, output } = setup();
    output.write(framed(rtp(20)));
    const peer = { close: () => undefined } as unknown as RtcPeer<string>;
    const closed = vi.fn();
    const screens = new RtcDesktopScreens<string>({ desktops: workers, createPeer: () => peer });
    const connected = await screens.connect("s", { input: () => undefined, closed }, DESKTOP_VIDEO);
    expect(closed).not.toHaveBeenCalled();
    output.end();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    await connected.close();
  });
});

describe("the packets of a desktop", () => {
  it("come out whole, however they were cut", () => {
    const packets = [rtp(12), rtp(1_200), rtp(40)];
    const all = Buffer.concat(packets.map(framed));
    for (const size of [1, 7, 1_000, all.length]) {
      const got: Buffer[] = [];
      const split = splitPackets((packet) => void got.push(Buffer.from(packet)));
      for (let at = 0; at < all.length; at += size) expect(split(all.subarray(at, at + size))).toBe(true);
      expect(got).toEqual(packets);
    }
  });

  it("are not taken when they are too short, too long or something else", () => {
    for (const bad of [rtp(11), rtp(1_501), Buffer.alloc(20)]) {
      const onPacket = vi.fn();
      expect(splitPackets(onPacket)(framed(bad))).toBe(false);
      expect(onPacket).not.toHaveBeenCalled();
    }
  });
});

describe("what a viewer does, for xdotool", () => {
  const line = (event: Parameters<typeof xdotoolLine>[0]) => xdotoolLine(event, SCREEN);

  it("lands inside the screen", () => {
    expect(line({ type: "move", x: 0, y: 0 })).toBe("mousemove 0 0");
    expect(line({ type: "move", x: 1, y: 1 })).toBe("mousemove 100 50");
    expect(line({ type: "button", x: 0.5, y: 0.5, button: "right", down: true })).toBe("mousemove 50 25 mousedown 3");
    expect(line({ type: "button", x: 0.5, y: 0.5, button: "left", down: false })).toBe("mousemove 50 25 mouseup 1");
  });

  it("turns the wheel by whole notches, and not without end", () => {
    expect(line({ type: "wheel", dx: 0, dy: 0 })).toBeUndefined();
    expect(line({ type: "wheel", dx: 0, dy: -120 })).toBe("click --repeat 2 --delay 0 4");
    expect(line({ type: "wheel", dx: 1, dy: 2_000 })).toBe("click --repeat 10 --delay 0 5 click --repeat 1 --delay 0 7");
  });

  it("never holds a word the viewer chose", () => {
    const key = (name: string) => line({ type: "key", key: name, down: true });
    expect(key("Enter")).toBe("keydown Return");
    expect(key("F12")).toBe("keydown F12");
    expect(key("한")).toBe("keydown UD55C");
    expect(key("#")).toBe("keydown U0023");
    for (const name of ["\n", "\u0000", "exec", "a exec sh", "constructor", "ab"]) expect(key(name)).toBeUndefined();
  });
});
