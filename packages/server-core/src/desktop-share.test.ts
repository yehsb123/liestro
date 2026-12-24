import { describe, expect, it } from "vitest";
import {
  DesktopSharing,
  InMemorySessionStore,
  dispatch,
  openSession,
  type Actor,
  type DesktopInput,
  type DesktopScreens,
} from "./index";

const now = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner", deviceId: "phone" };
const system: Actor = { kind: "system", id: "server" };
const SDP = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";

async function setup(withScreens = true) {
  const store = new InMemorySessionStore();
  await openSession(store, { sessionId: "s" }, { now, actor: owner });
  await dispatch(store, "s", { type: "session.ready" }, { now, actor: system });
  const typed: DesktopInput[] = [];
  const closed: number[] = [];
  const viewers: { input: (raw: unknown) => void; closed: () => void }[] = [];
  const screens: DesktopScreens = {
    connect: async (_sessionId, on) => {
      const nth = viewers.push(on);
      return {
        answer: async () => SDP,
        addCandidate: async () => undefined,
        input: (event) => void typed.push(event),
        close: async () => void closed.push(nth),
      };
    },
  };
  const sharing = new DesktopSharing({ store, ...(withScreens ? { screens } : {}), system: async () => system, clock: () => now });
  const open = (input: boolean, actor = owner, sdp = SDP) => sharing.open("s", { sdp, input }, { now, actor });
  const trail = async () =>
    (await store.listAudit("s")).filter((r) => r.kind === "desktop.share").map((r) => (r.detail as { change?: string }).change);
  return { sharing, open, typed, closed, viewers, trail };
}

const MOVE = { type: "move", x: 0.5, y: 0.5 };

describe("sharing a desktop", () => {
  it("shows it to the owner, takes their input and is on the record from start to end", async () => {
    const { sharing, open, typed, closed, viewers, trail } = await setup();
    expect(await open(true)).toEqual({ ok: true, sdp: SDP });
    viewers[0]!.input(MOVE);
    viewers[0]!.input({ type: "move", x: 7, y: 0 });
    viewers[0]!.input({ type: "shell", command: "id" });
    expect(typed).toEqual([MOVE]);
    expect(await trail()).toEqual(["opened"]);

    await sharing.close("s");
    viewers[0]!.input(MOVE);
    expect(typed).toHaveLength(1);
    expect(closed).toEqual([1]);
    expect(await trail()).toEqual(["opened", "closed"]);
  });

  it("takes no input from somebody who asked to watch", async () => {
    const { sharing, open, typed, viewers } = await setup();
    await open(false);
    viewers[0]!.input(MOVE);
    expect(typed).toEqual([]);
    await sharing.closeAll();
  });

  it("has one viewer, and the last one stays", async () => {
    const { sharing, open, closed } = await setup();
    await open(false);
    await open(false);
    expect(closed).toEqual([1]);
    const candidate = { candidate: "", sdpMid: "0", sdpMLineIndex: 0 };
    expect(await sharing.addCandidate("s", candidate, { now, actor: owner })).toBeUndefined();
    expect(await sharing.addCandidate("s", candidate, { now, actor: { ...owner, deviceId: "tablet" } })).toBe("sandbox_unavailable");
    await sharing.closeAll();
    expect(closed).toEqual([1, 2]);
  });

  it("is refused to others, for sound, and where there is no desktop", async () => {
    const { open, viewers, trail } = await setup();
    expect(await open(true, { kind: "user", id: "stranger" })).toEqual({ ok: false, code: "not_owner" });
    expect(await open(true, { kind: "agent", id: "a" })).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(await open(true, owner, `${SDP}m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n`)).toEqual({ ok: false, code: "invalid_command" });
    expect(viewers).toEqual([]);
    expect(await trail()).toEqual([]);
    const without = await setup(false);
    expect(await without.open(true)).toEqual({ ok: false, code: "sandbox_unavailable" });
  });
});
