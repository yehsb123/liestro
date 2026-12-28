import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemorySessionStore,
  JsonFiles,
  MAX_SCREEN_STEPS,
  MockJudge,
  ModelJudge,
  ScreenRun,
  ScreenRuns,
  afterJudgement,
  dispatch,
  openSession,
  readJudgement,
  type Actor,
  type Judge,
  type JudgeTask,
  type PageReading,
  type ScreenRunDeps,
} from "./index";

// The engine, the approvals and the files are real. What a browser would do is said by the test.

const NOW = "2026-12-25T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const system: Actor = { kind: "system", id: "runner" };
const PAGE: PageReading = {
  url: "https://shop.example.com/cart",
  title: "Cart",
  text: "Your cart\n  holds 2 items. private-page-text",
  elements: [
    { id: "e-pay", kind: "button", label: "Order" },
    { id: "e-name", kind: "field", label: "Name" },
  ],
};
const REQUEST = { goal: "Order the cart.", url: PAGE.url };
const CLICK = { verdict: "act", action: { kind: "browser.click", element: "e-pay" }, reasonSummary: "Press the order button." };
const MET = { verdict: "met", evidence: "Your cart holds 2 items." };
const STUCK = { verdict: "stuck", reasonSummary: "Somebody has to sign in." };

const roots: string[] = [];
const open: ScreenRuns[] = [];
afterEach(async () => {
  for (const runs of open.splice(0)) await runs.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "liestro-screen-"));
  roots.push(root);
  const store = new InMemorySessionStore();
  const send = async (actor: Actor, command: unknown) => {
    const result = await dispatch(store, "s", command, { now: NOW, actor });
    if (!result.ok) throw new Error(result.code);
  };
  await openSession(store, { sessionId: "s", autonomyLevel: 3 }, { now: NOW, actor: owner });
  await send(system, { type: "session.ready" });

  const saved = new JsonFiles<ScreenRun>(join(root, "runs"), ScreenRun);
  const outputs = new Map<string, string>();
  const make = (more: Partial<ScreenRunDeps> = {}) => {
    const runs = new ScreenRuns({
      store, runs: saved, clock: () => NOW,
      agentFor: async (_sessionId, id) => ({ kind: "agent", id }),
      readOutput: async (_sessionId, ref) => outputs.get(ref),
      submitted: () => undefined, say: () => undefined, ...more,
    });
    open.push(runs);
    return runs;
  };
  const context = { now: NOW, actor: owner };
  const tasks = async () => (await store.load("s"))?.tasks ?? [];
  const view = async (runs: ScreenRuns) => (await runs.list("s"))[0]!;

  /** Carries out the one open task the way a browser would, with the owner saying yes. */
  const work = async (runs: ScreenRuns, { page = JSON.stringify(PAGE), fail = false } = {}) => {
    const task = (await tasks()).find((t) => t.status === "queued" || t.status === "awaiting_approval")!;
    if (task.status === "awaiting_approval") await send(owner, { type: "approval.approve", taskId: task.id });
    await send(system, { type: "task.start", taskId: task.id });
    const isRead = task.action.kind === "browser.read";
    if (isRead) outputs.set(`out-${task.id}`, page);
    if (fail) await send(system, { type: "task.fail", taskId: task.id, message: "the element changed" });
    else await send(system, { type: "task.succeed", taskId: task.id, ...(isRead ? { outputRef: `out-${task.id}` } : {}) });
    await runs.advance("s");
  };
  const start = async (runs: ScreenRuns, input: unknown = REQUEST) => {
    const started = await runs.start("s", input, context);
    if (!started.ok) throw new Error(started.code);
    await runs.advance("s");
    return started.run.id;
  };
  /** A run whose first page has been read. */
  const read = async (runs: ScreenRuns, page?: string) => {
    const id = await start(runs, { goal: REQUEST.goal });
    await work(runs, { page });
    return id;
  };
  const judged = async (runs: ScreenRuns, id: string, judge: Judge) => {
    const asked = await runs.resume("s", id, context, judge);
    expect(asked).toMatchObject({ ok: true, run: { status: "judging" } });
    await vi.waitFor(async () => expect((await view(runs)).status).not.toBe("judging"));
    await runs.advance("s");
  };
  return { store, send, saved, make, context, tasks, view, work, start, read, judged };
}

const says = (...given: unknown[]): Judge & { seen: JudgeTask[] } => {
  const seen: JudgeTask[] = [];
  return { seen, judge: async (task) => (seen.push(task), given.shift()) };
};

describe("a screen run", () => {
  it("opens, reads, is judged, acts with the owner's yes, and ends with words of the page", async () => {
    const { make, start, work, judged, tasks, view, saved } = await setup();
    const runs = make();
    const judge = says(CLICK, MET);
    const id = await start(runs);
    expect(await tasks()).toMatchObject([{ status: "awaiting_approval", action: { kind: "browser.open", url: PAGE.url }, submittedBy: { kind: "agent" } }]);
    await work(runs);
    expect((await tasks()).at(-1)).toMatchObject({ status: "queued", action: { kind: "browser.read" } });
    await work(runs);
    expect(await view(runs)).toMatchObject({ status: "waiting", reason: "screen_read", canContinue: true });
    // no model is asked without the owner
    expect(judge.seen).toEqual([]);

    await judged(runs, id, judge);
    expect(await view(runs)).toMatchObject({ status: "acting", step: 2 });
    expect((await tasks()).at(-1)).toMatchObject({ status: "awaiting_approval", action: CLICK.action, reasonSummary: CLICK.reasonSummary });
    await work(runs);
    await work(runs);
    // the page stays in the task's output
    expect(JSON.stringify(await saved.list())).not.toContain("private-page-text");

    await judged(runs, id, judge);
    expect(judge.seen[1]).toMatchObject({ goal: REQUEST.goal, screen: PAGE, moves: [{ kind: "browser.open" }, { kind: "browser.click", outcome: "done" }] });
    expect(await view(runs)).toMatchObject({ status: "done", note: MET.evidence, canContinue: false, canCancel: false });
  });

  it("looks again when a press did nothing, and stops when nobody knows what it did", async () => {
    for (const isUnknown of [false, true]) {
      const { make, read, judged, work, tasks, view, send } = await setup();
      const runs = make();
      await judged(runs, await read(runs), says(CLICK));
      if (isUnknown) {
        const { id } = (await tasks()).at(-1)!;
        await send(owner, { type: "approval.approve", taskId: id });
        await send(system, { type: "task.start", taskId: id });
        await send(owner, { type: "task.cancel", taskId: id });
        await runs.advance("s");
        expect(await view(runs)).toMatchObject({ status: "stopped", reason: "outcome_unknown" });
      } else {
        await work(runs, { fail: true });
        expect(await view(runs)).toMatchObject({ status: "reading", moves: [{ outcome: "failed" }] });
      }
    }
  });

  it("reads the page anew after a person has helped", async () => {
    const { make, read, judged, work, view, context } = await setup();
    const runs = make();
    const id = await read(runs);
    await judged(runs, id, says(STUCK));
    expect(await view(runs)).toMatchObject({ status: "waiting", reason: "judge_stuck", note: STUCK.reasonSummary });
    const never = says();
    expect(await runs.resume("s", id, context, never)).toMatchObject({ ok: true, run: { status: "reading", step: 2 } });
    await runs.advance("s");
    await work(runs);
    expect(await view(runs)).toMatchObject({ status: "waiting", reason: "screen_read" });
    expect(never.seen).toEqual([]);
  });

  it("does nothing with an answer it cannot use, and does not repeat it", async () => {
    const bad: [Judge, string][] = [
      [says({ ...MET, evidence: "sk-123" }), "unreadable_answer"],
      [{ judge: () => Promise.reject(new Error("quoting sk-123")) }, "no_answer"],
      [{ judge: () => new Promise(() => undefined) }, "no_answer"],
    ];
    for (const [judge, reason] of bad) {
      const { make, read, judged, tasks, view } = await setup();
      const runs = make({ judgeTimeoutMs: 20 });
      await judged(runs, await read(runs), judge);
      expect(await view(runs)).toMatchObject({ status: "waiting", reason });
      expect(JSON.stringify(await view(runs))).not.toContain("sk-123");
      expect(await tasks()).toHaveLength(1);
    }
  });

  it("stops at a page it cannot read and at a no", async () => {
    const damaged = await setup();
    let runs = damaged.make();
    await damaged.judged(runs, await damaged.read(runs, "{"), says(MET));
    expect(await damaged.view(runs)).toMatchObject({ status: "stopped", reason: "unreadable_screen" });

    const no = await setup();
    runs = no.make();
    await no.start(runs);
    await no.send(owner, { type: "approval.reject", taskId: (await no.tasks())[0]!.id });
    await runs.advance();
    expect(await no.view(runs)).toMatchObject({ status: "stopped", reason: "not_allowed" });
  });

  it("goes on after a restart, submits nothing twice, and has its owner ask the judge again", async () => {
    const { make, start, work, tasks, view, context } = await setup();
    const first = make();
    const id = await start(first);
    await first.close();
    const second = make();
    await second.advance();
    expect(await tasks()).toHaveLength(1);
    await work(second);
    await work(second);
    expect((await second.resume("s", id, context, { judge: () => new Promise(() => undefined) })).ok).toBe(true);
    await second.close();
    const third = make();
    await third.advance();
    expect(await view(third)).toMatchObject({ status: "waiting", reason: "interrupted", canContinue: true });
  });

  it("is cancelled with its open task, and is the owner's only, one at a time", async () => {
    const { make, start, tasks, context } = await setup();
    const runs = make();
    const id = await start(runs);
    const by = (actor: Actor) => ({ now: NOW, actor });
    expect(await runs.start("s", REQUEST, by({ kind: "agent", id: "a" }))).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(await runs.cancel("s", id, by({ kind: "user", id: "stranger" }))).toEqual({ ok: false, code: "not_owner" });
    expect(await runs.start("s", REQUEST, context)).toEqual({ ok: false, code: "resource_busy" });
    expect(await runs.resume("s", id, context, says())).toEqual({ ok: false, code: "wrong_task_status" });
    expect(await runs.cancel("s", id, context)).toMatchObject({ ok: true, run: { status: "stopped", reason: "cancelled" } });
    expect(await tasks()).toMatchObject([{ status: "cancelled" }]);
    expect(await runs.start("s", { goal: "x", url: "file:///etc/passwd" }, context)).toEqual({ ok: false, code: "invalid_command" });
  });

  it("is forgotten when its session was erased", async () => {
    const { store, make, start, saved } = await setup();
    const runs = make();
    await start(runs);
    await store.erase("s", "owner");
    await runs.advance();
    expect(await saved.list()).toEqual([]);
  });

  it("is not saved again when it is erased while it moves", async () => {
    const { store, send, make, start, saved } = await setup();
    const runs = make();
    await start(runs);
    await send(owner, { type: "session.stop" });
    const load = store.load.bind(store);
    vi.spyOn(store, "load").mockImplementationOnce(async (id) => {
      await saved.deleteWhere(() => true); // the erasure gets there between the look at the run and its change
      return load(id);
    });
    await runs.advance();
    expect(await saved.list()).toEqual([]);
  });

  it("is forgotten with its session also when it had ended", async () => {
    const { store, make, start, saved, context } = await setup();
    const runs = make();
    await runs.cancel("s", await start(runs), context);
    expect(await saved.list()).toMatchObject([{ status: "stopped" }]);
    await store.erase("s", "owner");
    await runs.advance();
    expect(await saved.list()).toEqual([]);
  });

  it("takes no step past the last", () => {
    const run: ScreenRun = {
      id: "00000000-0000-4000-8000-000000000000", sessionId: "s", ownerId: "owner", goal: "x",
      status: "judging", step: MAX_SCREEN_STEPS, moves: [], createdAt: NOW, updatedAt: NOW,
    };
    for (const raw of [CLICK, STUCK]) {
      expect(afterJudgement(run, readJudgement(raw, PAGE)!)).toMatchObject({ status: "stopped", reason: "too_many_steps" });
    }
    expect(afterJudgement(run, readJudgement(MET, PAGE)!).status).toBe("done");
  });
});

describe("a judgement", () => {
  it("counts only when it fits the page it is about", () => {
    const act = (action: unknown) => ({ ...CLICK, action });
    for (const good of [CLICK, MET, STUCK, act({ kind: "browser.fill", element: "e-name", text: "Ann" }), act({ kind: "browser.open", url: PAGE.url })]) {
      expect(readJudgement(good, PAGE)).toEqual(good);
    }
    for (const bad of [
      { ...MET, evidence: "Thank you for your order" },
      { ...MET, evidence: "  " },
      { ...CLICK, risk: "read" },
      act({ kind: "browser.click", element: "e-gone" }),
      act({ kind: "browser.fill", element: "e-pay", text: "x" }),
      act({ kind: "browser.fill_credential", element: "e-name", credentialRef: "bank" }),
      act({ kind: "file.delete", path: "a.txt" }),
      { verdict: "met" },
      "met",
      undefined,
    ]) {
      expect(readJudgement(bad, PAGE), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("never fills in a password, however the page writes the type", () => {
    for (const type of ["password", "PASSWORD", "Password"]) {
      const page: PageReading = { ...PAGE, elements: [{ id: "e-pin", kind: "field", label: "PIN", type }] };
      const fill = { ...CLICK, action: { kind: "browser.fill", element: "e-pin", text: "1234" } };
      expect(readJudgement(fill, page), type).toBeUndefined();
      expect(readJudgement({ ...CLICK, action: { kind: "browser.click", element: "e-pin" } }, page), type).toBeDefined();
    }
  });

  it("without a model never says that a goal is met", async () => {
    expect(readJudgement(await new MockJudge().judge(), PAGE)?.verdict).toBe("stuck");
  });

  it("from a model is read out of its answer, and a long page is cut before it is sent", async () => {
    let asked = "";
    const judge = new ModelJudge({
      async *stream(messages) {
        asked = messages[0]?.text ?? "";
        yield JSON.stringify(STUCK);
      },
    });
    const elements = Array.from({ length: 200 }, (_, i) => ({ id: `e-${i}`, kind: "link" as const, label: "x", target: "y".repeat(2_000) }));
    const screen = { ...PAGE, text: "z".repeat(100_000), elements };
    expect(await judge.judge({ goal: "Look.", screen, moves: [] }, new AbortController().signal)).toEqual(STUCK);
    expect(asked).toContain("e-0");
    expect(asked.length).toBeLessThan(65_000);
  });
});
