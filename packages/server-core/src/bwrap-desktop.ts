import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { BwrapSandboxHost } from "./bwrap-sandbox";
import type { Desktop, DesktopWorkers } from "./desktop-peer";
import { DESKTOP_VIDEO, type DesktopInput, type DesktopVideo } from "./desktop-share";
import { SandboxUnavailable } from "./sandbox";
import { within } from "./within";
import { workerSpec } from "./worker-isolation";

/** Less than `DesktopSharing` waits for a desktop, so that the reason is the one given here. */
const FIRST_PICTURE_MS = 10_000;
/** Planning figures, not measurements: what two processors should encode without falling behind. */
const SCREEN = { width: 1_280, height: 720, fps: 24 };
/** What a packet may be. Longer ones would not fit through most networks in one piece. */
const RTP = { min: 12, max: 1_500 };
const PIXELS_PER_NOTCH = 100;
const MAX_NOTCHES = 10;

/** The video of one connection, as the WebRTC library makes it. `send` takes one whole RTP packet of VP8. */
export type RtpTrack<Track> = { track: Track; send(packet: Buffer): void };

export type BwrapDesktopDeps<Track> = {
  host: Pick<BwrapSandboxHost, "image" | "startIsolated" | "remove" | "directoryOf">;
  makeTrack: () => RtpTrack<Track>;
  firstPictureMs?: number;
};

/**
 * What runs in the worker: a screen, a window manager, the encoder and `xdotool`. Each RTP packet goes
 * to its output behind two bytes with its length, and its input is a script for `xdotool`. When any of
 * them ends, or the server goes, all of it ends. Its settings come as one argument, and are data.
 */
export const DESKTOP_PROGRAM = `
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const dgram = require("node:dgram");
const { width, height, fps, kbps } = JSON.parse(process.argv[1]);
const display = process.env.DISPLAY;
const end = () => process.exit(1);
const start = (bin, args, input = "ignore") => {
  const child = spawn(bin, args, { stdio: [input, "ignore", "ignore"] });
  child.on("error", end);
  child.on("exit", end);
  return child;
};
process.stdout.on("error", end);
process.stdin.on("error", end);
process.stdin.on("end", end);
start("Xvfb", [display, "-screen", "0", width + "x" + height + "x24", "-nolisten", "tcp", "-noreset"]);
const packets = dgram.createSocket("udp4");
packets.on("error", end);
packets.on("message", (packet) => {
  // a picture that is late is worth nothing, so it is dropped and not kept
  if (packet.length > ${RTP.max} || process.stdout.writableLength > 1000000) return;
  const length = Buffer.alloc(2);
  length.writeUInt16BE(packet.length);
  process.stdout.write(Buffer.concat([length, packet]));
});
packets.bind(0, "127.0.0.1", () => {
  const waiting = setInterval(() => {
    if (!existsSync("/tmp/.X11-unix/X" + display.slice(1))) return;
    clearInterval(waiting);
    start("openbox", ["--sm-disable"]);
    const typist = start("xdotool", ["-"], "pipe");
    typist.stdin.on("error", end);
    process.stdin.pipe(typist.stdin);
    start("ffmpeg", [
      "-nostdin", "-loglevel", "quiet",
      "-f", "x11grab", "-draw_mouse", "1", "-framerate", String(fps), "-video_size", width + "x" + height, "-i", display,
      "-an", "-c:v", "libvpx", "-pix_fmt", "yuv420p", "-deadline", "realtime", "-cpu-used", "8",
      "-b:v", kbps + "k", "-maxrate", kbps + "k", "-bufsize", kbps + "k",
      // nobody can ask this encoder for a whole picture, so one comes every two seconds
      "-g", String(fps * 2), "-error-resilient", "1",
      "-f", "rtp", "-payload_type", "96", "rtp://127.0.0.1:" + packets.address().port + "?pkt_size=1200",
    ]);
  }, 50);
});
`;

/**
 * Runs desktops in bubblewrap workers. One is started for each viewer and ended with them; what was
 * saved in its home is there the next time. It has no way out at all, not even a proxy.
 */
export class BwrapDesktopWorkers<Track> implements DesktopWorkers<Track> {
  private readonly running = new Set<string>();

  constructor(private readonly deps: BwrapDesktopDeps<Track>) {}

  /** For `reconcile`: no task has claimed these, and they are in use all the same. */
  keptWorkers(): readonly string[] {
    return [...this.running];
  }

  /** Rejects with the reason when this machine cannot show a desktop. It finds out by starting one. */
  async check(): Promise<void> {
    const { host } = this.deps;
    const sessionId = `check-${randomUUID()}`;
    const spec = workerSpec({ profile: "desktop", image: await host.image(), sessionId });
    try {
      await (await this.open(sessionId, DESKTOP_VIDEO)).close();
    } finally {
      for (const m of spec.mounts) if (m.type === "volume") await rm(host.directoryOf(m.volume), { recursive: true, force: true });
    }
  }

  async open(sessionId: string, video: DesktopVideo): Promise<Desktop<Track>> {
    const { host, makeTrack, firstPictureMs = FIRST_PICTURE_MS } = this.deps;
    const spec = workerSpec({ profile: "desktop", image: await host.image(), sessionId });
    const workerId = `b-${randomUUID()}`;
    const screen = { width: Math.min(SCREEN.width, video.maxWidth), height: Math.min(SCREEN.height, video.maxHeight) };
    // one that would not go is no longer kept, so the reconciler tries again
    const remove = () => host.remove(workerId).finally(() => this.running.delete(workerId));

    this.running.add(workerId);
    try {
      const worker = await host.startIsolated(workerId, spec);
      const { track, send } = makeTrack();
      const settings = { ...screen, fps: Math.min(SCREEN.fps, video.maxFps), kbps: video.maxKbps };
      const { input, output } = worker.talk(["node", "-e", DESKTOP_PROGRAM, JSON.stringify(settings)]);
      input.on("error", () => undefined); // its output ends as well, and that is what counts

      let closed = false;
      let seen = () => {};
      const first = new Promise<void>((resolve) => (seen = resolve));
      const split = splitPackets((packet) => {
        if (closed) return;
        seen();
        send(packet);
      });
      const ended = new Promise<void>((resolve) => {
        for (const event of ["end", "close", "error"] as const) output.on(event, () => resolve());
        output.on("data", (chunk: Buffer) => {
          if (split(chunk)) return;
          output.destroy(); // not what the program sends, so nothing after it is believed either
          resolve();
        });
      });
      const gone = ended.then(() => {
        throw new SandboxUnavailable("the desktop ended before it showed a picture; it needs Xvfb, openbox, ffmpeg and xdotool");
      });
      await within(firstPictureMs, Promise.race([first, gone]), "the desktop's first picture");

      return {
        track,
        ended,
        input: (event) => {
          const line = xdotoolLine(event, screen);
          if (line !== undefined && !closed && input.writable) input.write(`${line}\n`);
        },
        close: () => {
          closed = true;
          return remove();
        },
      };
    } catch (error) {
      await remove().catch(() => undefined);
      throw error;
    }
  }
}

/** Takes what comes in pieces of any size and passes on whole packets. False when it is not RTP. */
export function splitPackets(onPacket: (packet: Buffer) => void): (chunk: Buffer) => boolean {
  let rest: Buffer = Buffer.alloc(0);
  return (chunk) => {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    while (rest.length >= 2) {
      const length = rest.readUInt16BE(0);
      if (length < RTP.min || length > RTP.max) return false;
      if (rest.length < 2 + length) break;
      const packet = rest.subarray(2, 2 + length);
      if (packet.readUInt8(0) >> 6 !== 2) return false; // the version of RTP
      onPacket(packet);
      rest = rest.subarray(2 + length);
    }
    return true;
  };
}

/** Names of `KeyboardEvent.key` and what X calls them. A name that is not here is not typed. */
const KEYS: Readonly<Record<string, string>> = {
  Enter: "Return", Tab: "Tab", Escape: "Escape", Backspace: "BackSpace", Delete: "Delete", Insert: "Insert",
  Home: "Home", End: "End", PageUp: "Prior", PageDown: "Next",
  ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down",
  Shift: "Shift_L", Control: "Control_L", Alt: "Alt_L", AltGraph: "ISO_Level3_Shift", Meta: "Super_L",
  CapsLock: "Caps_Lock", ContextMenu: "Menu", HangulMode: "Hangul",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`])),
};
const BUTTONS = { left: 1, middle: 2, right: 3 } as const;

/** A character goes by its number, so nothing a viewer sends is ever a word of the script. */
function keyName(key: string): string | undefined {
  const [character = "", ...more] = key;
  if (more.length > 0) return Object.hasOwn(KEYS, key) ? KEYS[key] : undefined;
  const code = character.codePointAt(0) ?? 0;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code < 0xe000)) return undefined;
  return `U${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** One line for `xdotool`, or nothing when there is nothing to do. */
export function xdotoolLine(event: DesktopInput, screen: { width: number; height: number }): string | undefined {
  const at = ({ x, y }: { x: number; y: number }) =>
    `mousemove ${Math.round(x * (screen.width - 1))} ${Math.round(y * (screen.height - 1))}`;
  switch (event.type) {
    case "move":
      return at(event);
    case "button":
      return `${at(event)} ${event.down ? "mousedown" : "mouseup"} ${BUTTONS[event.button]}`;
    case "wheel": {
      const turn = (delta: number, back: number, forth: number) => {
        const notches = Math.min(MAX_NOTCHES, Math.ceil(Math.abs(delta) / PIXELS_PER_NOTCH));
        return notches === 0 ? [] : [`click --repeat ${notches} --delay 0 ${delta < 0 ? back : forth}`];
      };
      return [...turn(event.dy, 4, 5), ...turn(event.dx, 6, 7)].join(" ") || undefined;
    }
    case "key": {
      const name = keyName(event.key);
      return name && `${event.down ? "keydown" : "keyup"} ${name}`;
    }
  }
}
