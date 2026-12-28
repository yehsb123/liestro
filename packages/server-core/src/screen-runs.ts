import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Identifier, IsoTimestamp, MAX_REASON_SUMMARY, SessionId } from "@particle/contracts";
import { WebUrl, type ServerAction } from "./actions";
import { ownerFault } from "./chat-stream";
import { inTime, judgeSteps } from "./coding-runs";
import type { RefusalCode } from "./commands";
import { dispatch, recordRefusal } from "./dispatch";
import { MAX_OPEN_TASKS, type CommandContext } from "./engine";
import { PageReading } from "./element-target";
import { ScreenAction, ScreenMove, readJudgement, type Judge, type Judgement } from "./judge";
import type { SessionStore } from "./ports";
import { SessionState, isFinished, type Actor } from "./state";

/** One step is at most one action and one look at the page. */
export const MAX_SCREEN_STEPS = 15;
/** Runs that have ended are kept to be looked at, the newest ones. */
const KEPT_ENDED = 20;
const JUDGE_TIMEOUT_MS = 120_000;

/** Without an address it starts on the page the session's browser is on. */
export const ScreenRequest = z.object({ goal: z.string().trim().min(1).max(4_000), url: WebUrl.optional() }).strict();

/**
 * `waiting` is for the owner: a judge is asked with their key, so only they can have one asked.
 * `done` and `stopped` are the end.
 */
export const ScreenStatus = z.enum(["acting", "reading", "judging", "waiting", "done", "stopped"]);
export type ScreenStatus = z.infer<typeof ScreenStatus>;

/** Why a run waits or stopped, as a fixed word. */
export const ScreenReason = z.enum([
  "screen_read", "judge_stuck", "no_answer", "unreadable_answer", "interrupted", // it waits
  "too_many_steps", "not_allowed", "task_failed", "outcome_unknown", "unreadable_screen", "session_stopped", "cancelled",
]);
export type ScreenReason = z.infer<typeof ScreenReason>;

/**
 * A run is small on purpose. The page is not in it: only the `outputRef` of the last reading is, and the
 * page is loaded for as long as a judge looks at it.
 */
export const ScreenRun = z
  .object({
    id: z.string().uuid(),
    sessionId: SessionId,
    ownerId: Identifier,
    goal: z.string().min(1).max(4_000),
    status: ScreenStatus,
    reason: ScreenReason.optional(),
    /** the judge's words: what is on the page when the run is `done`, or why it is stuck */
    note: z.string().max(MAX_REASON_SUMMARY).optional(),
    step: z.number().int().min(1).max(MAX_SCREEN_STEPS),
    /** what is being done while the run is `acting` */
    next: z.object({ action: ScreenAction, reasonSummary: z.string().min(1).max(MAX_REASON_SUMMARY) }).strict().optional(),
    /** the last page that was read */
    outputRef: Identifier.optional(),
    moves: z.array(ScreenMove).max(MAX_SCREEN_STEPS),
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type ScreenRun = z.infer<typeof ScreenRun>;

export interface ScreenRunStore {
  /** With `onlyIfThere` nothing is written when it was deleted, also while this is going on. */
  put(id: string, run: ScreenRun, options?: { onlyIfThere?: boolean }): Promise<void>;
  get(id: string): Promise<ScreenRun | undefined>;
  list(): Promise<ScreenRun[]>;
  delete(id: string): Promise<boolean>;
}

/** What a person is shown of a run. */
export type ScreenRunView = Pick<ScreenRun, "id" | "goal" | "status" | "reason" | "note" | "step" | "moves" | "createdAt" | "updatedAt"> & {
  canContinue: boolean;
  canCancel: boolean;
};

const isEnded = ({ status }: ScreenRun) => status === "done" || status === "stopped";
const agentOf = (run: ScreenRun) => `screen-${run.id}`;

export function screenRunView(run: ScreenRun): ScreenRunView {
  const { id, goal, status, reason, note, step, moves, createdAt, updatedAt } = run;
  return {
    id, goal, status, step, moves, createdAt, updatedAt,
    ...(reason ? { reason } : {}),
    ...(note !== undefined ? { note } : {}),
    canContinue: status === "waiting",
    canCancel: !isEnded(run),
  };
}

type Step = { taskId: string; action: ServerAction; reasonSummary: string };

/** The task of the stage a run is in. Its name follows from the run, so a restart submits none twice. Pure. */
export function screenStep(run: ScreenRun): Step | undefined {
  const name = `${agentOf(run)}-${run.step}`;
  if (run.status === "acting" && run.next) return { taskId: `${name}-act`, ...run.next };
  if (run.status !== "reading") return undefined;
  return { taskId: `${name}-read`, action: { kind: "browser.read" }, reasonSummary: `Screen run, step ${run.step}: read the page.` };
}

/** Where a judgement leads. It has been checked against the page already. Pure. */
export function afterJudgement(run: ScreenRun, judgement: Judgement): Partial<ScreenRun> {
  if (judgement.verdict === "met") return { status: "done", note: judgement.evidence };
  const { reasonSummary } = judgement;
  if (run.step >= MAX_SCREEN_STEPS) return { status: "stopped", reason: "too_many_steps", note: reasonSummary };
  if (judgement.verdict === "stuck") return { status: "waiting", reason: "judge_stuck", note: reasonSummary };
  return { status: "acting", step: run.step + 1, next: { action: judgement.action, reasonSummary } };
}

export type ScreenRunResult = { ok: true; run: ScreenRunView } | { ok: false; code: RefusalCode };

export type ScreenRunDeps = {
  store: SessionStore;
  runs: ScreenRunStore;
  agentFor: (sessionId: string, agentId: string) => Promise<Actor>;
  readOutput: (sessionId: string, outputRef: string) => Promise<string | undefined>;
  clock: () => string;
  /** told about each session that got a task */
  submitted: (sessionId: string) => void;
  /** told when a run moved, which is not always a change of its session */
  changed?: (run: ScreenRun) => void;
  say: (line: string) => void;
  judgeTimeoutMs?: number;
};

/**
 * Works towards a goal in the session's browser: a task reads the page, a judge compares it with the goal,
 * and what the judge asks for is a task again. Built like `CodingRuns`: where a run stands is saved before
 * anything is submitted, every step is a task of an agent behind the gate, and nothing here acts by itself.
 *
 * Every press and every address is approved by the owner, and the owner has each new page judged.
 */
export class ScreenRuns {
  private last: Promise<unknown> = Promise.resolve();
  /** runs whose judge is being asked by this process */
  private readonly asked = new Map<string, Promise<void>>();
  private readonly closing = new AbortController();

  constructor(private readonly deps: ScreenRunDeps) {}

  /** One run per session at a time, because a session has one browser. `advance` submits its first task. */
  async start(sessionId: string, input: unknown, context: CommandContext): Promise<ScreenRunResult> {
    const fault = await ownerFault(this.deps.store, sessionId, context);
    if (fault) return this.refuse(sessionId, fault, context);
    const request = ScreenRequest.safeParse(input);
    if (!request.success) return this.refuse(sessionId, "invalid_command", context);
    return this.oneByOne(async () => {
      const { runs } = this.deps;
      const held = (await runs.list()).filter((r) => r.sessionId === sessionId);
      if (held.some((r) => !isEnded(r))) return this.refuse(sessionId, "resource_busy", context);
      held.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      for (const old of held.slice(KEPT_ENDED - 1)) await runs.delete(old.id);

      const { goal, url } = request.data;
      const run: ScreenRun = {
        id: randomUUID(), sessionId, ownerId: context.actor.id, goal, step: 1, moves: [],
        ...(url === undefined
          ? { status: "reading" as const }
          : { status: "acting" as const, next: { action: { kind: "browser.open" as const, url }, reasonSummary: "Screen run: open the page to start on." } }),
        createdAt: context.now, updatedAt: context.now,
      };
      return { ok: true, run: screenRunView(await this.put(run, false)) };
    });
  }

  /** Has the page judged. After `judge_stuck` it is read anew first, because a person has done something to it. */
  async resume(sessionId: string, runId: string, context: CommandContext, judge: Judge): Promise<ScreenRunResult> {
    const fault = await ownerFault(this.deps.store, sessionId, context);
    if (fault) return this.refuse(sessionId, fault, context);
    return this.oneByOne(async () => {
      if (this.closing.signal.aborted) return { ok: false, code: "sandbox_unavailable" };
      const run = await this.find(sessionId, runId);
      if (!run) return this.refuse(sessionId, "task_not_found", context);
      if (run.status !== "waiting") return this.refuse(sessionId, "wrong_task_status", context);
      if (run.reason === "judge_stuck") {
        return { ok: true, run: screenRunView(await this.save(run, { status: "reading", step: run.step + 1 })) };
      }
      const judging = await this.save(run, { status: "judging" });
      const asking = this.ask(judging, context, judge)
        .catch(() => this.deps.say("a screen run could not be saved, trying again"))
        .finally(() => this.asked.delete(run.id))
        .then(() => this.advance(sessionId));
      this.asked.set(run.id, asking);
      return { ok: true, run: screenRunView(judging) };
    });
  }

  /** Ends a run and what is left of its task. What was done on a page stays done. */
  async cancel(sessionId: string, runId: string, context: CommandContext): Promise<ScreenRunResult> {
    const { store } = this.deps;
    const fault = await ownerFault(store, sessionId, context);
    if (fault && fault !== "session_not_ready") return this.refuse(sessionId, fault, context);
    return this.oneByOne(async () => {
      const run = await this.find(sessionId, runId);
      if (!run) return this.refuse(sessionId, "task_not_found", context);
      if (isEnded(run)) return this.refuse(sessionId, "wrong_task_status", context);
      const taskId = screenStep(run)?.taskId;
      const task = (await store.load(sessionId))?.tasks.find((t) => t.id === taskId);
      if (task && !isFinished(task.status)) {
        const cancelled = await dispatch(store, sessionId, { type: "task.cancel", taskId: task.id }, context);
        // one that ended in the meantime needs no cancelling
        if (!cancelled.ok && cancelled.code !== "wrong_task_status") return cancelled;
      }
      return { ok: true, run: screenRunView(await this.save(run, { status: "stopped", reason: "cancelled" })) };
    });
  }

  /** The runs of a session, the newest first. The caller has checked who asks. */
  async list(sessionId: string): Promise<ScreenRunView[]> {
    const runs = (await this.deps.runs.list()).filter((r) => r.sessionId === sessionId);
    return runs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map(screenRunView);
  }

  /** Moves the runs of one session, or of all, as far as they can go. A run that fails to is tried again later. */
  advance(sessionId?: string): Promise<void> {
    return this.oneByOne(async () => {
      for (const listed of await this.deps.runs.list()) {
        if (sessionId !== undefined && listed.sessionId !== sessionId) continue;
        try {
          for (let run: ScreenRun | undefined = listed; run; ) run = await this.move(run);
        } catch {
          this.deps.say("a screen run could not go on, trying again");
        }
      }
    }).catch(() => this.deps.say("the screen runs could not be read, trying again"));
  }

  /** Asks no judge any more. A run that was waiting for one is `interrupted` when a server looks at it next. */
  async close(): Promise<void> {
    this.closing.abort();
    await Promise.all(this.asked.values());
    await this.last;
  }

  /** The run after one move, or nothing when there is nothing to do for now. */
  private async move(run: ScreenRun): Promise<ScreenRun | undefined> {
    if (this.closing.signal.aborted) return undefined;
    const { store, runs } = this.deps;
    const loaded = await store.load(run.sessionId);
    if (!loaded) {
      await runs.delete(run.id); // its session was erased
      return undefined;
    }
    if (isEnded(run)) return undefined;
    const state = SessionState.parse(loaded);
    if (state.session.status === "stopped") return this.save(run, { status: "stopped", reason: "session_stopped" });
    if (run.status === "judging" && !this.asked.has(run.id)) return this.save(run, { status: "waiting", reason: "interrupted" });
    const step = screenStep(run);
    if (!step) return undefined;
    const task = state.tasks.find((t) => t.id === step.taskId);
    if (!task) return this.submit(run, step, state);

    const verdict = judgeSteps([step], state.tasks, agentOf(run));
    if (verdict === "open") return undefined;
    if (run.status === "acting") {
      // One that failed for certain did nothing, as when the element had changed. The judge is told, and looks again.
      if (verdict !== "succeeded" && !(verdict === "task_failed" && task.status === "failed")) {
        return this.save(run, { status: "stopped", reason: verdict });
      }
      const outcome = verdict === "succeeded" ? ("done" as const) : ("failed" as const);
      const moved = { kind: step.action.kind, reasonSummary: step.reasonSummary, outcome };
      return this.save(run, { status: "reading", moves: [...run.moves, moved] });
    }
    if (verdict !== "succeeded") return this.save(run, { status: "stopped", reason: verdict });
    if (task.outputRef === undefined) return this.save(run, { status: "stopped", reason: "unreadable_screen" });
    return this.save(run, { status: "waiting", reason: "screen_read", outputRef: task.outputRef });
  }

  /** Looked at beforehand and not left to the engine, because every refusal goes on the trail. */
  private async submit(run: ScreenRun, step: Step, state: SessionState): Promise<ScreenRun | undefined> {
    const { store, agentFor, clock, submitted } = this.deps;
    const open = state.tasks.filter((t) => !isFinished(t.status)).length;
    if (state.session.status !== "ready" || open >= MAX_OPEN_TASKS) return undefined;
    const actor = await agentFor(run.sessionId, agentOf(run));
    const saved = await dispatch(store, run.sessionId, { type: "task.submit", ...step }, { now: clock(), actor });
    if (saved.ok) {
      submitted(run.sessionId);
      return run; // looked at once more: the autonomy level may have denied it at once
    }
    if (saved.code === "policy_denied") return this.save(run, { status: "stopped", reason: "not_allowed" });
    if (saved.code === "outcome_unknown") return this.save(run, { status: "stopped", reason: "outcome_unknown" });
    throw new Error(saved.code);
  }

  private async ask(run: ScreenRun, { actor }: CommandContext, judge: Judge): Promise<void> {
    const { store, runs, clock } = this.deps;
    const change = await this.judged(run, judge);
    await this.oneByOne(async () => {
      if (this.closing.signal.aborted) return;
      // it may have been cancelled or erased while the judge was at work
      const current = await runs.get(run.id);
      if (current?.status !== "judging") return;
      const fault = await ownerFault(store, run.sessionId, { now: clock(), actor });
      if (fault === "session_not_found") return void (await runs.delete(run.id));
      // whoever asked lost their access, so nothing is done in their name
      const lost = fault !== undefined && fault !== "session_not_ready";
      await this.save(current, lost ? { status: "waiting", reason: "interrupted" } : change);
    });
  }

  /** The page is held only in here. */
  private async judged(run: ScreenRun, judge: Judge): Promise<Partial<ScreenRun>> {
    const { readOutput, judgeTimeoutMs = JUDGE_TIMEOUT_MS } = this.deps;
    let screen: PageReading;
    try {
      const text = run.outputRef === undefined ? undefined : await readOutput(run.sessionId, run.outputRef);
      screen = PageReading.parse(JSON.parse(text ?? "null"));
    } catch {
      return { status: "stopped", reason: "unreadable_screen" };
    }
    const signal = AbortSignal.any([this.closing.signal, AbortSignal.timeout(judgeTimeoutMs)]);
    let raw: unknown;
    try {
      raw = await inTime(judge.judge({ goal: run.goal, screen, moves: run.moves }, signal), signal);
    } catch {
      return { status: "waiting", reason: "no_answer" };
    }
    const judgement = readJudgement(raw, screen);
    return judgement ? afterJudgement(run, judgement) : { status: "waiting", reason: "unreadable_answer" };
  }

  /** What only belonged to the stage before is left out, unless the change brings it. */
  private save({ reason: _reason, note: _note, next: _next, ...run }: ScreenRun, change: Partial<ScreenRun>): Promise<ScreenRun> {
    return this.put({ ...run, ...change, updatedAt: this.deps.clock() }, true);
  }

  /** Only a new run is made. One that was erased in the meantime does not come back. */
  private async put(run: ScreenRun, onlyIfThere: boolean): Promise<ScreenRun> {
    await this.deps.runs.put(run.id, run, { onlyIfThere });
    this.deps.changed?.(run);
    return run;
  }

  private async find(sessionId: string, runId: string): Promise<ScreenRun | undefined> {
    const run = await this.deps.runs.get(runId);
    return run?.sessionId === sessionId ? run : undefined;
  }

  private async refuse(sessionId: string, code: RefusalCode, context: CommandContext): Promise<ScreenRunResult> {
    await recordRefusal(this.deps.store, sessionId, code, { command: "screen" }, context);
    return { ok: false, code };
  }

  private oneByOne<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }
}
