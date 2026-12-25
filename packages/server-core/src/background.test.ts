import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemorySessionStore,
  JsonFiles,
  Schedule,
  createSchedule,
  createTaskPump,
  dispatch,
  nextRun,
  openSession,
  runAgents,
  runDueSchedules,
  sweepSessions,
  type Actor,
  type Planner,
} from "./index";
import { until } from "./integration/world";

// What goes on without anybody asking: the queue, the agents and the schedules.

const START = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const system: Actor = { kind: "system", id: "runner" };
const agentFor = async (_sessionId: string, id: string): Promise<Actor> => ({ kind: "agent", id });
const READ = { kind: "file.read", path: "a" };

async function setup() {
  let now = START;
  const store = new InMemorySessionStore();
  const send = (actor: Actor, command: unknown) => dispatch(store, "s", command, { now, actor });
  await openSession(store, { sessionId: "s" }, { now, actor: owner });
  await send(system, { type: "session.ready" });
  const submit = (id: string, taskId: string, action: unknown = READ) =>
    send({ kind: "agent", id }, { type: "task.submit", taskId, action, reasonSummary: "because" });
  const tasks = async () => (await store.load("s"))?.tasks ?? [];
  return { store, send, submit, tasks, clock: () => now, setNow: (to: string) => void (now = to) };
}

describe("the task pump", () => {
  it("runs one agent's tasks in order, two agents side by side, and each task once", async () => {
    const { store, send, submit, tasks } = await setup();
    await submit("a", "a1");
    await submit("a", "a2");
    await submit("b", "b1");
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const run = async (_sessionId: string, taskId: string) => {
      started.push(taskId);
      await send(system, { type: "task.start", taskId });
      await new Promise<void>((resolve) => finish.set(taskId, resolve));
      return send(system, { type: "task.succeed", taskId });
    };
    const pump = createTaskPump({ sessions: store, run, say: () => undefined });
    pump.kick("s");
    pump.kick("s");
    await until("both agents are at work", async () => finish.size === 2);
    expect([...started].sort()).toEqual(["a1", "b1"]);

    finish.get("a1")?.();
    await until("the next one began", async () => finish.has("a2"));
    finish.get("a2")?.();
    finish.get("b1")?.();
    await until("all are done", async () => (await tasks()).every((t) => t.status === "succeeded"));
    pump.close();
    expect(started).toHaveLength(3);
  });

  it("keeps to the most that may run at once", async () => {
    const { store, submit } = await setup();
    await submit("a", "a1");
    await submit("b", "b1");
    let running = 0;
    let most = 0;
    let done = 0;
    const run = async () => {
      most = Math.max(most, (running += 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      done += 1;
      return { ok: false as const, code: "sandbox_unavailable" as const };
    };
    const pump = createTaskPump({ sessions: store, run, say: () => undefined, maxParallel: 1 });
    pump.kick("s");
    await until("both were tried", async () => done === 2);
    pump.close();
    expect(most).toBe(1);
  });

  it("is started again for what a restart left in the queue, and approvals lapse", async () => {
    const { store, submit, tasks, clock, setNow } = await setup();
    await submit("a", "waiting");
    await submit("a", "risky", { kind: "file.delete", path: "a" });
    setNow("2027-01-24T00:00:00.000Z");
    const kicked: string[] = [];
    const pump = { kick: (id: string) => void kicked.push(id), close: () => undefined };
    await sweepSessions({ sessions: store, system: async () => system, clock, pump, say: () => undefined });
    expect(kicked).toEqual(["s"]);
    expect((await tasks()).find((t) => t.id === "risky")?.status).not.toBe("awaiting_approval");
  });
});

describe("agents for several goals", () => {
  it("submit as themselves, and one with an unreadable plan does nothing", async () => {
    const { store, tasks, clock } = await setup();
    const planner: Planner = {
      plan: async (goal) => {
        if (goal === "broken") throw new Error("quoting sk-123");
        if (goal === "odd") return [{ action: { kind: "shell", command: "id" }, reasonSummary: "x" }];
        return [
          { action: READ, reasonSummary: "First it is read." },
          { action: { kind: "file.delete", path: "a" }, reasonSummary: "Then it goes." },
        ];
      },
    };
    const result = await runAgents({ store, planner, agentFor, clock }, "s", ["one", "odd", "broken", "two"], { now: clock(), actor: owner });
    if (!result.ok) throw new Error(result.code);
    expect(result.agents.map((a) => a.failed)).toEqual([undefined, "unreadable_plan", "no_plan", undefined]);
    expect(result.agents[0]?.tasks.map((t) => t.status)).toEqual(["queued", "awaiting_approval"]);
    const saved = await tasks();
    expect(saved).toHaveLength(4);
    expect(new Set(saved.map((t) => t.submittedBy.id)).size).toBe(2);
    expect(saved.every((t) => t.submittedBy.kind === "agent")).toBe(true);
  });

  it("are started by the owner only", async () => {
    const { store, clock } = await setup();
    const planner: Planner = { plan: () => Promise.reject(new Error("must not be asked")) };
    const by = (actor: Actor) => runAgents({ store, planner, agentFor, clock }, "s", ["x"], { now: clock(), actor });
    expect(await by({ kind: "agent", id: "a" })).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(await by({ kind: "user", id: "stranger" })).toEqual({ ok: false, code: "not_owner" });
  });
});

describe("the next run of a schedule", () => {
  it("follows the clock on the wall, also over a change to summer time", () => {
    const seoul = { type: "daily" as const, time: "09:00", timeZone: "Asia/Seoul" };
    expect(nextRun(seoul, "2026-12-24T23:59:00.000Z")).toBe("2026-12-25T00:00:00.000Z");
    expect(nextRun(seoul, "2026-12-25T00:00:00.000Z")).toBe("2026-12-26T00:00:00.000Z");
    // that is a Friday, and its time has just passed
    expect(nextRun({ ...seoul, weekdays: [5] }, "2026-12-25T00:00:00.000Z")).toBe("2027-01-01T00:00:00.000Z");
    const newYork = { type: "daily" as const, time: "09:00", timeZone: "America/New_York" };
    expect(nextRun(newYork, "2027-03-12T15:00:00.000Z")).toBe("2027-03-13T14:00:00.000Z");
    expect(nextRun(newYork, "2027-03-13T15:00:00.000Z")).toBe("2027-03-14T13:00:00.000Z");
  });

  it("does not come for a moment that has passed", () => {
    expect(nextRun({ type: "once", at: START }, START)).toBeUndefined();
  });
});

describe("a schedule", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "schedules-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("submits its task once when it is due, as an agent that still has to ask", async () => {
    const { store, tasks, clock, setNow } = await setup();
    const files = new JsonFiles<Schedule>(join(dir, "schedules"), Schedule);
    const input = { when: { type: "every", minutes: 10 }, action: { kind: "file.delete", path: "a" }, reasonSummary: "Tidy up." };
    const made = await createSchedule({ store, schedules: files }, "s", input, { now: clock(), actor: owner });
    if (!made.ok) throw new Error(made.code);

    const submitted: string[] = [];
    const look = (schedules = files as Pick<JsonFiles<Schedule>, "put" | "list" | "delete">) =>
      runDueSchedules({ store, schedules, agentFor, clock, submitted: (id) => void submitted.push(id), say: () => undefined });
    await look();
    expect(await tasks()).toEqual([]);

    setNow("2026-12-24T00:35:00.000Z"); // three were missed, and one makes up for them
    // the server dies before it can note that the task was submitted
    await look({ put: () => Promise.reject(new Error("disk")), list: () => files.list(), delete: (id) => files.delete(id) });
    await look();
    await look();
    expect(await tasks()).toMatchObject([{ status: "awaiting_approval", submittedBy: { kind: "agent", id: "scheduler" } }]);
    expect((await files.list())[0]?.nextRunAt).toBe("2026-12-24T00:45:00.000Z");
  });

  it("stays deleted when its owner deletes it while it is being run", async () => {
    const { store, clock, setNow } = await setup();
    const files = new JsonFiles<Schedule>(join(dir, "schedules"), Schedule);
    const input = { when: { type: "every", minutes: 10 }, action: READ, reasonSummary: "Look." };
    const made = await createSchedule({ store, schedules: files }, "s", input, { now: clock(), actor: owner });
    if (!made.ok) throw new Error(made.code);
    setNow("2026-12-24T01:00:00.000Z");
    const deleting = async (sessionId: string, id: string) => {
      expect(await files.delete(made.schedule.id)).toBe(true);
      return agentFor(sessionId, id);
    };
    await runDueSchedules({ store, schedules: files, agentFor: deleting, clock, submitted: () => undefined, say: () => undefined });
    expect(await files.list()).toEqual([]);
  });

  it("is not written back by a change that began before it was deleted", async () => {
    const { store, clock } = await setup();
    const files = new JsonFiles<Schedule>(join(dir, "schedules"), Schedule);
    const input = { when: { type: "every", minutes: 10 }, action: READ, reasonSummary: "Look." };
    for (let round = 0; round < 20; round += 1) {
      const made = await createSchedule({ store, schedules: files }, "s", input, { now: clock(), actor: owner });
      if (!made.ok) throw new Error(made.code);
      const { id } = made.schedule;
      await Promise.all([files.put(id, made.schedule, { onlyIfThere: true }), files.delete(id)]);
      expect(await files.list()).toEqual([]);
    }
  });

  it("ends with its session", async () => {
    const { store, send, tasks, clock, setNow } = await setup();
    const files = new JsonFiles<Schedule>(join(dir, "schedules"), Schedule);
    const input = { when: { type: "every", minutes: 10 }, action: READ, reasonSummary: "Look." };
    await createSchedule({ store, schedules: files }, "s", input, { now: clock(), actor: owner });
    await send(owner, { type: "session.stop" });
    setNow("2026-12-24T01:00:00.000Z");
    await runDueSchedules({ store, schedules: files, agentFor, clock, submitted: () => undefined, say: () => undefined });
    expect(await files.list()).toEqual([]);
    expect(await tasks()).toEqual([]);
  });
});
