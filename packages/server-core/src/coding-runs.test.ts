import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodeAnswer,
  CodingRun,
  CodingRuns,
  InMemorySessionStore,
  JsonFiles,
  MAX_CODING_ROUNDS,
  MockCoder,
  ModelCoder,
  dispatch,
  openSession,
  type Actor,
  type Coder,
  type CodingDeps,
  type CodingTask,
} from "./index";

// The engine, the approvals and the files are real. What a worker would do is said by the test.

const NOW = "2026-12-25T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const system: Actor = { kind: "system", id: "runner" };
const REQUEST = { goal: "Add two numbers.", folder: "app" };
const SUM = { path: "sum.js", text: "export const sum = (a, b) => a + b;\n" };

const roots: string[] = [];
const open: CodingRuns[] = [];
afterEach(async () => {
  for (const coding of open.splice(0)) await coding.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "liestro-coding-"));
  roots.push(root);
  const store = new InMemorySessionStore();
  const send = async (actor: Actor, command: unknown) => {
    const result = await dispatch(store, "s", command, { now: NOW, actor });
    if (!result.ok) throw new Error(result.code);
  };
  await openSession(store, { sessionId: "s", autonomyLevel: 3 }, { now: NOW, actor: owner });
  await send(system, { type: "session.ready" });

  const runs = new JsonFiles<CodingRun>(join(root, "coding"), CodingRun);
  const outputs = new Map<string, string>();
  const make = (more: Partial<CodingDeps> = {}) => {
    const coding = new CodingRuns({
      store, runs, clock: () => NOW,
      agentFor: async (_sessionId, id) => ({ kind: "agent", id }),
      readOutput: async (_sessionId, ref) => outputs.get(ref),
      submitted: () => undefined, say: () => undefined, ...more,
    });
    open.push(coding);
    return coding;
  };
  const context = { now: NOW, actor: owner };
  const tasks = async () => (await store.load("s"))?.tasks ?? [];
  const waiting = async () => (await tasks()).filter((t) => t.status === "queued" || t.status === "awaiting_approval");

  /** Carries out what is open the way a worker would, with the owner saying yes. */
  const work = async (coding: CodingRuns, found: unknown = undefined) => {
    for (const task of await waiting()) {
      if (task.status === "awaiting_approval") await send(owner, { type: "approval.approve", taskId: task.id });
      await send(system, { type: "task.start", taskId: task.id });
      const isCheck = task.action.kind === "code.run";
      if (isCheck) outputs.set(`out-${task.id}`, typeof found === "string" ? found : JSON.stringify(found));
      await send(system, { type: "task.succeed", taskId: task.id, ...(isCheck ? { outputRef: `out-${task.id}` } : {}) });
    }
    await coding.advance("s");
  };
  const start = async (coding: CodingRuns, coder: Coder, input: unknown = REQUEST) => {
    const started = await coding.start("s", input, context, coder);
    if (!started.ok) throw new Error(started.code);
    expect(started.run.status).toBe("planning");
    return started.run.id;
  };
  const view = async (coding: CodingRuns) => (await coding.list("s"))[0]!;
  const reaches = async (coding: CodingRuns, status: string) => {
    await vi.waitFor(async () => expect((await view(coding)).status).toBe(status));
    // the status is saved before its tasks are submitted; the second waits for a look the run itself began
    await coding.advance("s");
    await coding.advance("s");
  };
  return { store, send, runs, make, context, tasks, waiting, work, start, view, reaches };
}

const answers = (...given: unknown[]): Coder & { seen: CodingTask[] } => {
  const seen: CodingTask[] = [];
  return { seen, write: async (task) => (seen.push(task), given.shift()) };
};
const check = (checked: number, broken: string[] = []) => ({ executed: false, checked, broken });
const MAIN = { path: "main.mjs", text: 'import "./sum.js";\n' };
const ran = (exitCode: number | null, stderr = "") => ({ executed: true, exitCode, stdout: "", stderr });

describe("a coding run", () => {
  it("writes its files as an agent, checks them with the owner's yes, and says that nothing was run", async () => {
    const { make, start, reaches, work, tasks, waiting, view } = await setup();
    const coding = make();
    await start(coding, answers([SUM, { path: "README.md", text: "# Sum\n" }]));
    await vi.waitFor(async () => expect(await tasks()).toHaveLength(2));
    expect((await tasks()).map((t) => t.action)).toMatchObject([
      { kind: "file.write", path: "app/sum.js", text: SUM.text },
      { kind: "file.write", path: "app/README.md" },
    ]);
    expect((await tasks()).every((t) => t.submittedBy.kind === "agent")).toBe(true);

    await work(coding);
    await reaches(coding, "checking");
    // writing is allowed at level 3, and `code.run` always waits for a person
    expect(await waiting()).toMatchObject([{ status: "awaiting_approval", action: { kind: "code.run", workspace: "app", instruction: "check" } }]);

    await work(coding, check(1));
    expect(await view(coding)).toMatchObject({
      status: "done", round: 1, executed: false, files: ["app/sum.js", "app/README.md"], unchecked: ["app/README.md"], canContinue: false,
    });
  });

  it("gives what is broken back to the coder only when the owner says so, and not for ever", async () => {
    const { make, start, reaches, work, view, context } = await setup();
    const coding = make();
    const broken = { path: "sum.js", text: "export const sum = (" };
    const coder = answers([broken], [broken], [broken]);
    const id = await start(coding, coder);
    for (let round = 1; round <= MAX_CODING_ROUNDS; round += 1) {
      await reaches(coding, "writing");
      await work(coding);
      await work(coding, check(1, ["app/sum.js"]));
      if (round === MAX_CODING_ROUNDS) break;
      expect(await view(coding)).toMatchObject({ status: "waiting", reason: "broken_files", round, broken: ["app/sum.js"] });
      await coding.advance();
      expect(coder.seen).toHaveLength(round);
      expect((await coding.resume("s", id, context, coder)).ok).toBe(true);
    }
    expect(coder.seen[1]).toMatchObject({ files: [broken], broken: ["app/sum.js"] });
    expect(await view(coding)).toMatchObject({ status: "stopped", reason: "too_many_rounds" });
    expect(await coding.resume("s", id, context, coder)).toEqual({ ok: false, code: "wrong_task_status" });
  });

  it("runs its main file after the check, only with the owner's yes, and says that it was run", async () => {
    const { make, start, reaches, work, waiting, view } = await setup();
    const coding = make();
    await start(coding, answers([SUM, MAIN]));
    await reaches(coding, "writing");
    await work(coding);
    await work(coding, check(2));
    expect(await view(coding)).toMatchObject({ status: "running", executed: false });
    expect(await waiting()).toMatchObject([
      { status: "awaiting_approval", action: { kind: "code.run", workspace: "app", instruction: "run main.mjs" } },
    ]);
    await work(coding, ran(0));
    expect(await view(coding)).toMatchObject({ status: "done", executed: true, exitCode: 0 });
  });

  it("runs nothing that is broken or that its owner refused", async () => {
    const broken = await setup();
    let coding = broken.make();
    await broken.start(coding, answers([SUM, MAIN]));
    await broken.reaches(coding, "writing");
    await broken.work(coding);
    await broken.work(coding, check(2, ["app/sum.js"]));
    expect(await broken.view(coding)).toMatchObject({ status: "waiting", reason: "broken_files", executed: false });
    expect(await broken.waiting()).toEqual([]);

    const no = await setup();
    coding = no.make();
    await no.start(coding, answers([SUM, MAIN]));
    await no.reaches(coding, "writing");
    await no.work(coding);
    await no.work(coding, check(2));
    await no.send(owner, { type: "approval.reject", taskId: (await no.waiting())[0]!.id });
    await coding.advance();
    expect(await no.view(coding)).toMatchObject({ status: "stopped", reason: "not_allowed", executed: false });
  });

  it("gives a run that failed back to the coder when the owner says so, with what it printed", async () => {
    const { make, start, reaches, work, view, context } = await setup();
    const coding = make();
    const coder = answers([SUM, MAIN], [SUM], [SUM]);
    const id = await start(coding, coder);
    for (let round = 1; round <= MAX_CODING_ROUNDS; round += 1) {
      await reaches(coding, "writing");
      expect(await view(coding)).toMatchObject({ round, executed: false });
      await work(coding);
      await work(coding, check(2));
      await work(coding, ran(1, "wrong sum"));
      if (round === MAX_CODING_ROUNDS) break;
      expect(await view(coding)).toMatchObject({ status: "waiting", reason: "failed_run", exitCode: 1, canContinue: true });
      expect((await coding.resume("s", id, context, coder)).ok).toBe(true);
    }
    expect(coder.seen[0]).not.toHaveProperty("ran");
    expect(coder.seen[1]).toMatchObject({ ran: { exitCode: 1, stderr: "wrong sum" } });
    expect(await view(coding)).toMatchObject({ status: "stopped", reason: "too_many_rounds" });
  });

  it("does not take a run for a success that it cannot read", async () => {
    for (const found of ["nothing", check(2), { ...ran(0), more: 1 }]) {
      const { make, start, reaches, work, view } = await setup();
      const coding = make();
      await start(coding, answers([SUM, MAIN]));
      await reaches(coding, "writing");
      await work(coding);
      await work(coding, check(2));
      await work(coding, found);
      expect(await view(coding)).toMatchObject({ status: "stopped", reason: "unreadable_run", executed: false });
    }
  });

  it("goes on after a restart without submitting anything twice", async () => {
    const { make, start, reaches, work, tasks, view } = await setup();
    const first = make();
    await start(first, answers([SUM]));
    await vi.waitFor(async () => expect(await tasks()).toHaveLength(1));
    await first.close();

    const second = make();
    await second.advance();
    await second.advance();
    expect(await tasks()).toHaveLength(1);
    await work(second);
    await reaches(second, "checking");
    await work(second, check(1));
    expect((await view(second)).status).toBe("done");
    expect(await tasks()).toHaveLength(2);
  });

  it("waits for its owner when the server went while the coder was at work", async () => {
    const { make, start, reaches, view, context } = await setup();
    const first = make();
    const id = await start(first, { write: () => new Promise(() => undefined) });
    await first.close();
    const second = make();
    await second.advance();
    expect(await view(second)).toMatchObject({ status: "waiting", reason: "interrupted", canContinue: true });
    expect((await second.resume("s", id, context, answers([SUM]))).ok).toBe(true);
    await reaches(second, "writing");
    expect((await view(second)).round).toBe(1);
  });

  it("submits nothing from an answer it cannot use, and does not repeat what a coder said", async () => {
    const bad: [Coder, string][] = [
      [answers([{ path: "../out.js", text: "" }]), "unreadable_answer"],
      [answers([{ path: "node_modules/x/index.js", text: "" }]), "unreadable_answer"],
      [answers([SUM, SUM]), "unreadable_answer"],
      [answers([{ ...SUM, run: "id" }]), "unreadable_answer"],
      [{ write: () => Promise.reject(new Error("quoting sk-123")) }, "no_answer"],
      [{ write: () => new Promise(() => undefined) }, "no_answer"],
    ];
    for (const [coder, reason] of bad) {
      const { make, start, reaches, tasks, view } = await setup();
      const coding = make({ writeTimeoutMs: 20 });
      await start(coding, coder);
      await reaches(coding, "waiting");
      expect(await view(coding)).toMatchObject({ reason });
      expect(JSON.stringify(await view(coding))).not.toContain("sk-123");
      expect(await tasks()).toEqual([]);
    }
  });

  it("does not take a check for passed that it cannot read or that saw too little", async () => {
    for (const found of ["nothing", check(0), { ...check(1), executed: true }]) {
      const { make, start, reaches, work, view } = await setup();
      const coding = make();
      await start(coding, answers([SUM]));
      await reaches(coding, "writing");
      await work(coding);
      await work(coding, found);
      expect(await view(coding)).toMatchObject({ status: "stopped", reason: "unreadable_check" });
    }
  });

  it("stops when the owner says no, when the level allows nothing and when its session ends", async () => {
    const no = await setup();
    let coding = no.make();
    await no.start(coding, answers([SUM]));
    await no.reaches(coding, "writing");
    await no.work(coding);
    await no.send(owner, { type: "approval.reject", taskId: (await no.waiting())[0]!.id });
    await coding.advance();
    expect(await no.view(coding)).toMatchObject({ status: "stopped", reason: "not_allowed" });

    const low = await setup();
    await low.send(owner, { type: "session.set_autonomy", level: 1 });
    coding = low.make();
    await low.start(coding, answers([SUM]));
    await low.reaches(coding, "stopped");
    expect((await low.view(coding)).reason).toBe("not_allowed");

    const over = await setup();
    coding = over.make();
    await over.start(coding, answers([SUM]));
    await over.reaches(coding, "writing");
    await over.send(owner, { type: "session.stop" });
    await coding.advance();
    expect(await over.view(coding)).toMatchObject({ status: "stopped", reason: "session_stopped" });
  });

  it("leaves nothing on the trail while its session is paused", async () => {
    const { store, make, start, reaches, work, send, tasks } = await setup();
    const coding = make();
    await start(coding, answers([SUM]));
    await reaches(coding, "writing");
    await vi.waitFor(async () => expect(await tasks()).toHaveLength(1));
    // the file is written, and the session is paused before the check is asked for
    await send(system, { type: "task.start", taskId: (await tasks())[0]!.id });
    await send(system, { type: "task.succeed", taskId: (await tasks())[0]!.id });
    await send(owner, { type: "session.pause" });
    const before = (await store.listAudit("s")).length;
    await coding.advance();
    await coding.advance();
    expect(await store.listAudit("s")).toHaveLength(before);
    await send(owner, { type: "session.resume" });
    await coding.advance();
    await work(coding, check(1));
    await reaches(coding, "done");
  });

  it("is cancelled together with its open tasks, also while the coder is at work", async () => {
    const { make, start, reaches, tasks, view, context } = await setup();
    const coding = make();
    const id = await start(coding, answers([SUM]));
    await reaches(coding, "writing");
    await vi.waitFor(async () => expect(await tasks()).toHaveLength(1));
    expect(await coding.cancel("s", id, context)).toMatchObject({ ok: true, run: { status: "stopped", reason: "cancelled" } });
    expect(await tasks()).toMatchObject([{ status: "cancelled" }]);

    let answer = (_files: unknown): void => undefined;
    const slow = await start(coding, { write: () => new Promise((resolve) => (answer = resolve)) });
    expect((await coding.cancel("s", slow, context)).ok).toBe(true);
    answer([SUM]);
    await coding.close();
    expect(await tasks()).toHaveLength(1);
    expect((await coding.list("s")).find((r) => r.id === slow)?.status).toBe("stopped");
    expect((await view(coding)).canContinue).toBe(false);
  });

  it("is the owner's only, and has its folder to itself", async () => {
    const { make, start, context } = await setup();
    const coding = make();
    const never: Coder = { write: () => new Promise(() => undefined) };
    const id = await start(coding, never);
    const by = (actor: Actor) => ({ now: NOW, actor });
    expect(await coding.start("s", REQUEST, by({ kind: "agent", id: "a" }), never)).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(await coding.cancel("s", id, by({ kind: "user", id: "stranger" }))).toEqual({ ok: false, code: "not_owner" });
    for (const folder of ["app", "app/inner"]) {
      expect(await coding.start("s", { ...REQUEST, folder }, context, never)).toEqual({ ok: false, code: "resource_busy" });
    }
    expect((await coding.start("s", { ...REQUEST, folder: "apple" }, context, never)).ok).toBe(true);
    for (const folder of ["../x", "/etc", ".git", ""]) {
      expect(await coding.start("s", { ...REQUEST, folder }, context, never), folder).toEqual({ ok: false, code: "invalid_command" });
    }
  });

  it("is not saved again when it is erased while it moves", async () => {
    const { store, send, runs, make, start, reaches } = await setup();
    const coding = make();
    await start(coding, answers([SUM]));
    await reaches(coding, "writing");
    await send(owner, { type: "session.stop" });
    const load = store.load.bind(store);
    vi.spyOn(store, "load").mockImplementationOnce(async (id) => {
      await runs.deleteWhere(() => true); // the erasure gets there between the look at the run and its change
      return load(id);
    });
    await coding.advance();
    expect(await runs.list()).toEqual([]);
  });

  it("is forgotten when its session was erased", async () => {
    const { store, make, start, reaches, runs } = await setup();
    const coding = make();
    await start(coding, answers([SUM]));
    await reaches(coding, "writing");
    await store.erase("s", "owner");
    await coding.advance();
    expect(await runs.list()).toEqual([]);
  });
});

describe("a coder", () => {
  it("without a model answers the same every time, with something that can be written", async () => {
    const task = { goal: "x", folder: "app", files: [], broken: [] };
    const answer = await new MockCoder().write(task);
    expect(CodeAnswer.parse(answer)).toEqual(await new MockCoder().write(task));
  });

  it("with a model is told what is broken, and reads the answer out of a fence", async () => {
    let asked = "";
    const coder = new ModelCoder({
      async *stream(messages) {
        asked = messages[0]?.text ?? "";
        yield "```json\n";
        yield `${JSON.stringify([SUM])}\n\`\`\``;
      },
    });
    const task = { goal: "Add.", folder: "app", files: [SUM], broken: ["app/sum.js", "app/old.js"] };
    expect(await coder.write(task, new AbortController().signal)).toEqual([SUM]);
    expect(asked).toContain(JSON.stringify({ path: "sum.js", broken: true, text: SUM.text }));
    expect(asked).toContain(JSON.stringify({ path: "old.js", broken: true }));
    expect(asked).not.toContain("THE LAST RUN");

    const failed = { executed: true as const, exitCode: 1, stdout: "", stderr: "wrong sum" };
    await coder.write({ ...task, ran: failed }, new AbortController().signal);
    expect(asked).toContain(`THE LAST RUN:\n${JSON.stringify(failed)}`);
  });
});
