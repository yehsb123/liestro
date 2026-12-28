import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySearchOutput,
  OutputFiles,
  SurfaceLocks,
  memoryTool,
  sandboxProfileOf,
  signIsolation,
  startServer,
  stopOnSignals,
  workerSpec,
  type RunningServer,
  type SandboxExecutor,
  type SandboxHost,
  type SandboxTool,
  type ServerDeps,
} from "./index";
import { NEVER_ENDS, createWorld, until, writing } from "./integration/world";
import { allowTestDoubles } from "./test-doubles";

// real identities, approvals, grants and proofs; the workers are not isolated, and say they are
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

const IMAGE = `ghcr.io/example/worker@sha256:${"a".repeat(64)}`;

let root: string;
let server: RunningServer | undefined;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "server-process-"));
});
afterEach(async () => {
  await server?.stop().catch(() => undefined);
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

function setup() {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const outputs = new OutputFiles(join(root, "outputs"));
  const working = new Set<string>();

  const open = async (sessionId: string, tool: SandboxTool, ownerId?: string): Promise<SandboxExecutor> => {
    const workerId = `w-${randomUUID()}`;
    const observedAt = world.clock();
    const expiresAt = new Date(Date.parse(observedAt) + 60_000).toISOString();
    const spec = workerSpec({ profile: sandboxProfileOf(tool.handles), image: IMAGE, sessionId, ownerId });
    const identity = await world.identityFor(workerId, sessionId);
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const close = async () => (working.delete(workerId), end());
    return {
      workerId,
      handles: tool.handles,
      isolation: signIsolation({ workerId, sessionId, tool: tool.name, spec, observedAt, expiresAt }, world.isolationKey),
      close,
      cancel: close,
      execute: async (task, grant) => {
        const redeemed = await world.authority.redeem(grant, identity);
        if (!redeemed.ok) return { ok: false, message: redeemed.code };
        working.add(workerId);
        if (tool !== memoryTool) {
          await ended;
          return { ok: false, message: "the tool was stopped", unknown: true };
        }
        const [, ...args] = tool.argv(task.action);
        // a folder for each volume, as a host has them
        const [mount] = spec.mounts;
        const folder = join(root, mount?.type === "volume" ? mount.volume : "none");
        const { stdout } = spawnSync(process.execPath, [...args.slice(0, -1), folder], {
          input: tool.input?.(task.action),
          encoding: "utf8",
        });
        return { ok: true, outputRef: await outputs.save(stdout) };
      },
    };
  };
  const list = vi.fn(async () => [] as { workerId: string; createdAt: number }[]);
  const host: SandboxHost = { deps: { authority: world.authority }, open, list, remove: async () => undefined };
  const said: string[] = [];
  const deps: ServerDeps = {
    preference: "auto",
    candidates: [{ kind: "bwrap", host, check: async () => undefined }],
    sessions: world.store,
    ledger: world.ledger,
    tools: [memoryTool, NEVER_ENDS],
    system: () => world.actor("system", "runner"),
    clock: world.clock,
    say: (line) => void said.push(line),
    drainMs: 20,
    closeMs: 2_000,
  };
  return { world, outputs, working, list, said, deps };
}

describe("starting a server", () => {
  it("fails, and touches nothing, without a sandbox", async () => {
    const { deps, list } = setup();
    const broken = deps.candidates.map((c) => ({ ...c, check: () => Promise.reject(new Error("no bwrap")) }));
    await expect(startServer({ ...deps, candidates: broken })).rejects.toThrow("no bwrap");
    expect(list).not.toHaveBeenCalled();
  });

  it("fails when it cannot clean up after an earlier one", async () => {
    const { world, deps } = setup();
    vi.spyOn(world.store, "list").mockRejectedValue(new Error("the database is gone"));
    await expect(startServer(deps)).rejects.toThrow("the database is gone");
  });

  it("cleans up before it takes a task, then again and again until it stops", async () => {
    const { deps, list, said } = setup();
    server = await startServer({ ...deps, reconcileEveryMs: 5 });
    expect(list).toHaveBeenCalledTimes(1);
    list.mockRejectedValueOnce(new Error("docker is away"));
    await until("it cleaned up a few times", async () => list.mock.calls.length > 3);
    expect(said.join()).toContain("docker is away");
    await server.stop();
    const calls = list.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(list).toHaveBeenCalledTimes(calls);
  });

  it("starts although the record of a worker cannot be read, and says so once", async () => {
    const { deps, list, said } = setup();
    const candidates = deps.candidates.map((c) => ({ ...c, host: { ...c.host, unreadable: async () => ["b-broken"] } }));
    server = await startServer({ ...deps, candidates, reconcileEveryMs: 5 });
    await until("it cleaned up a few times", async () => list.mock.calls.length > 3);
    expect(said.filter((line) => line.includes("b-broken"))).toHaveLength(1);
  });
});

describe("a running server", () => {
  it("saves a memory and answers a search with the name of its result", async () => {
    const { world, outputs, deps } = setup();
    const people = await world.openFor("s");
    server = await startServer(deps);
    await people.ready("save", { kind: "memory.save", text: "회의는 화요일" });
    expect((await server.run("s", "save")).ok).toBe(true);

    const action = { kind: "memory.search", query: "회의" };
    await people.send(people.agent, { type: "task.submit", taskId: "find", action, reasonSummary: "because" });
    expect((await server.run("s", "find")).ok).toBe(true);

    const found = await world.task("s", "find");
    expect(JSON.stringify(found)).not.toContain("화요일");
    const text = await outputs.read(found?.outputRef ?? "");
    expect(MemorySearchOutput.parse(JSON.parse(text ?? "")).entries.map((e) => e.text)).toEqual(["회의는 화요일"]);
  });

  it("finds a memory in the same person's next session, and in nobody else's", async () => {
    const { world, outputs, deps } = setup();
    const first = await world.openFor("first", "kim");
    server = await startServer(deps);
    await first.ready("save", { kind: "memory.save", text: "회의는 화요일" });
    expect((await server.run("first", "save")).ok).toBe(true);

    for (const [sessionId, ownerId, expected] of [["next", "kim", ["회의는 화요일"]], ["other", "lee", []]] as const) {
      const people = await world.openFor(sessionId, ownerId);
      const action = { kind: "memory.search", query: "회의" };
      await people.send(people.agent, { type: "task.submit", taskId: "find", action, reasonSummary: "because" });
      expect((await server.run(sessionId, "find")).ok).toBe(true);
      const text = await outputs.read((await world.task(sessionId, "find"))?.outputRef ?? "");
      expect(MemorySearchOutput.parse(JSON.parse(text ?? "")).entries.map((e) => e.text), ownerId).toEqual(expected);
    }
  });

  it("does not use a memory worker that holds somebody else's volume", async () => {
    const { world, deps } = setup();
    const people = await world.openFor("s", "kim");
    for (const wrong of ["lee", undefined]) {
      const candidates = deps.candidates.map((c) => ({
        ...c,
        host: { ...c.host, open: (id: string, tool: SandboxTool) => c.host.open(id, tool, wrong) },
      }));
      server = await startServer({ ...deps, candidates });
      const taskId = `save-${wrong}`;
      await people.ready(taskId, { kind: "memory.save", text: "x" });
      expect(await server.run("s", taskId)).toEqual({ ok: false, code: "executor_not_isolated" });
      await server.stop();
    }
  });

  it("lets no worker of another profile near a memory", async () => {
    const { world, deps } = setup();
    const people = await world.openFor("s");
    // the host hands out a worker for code, properly signed, whatever it is asked for
    const candidates = deps.candidates.map((c) => ({
      ...c,
      host: { ...c.host, open: (id: string) => c.host.open(id, NEVER_ENDS) },
    }));
    server = await startServer({ ...deps, candidates });
    await people.ready("save", { kind: "memory.save", text: "x" });
    expect(await server.run("s", "save")).toEqual({ ok: false, code: "executor_not_isolated" });
    expect((await world.task("s", "save"))?.status).toBe("queued");
  });

  it("refuses what it has no approval, no tool or no browser for", async () => {
    const { world, deps } = setup();
    const people = await world.openFor("s");
    server = await startServer(deps);
    const submit = (taskId: string, action: unknown) =>
      people.send(people.agent, { type: "task.submit", taskId, action, reasonSummary: "because" });
    await submit("save", { kind: "memory.save", text: "x" });
    await submit("page", { kind: "browser.read" });
    expect(await server.run("s", "save")).toEqual({ ok: false, code: "approval_required" });
    expect(await server.run("s", "page")).toEqual({ ok: false, code: "sandbox_unavailable" });
    expect(await server.run("s", "nothing")).toEqual({ ok: false, code: "task_not_found" });
    expect((await world.task("s", "page"))?.status).toBe("queued");
  });

  it("writes down once that there is no worker for a read, however often it is tried, and still runs it later", async () => {
    const { world, deps } = setup();
    const people = await world.openFor("s");
    await people.send(people.agent, { type: "task.submit", taskId: "page", action: { kind: "browser.read" }, reasonSummary: "because" });
    await people.send(people.agent, { type: "task.submit", taskId: "screen", action: { kind: "desktop.read" }, reasonSummary: "because" });
    await people.ready("save", { kind: "memory.save", text: "x" });
    const refusals = async (taskId: string) =>
      (await world.store.listAudit("s")).filter((r) => r.kind === "command.refused" && r.detail.taskId === taskId).map((r) => r.detail.code);

    let away = true;
    const candidates = deps.candidates.map((c) => ({
      ...c,
      host: {
        ...c.host,
        open: (...asked: Parameters<SandboxHost["open"]>) => (away ? Promise.reject(new Error("no worker")) : c.host.open(...asked)),
      },
    }));
    server = await startServer({ ...deps, candidates });
    for (let sweep = 0; sweep < 3; sweep += 1) {
      for (const taskId of ["page", "screen", "save"]) {
        expect(await server.run("s", taskId)).toEqual({ ok: false, code: "sandbox_unavailable" });
      }
    }
    for (const taskId of ["page", "screen", "save"]) expect(await refusals(taskId), taskId).toEqual(["sandbox_unavailable"]);

    away = false;
    expect((await server.run("s", "save")).ok).toBe(true);
    expect((await world.task("s", "page"))?.status).toBe("queued");
    await server.stop();
    const open = vi.fn(() => Promise.reject(new Error("not yet")));
    server = await startServer({ ...deps, browsers: { open } });
    await server.run("s", "page");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("writes a refusal down again when its reason is another one", async () => {
    const { world, deps } = setup();
    const people = await world.openFor("s");
    await people.send(people.agent, { type: "task.submit", taskId: "page", action: { kind: "browser.read" }, reasonSummary: "because" });
    const locks = new SurfaceLocks();
    server = await startServer({ ...deps, locks });
    const release = locks.tryHold("s", "browser");
    await server.run("s", "page");
    await server.run("s", "page");
    release?.();
    await server.run("s", "page");
    await server.run("s", "page");
    // two tasks that wait for one browser take turns at being the one that finds it busy
    const again = locks.tryHold("s", "browser");
    await server.run("s", "page");
    again?.();
    await server.run("s", "page");
    const codes = (await world.store.listAudit("s")).filter((r) => r.kind === "command.refused").map((r) => r.detail.code);
    expect(codes).toEqual(["resource_busy", "sandbox_unavailable"]);
  });

  it("opens no connector that belongs to another sandbox than the chosen one", async () => {
    const { world, said, deps } = setup();
    const people = await world.openFor("s");
    const open = vi.fn(() => Promise.reject(new Error("no worker")));
    const secrets = {} as NonNullable<ServerDeps["secrets"]>;
    const action = { kind: "connector.call", credentialRef: "github", call: { op: "github.list_issues", repo: "a/b" } } as const;
    await people.ready("call", action);
    for (const [sandbox, opened] of [["docker", 0], ["bwrap", 1]] as const) {
      server = await startServer({ ...deps, secrets, connectors: { host: { open }, saveOutput: async () => undefined, sandbox } });
      expect(await server.run("s", "call")).toEqual({ ok: false, code: "sandbox_unavailable" });
      expect(open).toHaveBeenCalledTimes(opened);
      await server.stop();
    }
    expect(said.join()).toContain("they need docker");
  });

  it("ends the workers that are still at it when it stops, and starts nothing after that", async () => {
    const { world, working, deps } = setup();
    const people = await world.openFor("s");
    server = await startServer(deps);
    await people.ready("long", writing("a"));
    await people.ready("late", writing("b"));
    const running = server.run("s", "long");
    await until("the tool is running", async () => working.size === 1);

    await server.stop();
    expect(working.size).toBe(0);
    await running;
    expect(await world.task("s", "long")).toMatchObject({ status: "failed", outcomeUnknown: true });
    expect(await server.run("s", "late")).toEqual({ ok: false, code: "sandbox_unavailable" });
    expect((await world.task("s", "late"))?.status).toBe("queued");
  });
});

describe("a server that stops while a worker is being started", () => {
  it("says so in time, and does not use the worker when it arrives", async () => {
    const { world, working, deps } = setup();
    const people = await world.openFor("s");
    let arrive = () => {};
    const slow = new Promise<void>((resolve) => (arrive = resolve));
    const candidates = deps.candidates.map((c) => ({
      ...c,
      host: { ...c.host, open: async (id: string, tool: SandboxTool) => (await slow, c.host.open(id, tool)) },
    }));
    server = await startServer({ ...deps, candidates, closeMs: 20 });
    await people.ready("t", writing("a"));
    const running = server.run("s", "t");
    await expect(server.stop()).rejects.toThrow("had not ended");
    arrive();
    expect(await running).toEqual({ ok: false, code: "sandbox_unavailable" });
    expect(working.size).toBe(0);
    expect((await world.task("s", "t"))?.status).toBe("queued");
  });
});

describe("a signal", () => {
  function signalled(stop: () => Promise<void>) {
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const said: string[] = [];
    const host = { on: (signal: string, handler: () => void) => handlers.set(signal, handler), exit: (code: number) => exits.push(code) };
    stopOnSignals({ stop }, host, (line) => void said.push(line));
    return { send: (signal: string) => handlers.get(signal)?.(), exits, said };
  }

  it("stops the server and ends the process, with 1 when that did not go cleanly", async () => {
    const clean = signalled(async () => undefined);
    clean.send("SIGTERM");
    await until("it ended", async () => clean.exits.length > 0);
    expect(clean.exits).toEqual([0]);

    const unclean = signalled(() => Promise.reject(new Error("1 task(s) had not ended")));
    unclean.send("SIGINT");
    await until("it ended", async () => unclean.exits.length > 0);
    expect(unclean.exits).toEqual([1]);
    expect(unclean.said.join()).toContain("had not ended");
  });

  it("does not wait any longer when it comes twice", () => {
    const { send, exits } = signalled(() => new Promise(() => undefined));
    send("SIGTERM");
    expect(exits).toEqual([]);
    send("SIGTERM");
    expect(exits).toEqual([1]);
  });
});
