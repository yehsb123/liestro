import { createSecretKey, randomBytes, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import {
  APPROVAL_TTL_MS,
  BrowserPluginExecutor,
  EncryptedSecretBroker,
  ExecutionAuthority,
  GRANT_TTL_MS,
  InMemoryGrantLedger,
  InMemorySecretVault,
  InMemorySessionStore,
  MAX_ISOLATION_PROOF_TTL_MS,
  SecretValue,
  approvalDigest,
  authenticate,
  decisionDigest,
  dispatch,
  openSession,
  repeatsUnknownOutcome,
  runTask,
  signIdentity,
  signIsolation,
  startBlockedBy,
  workerSpec,
  type Actor,
  type BrowserPlugin,
  type BrowserPluginManifest,
  type BrowserRequest,
  type ExecutionGrant,
  type IdentityClaims,
  type IsolationReport,
  type RunningTask,
  type SecretScope,
  type ServerAction,
  type SessionState,
  type TaskExecutor,
  type TaskOutcome,
  type WorkerIdentity,
} from "./index";
import { allowTestDoubles } from "./test-doubles";

// everything in this file runs against the rules as they are outside the tests
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

const START = Date.parse("2026-12-24T00:00:00.000Z");
const at = (ms = 0) => new Date(START + ms).toISOString();
const HOUR = 60 * 60 * 1_000;
const ORIGIN = "https://mail.example.com";
const PLAIN = "hunter2-correct-horse";
const IMAGE = `ghcr.io/example/worker@sha256:${"a".repeat(64)}`;

const CLICK: ServerAction = { kind: "browser.click", element: "send-button" };
const FILL: ServerAction = { kind: "browser.fill_credential", element: "password", credentialRef: "mail" };
const DELETE: ServerAction = { kind: "file.delete", path: "a.md" };
const WRITE: ServerAction = { kind: "file.write", path: "a.md", text: "hello" };
const READ: ServerAction = { kind: "file.read", path: "a.md" };

const newKey = (): KeyObject => createSecretKey(randomBytes(32));
const keys = { user: newKey(), agent: newKey(), system: newKey(), worker: newKey() };
const isolationKey = newKey();

function claims(kind: IdentityClaims["kind"], id: string, more: Partial<IdentityClaims> = {}): IdentityClaims {
  const session = kind === "agent" || kind === "worker" ? { sessionId: "s" } : {};
  return { kind, id, credentialId: `${kind}-${id}`, issuedAt: at(), expiresAt: at(HOUR), ...session, ...more };
}

const login = (credential: unknown, now = at(), revoked: string[] = []) =>
  authenticate(credential, { keys, isRevoked: async (id) => revoked.includes(id) }, now);

async function actorOf(kind: "user" | "agent" | "system", id: string, more: Partial<IdentityClaims> = {}): Promise<Actor> {
  const result = await login(signIdentity(claims(kind, id, more), keys));
  if (!result.ok || result.kind !== "actor") throw new Error("no actor");
  return result.actor;
}

async function workerOf(id: string, more: Partial<IdentityClaims> = {}): Promise<WorkerIdentity> {
  const result = await login(signIdentity(claims("worker", id, more), keys));
  if (!result.ok || result.kind !== "worker") throw new Error("no worker");
  return result.worker;
}

function report(profile: "browser" | "code", more: Partial<IsolationReport> = {}): IsolationReport {
  return {
    workerId: "w1",
    sessionId: "s",
    tool: "tool-1",
    spec: workerSpec({ profile, image: IMAGE, sessionId: "s" }),
    observedAt: at(),
    expiresAt: at(MAX_ISOLATION_PROOF_TTL_MS),
    ...more,
  };
}

/** One session of `owner`, one worker, and a clock the test moves. */
async function world(level: 2 | 3 = 2) {
  let ms = 0;
  const clock = () => at(ms);
  const store = new InMemorySessionStore();
  const ledger = new InMemoryGrantLedger();
  const authority = new ExecutionAuthority({ grantKey: newKey(), isolationKey, ledger, sessions: store, clock });
  const owner = await actorOf("user", "owner");
  const agent = await actorOf("agent", "agent");
  const system = await actorOf("system", "runner");
  const worker = await workerOf("w1");

  await openSession(store, { sessionId: "s", autonomyLevel: level }, { now: clock(), actor: owner });
  /** The refusal code, or "ok". */
  const send = async (actor: Actor, command: unknown): Promise<string> => {
    const result = await dispatch(store, "s", command, { now: clock(), actor });
    return result.ok ? "ok" : result.code;
  };
  await send(system, { type: "session.ready" });

  const submit = (taskId: string, action: ServerAction, by = agent) =>
    send(by, { type: "task.submit", taskId, action, reasonSummary: "because" });
  const approve = (taskId: string, by = owner) => send(by, { type: "approval.approve", taskId });
  const start = (taskId: string) => send(system, { type: "task.start", taskId });
  const run = async (executor: TaskExecutor, taskId: string): Promise<string> => {
    const result = await runTask(store, executor, "s", taskId, { clock, actor: system, authority });
    return result.ok ? "ok" : result.code;
  };
  const state = async (): Promise<SessionState> => (await store.load("s"))!;
  const task = async (taskId: string) => (await state()).tasks.find((t) => t.id === taskId);
  return {
    store, ledger, authority, owner, agent, system, worker, clock,
    send, submit, approve, start, run, state, task,
    wait: (by: number) => void (ms += by),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Stands for an isolated worker: it redeems its grant and only then does anything. */
class IsolatedExecutor implements TaskExecutor {
  readonly handles = ["file.read", "file.write", "file.delete"] as const;
  readonly cancelEndsWorker = true; // as with a real sandbox
  readonly did: ServerAction[] = [];
  readonly refusals: string[] = [];
  constructor(
    private readonly w: World,
    private readonly answer: () => Promise<TaskOutcome> = async () => ({ ok: true }),
    readonly isolation = signIsolation(report("code"), isolationKey),
  ) {}
  async execute(_task: RunningTask, grant?: ExecutionGrant): Promise<TaskOutcome> {
    const redeemed = await this.w.authority.redeem(grant, this.w.worker);
    if (!redeemed.ok) {
      this.refusals.push(redeemed.code);
      return { ok: false, message: redeemed.code };
    }
    this.did.push(redeemed.task.action);
    return this.answer();
  }
  async cancel(): Promise<void> {}
}

/** Issue a grant for a risky task that was approved and started. */
async function granted(w: World, taskId = "t"): Promise<ExecutionGrant> {
  await w.submit(taskId, DELETE);
  await w.approve(taskId);
  await w.start(taskId);
  const issued = await w.authority.issue({ sessionId: "s", taskId, isolation: signIsolation(report("code"), isolationKey) });
  if (!issued.ok) throw new Error(issued.code);
  return issued.grant;
}

const codeOf = (result: { ok: true } | { ok: false; code: string }) => (result.ok ? "ok" : result.code);

describe("a forged identity", () => {
  it("is turned away when a claim was changed or another kind's key signed it", async () => {
    const signed = signIdentity(claims("agent", "agent"), keys);
    const refused = { ok: false, code: "unauthenticated" };
    expect(await login({ ...signed, claims: { ...signed.claims, kind: "user", id: "owner" } })).toEqual(refused);
    expect(await login({ ...signed, claims: { ...signed.claims, id: "other" } })).toEqual(refused);
    expect(await login(signIdentity(claims("user", "owner"), { ...keys, user: keys.worker }))).toEqual(refused);
    expect(await login({ kind: "user", id: "owner" })).toEqual(refused);
    // a role sent next to a good credential is not ignored, the whole thing is refused
    expect(await login({ ...signed, role: "user" })).toEqual(refused);
  });

  it("is turned away when it is expired, revoked, not valid yet or made out for too long", async () => {
    const signed = signIdentity(claims("user", "owner"), keys);
    expect((await login(signed)).ok).toBe(true);
    expect(await login(signed, at(HOUR))).toEqual({ ok: false, code: "identity_expired" });
    expect(await login(signed, at(), ["user-owner"])).toEqual({ ok: false, code: "unauthenticated" });
    expect(await login(signed, at(-60_000))).toEqual({ ok: false, code: "unauthenticated" });
    const endless = signIdentity(claims("user", "owner", { expiresAt: at(1_000 * HOUR) }), keys);
    expect(await login(endless)).toEqual({ ok: false, code: "unauthenticated" });
  });

  it("is not what a person has whose credential was issued just before the clock was set back", async () => {
    const signed = signIdentity(claims("user", "owner"), keys);
    expect(await login(signed, at(-4))).toMatchObject({ ok: true });
    expect(await login(signed, at(-5_000))).toMatchObject({ ok: true });
    expect(await login(signed, at(-5_001))).toEqual({ ok: false, code: "unauthenticated" });
    // the margin does not reach a credential that was withdrawn
    expect(await login(signed, at(-4), ["user-owner"])).toEqual({ ok: false, code: "unauthenticated" });
  });

  it("changes nothing and writes nothing when an actor was written by hand", async () => {
    const w = await world();
    await w.submit("t", DELETE);
    const before = await w.state();
    expect(await w.approve("t", { kind: "user", id: "owner" })).toBe("unauthenticated");
    expect(await w.approve("t", { ...w.owner })).toBe("unauthenticated"); // a copy is not the original
    expect(await w.state()).toEqual(before);
    expect(await openSession(w.store, { sessionId: "x" }, { now: at(), actor: { kind: "user", id: "owner" } })).toEqual({
      ok: false,
      code: "unauthenticated",
    });
  });

  it("does not outlive its credential", async () => {
    const w = await world();
    w.wait(HOUR);
    expect(await w.send(w.owner, { type: "session.pause" })).toBe("identity_expired");
    expect((await w.state()).session.status).toBe("ready");
  });

  it("cannot be put into a command", async () => {
    const w = await world();
    await w.submit("t", DELETE);
    expect(await w.send(w.agent, { type: "approval.approve", taskId: "t", actor: { kind: "user", id: "owner" } })).toBe("invalid_command");
    expect(await w.approve("t", w.agent)).toBe("actor_not_allowed");
  });

  it("does not make a worker into an actor, or an actor into a worker", async () => {
    const w = await world();
    const grant = await granted(w);
    expect(await w.approve("t", w.worker as unknown as Actor)).toBe("unauthenticated");
    expect(codeOf(await w.authority.redeem(grant, w.system as unknown as WorkerIdentity))).toBe("unauthenticated");
    expect(codeOf(await w.authority.redeem(grant, { workerId: "w1", sessionId: "s" }))).toBe("unauthenticated");
  });
});

describe("somebody else's session", () => {
  it("cannot be used by another person, and the attempt is on the record", async () => {
    const w = await world();
    const stranger = await actorOf("user", "stranger");
    await w.submit("t", DELETE);
    expect(await w.approve("t", stranger)).toBe("not_owner");
    expect(await w.send(stranger, { type: "task.cancel", taskId: "t" })).toBe("not_owner");
    expect(await w.submit("mine", READ, stranger)).toBe("not_owner");
    expect((await w.task("t"))?.status).toBe("awaiting_approval");
    expect((await w.store.listAudit("s")).at(-1)).toMatchObject({ kind: "command.refused", detail: { code: "not_owner" } });
  });

  it("cannot be used by the agent of another session", async () => {
    const w = await world();
    const other = await actorOf("agent", "agent", { sessionId: "other" });
    expect(await w.submit("t", READ, other)).toBe("wrong_session");
    expect((await w.state()).tasks).toEqual([]);
  });

  it("does not give up its owner's secrets", async () => {
    const w = await world();
    const broker = brokerFor(w);
    const stranger = await actorOf("user", "stranger");
    const narrow = await actorOf("user", "owner", { sessionId: "s" });
    await broker.store({ ownerId: "owner", ref: "mail", origins: [ORIGIN], value: new SecretValue(PLAIN) }, w.owner);
    for (const by of [stranger, narrow, w.agent, undefined]) {
      await expect(broker.list("owner", by)).rejects.toThrow();
      await expect(broker.remove("owner", "mail", by)).rejects.toThrow();
      await expect(
        broker.store({ ownerId: "owner", ref: "mail", origins: ["https://evil.test"], value: new SecretValue("x") }, by),
      ).rejects.toThrow();
    }
    expect(await broker.list("owner", w.owner)).toHaveLength(1);
  });
});

describe("an approval", () => {
  /** What the engine says to starting `t` after its saved state was edited. */
  async function blockedAfter(change: (s: SessionState) => void): Promise<string | undefined> {
    const w = await world();
    await w.submit("t", DELETE);
    await w.approve("t");
    const state = await w.state();
    expect(startBlockedBy(state, state.tasks[0]!, at())).toBeUndefined();
    change(state);
    return startBlockedBy(state, state.tasks[0]!, at());
  }

  /** Make the approval's own digests fit what was written into it. */
  function reseal(state: SessionState): void {
    const approval = state.approvals[0]!;
    approval.digest = approvalDigest(approval);
    approval.decisionDigest = decisionDigest(approval);
  }

  it("does not cover another target or other arguments", async () => {
    expect(await blockedAfter((s) => (s.tasks[0]!.action = { kind: "file.delete", path: "b.md" }))).toBe("approval_mismatch");
    expect(await blockedAfter((s) => ((s.approvals[0]!.target = "workspace:b.md"), reseal(s)))).toBe("approval_tampered");
    expect(await blockedAfter((s) => ((s.approvals[0]!.argsHash = "0".repeat(64)), reseal(s)))).toBe("approval_tampered");
  });

  it("does not cover another submission, approver or policy", async () => {
    expect(await blockedAfter((s) => (s.tasks[0]!.createdAt = at(1)))).toBe("approval_tampered");
    expect(await blockedAfter((s) => (s.approvals[0]!.decidedBy!.deviceId = "other-phone"))).toBe("approval_tampered");
    expect(await blockedAfter((s) => ((s.approvals[0]!.policyVersion = "0".repeat(64)), reseal(s)))).toBe("approval_policy_changed");
  });

  it("starts nothing once it expired or the owner took it back", async () => {
    const w = await world();
    const executor = new IsolatedExecutor(w);
    await w.submit("late", DELETE);
    await w.approve("late");
    await w.submit("withdrawn", { kind: "file.delete", path: "b.md" });
    await w.approve("withdrawn");
    await w.send(w.owner, { type: "task.cancel", taskId: "withdrawn" });
    expect(await w.run(executor, "withdrawn")).toBe("wrong_task_status");
    // the proof has to be fresh, so that the approval is the only thing that is too old
    w.wait(APPROVAL_TTL_MS);
    const fresh = signIsolation(report("code", { observedAt: w.clock(), expiresAt: at(APPROVAL_TTL_MS + 60_000) }), isolationKey);
    expect(await w.run(new IsolatedExecutor(w, undefined, fresh), "late")).toBe("approval_expired");
    expect(executor.did).toEqual([]);
  });

  it("is good for one run", async () => {
    const w = await world();
    const executor = new IsolatedExecutor(w);
    await w.submit("t", DELETE);
    await w.approve("t");
    expect(await w.run(executor, "t")).toBe("ok");
    expect(await w.run(executor, "t")).toBe("wrong_task_status");
    expect(executor.did).toEqual([DELETE]);
  });

  it("is good for one run when several runners start it at the same moment", async () => {
    const w = await world();
    const executor = new IsolatedExecutor(w);
    await w.submit("t", DELETE);
    await w.approve("t");
    const results = await Promise.all([1, 2, 3, 4].map(() => w.run(executor, "t")));
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(executor.did).toEqual([DELETE]);
  });
});

describe("an execution grant", () => {
  it("is redeemed once, also by two callers at the same moment", async () => {
    const w = await world();
    const grant = await granted(w);
    const answers = await Promise.all([w.authority.redeem(grant, w.worker), w.authority.redeem(grant, w.worker)]);
    expect(answers.map(codeOf).sort()).toEqual(["grant_used", "ok"]);
  });

  it("is given out once per action", async () => {
    const w = await world();
    await granted(w);
    const again = await w.authority.issue({ sessionId: "s", taskId: "t", isolation: signIsolation(report("code"), isolationKey) });
    expect(codeOf(again)).toBe("grant_used");
  });

  it("is worth nothing when changed, expired or revoked", async () => {
    const w = await world();
    const grant = await granted(w);
    const longer = { ...grant, claims: { ...grant.claims, expiresAt: at(HOUR) } };
    expect(codeOf(await w.authority.redeem(longer, w.worker))).toBe("grant_invalid");
    expect(codeOf(await w.authority.redeem(undefined, w.worker))).toBe("grant_invalid");
    w.wait(GRANT_TTL_MS);
    expect(codeOf(await w.authority.redeem(grant, w.worker))).toBe("grant_expired");

    const v = await world();
    const revoked = await granted(v);
    expect(await v.authority.revoke(revoked)).toBe(false);
    expect(codeOf(await v.authority.redeem(revoked, v.worker))).toBe("grant_revoked");
  });

  it("is worth nothing to another worker", async () => {
    const w = await world();
    const grant = await granted(w);
    expect(codeOf(await w.authority.redeem(grant, await workerOf("w2")))).toBe("grant_invalid");
    expect(codeOf(await w.authority.redeem(grant, await workerOf("w1", { sessionId: "other" })))).toBe("grant_invalid");
    expect(codeOf(await w.authority.redeem(grant, w.worker))).toBe("ok"); // the attempts did not spend it
  });

  it("is worth nothing after its task was cancelled", async () => {
    const w = await world();
    const grant = await granted(w);
    await w.send(w.owner, { type: "task.cancel", taskId: "t" });
    expect(codeOf(await w.authority.redeem(grant, w.worker))).toBe("wrong_task_status");
  });
});

class FakePlugin implements BrowserPlugin {
  readonly manifest: BrowserPluginManifest;
  readonly performed: BrowserRequest[] = [];
  readonly typed: string[] = [];
  origin = ORIGIN;
  answer: () => unknown = () => ({ status: "done" });
  constructor(name = "tool-1") {
    this.manifest = { contract: 1, name, version: "0", actions: ["browser.click", "browser.fill_credential"] };
  }
  async currentOrigin(): Promise<string> {
    return this.origin;
  }
  async perform(request: BrowserRequest): Promise<unknown> {
    this.performed.push(request);
    return this.answer();
  }
  async fillSecret(_request: BrowserRequest, _origin: string, secret: SecretValue): Promise<unknown> {
    this.typed.push(secret.reveal());
    return this.answer();
  }
  async cancel(): Promise<void> {}
}

function brokerFor(w: World): EncryptedSecretBroker {
  const key = newKey();
  return new EncryptedSecretBroker({
    vault: new InMemorySecretVault(),
    keys: { currentId: "k", get: () => key },
    sessions: w.store,
    clock: w.clock,
    authority: w.authority,
  });
}

const SCOPE: SecretScope = { tools: ["tool-1"], actions: ["browser.fill_credential"] };

/** An approved credential task, a stored secret and the browser that should type it. */
async function signingIn(scope: SecretScope | undefined = SCOPE, plugin = new FakePlugin()) {
  const w = await world();
  const broker = brokerFor(w);
  await broker.store({ ownerId: "owner", ref: "mail", origins: [ORIGIN], scope, value: new SecretValue(PLAIN) }, w.owner);
  await w.submit("t", FILL);
  await w.approve("t");
  const isolation = signIsolation(report("browser"), isolationKey);
  const executor = new BrowserPluginExecutor("s", plugin, w.store, broker, { authority: w.authority, identity: w.worker, isolation });
  return { w, broker, plugin, executor, isolation };
}

describe("a credential", () => {
  it("is typed for the task, tool, site and use it was saved for", async () => {
    const { w, plugin, executor } = await signingIn();
    expect(await w.run(executor, "t")).toBe("ok");
    expect((await w.task("t"))?.status).toBe("succeeded");
    expect(plugin.typed).toEqual([PLAIN]);
  });

  it("is not lent to a tool outside its scope, or without a scope", async () => {
    const other = await signingIn({ ...SCOPE, tools: ["another-tool"] });
    await other.w.run(other.executor, "t");
    const w = await world();
    const broker = brokerFor(w);
    await broker.store({ ownerId: "owner", ref: "mail", origins: [ORIGIN], value: new SecretValue(PLAIN) }, w.owner);
    await w.submit("t", FILL);
    await w.approve("t");
    const plugin = new FakePlugin();
    const isolation = signIsolation(report("browser"), isolationKey);
    await w.run(new BrowserPluginExecutor("s", plugin, w.store, broker, { authority: w.authority, identity: w.worker, isolation }), "t");

    expect((await other.w.task("t"))?.status).toBe("failed");
    expect((await w.task("t"))?.status).toBe("failed");
    expect([...other.plugin.typed, ...plugin.typed]).toEqual([]);
  });

  it("is not typed on another site", async () => {
    const { w, plugin, executor } = await signingIn();
    plugin.origin = "https://mail.example.com.evil.test";
    await w.run(executor, "t");
    expect((await w.task("t"))?.status).toBe("failed");
    expect(plugin.typed).toEqual([]);
  });

  it("is lent only on a redeemed grant that is still good, and once", async () => {
    const { w, broker, isolation } = await signingIn();
    await w.start("t");
    const issued = await w.authority.issue({ sessionId: "s", taskId: "t", isolation });
    if (!issued.ok) throw new Error(issued.code);
    const { grant } = issued;
    let lent = 0;
    const use = async (more: object) =>
      codeOf(await broker.use({ sessionId: "s", taskId: "t", origin: ORIGIN, ...more }, async () => ((lent += 1), true)));

    expect(await use({})).toBe("not_allowed");
    expect(await use({ grant, worker: w.worker })).toBe("not_allowed"); // not redeemed yet
    expect((await w.authority.redeem(grant, w.worker)).ok).toBe(true);
    expect(await use({ grant })).toBe("not_allowed");
    expect(await use({ grant, worker: await workerOf("w2") })).toBe("not_allowed");
    expect(await use({ grant, worker: w.worker })).toBe("ok");
    expect(await use({ grant, worker: w.worker })).toBe("not_allowed");
    expect(lent).toBe(1);
  });

  it("is not lent after the grant was revoked or ran out", async () => {
    for (const stop of ["revoke", "expire"] as const) {
      const { w, broker, isolation } = await signingIn();
      await w.start("t");
      const issued = await w.authority.issue({ sessionId: "s", taskId: "t", isolation });
      if (!issued.ok) throw new Error(issued.code);
      await w.authority.redeem(issued.grant, w.worker);
      if (stop === "revoke") await w.authority.revoke(issued.grant);
      else w.wait(GRANT_TTL_MS);
      const request = { sessionId: "s", taskId: "t", origin: ORIGIN, grant: issued.grant, worker: w.worker };
      expect(await broker.use(request, async () => true), stop).toEqual({ ok: false, code: "not_allowed" });
    }
  });

  it("stays out of the state and the trail when the plugin leaks it into an error or an answer", async () => {
    const leaks = [
      () => {
        throw new Error(`could not type ${PLAIN}`);
      },
      () => ({ status: "done", outputRef: PLAIN }),
      () => ({ status: "failed", reason: PLAIN }),
    ];
    for (const leak of leaks) {
      const { w, plugin, executor } = await signingIn();
      plugin.answer = leak;
      await w.run(executor, "t");
      expect(plugin.typed).toEqual([PLAIN]);
      expect(JSON.stringify([await w.state(), await w.store.listAuditChain("s")])).not.toContain(PLAIN);
    }
  });
});

describe("an executor that is not isolated", () => {
  it("is never called, whatever is wrong with its proof", async () => {
    const good = report("code");
    const spec = good.spec;
    const socket = { type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" };
    const sharedVolume = { type: "volume" as const, volume: "postgres-data", target: "/workspace", readOnly: false };
    const proofs: [string, unknown][] = [
      ["missing", undefined],
      ["signed by somebody else", signIsolation(good, newKey())],
      ["changed after signing", { ...signIsolation(good, isolationKey), report: { ...good, workerId: "w2" } }],
      ["another session's", signIsolation(report("code", { sessionId: "other" }), isolationKey)],
      ["another profile's", signIsolation(report("browser"), isolationKey)],
      ["too old", signIsolation(report("code", { observedAt: at(-2_000), expiresAt: at(-1_000) }), isolationKey)],
      ["good for too long", signIsolation(report("code", { expiresAt: at(HOUR) }), isolationKey)],
      ["the Docker socket", signIsolation({ ...good, spec: { ...spec, mounts: [socket] } } as unknown as IsolationReport, isolationKey)],
      ["the database's volume", signIsolation({ ...good, spec: { ...spec, mounts: [sharedVolume] } }, isolationKey)],
      ["a network", signIsolation({ ...good, spec: { ...spec, network: "proxy-only" } }, isolationKey)],
      ["privileged", signIsolation({ ...good, spec: { ...spec, privileged: true } } as unknown as IsolationReport, isolationKey)],
    ];
    for (const [name, proof] of proofs) {
      const w = await world();
      await w.submit("t", DELETE);
      await w.approve("t");
      let called = false;
      const executor = {
        handles: ["file.delete"],
        isolation: proof,
        execute: async () => ((called = true), { ok: true }),
        cancel: async () => {},
      } as unknown as TaskExecutor;
      expect(await w.run(executor, "t"), name).toBe("executor_not_isolated");
      expect(called, name).toBe(false);
      expect((await w.task("t"))?.status, name).toBe("queued");
      expect((await w.store.listAudit("s")).at(-1)?.detail.code, name).toBe("executor_not_isolated");
    }
  });

  it("does not run without an authority, so a mock works in tests only", async () => {
    const w = await world();
    await w.submit("t", READ);
    const executor = new IsolatedExecutor(w);
    const result = await runTask(w.store, executor, "s", "t", { clock: w.clock, actor: w.system });
    expect(result).toEqual({ ok: false, code: "executor_not_isolated" });
    expect(executor.did).toEqual([]);

    const plugin = new FakePlugin();
    await w.submit("click", CLICK);
    await w.approve("click");
    await w.start("click");
    const answer = await new BrowserPluginExecutor("s", plugin, w.store).request({ sessionId: "s", taskId: "click", action: CLICK });
    expect(answer).toEqual({ ok: false, message: "browser request refused: executor_not_isolated" });
    expect(plugin.performed).toEqual([]);
  });

  it("does not get a success on the record without having redeemed its grant", async () => {
    const w = await world();
    await w.submit("t", DELETE);
    await w.approve("t");
    const executor: TaskExecutor = {
      handles: ["file.delete"],
      isolation: signIsolation(report("code"), isolationKey),
      execute: async () => ({ ok: true }),
      cancel: async () => {},
    };
    await w.run(executor, "t");
    expect(await w.task("t")).toMatchObject({ status: "failed", outcomeUnknown: true });
  });

  it("does not run a plugin that is not the tool installed in the worker", async () => {
    const { w, plugin, executor } = await signingIn(SCOPE, new FakePlugin("something-else"));
    await w.run(executor, "t");
    expect((await w.task("t"))?.status).toBe("failed");
    expect(plugin.typed).toEqual([]);
  });

  it("cannot reach the test switch through the package", async () => {
    const exported = Object.keys(await import("./index"));
    expect(exported).not.toContain("allowTestDoubles");
    expect(exported).not.toContain("testDoublesAllowed");
  });
});

describe("a check that fails", () => {
  it("stops the task when the start cannot be written to the trail", async () => {
    const w = await world();
    const executor = new IsolatedExecutor(w);
    await w.submit("t", DELETE);
    await w.approve("t");
    w.store.commit = async () => Promise.reject(new Error("audit disk full"));
    expect(await w.run(executor, "t")).toBe("check_failed");
    expect(executor.did).toEqual([]);
    expect((await w.task("t"))?.status).toBe("queued");
  });

  it("stops the task when the policy forbids its action after it was queued", async () => {
    const w = await world();
    await w.submit("t", { kind: "browser.open", url: "https://example.com/" });
    await w.approve("t");
    const state = await w.state();
    state.tasks[0]!.action = { kind: "browser.open", url: "http://169.254.169.254/" };
    expect(startBlockedBy(state, state.tasks[0]!, at())).toBe("policy_denied");
  });

  it("stops the worker when the session or the ledger cannot be read", async () => {
    const w = await world();
    const grant = await granted(w);
    const redeem = w.ledger.redeem.bind(w.ledger);
    w.ledger.redeem = async () => Promise.reject(new Error("down"));
    expect(codeOf(await w.authority.redeem(grant, w.worker))).toBe("check_failed");
    w.ledger.redeem = redeem;
    w.store.load = async () => Promise.reject(new Error("down"));
    expect(codeOf(await w.authority.redeem(grant, w.worker))).toBe("check_failed");
  });

  it("stops everything when nobody can say whether a credential was revoked", async () => {
    const signed = signIdentity(claims("user", "owner"), keys);
    const isRevoked = async () => Promise.reject(new Error("down"));
    await expect(authenticate(signed, { keys, isRevoked }, at())).rejects.toThrow();
  });
});

describe("an outcome nobody knows", () => {
  it("is not repeated by the agent, and may be by the owner", async () => {
    const w = await world(3);
    const failing = new IsolatedExecutor(w, async () => Promise.reject(new Error("connection lost")));
    await w.submit("first", WRITE);
    await w.run(failing, "first");
    expect(await w.task("first")).toMatchObject({ status: "failed", outcomeUnknown: true });

    expect(await w.submit("again", WRITE)).toBe("outcome_unknown");
    expect(await w.submit("different", { ...WRITE, text: "other" } as ServerAction)).toBe("ok");
    expect(await w.submit("by-owner", WRITE, w.owner)).toBe("ok");
    expect(await w.run(new IsolatedExecutor(w), "by-owner")).toBe("ok");
    expect(await w.submit("settled", WRITE)).toBe("ok");
  });

  it("keeps nobody from running code again, once the run that was cut off has ended", async () => {
    const w = await world(3);
    const run = { kind: "code.run", workspace: "app", instruction: "run main.mjs" } as ServerAction;
    await w.submit("first", run);
    await w.approve("first");
    const state = structuredClone(await w.state());
    const again = { id: "again", action: run, submittedBy: state.tasks[0]!.submittedBy };
    state.tasks[0]!.status = "running";
    expect(repeatsUnknownOutcome(state, again)).toBe(true); // it may still be at work in that folder

    const cutOff = new IsolatedExecutor(w, async () => ({ ok: false, message: "cut off", unknown: true }));
    await w.run(Object.assign(cutOff, { handles: ["code.run"] as const }), "first");
    expect(await w.task("first")).toMatchObject({ status: "failed", outcomeUnknown: true });
    expect(await w.submit("again", run)).toBe("ok");
    expect((await w.task("again"))?.status).toBe("awaiting_approval");
  });

  it("also stops a copy that was already waiting in the queue", async () => {
    const w = await world(3);
    await w.submit("first", WRITE);
    await w.submit("copy", WRITE);
    await w.run(new IsolatedExecutor(w, async () => ({ ok: false, message: "timeout", unknown: true })), "first");
    const executor = new IsolatedExecutor(w);
    expect(await w.run(executor, "copy")).toBe("outcome_unknown");
    expect(executor.did).toEqual([]);
  });

  it("stays blocked when the result could not be saved", async () => {
    const w = await world(3);
    await w.submit("first", WRITE);
    const commit = w.store.commit.bind(w.store);
    const executor = new IsolatedExecutor(w, async () => {
      w.store.commit = async () => Promise.reject(new Error("database gone"));
      return { ok: true };
    });
    expect(await w.run(executor, "first")).toBe("check_failed");
    w.store.commit = commit;
    expect((await w.task("first"))?.status).toBe("running");
    expect(await w.run(executor, "first")).toBe("wrong_task_status");
    expect(await w.submit("again", WRITE)).toBe("outcome_unknown");
    expect(executor.did).toEqual([WRITE]);
  });

  it("is what a risky task cancelled half way ends with", async () => {
    const w = await world();
    await granted(w);
    await w.send(w.owner, { type: "task.cancel", taskId: "t" });
    expect(await w.task("t")).toMatchObject({ status: "cancelled", outcomeUnknown: true });
    expect(await w.submit("again", DELETE)).toBe("outcome_unknown");
  });

  it("does not hold up a read, or a failure where nothing was done", async () => {
    const w = await world(3);
    await w.submit("read", READ);
    await w.run(new IsolatedExecutor(w, async () => Promise.reject(new Error("lost"))), "read");
    expect(await w.submit("read-again", READ)).toBe("ok");
    await w.submit("write", WRITE);
    await w.run(new IsolatedExecutor(w, async () => ({ ok: false, message: "no such folder" })), "write");
    expect(await w.submit("write-again", WRITE)).toBe("ok");
  });
});
