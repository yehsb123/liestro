import { z } from "zod";
import { ownerFault } from "./chat-stream";
import type { RefusalCode } from "./commands";
import { candidatesIn, isViewerCandidate } from "./desktop-network";
import { dispatch, recordRefusal } from "./dispatch";
import type { CommandContext } from "./engine";
import type { SessionStore } from "./ports";
import type { Actor } from "./state";
import { SurfaceLocks } from "./surface-locks";
import { within } from "./within";

/** How often it is asked again whether the viewer may still watch. */
const RECHECK_MS = 5_000;
const MAX_SHARE_MS = 60 * 60 * 1_000;
const CONNECT_MS = 15_000;
/** A person moving a mouse stays well below this. */
export const MAX_INPUT_PER_SECOND = 200;

/** A picture and a channel for input. A microphone or a camera on either side has no place in it. */
const Sdp = z
  .string()
  .max(100_000)
  .refine((sdp) => sdp.startsWith("v=0"), { message: "not a session description" })
  .refine((sdp) => [...sdp.matchAll(/^m=(\S+)/gm)].every(([, media]) => media === "video" || media === "application"), {
    message: "only video and a data channel",
  });

/** Only the parts for video count: Firefox writes `sendrecv` next to its data channel as well. */
const sendsVideo = (sdp: string) =>
  sdp.split(/^m=/m).some((part) => part.startsWith("video") && /^a=(sendrecv|sendonly)\s*$/m.test(part));

/** The picture goes one way, to the viewer. */
const ViewerSdp = Sdp.refine((sdp) => !sendsVideo(sdp), { message: "a viewer sends no picture" }).refine(
  (sdp) => candidatesIn(sdp).every(isViewerCandidate),
  { message: "a candidate is not the address of a viewer" },
);

export const DesktopOffer = z.object({ sdp: ViewerSdp, input: z.boolean() }).strict();
export type DesktopOffer = z.infer<typeof DesktopOffer>;

export const IceCandidate = z
  .object({ candidate: z.string().max(2_000).refine(isViewerCandidate), sdpMid: z.string().max(100).nullable(), sdpMLineIndex: z.number().int().min(0).max(16).nullable() })
  .strict();
export type IceCandidate = z.infer<typeof IceCandidate>;

/** 0 to 1 across the screen, so that it does not matter how large the viewer's picture is. */
const Fraction = z.number().min(0).max(1);

/** What the person watching does. It is theirs and not an agent's, so it is no task and no approval. */
export const DesktopInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), x: Fraction, y: Fraction }).strict(),
  z.object({ type: z.literal("button"), x: Fraction, y: Fraction, button: z.enum(["left", "middle", "right"]), down: z.boolean() }).strict(),
  z.object({ type: z.literal("wheel"), dx: z.number().min(-2_000).max(2_000), dy: z.number().min(-2_000).max(2_000) }).strict(),
  /** `KeyboardEvent.key`: a character or a name such as Enter */
  z.object({ type: z.literal("key"), key: z.string().min(1).max(32), down: z.boolean() }).strict(),
]);
export type DesktopInput = z.infer<typeof DesktopInput>;

/** The most a peer may send. A phone's screen shows no more, and an encoder would take all it is given. */
export type DesktopVideo = { maxWidth: number; maxHeight: number; maxFps: number; maxKbps: number };
export const DESKTOP_VIDEO: DesktopVideo = { maxWidth: 1_920, maxHeight: 1_080, maxFps: 30, maxKbps: 4_000 };

/**
 * One viewer's connection to a virtual desktop. Whatever implements it runs next to the desktop's
 * worker, sends its screen as video and types what `input` is given. `RtcDesktopScreens` makes them, with
 * the screens of `BwrapDesktopWorkers`. The WebRTC library is handed in as an `RtcLibrary` and is no
 * dependency here.
 */
export interface DesktopPeer {
  /**
   * Answers with a session description. It is `unknown` because it comes out of the work area. There
   * is no way to send candidates after it, so all of the peer's own have to be in it.
   */
  answer(offer: string): Promise<unknown>;
  addCandidate(candidate: IceCandidate): Promise<void>;
  /**
   * May be called at any rate up to `MAX_INPUT_PER_SECOND`. A key or button that is down when the
   * viewer goes has to be let go of in `close`, or the desktop is left with it held.
   */
  input(event: DesktopInput): void;
  /** Resolves when no picture is sent and no port is open any more. May be called more than once. */
  close(): Promise<void>;
}

export interface DesktopScreens {
  /**
   * `input` takes the data channel's messages as they came, `closed` is told when the viewer is gone
   * or could not be reached within half a minute. The screen is that of this session's own desktop
   * worker, and the peer sends no more than `video` allows. While nothing on it changes, it should
   * send next to nothing.
   */
  connect(
    sessionId: string,
    on: { input: (raw: unknown) => void; closed: () => void },
    video: DesktopVideo,
  ): Promise<DesktopPeer>;
}

export type ShareResult = { ok: true; sdp: string } | { ok: false; code: RefusalCode };

type Share = { peer: DesktopPeer; deviceId: string | undefined; end: () => Promise<void> };

/**
 * Signalling and leave for watching a desktop. One viewer per session; a new one replaces the last. A
 * viewer who may also type has the desktop to themselves: no task uses it until they are gone, and they
 * do not get it while a task does. Somebody who only watches is in nobody's way.
 */
export class DesktopSharing {
  private readonly shares = new Map<string, Share>();
  private readonly locks: SurfaceLocks;

  constructor(
    private readonly deps: {
      store: SessionStore;
      /** without it every request is refused */
      screens?: DesktopScreens;
      system: () => Promise<Actor>;
      clock: () => string;
      /** the one the server runs tasks with, see `ServerDeps` */
      locks?: SurfaceLocks;
      /** how long a desktop may take to be there, and then to answer */
      connectMs?: number;
    },
  ) {
    this.locks = deps.locks ?? new SurfaceLocks();
  }

  async open(sessionId: string, input: unknown, context: CommandContext): Promise<ShareResult> {
    const { store, screens, clock, connectMs = CONNECT_MS } = this.deps;
    const refuse = async (code: RefusalCode): Promise<ShareResult> => {
      await recordRefusal(store, sessionId, code, { command: "desktop.share" }, context);
      return { ok: false, code };
    };
    const fault = await ownerFault(store, sessionId, context);
    if (fault) return refuse(fault);
    const offer = DesktopOffer.safeParse(input);
    if (!offer.success) return refuse("invalid_command");
    if (!screens) return refuse("sandbox_unavailable");
    await this.close(sessionId);
    const release = offer.data.input ? this.locks.tryHold(sessionId, "desktop") : undefined;
    if (offer.data.input && !release) return refuse("resource_busy");

    // on the record before the first picture is sent
    const opening = dispatch(store, sessionId, { type: "desktop.share", change: "opened", input: offer.data.input }, context);
    const opened = await opening.catch((error: unknown) => {
      release?.();
      throw error;
    });
    if (!opened.ok) {
      release?.();
      return opened;
    }

    let peer: DesktopPeer | undefined;
    let ended: Promise<void> | undefined;
    let share: Share | undefined;
    const end = () => (ended ??= finish());
    const finish = async (): Promise<void> => {
      clearInterval(recheck);
      if (share && this.shares.get(sessionId) === share) this.shares.delete(sessionId);
      await peer?.close().catch(() => undefined);
      release?.();
      const actor = await this.deps.system();
      // a session that was stopped has it on the record that everything ended
      await dispatch(store, sessionId, { type: "desktop.share", change: "closed", input: offer.data.input }, { now: clock(), actor });
    };
    const quietly = () => void end().catch(() => undefined);
    const until = Date.parse(context.now) + MAX_SHARE_MS;
    const recheck = setInterval(() => {
      const now = clock();
      ownerFault(store, sessionId, { now, actor: context.actor }).then(
        (gone) => (gone || Date.parse(now) >= until ? quietly() : undefined),
        quietly,
      );
    }, RECHECK_MS);

    const allow = limiter(MAX_INPUT_PER_SECOND);
    try {
      const input = (raw: unknown) => {
        if (!offer.data.input || ended || !allow()) return;
        const event = DesktopInput.safeParse(raw);
        if (event.success) peer?.input(event.data);
      };
      const connecting = screens.connect(sessionId, { closed: quietly, input }, DESKTOP_VIDEO);
      try {
        peer = await within(connectMs, connecting, "the desktop");
      } catch (error) {
        // one that arrives after all would show the screen to nobody
        void connecting.then((late) => late.close()).catch(() => undefined);
        throw error;
      }
      const sdp = Sdp.parse(await within(connectMs, peer.answer(offer.data.sdp), "the desktop's answer"));
      if (ended) throw new Error("it ended before it began");
      share = { peer, deviceId: context.actor.deviceId, end };
      const other = this.shares.get(sessionId);
      this.shares.set(sessionId, share);
      await other?.end();
      return { ok: true, sdp };
    } catch {
      await end().catch(() => undefined);
      // `finish` may have run while the peer was still being made
      await peer?.close().catch(() => undefined);
      return { ok: false, code: "sandbox_unavailable" };
    }
  }

  /** Only from the device that is watching. */
  async addCandidate(sessionId: string, input: unknown, context: CommandContext): Promise<RefusalCode | undefined> {
    const fault = await ownerFault(this.deps.store, sessionId, context);
    if (fault) return fault;
    const candidate = IceCandidate.safeParse(input);
    if (!candidate.success) return "invalid_command";
    const share = this.shares.get(sessionId);
    if (!share || share.deviceId !== context.actor.deviceId) return "sandbox_unavailable";
    await share.peer.addCandidate(candidate.data);
    return undefined;
  }

  /** Stop showing a session's desktop. The caller has checked who asks. */
  async close(sessionId: string): Promise<void> {
    await this.shares.get(sessionId)?.end();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.shares.values()].map((share) => share.end().catch(() => undefined)));
  }
}

/** Whether one more fits into the current second. */
function limiter(perSecond: number): () => boolean {
  let second = 0;
  let count = 0;
  return () => {
    const now = Math.floor(performance.now() / 1_000);
    if (now !== second) [second, count] = [now, 0];
    count += 1;
    return count <= perSecond;
  };
}
