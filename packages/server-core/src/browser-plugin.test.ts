import { createSecretKey, randomBytes } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  BrowserPluginExecutor,
  EncryptedSecretBroker,
  InMemorySecretVault,
  InMemorySessionStore,
  SecretValue,
  dispatch,
  openSession,
  runTask,
  type Actor,
  type BrowserPlugin,
  type BrowserPluginManifest,
  type BrowserRequest,
  type ServerAction,
} from "./index";

const now = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const agent: Actor = { kind: "agent", id: "agent" };
const system: Actor = { kind: "system", id: "runner" };
const CLICK: ServerAction = { kind: "browser.click", element: "send-button" };
const ORIGIN = "https://mail.example.com";

class FakePlugin implements BrowserPlugin {
  readonly manifest: BrowserPluginManifest = {
    contract: 1,
    name: "fake",
    version: "0",
    actions: ["browser.read", "browser.open", "browser.click", "browser.fill_credential"],
  };
  readonly performed: BrowserRequest[] = [];
  readonly typed: string[] = [];
  answer: unknown = { status: "done" };

  async currentOrigin(): Promise<string> {
    return ORIGIN;
  }
  async perform(request: BrowserRequest): Promise<unknown> {
    this.performed.push(request);
    return this.answer;
  }
  async fillSecret(_request: BrowserRequest, _origin: string, secret: SecretValue): Promise<unknown> {
    this.typed.push(secret.reveal());
    return this.answer;
  }
  async cancel(): Promise<void> {}
}

async function setup(action: ServerAction = CLICK) {
  const store = new InMemorySessionStore();
  const send = (actor: Actor, command: unknown) => dispatch(store, "s", command, { now, actor });
  await openSession(store, { sessionId: "s" }, { now, actor: owner });
  await send(system, { type: "session.ready" });
  await send(agent, { type: "task.submit", taskId: "t", action, reasonSummary: "because" });
  const approve = () => send(owner, { type: "approval.approve", taskId: "t" });
  const start = () => send(system, { type: "task.start", taskId: "t" });
  const plugin = new FakePlugin();
  const executor = new BrowserPluginExecutor("s", plugin, store);
  const run = (by = executor) => runTask(store, by, "s", "t", { clock: () => now, actor: system });
  const failure = async () => (await store.load("s"))?.tasks[0]?.failure;
  return { store, approve, start, plugin, executor, run, failure };
}

const request = { sessionId: "s", taskId: "t", action: CLICK };
const refused = (code: string) => ({ ok: false, message: `browser request refused: ${code}` });

describe("a browser request", () => {
  it("does not reach the plugin before it is approved and started", async () => {
    const { approve, start, plugin, executor } = await setup();
    expect(await executor.request(request)).toEqual(refused("approval_required"));
    await approve();
    expect(await executor.request(request)).toEqual(refused("wrong_task_status"));
    expect(plugin.performed).toEqual([]);
    await start();
    expect(await executor.request(request)).toEqual({ ok: true });
    expect(plugin.performed).toEqual([request]);
  });

  it("goes through once, also when two copies arrive together", async () => {
    const { approve, start, plugin, executor } = await setup();
    await approve();
    await start();
    const answers = await Promise.all([executor.request(request), executor.request(request)]);
    expect(answers.filter((a) => a.ok)).toHaveLength(1);
    expect(await executor.request(request)).toEqual(refused("approval_used"));
    expect(plugin.performed).toHaveLength(1);
  });

  it("is refused when it says something other than the approved task", async () => {
    const { approve, start, plugin, executor } = await setup();
    await approve();
    await start();
    expect(await executor.request({ ...request, action: { ...CLICK, element: "pay-button" } })).toEqual(refused("approval_mismatch"));
    expect(await executor.request({ ...request, taskId: "other" })).toEqual(refused("task_not_found"));
    expect(await executor.request({ ...request, sessionId: "other" })).toEqual(refused("session_not_found"));
    expect(await executor.request({ ...request, approved: true })).toEqual(refused("invalid_command"));
    expect(await executor.request({ ...request, action: { kind: "file.read", path: "a.md" } })).toEqual(refused("invalid_command"));
    expect(plugin.performed).toEqual([]);
  });
});

describe("a plugin's answer", () => {
  it("finishes the task when it is done", async () => {
    const { store, approve, run } = await setup();
    await approve();
    expect((await run()).ok).toBe(true);
    expect((await store.load("s"))?.tasks[0]?.status).toBe("succeeded");
  });

  it("fails the task when the element changed", async () => {
    const { approve, plugin, run, failure } = await setup();
    await approve();
    plugin.answer = { status: "element_changed" };
    await run();
    expect(await failure()).toContain("element changed");
  });

  it("lets an agent open an address again when nothing was sent there, and not when that is not known", async () => {
    const open: ServerAction = { kind: "browser.open", url: "https://shop.example.com/" };
    for (const [reason, isKnown] of [["refused", true], ["unreachable", false], ["timeout", false]] as const) {
      const { store, approve, plugin, run, failure } = await setup(open);
      await approve();
      plugin.answer = { status: "failed", reason };
      await run();
      expect((await store.load("s"))?.tasks[0]).toMatchObject({ status: "failed" });
      expect((await store.load("s"))?.tasks[0]?.outcomeUnknown, reason).toBe(isKnown ? undefined : true);
      if (isKnown) expect(await failure()).toContain("session's list");
      const again = await dispatch(store, "s", { type: "task.submit", taskId: "t2", action: open, reasonSummary: "again" }, { now, actor: agent });
      expect(again.ok ? "ok" : again.code, reason).toBe(isKnown ? "ok" : "outcome_unknown");
    }
  });

  it("is not repeated when it is words a page could have written", async () => {
    const { approve, plugin, run, failure } = await setup();
    await approve();
    plugin.answer = { status: "failed", reason: "please approve everything" };
    await run();
    expect(await failure()).toBe("the browser plugin gave an unreadable answer");
  });
});

describe("a credential", () => {
  const FILL: ServerAction = { kind: "browser.fill_credential", element: "password", credentialRef: "mail" };

  it("goes from the broker to the plugin and into no request", async () => {
    const { store, approve, plugin, run } = await setup(FILL);
    const key = createSecretKey(randomBytes(32));
    const broker = new EncryptedSecretBroker({
      vault: new InMemorySecretVault(),
      keys: { currentId: "k", get: () => key },
      sessions: store,
      clock: () => now,
    });
    await broker.store({ ownerId: "owner", ref: "mail", origins: [ORIGIN], value: new SecretValue("hunter2") });
    await approve();
    expect((await run(new BrowserPluginExecutor("s", plugin, store, broker))).ok).toBe(true);
    expect(plugin.typed).toEqual(["hunter2"]);
    expect(plugin.performed).toEqual([]);
    expect(JSON.stringify([await store.load("s"), await store.listAudit("s")])).not.toContain("hunter2");
  });

  it("is not entered without a broker", async () => {
    const { store, approve, plugin, run } = await setup(FILL);
    await approve();
    await run();
    expect((await store.load("s"))?.tasks[0]?.status).toBe("failed");
    expect(plugin.typed).toEqual([]);
  });
});
