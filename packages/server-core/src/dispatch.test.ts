import { describe, it, expect } from "vitest";
import {
  InMemorySessionStore,
  dispatch,
  openSession,
  runTask,
  type Actor,
  type RunningTask,
  type ServerAction,
  type TaskExecutor,
  type TaskOutcome,
} from "./index";

const now = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const agent: Actor = { kind: "agent", id: "agent" };
const system: Actor = { kind: "system", id: "runner" };
const host = { clock: () => now, actor: system };

const READ: ServerAction = { kind: "file.read", path: "a.md" };
const DELETE: ServerAction = { kind: "file.delete", path: "a.md" };

class FakeExecutor implements TaskExecutor {
  readonly handles = ["file.read", "file.delete"] as const;
  readonly ran: string[] = [];
  constructor(private readonly answer: (task: RunningTask) => Promise<TaskOutcome> = async () => ({ ok: true })) {}
  execute(task: RunningTask): Promise<TaskOutcome> {
    this.ran.push(task.id);
    return this.answer(task);
  }
  async cancel(): Promise<void> {}
}

async function ready() {
  const store = new InMemorySessionStore();
  await openSession(store, { sessionId: "s" }, { now, actor: owner });
  const send = (actor: Actor, command: unknown) => dispatch(store, "s", command, { now, actor });
  await send(system, { type: "session.ready" });
  const submit = (taskId: string, action: ServerAction) =>
    send(agent, { type: "task.submit", taskId, action, reasonSummary: "because" });
  const status = async (taskId: string) => (await store.load("s"))?.tasks.find((t) => t.id === taskId)?.status;
  return { store, send, submit, status };
}

describe("a stranger who asks many times at once", () => {
  it("hears the same as from a session that is not there", async () => {
    const { store } = await ready();
    const stranger: Actor = { kind: "user", id: "stranger" };
    const answers = await Promise.all(Array.from({ length: 30 }, () => dispatch(store, "s", { type: "session.pause" }, { now, actor: stranger })));
    expect(new Set(answers.map((a) => (a.ok ? "ok" : a.code)))).toEqual(new Set(["not_owner"]));
  });
});

describe("running a task", () => {
  it("never reaches the executor without an approval", async () => {
    const { store, send, submit, status } = await ready();
    const executor = new FakeExecutor();
    await submit("t", DELETE);
    expect(await runTask(store, executor, "s", "t", host)).toEqual({ ok: false, code: "approval_required" });
    expect(executor.ran).toEqual([]);
    expect((await store.listAudit("s")).at(-1)?.kind).toBe("command.refused");

    await send(owner, { type: "approval.approve", taskId: "t" });
    expect((await runTask(store, executor, "s", "t", host)).ok).toBe(true);
    expect(executor.ran).toEqual(["t"]);
    expect(await status("t")).toBe("succeeded");
  });

  it("has saved that the task is running before the executor is called", async () => {
    const { store, submit, status } = await ready();
    let seen: string | undefined;
    await submit("t", READ);
    await runTask(store, new FakeExecutor(async () => ((seen = await status("t")), { ok: true })), "s", "t", host);
    expect(seen).toBe("running");
  });

  it("runs once when two runners pick it up together", async () => {
    const { store, submit } = await ready();
    const executor = new FakeExecutor();
    await submit("t", READ);
    const results = await Promise.all([runTask(store, executor, "s", "t", host), runTask(store, executor, "s", "t", host)]);
    expect(executor.ran).toEqual(["t"]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("ends as failed when the executor throws, answers unusably or does not exist", async () => {
    const { store, submit, status } = await ready();
    await submit("throws", READ);
    await submit("bad-name", READ);
    await submit("unhandled", { kind: "browser.read" });
    await runTask(store, new FakeExecutor(async () => Promise.reject(new Error("disk full"))), "s", "throws", host);
    await runTask(store, new FakeExecutor(async () => ({ ok: true, outputRef: "x".repeat(500) })), "s", "bad-name", host);
    const executor = new FakeExecutor();
    await runTask(store, executor, "s", "unhandled", host);
    expect(await status("throws")).toBe("failed");
    expect(await status("bad-name")).toBe("failed");
    expect(await status("unhandled")).toBe("failed");
    expect(executor.ran).toEqual([]);
  });

  it("does not turn a task cancelled half way into a success", async () => {
    const { store, send, submit, status } = await ready();
    await submit("t", READ);
    const executor = new FakeExecutor(async () => {
      await send(owner, { type: "task.cancel", taskId: "t" });
      return { ok: true };
    });
    expect(await runTask(store, executor, "s", "t", host)).toEqual({ ok: false, code: "wrong_task_status" });
    expect(await status("t")).toBe("cancelled");
  });
});

describe("saving", () => {
  it("keeps the trail and the state in step", async () => {
    const { store, submit } = await ready();
    await submit("t", READ);
    const audit = await store.listAudit("s");
    expect(audit).toHaveLength((await store.load("s"))!.auditSeq);
    expect(audit.map((r) => r.detail.seq)).toEqual(audit.map((_, i) => i + 1));
  });

  it("refuses a change that arrives without its records", async () => {
    const { store } = await ready();
    const state = (await store.load("s"))!;
    state.session.status = "stopped";
    await expect(store.commit({ expectedSeq: state.auditSeq, state, audit: [] })).rejects.toThrow();
    expect((await store.load("s"))?.session.status).toBe("ready");
  });

  it("hands out copies", async () => {
    const { store } = await ready();
    (await store.load("s"))!.session.status = "stopped";
    (await store.listAudit("s"))[0]!.kind = "edited";
    expect((await store.load("s"))?.session.status).toBe("ready");
    expect((await store.listAudit("s"))[0]?.kind).toBe("session.created");
  });

  it("gives up with a conflict when it keeps losing the race", async () => {
    const { store } = await ready();
    store.commit = async () => false;
    expect(await dispatch(store, "s", { type: "session.pause" }, { now, actor: owner })).toEqual({ ok: false, code: "conflict" });
  });

  it("does not open a session twice, or act on one that is not there", async () => {
    const { store } = await ready();
    expect(await openSession(store, { sessionId: "s" }, { now, actor: owner })).toEqual({ ok: false, code: "session_exists" });
    expect(await dispatch(store, "nope", { type: "session.pause" }, { now, actor: owner })).toEqual({ ok: false, code: "session_not_found" });
  });
});
