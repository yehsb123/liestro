import { createHmac, createSecretKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DesktopSharing,
  InMemorySessionStore,
  TurnUrl,
  dispatch,
  openSession,
  turnServer,
  type Actor,
  type DesktopInput,
  type DesktopPeer,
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
  return { store, sharing, open, typed, closed, viewers, trail };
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

  it("takes no picture from a viewer, and no address that is the server's own", async () => {
    const { sharing, open } = await setup();
    const candidate = (address: string) => `candidate:1 1 udp 2122260223 ${address} 50000 typ host`;
    const video = (line: string) => SDP.replace("m=application", `${line}\r\nm=application`);
    expect(await open(false, owner, video("a=sendrecv"))).toEqual({ ok: false, code: "invalid_command" });
    expect(await open(false, owner, video(`a=${candidate("127.0.0.1")}`))).toEqual({ ok: false, code: "invalid_command" });
    // Firefox writes this next to its data channel
    expect((await open(false, owner, `${video("a=recvonly")}a=sendrecv\r\n`)).ok).toBe(true);

    const add = (address: string) =>
      sharing.addCandidate("s", { candidate: candidate(address), sdpMid: "0", sdpMLineIndex: 0 }, { now, actor: owner });
    for (const good of ["192.168.0.7", "203.0.113.9", "2001:db8::1", "0f7c2a10-1111-4222-8333-abcdefabcdef.local"]) {
      expect(await add(good), good).toBeUndefined();
    }
    for (const bad of ["127.0.0.1", "0.0.0.0", "169.254.169.254", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "fe80::1%eth0", "db.internal"]) {
      expect(await add(bad), bad).toBe("invalid_command");
    }
    await sharing.closeAll();
  });

  it("gives up on a desktop that does not come, and closes it when it comes after all", async () => {
    const { store, trail } = await setup();
    let arrive: (peer: DesktopPeer) => void = () => undefined;
    const screens: DesktopScreens = { connect: () => new Promise((resolve) => (arrive = resolve)) };
    const sharing = new DesktopSharing({ store, screens, system: async () => system, clock: () => now, connectMs: 5 });
    expect(await sharing.open("s", { sdp: SDP, input: false }, { now, actor: owner })).toEqual({ ok: false, code: "sandbox_unavailable" });
    expect(await trail()).toEqual(["opened", "closed"]);
    await new Promise<void>((closed) => {
      arrive({ answer: async () => SDP, addCandidate: async () => undefined, input: () => undefined, close: async () => closed() });
    });
  });
});

describe("a relay", () => {
  it("is given a name and a password that run out and do not say who it is", () => {
    const relay = { urls: ["turns:turn.example:5349"], secret: createSecretKey(Buffer.from("shared")) };
    const { urls, username = "", credential } = turnServer(relay, { id: "kim", deviceId: "phone" }, now);
    expect(urls).toEqual(relay.urls);
    expect(Number(username.split(":")[0]) - Date.parse(now) / 1_000).toBe(70 * 60);
    expect(username).not.toContain("kim");
    expect(credential).toBe(createHmac("sha1", "shared").update(username).digest("base64"));
    expect(TurnUrl.safeParse("turns:turn.example:5349?transport=tcp").success).toBe(true);
    expect(TurnUrl.safeParse("stun:stun.example").success).toBe(false);
  });
});
