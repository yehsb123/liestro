import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DesktopSharing,
  SurfaceLocks,
  createTaskPump,
  signIsolation,
  startServer,
  surfaceOf,
  workerSpec,
  type BrowserHost,
  type DesktopScreens,
  type RunningServer,
  type SandboxHost,
  type ServerAction,
} from "./index";
import { createWorld, until } from "./integration/world";
import { allowTestDoubles } from "./test-doubles";

// real identities, approvals, claims and proofs; the browser itself is not one
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.stop().catch(() => undefined);
  server = undefined;
});

const IMAGE = `ghcr.io/example/browser@sha256:${"a".repeat(64)}`;
const click = (element: string): ServerAction => ({ kind: "browser.click", element });
const SDP = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";

async function setup() {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const locks = new SurfaceLocks();
  /** the browsers that are open, by session, and how to let each finish */
  const open: { sessionId: string; finish: () => void }[] = [];
  let opened = 0;
  let most = 0;
  const browsers: BrowserHost = {
    open: async (sessionId) => {
      const workerId = `browser-${(opened += 1)}`;
      let finish = () => {};
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const entry = { sessionId, finish };
      open.push(entry);
      most = Math.max(most, open.filter((o) => o.sessionId === sessionId).length);
      const observedAt = world.clock();
      const expiresAt = new Date(Date.parse(observedAt) + 60_000).toISOString();
      const spec = workerSpec({ profile: "browser", image: IMAGE, sessionId });
      return {
        plugin: {
          manifest: { contract: 1, name: "fake", version: "0", actions: ["browser.read", "browser.click"] },
          currentOrigin: async () => "https://example.com",
          perform: async () => (await finished, { status: "done" }),
          fillSecret: async () => ({ status: "failed", reason: "unsupported" }),
          cancel: async () => undefined,
        },
        worker: {
          authority: world.authority,
          identity: await world.identityFor(workerId, sessionId),
          isolation: signIsolation({ workerId, sessionId, tool: "fake", spec, observedAt, expiresAt }, world.isolationKey),
        },
        close: async () => {
          finish();
          if (open.includes(entry)) open.splice(open.indexOf(entry), 1);
        },
      };
    },
  };
  const host: SandboxHost = {
    deps: { authority: world.authority },
    open: () => Promise.reject(new Error("no worker")),
    list: async () => [],
    remove: async () => undefined,
  };
  server = await startServer({
    preference: "auto",
    candidates: [{ kind: "bwrap", host, check: async () => undefined }],
    sessions: world.store,
    ledger: world.ledger,
    tools: [],
    browsers,
    locks,
    system: () => world.actor("system", "runner"),
    clock: world.clock,
    say: () => undefined,
    drainMs: 20,
    closeMs: 2_000,
  });
  const status = async (sessionId: string, taskId: string) => (await world.task(sessionId, taskId))?.status;
  return { world, locks, open, server, status, most: () => most };
}

describe("a lock on a session's browser or desktop", () => {
  it("is held once per session and surface, and given back once", () => {
    const locks = new SurfaceLocks();
    const release = locks.tryHold("s", "browser");
    expect(release).toBeDefined();
    expect(locks.tryHold("s", "browser")).toBeUndefined();
    expect(locks.tryHold("s", "desktop")).toBeDefined();
    expect(locks.tryHold("other", "browser")).toBeDefined();
    release?.();
    expect(locks.tryHold("s", "browser")).toBeDefined();
    release?.(); // not the one who has it now
    expect(locks.tryHold("s", "browser")).toBeUndefined();
  });

  it("covers everything done with either, and nothing else", () => {
    expect([surfaceOf("browser.read"), surfaceOf("desktop.type"), surfaceOf("file.write")]).toEqual(["browser", "desktop", undefined]);
  });
});

describe("two tasks for a browser", () => {
  it("of one session never have one open at once; the second waits in the queue", async () => {
    const { world, open, server, status } = await setup();
    const people = await world.openFor("s");
    const others = await world.openFor("other");
    await people.ready("a", click("one"));
    await people.ready("b", click("two"));
    await others.ready("c", click("one"));

    const first = server.run("s", "a");
    await until("the first is open", async () => open.length === 1);
    expect(await server.run("s", "b")).toEqual({ ok: false, code: "resource_busy" });
    expect(await status("s", "b")).toBe("queued");
    expect(open).toHaveLength(1);

    // another session has a browser of its own
    const elsewhere = server.run("other", "c");
    await until("the other session's is open", async () => open.length === 2);
    open.map((o) => o.finish).forEach((finish) => finish());
    expect((await first).ok && (await elsewhere).ok).toBe(true);

    const second = server.run("s", "b");
    await until("the second is open", async () => open.length === 1);
    open[0]?.finish();
    expect((await second).ok).toBe(true);
    expect(await status("s", "b")).toBe("succeeded");
  });

  it("cannot both be claimed, whichever process asks", async () => {
    const { world } = await setup();
    const people = await world.openFor("s");
    const issue = async (taskId: string, action: ServerAction) => {
      await people.ready(taskId, action);
      await people.send(people.system, { type: "task.start", taskId });
      const observedAt = world.clock();
      const report = {
        workerId: `w-${taskId}`, sessionId: "s", tool: "fake", observedAt,
        spec: workerSpec({ profile: "browser", image: IMAGE, sessionId: "s" }),
        expiresAt: new Date(Date.parse(observedAt) + 60_000).toISOString(),
      };
      return world.authority.issue({ sessionId: "s", taskId, isolation: signIsolation(report, world.isolationKey) });
    };
    expect((await issue("a", click("one"))).ok).toBe(true);
    expect(await issue("b", click("two"))).toEqual({ ok: false, code: "resource_busy" });
  });

  it("are both carried out by the pump, one after the other, without another kick", async () => {
    const { world, open, server, status, most } = await setup();
    const people = await world.openFor("s");
    const second = await world.actor("agent", "second", { sessionId: "s" });
    await people.ready("a", click("one"));
    await people.send(second, { type: "task.submit", taskId: "b", action: click("two"), reasonSummary: "because" });
    await people.send(people.owner, { type: "approval.approve", taskId: "b" });
    let busy = 0;
    const run: RunningServer["run"] = async (sessionId, taskId) => {
      const result = await server.run(sessionId, taskId);
      if (!result.ok && result.code === "resource_busy") busy += 1;
      return result;
    };
    const pump = createTaskPump({ sessions: world.store, run, say: () => undefined });
    pump.kick("s");
    await until("one is open and the other was turned away", async () => open.length === 1 && busy === 1);
    open[0]?.finish();
    await until("the other had its turn", async () => {
      open[0]?.finish();
      return (await status("s", "a")) === "succeeded" && (await status("s", "b")) === "succeeded";
    });
    pump.close();
    expect(most()).toBe(1);
  });
});

describe("a person at the desktop", () => {
  it("has it to themselves while they may type, and shares it when they only watch", async () => {
    const { world, locks, server } = await setup();
    const people = await world.openFor("s");
    const screens: DesktopScreens = {
      connect: async () => ({ answer: async () => SDP, addCandidate: async () => undefined, input: () => undefined, close: async () => undefined }),
    };
    const sharing = new DesktopSharing({ store: world.store, screens, system: async () => people.system, clock: world.clock, locks });
    const open = (input: boolean) => sharing.open("s", { sdp: SDP, input }, { now: world.clock(), actor: people.owner });
    await people.ready("t", { kind: "desktop.type", text: "x" });

    expect((await open(true)).ok).toBe(true);
    expect(await server.run("s", "t")).toEqual({ ok: false, code: "resource_busy" });
    // a second look replaces the first and gives the desktop back
    expect((await open(false)).ok).toBe(true);
    expect(await server.run("s", "t")).toEqual({ ok: false, code: "sandbox_unavailable" });

    const release = locks.tryHold("s", "desktop");
    expect(await open(true)).toEqual({ ok: false, code: "resource_busy" });
    expect((await open(false)).ok).toBe(true);
    release?.();
    await sharing.closeAll();
    expect(locks.tryHold("s", "desktop")).toBeDefined();
  });
});
