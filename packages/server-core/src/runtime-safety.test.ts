import { createSecretKey, randomBytes, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DockerCli,
  DockerSandboxHost,
  ExecutionAuthority,
  InMemoryGrantLedger,
  InMemorySessionStore,
  MAX_ISOLATION_PROOF_TTL_MS,
  authenticate,
  containerFaults,
  createArgs,
  dispatch,
  openSession,
  reconcile,
  revokeAccess,
  runInSandbox,
  runTask,
  signIdentity,
  signIsolation,
  workerSpec,
  type Actor,
  type ExecutionClaim,
  type ExecutionGrant,
  type IdentityClaims,
  type IsolationProof,
  type RunningTask,
  type ServerAction,
  type TaskExecutor,
  type TaskOutcome,
  type WorkerContainer,
} from "./index";
import { allowTestDoubles } from "./test-doubles";

// The rules as they are outside the tests. Real containers and a real database are tried in
// `packages/persistence/src/integration`.
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

const IMAGE = `ghcr.io/example/worker@sha256:${"a".repeat(64)}`;
const WRITE: ServerAction = { kind: "file.write", path: "a.md", text: "hello" };
const HOUR = 60 * 60 * 1_000;

const newKey = (): KeyObject => createSecretKey(randomBytes(32));
const keys = { user: newKey(), agent: newKey(), system: newKey(), worker: newKey() };
const isolationKey = newKey();
const clock = () => new Date().toISOString();
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

/** One session at level 3, where a write runs by itself, with a lease short enough to watch. */
async function world() {
  let ledgerTime = 0;
  const store = new InMemorySessionStore();
  const ledger = new InMemoryGrantLedger(() => Date.now() + ledgerTime);
  const lease = { ttlMs: 2_000, heartbeatMs: 10 };
  const authority = new ExecutionAuthority({ grantKey: newKey(), isolationKey, ledger, sessions: store, clock, lease });

  const login = (kind: IdentityClaims["kind"], id: string, more: Partial<IdentityClaims> = {}) =>
    authenticate(
      signIdentity({ kind, id, credentialId: `${kind}-${id}`, issuedAt: clock(), expiresAt: later(HOUR), ...more }, keys),
      { keys, isRevoked: (_credentialId, subjects) => ledger.isRevoked(subjects) },
      clock(),
    );
  const actor = async (kind: "user" | "agent" | "system", id: string, more?: Partial<IdentityClaims>): Promise<Actor> => {
    const result = await login(kind, id, more);
    if (!result.ok || result.kind !== "actor") throw new Error("no actor");
    return result.actor;
  };
  const signedIn = await login("worker", "w1", { sessionId: "s" });
  if (!signedIn.ok || signedIn.kind !== "worker") throw new Error("no worker");
  const { worker } = signedIn;

  const owner = await actor("user", "owner", { deviceId: "phone" });
  const agent = await actor("agent", "agent", { sessionId: "s" });
  const system = await actor("system", "runner");
  await openSession(store, { sessionId: "s", autonomyLevel: 3 }, { now: clock(), actor: owner });
  const send = async (by: Actor, command: unknown): Promise<string> => {
    const result = await dispatch(store, "s", command, { now: clock(), actor: by });
    return result.ok ? "ok" : result.code;
  };
  await send(system, { type: "session.ready" });

  const removed: string[] = [];
  const containers = {
    held: [] as WorkerContainer[],
    list: async () => containers.held,
    remove: async (workerId: string) => void removed.push(workerId),
  };
  return {
    store, ledger, authority, worker, owner, agent, system, actor, send, containers, removed,
    submit: (taskId: string, action = WRITE, by = agent) =>
      send(by, { type: "task.submit", taskId, action, reasonSummary: "because" }),
    run: async (executor: TaskExecutor, taskId: string) => {
      const result = await runTask(store, executor, "s", taskId, { clock, actor: system, authority });
      return result.ok ? "ok" : result.code;
    },
    task: async (taskId: string) => (await store.load("s"))?.tasks.find((t) => t.id === taskId),
    kinds: async () => (await store.listAudit("s")).map((r) => r.kind),
    revoke: (subject: unknown, by = owner) => revokeAccess({ ledger, sessions: store, system, clock }, subject, by),
    reconcile: (graceMs = 0) => reconcile({ sessions: store, ledger, containers, system, clock, graceMs }),
    /** Let the leases run out without waiting for it. */
    ledgerWaits: (ms: number) => void (ledgerTime += ms),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Redeems its grant and works until it is told to stop, or until `work` says how it went. */
class Working implements TaskExecutor {
  readonly handles = ["file.write"] as const;
  readonly isolation: IsolationProof;
  readonly cancelled: string[] = [];
  readonly cancelEndsWorker?: boolean;
  grant: ExecutionGrant | undefined;
  private stop: (outcome: TaskOutcome) => void = () => undefined;

  constructor(
    private readonly w: World,
    private readonly work: () => Promise<TaskOutcome | undefined>,
  ) {
    const spec = workerSpec({ profile: "code", image: IMAGE, sessionId: "s" });
    const until = { observedAt: clock(), expiresAt: later(MAX_ISOLATION_PROOF_TTL_MS - 1_000) };
    this.isolation = signIsolation({ workerId: "w1", sessionId: "s", tool: "tool", spec, ...until }, isolationKey);
  }

  async execute(_task: RunningTask, grant?: ExecutionGrant): Promise<TaskOutcome> {
    this.grant = grant;
    const redeemed = await this.w.authority.redeem(grant, this.w.worker);
    if (!redeemed.ok) return { ok: false, message: redeemed.code };
    const stopped = new Promise<TaskOutcome>((resolve) => (this.stop = resolve));
    return (await this.work()) ?? stopped;
  }

  async cancel(taskId: string): Promise<void> {
    this.cancelled.push(taskId);
    this.stop({ ok: false, message: "stopped", unknown: true });
  }
}

/** A runner that died: its task is running, its grant is spent, and nobody says anything more. */
async function abandoned(w: World, taskId = "t"): Promise<void> {
  await w.submit(taskId);
  await w.send(w.system, { type: "task.start", taskId });
  const { isolation } = new Working(w, async () => undefined);
  const issued = await w.authority.issue({ sessionId: "s", taskId, isolation });
  if (!issued.ok) throw new Error(issued.code);
  await w.authority.redeem(issued.grant, w.worker);
}

const claim = (n: number, more: Partial<ExecutionClaim> = {}): ExecutionClaim => ({
  actionId: `action-${n}`, grantId: `grant-${n}`, sessionId: "s", taskId: `t${n}`, workerId: `w${n}`, subjects: [], ...more,
});

describe("a claim", () => {
  it("holds its resource until it is settled, and its token only goes up", async () => {
    const ledger = new InMemoryGrantLedger();
    expect(await ledger.open(claim(1, { resource: "r" }), 1_000)).toEqual({ ok: true, fence: 1 });
    expect(await ledger.open(claim(2, { resource: "r" }), 1_000)).toEqual({ ok: false, reason: "busy" });
    expect(await ledger.open(claim(1), 1_000)).toEqual({ ok: false, reason: "used" });
    await ledger.end("grant-1");
    expect(await ledger.open(claim(2, { resource: "r" }), 1_000)).toEqual({ ok: false, reason: "busy" });
    await ledger.settle("grant-1");
    expect(await ledger.open(claim(2, { resource: "r" }), 1_000)).toEqual({ ok: true, fence: 2 });
    // the action itself is never free again
    expect(await ledger.open(claim(1), 1_000)).toEqual({ ok: false, reason: "used" });
  });

  it("is worth nothing once its lease ran out, and a heartbeat does not bring it back", async () => {
    let now = 0;
    const ledger = new InMemoryGrantLedger(() => now);
    await ledger.open(claim(1), 100);
    now = 99;
    expect(await ledger.heartbeat("grant-1", 100)).toBe("ok");
    now = 198;
    expect(await ledger.redeem("grant-1")).toBe("ok");
    now = 199;
    expect(await ledger.access("grant-1")).toBe("lapsed");
    expect(await ledger.heartbeat("grant-1", 100)).toBe("lapsed");
    expect(await ledger.lend("grant-1")).toBe(false);
    expect(await ledger.end("grant-1")).toBe(false);
  });
});

describe("a task that is running", () => {
  it("is stopped when access is withdrawn, and can touch nothing from that moment on", async () => {
    const w = await world();
    await w.submit("t");
    const executor: Working = new Working(w, async () => {
      expect((await w.authority.access(executor.grant, w.worker)).ok).toBe(true);
      await w.revoke({ kind: "agent", sessionId: "s", agentId: "agent" });
      expect((await w.authority.access(executor.grant, w.worker)).ok).toBe(false);
      return undefined;
    });
    expect(await w.run(executor, "t")).toBe("wrong_task_status");
    expect(executor.cancelled).toEqual(["t"]);
    expect(await w.task("t")).toMatchObject({ status: "cancelled", outcomeUnknown: true });
    expect(await w.kinds()).toContain("access.revoked");
  });

  it("is stopped when its owner cancels it", async () => {
    const w = await world();
    await w.submit("t");
    const executor = new Working(w, async () => void (await w.send(w.owner, { type: "task.cancel", taskId: "t" })));
    await w.run(executor, "t");
    expect(executor.cancelled).toEqual(["t"]);
  });

  it("lets go of what it held as soon as its worker is known to be gone, and not before", async () => {
    const cancelled = async (more: Partial<Working>) => {
      const w = await world();
      await w.submit("t");
      const work = async () => void (await w.send(w.owner, { type: "task.cancel", taskId: "t" }));
      await w.run(Object.assign(new Working(w, work), more), "t");
      return (await w.ledger.unsettled(0)).map((run) => run.taskId);
    };
    expect(await cancelled({ cancelEndsWorker: true })).toEqual([]);
    expect(await cancelled({})).toEqual(["t"]); // a browser goes on after it was told to stop
    const cancel = async () => Promise.reject(new Error("it is still there"));
    expect(await cancelled({ cancelEndsWorker: true, cancel })).toEqual(["t"]);
  });

  it("lets go as well when it was cancelled and ended by itself before anybody noticed", async () => {
    const w = await world();
    await w.submit("t");
    const work = async (): Promise<TaskOutcome> => {
      await w.send(w.owner, { type: "task.cancel", taskId: "t" });
      return { ok: true };
    };
    expect(await w.run(new Working(w, work), "t")).toBe("wrong_task_status");
    expect(await w.ledger.unsettled(0)).toEqual([]);
  });

  it("keeps what it held when its worker could not be removed", async () => {
    const failed = async (cancel: () => Promise<void>, cancelEndsWorker?: boolean) => {
      const w = await world();
      await w.submit("t");
      const work = async () => Promise.reject(new Error("could not be removed"));
      await w.run(Object.assign(new Working(w, work), { cancelEndsWorker, cancel }), "t");
      expect(await w.task("t")).toMatchObject({ status: "failed", outcomeUnknown: true });
      return (await w.ledger.unsettled(0)).map((run) => run.taskId);
    };
    expect(await failed(async () => Promise.reject(new Error("it is still there")), true)).toEqual(["t"]);
    expect(await failed(async () => undefined)).toEqual(["t"]); // its `cancel` promises nothing
    expect(await failed(async () => undefined, true)).toEqual([]); // gone at the second attempt
  });

  it("is stopped and ends as unknown when the ledger cannot be reached any more", async () => {
    const w = await world();
    await w.submit("t");
    const executor = new Working(w, async () => {
      w.ledger.heartbeat = () => new Promise(() => undefined); // it does not even answer
      return undefined;
    });
    expect(await w.run(executor, "t")).toBe("ok");
    expect(executor.cancelled).toEqual(["t"]);
    expect(await w.task("t")).toMatchObject({ status: "unknown", outcomeUnknown: true });
    expect(await w.submit("again")).toBe("outcome_unknown");
  });

  it("does not get a success on the record after its lease ran out", async () => {
    const w = await world();
    await w.submit("t");
    w.ledger.heartbeat = async () => "ok"; // a runner that does not notice
    await w.run(new Working(w, async () => (w.ledgerWaits(10_000), { ok: true })), "t");
    expect(await w.task("t")).toMatchObject({ status: "failed", outcomeUnknown: true });
  });
});

describe("withdrawing access", () => {
  it("is up to the owner and the server, and a stranger's attempt is on the record", async () => {
    const w = await world();
    const subject = { kind: "session", sessionId: "s" };
    expect(await w.revoke(subject, await w.actor("user", "stranger"))).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(await w.revoke(subject, w.agent)).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(await w.revoke(subject, { ...w.owner })).toEqual({ ok: false, code: "unauthenticated" });
    expect(await w.revoke({ kind: "user", userId: "owner" }, w.agent)).toEqual({ ok: false, code: "actor_not_allowed" });
    expect((await w.store.listAudit("s")).at(-1)).toMatchObject({ kind: "command.refused", detail: { code: "actor_not_allowed" } });
    expect(await w.send(w.agent, { type: "access.revoke", subject, by: w.owner })).toBe("actor_not_allowed");
    expect((await w.store.load("s"))?.session.status).toBe("ready");

    expect(await w.revoke(subject, w.system)).toEqual({ ok: true, sessions: ["s"], pending: [] });
    expect((await w.store.load("s"))?.session.status).toBe("stopped");
  });

  it("ends one device and leaves the others, a namesake of somebody else's included", async () => {
    const w = await world();
    const laptop = await w.actor("user", "owner", { deviceId: "laptop" });
    await w.revoke({ kind: "device", userId: "somebody", deviceId: "phone" }, await w.actor("user", "somebody"));
    expect(await w.send(w.owner, { type: "session.pause" })).toBe("ok");
    await w.revoke({ kind: "device", userId: "owner", deviceId: "phone" }, laptop);
    expect(await w.send(w.owner, { type: "session.resume" })).toBe("identity_revoked");
    expect(await w.send(laptop, { type: "session.resume" })).toBe("ok");
    await expect(w.actor("user", "owner", { deviceId: "phone" })).rejects.toThrow();
  });

  it("stops everything when nobody can say whether it was withdrawn", async () => {
    const w = await world();
    w.ledger.isRevoked = async () => Promise.reject(new Error("down"));
    await expect(w.send(w.owner, { type: "session.pause" })).rejects.toThrow();
    expect((await w.store.load("s"))?.session.status).toBe("ready");
  });
});

describe("cleaning up", () => {
  it("ends an abandoned task as unknown and removes its container, once its lease ran out", async () => {
    const w = await world();
    await abandoned(w);
    expect(await w.reconcile()).toMatchObject({ unknown: [], failures: [] });
    expect((await w.task("t"))?.status).toBe("running");

    w.ledgerWaits(10_000);
    expect(await w.reconcile()).toMatchObject({ unknown: ["s/t"], failures: [] });
    expect(w.removed).toEqual(["w1"]);
    expect(await w.task("t")).toMatchObject({ status: "unknown", outcomeUnknown: true });
    expect(await w.kinds()).toContain("task.lost");
    expect(await w.submit("again")).toBe("outcome_unknown");
    expect(await w.submit("by-owner", WRITE, w.owner)).toBe("ok");
    expect(await w.reconcile()).toEqual({ unknown: [], notStarted: [], orphans: [], failures: [] });
  });

  it("keeps a resource out of reach while the container that held it cannot be removed", async () => {
    const w = await world();
    await abandoned(w);
    w.ledgerWaits(10_000);
    const remove = w.containers.remove;
    w.containers.remove = async () => Promise.reject(new Error("docker is down"));
    const report = await w.reconcile();
    expect(report.failures).toEqual(["container of w1: docker is down"]);
    expect(report.unknown).toEqual(["s/t"]); // nobody has to wait for Docker to be told

    await w.submit("by-owner", WRITE, w.owner);
    await w.run(new Working(w, async () => ({ ok: true })), "by-owner");
    expect(await w.task("by-owner")).toMatchObject({ status: "failed" });
    expect((await w.task("by-owner"))?.failure).toContain("resource_busy");

    w.containers.remove = remove;
    await w.reconcile();
    await w.submit("once-more", WRITE, w.owner);
    expect(await w.run(new Working(w, async () => ({ ok: true })), "once-more")).toBe("ok");
    expect((await w.task("once-more"))?.status).toBe("succeeded");
  });

  it("ends the task of a worker whose record cannot be read, and gives what it held to nobody", async () => {
    const w = await world();
    await abandoned(w);
    w.ledgerWaits(10_000);
    Object.assign(w.containers, { unreadable: async () => ["w1"], remove: async () => Promise.reject(new Error("the record cannot be read")) });
    // a failure would keep the server from starting, for as long as the file is there
    expect(await w.reconcile()).toMatchObject({ unknown: ["s/t"], failures: [] });
    expect(await w.reconcile()).toMatchObject({ unknown: [], failures: [] });
    await w.submit("by-owner", WRITE, w.owner);
    await w.run(new Working(w, async () => ({ ok: true })), "by-owner");
    expect((await w.task("by-owner"))?.failure).toContain("resource_busy");
  });

  it("ends a task as unknown when its result could not be saved", async () => {
    const w = await world();
    await w.submit("t");
    const commit = w.store.commit.bind(w.store);
    const executor = new Working(w, async () => {
      w.store.commit = async () => Promise.reject(new Error("database gone"));
      return { ok: true };
    });
    expect(await w.run(executor, "t")).toBe("check_failed");
    w.store.commit = commit;
    expect((await w.reconcile(HOUR)).unknown).toEqual([]); // its runner may still be about to save it
    expect((await w.reconcile()).unknown).toEqual(["s/t"]);
  });

  it("fails a task that never reached a worker, and its runner cannot claim it any more", async () => {
    const w = await world();
    await w.submit("t");
    await w.send(w.system, { type: "task.start", taskId: "t" });
    expect((await w.reconcile(HOUR)).notStarted).toEqual([]);
    expect((await w.reconcile()).notStarted).toEqual(["s/t"]);
    expect((await w.task("t"))?.status).toBe("failed");
    expect((await w.task("t"))?.outcomeUnknown).toBeUndefined();
    expect(await w.submit("again")).toBe("ok");
  });

  it("removes old containers nobody claimed, and leaves young ones and those in use", async () => {
    const w = await world();
    await abandoned(w);
    const old = Date.now() - HOUR;
    w.containers.held = [
      { workerId: "w1", createdAt: old },
      { workerId: "forgotten", createdAt: old },
      { workerId: "just-made", createdAt: Date.now() },
    ];
    expect((await w.reconcile(60_000)).orphans).toEqual(["forgotten"]);
    expect(w.removed).toEqual(["forgotten"]);
  });
});

describe("a container", () => {
  const spec = workerSpec({ profile: "code", image: IMAGE, sessionId: "s" });
  const volume = spec.mounts[0]?.type === "volume" ? spec.mounts[0].volume : "";
  const inspected = () => ({
    State: { Running: true },
    Config: { User: "10001:10001", Image: IMAGE },
    HostConfig: {
      Privileged: false, CapAdd: null as unknown, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
      MaskedPaths: ["/proc/kcore"], ReadonlyPaths: ["/proc/sys"], ReadonlyRootfs: true,
      NetworkMode: "none", PidMode: "", IpcMode: "private", UTSMode: "", UsernsMode: "", CgroupnsMode: "private",
      Binds: null as unknown, VolumesFrom: null, Devices: [] as unknown[], DeviceRequests: null, DeviceCgroupRules: null,
      ExtraHosts: null as unknown, GroupAdd: null, PortBindings: {}, Tmpfs: { "/tmp": "rw,noexec" },
      Memory: 2_048 * 1_024 * 1_024, MemorySwap: 2_048 * 1_024 * 1_024, NanoCpus: 2e9, PidsLimit: 256, ShmSize: 64 * 1_024 * 1_024,
    },
    Mounts: [{ Type: "volume", Name: volume, Destination: "/workspace", RW: true }],
    NetworkSettings: { Networks: { none: {} } as Record<string, unknown> },
  });
  type Inspected = ReturnType<typeof inspected>;

  it("counts as isolated only when Docker reports every part of the spec", () => {
    expect(containerFaults(inspected(), spec)).toEqual([]);
    const changes: [string, (c: Inspected) => void][] = [
      ["running", (c) => (c.State.Running = false)],
      ["image", (c) => (c.Config.Image = "alpine:latest")],
      ["user", (c) => (c.Config.User = "")],
      ["privileged", (c) => (c.HostConfig.Privileged = true)],
      ["capabilities", (c) => (c.HostConfig.CapAdd = ["SYS_ADMIN"])],
      ["capabilities", (c) => (c.HostConfig.CapDrop = [])],
      ["security_options", (c) => c.HostConfig.SecurityOpt.push("seccomp=unconfined")],
      ["security_options", (c) => (c.HostConfig.SecurityOpt = [])],
      ["masked_paths", (c) => (c.HostConfig.MaskedPaths = [])],
      ["read_only_root", (c) => (c.HostConfig.ReadonlyRootfs = false)],
      ["network", (c) => (c.HostConfig.NetworkMode = "host")],
      ["network", (c) => (c.NetworkSettings.Networks.bridge = {})],
      ["network", (c) => (c.HostConfig.ExtraHosts = ["host.docker.internal:host-gateway"])],
      ["namespaces", (c) => (c.HostConfig.PidMode = "host")],
      ["devices", (c) => c.HostConfig.Devices.push({ PathOnHost: "/dev/kvm" })],
      ["mounts", (c) => c.Mounts.push({ Type: "bind", Name: "", Destination: "/var/run/docker.sock", RW: true })],
      ["mounts", (c) => (c.Mounts[0]!.Name = "postgres-data")],
      ["mounts", (c) => (c.HostConfig.Binds = ["/:/host"])],
      ["limits", (c) => (c.HostConfig.Memory = 0)],
      ["limits", (c) => (c.HostConfig.PidsLimit = 0)],
    ];
    for (const [fault, change] of changes) {
      const container = inspected();
      change(container);
      expect(containerFaults(container, spec), String(change)).toEqual([fault]);
    }
    expect(containerFaults({}, spec)).toEqual(["unreadable"]);
  });

  it("is started with nothing of the host, and not at all when it would need a network", () => {
    const args = createArgs(spec, "name", {}).join(" ");
    expect(args).not.toMatch(/docker\.sock|type=bind|--privileged|--cap-add|unconfined|--publish/);
    const browser = workerSpec({ profile: "browser", image: IMAGE, sessionId: "s" });
    expect(() => createArgs(browser, "name", {})).toThrow();
  });

  it("is not replaced by anything when there is no Docker", async () => {
    const w = await world();
    await w.submit("t");
    const sandboxes = new DockerSandboxHost({
      docker: new DockerCli({ bin: "/nonexistent/docker" }),
      image: IMAGE,
      installationId: "test",
      isolationKey,
      authority: w.authority,
      identityFor: async () => w.worker,
      clock,
    });
    const tool = { name: "tool", handles: ["file.write"] as const, argv: () => ["true"] };
    const answer = await runInSandbox(w.store, sandboxes, tool, "s", "t", { clock, actor: w.system });
    expect(answer).toEqual({ ok: false, code: "sandbox_unavailable" });
    expect((await w.task("t"))?.status).toBe("queued");
    expect((await w.store.listAudit("s")).at(-1)).toMatchObject({ detail: { code: "sandbox_unavailable" } });
  });
});
