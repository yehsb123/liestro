import { Identifier, type AutonomyLevel } from "@particle/contracts";
import type { ServerActionKind } from "./actions";
import type { RefusalCode, SessionCommand } from "./commands";
import { applyCommand, createSession, refuseStep, type CommandContext, type StepResult } from "./engine";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";
import { identityFault, isIdentityRevoked } from "./identity";
import { keepLease, type LeaseLoss } from "./lease";
import type { RunningTask, SessionStore, TaskExecutor, TaskOutcome } from "./ports";
import { SessionState, type Actor, type ServerSession } from "./state";
import { testDoublesAllowed } from "./test-doubles";

/** How often a step is worked out again when another one was saved first. */
const MAX_ATTEMPTS = 5;

/** How long a runner waits for an executor to stop. What is left after that is the reconciler's. */
const CANCEL_WAIT_MS = 15_000;

export type DispatchResult = { ok: true; state: SessionState } | { ok: false; code: RefusalCode };

/** Who the caller is, looked at again on every use: access may have been withdrawn since the login. */
export async function callerFault({ actor, now }: CommandContext, sessionId: string): Promise<RefusalCode | undefined> {
  return identityFault(actor, sessionId, now) ?? ((await isIdentityRevoked(actor)) ? "identity_revoked" : undefined);
}

/** Create a session and save it with its first record. */
export async function openSession(
  store: SessionStore,
  input: { sessionId: string; autonomyLevel?: AutonomyLevel },
  context: CommandContext,
): Promise<DispatchResult> {
  const fault = await callerFault(context, input.sessionId);
  if (fault) return { ok: false, code: fault };
  const made = createSession(input, context);
  if (!made.ok) return made;
  const saved = await store.commit({ expectedSeq: 0, state: made.state, audit: made.audit });
  return saved ? { ok: true, state: made.state } : { ok: false, code: "session_exists" };
}

/** Load, judge, save, and judge again when somebody else saved in between. */
async function saveStep(
  store: SessionStore,
  sessionId: string,
  context: CommandContext,
  judge: (state: SessionState) => StepResult,
): Promise<DispatchResult> {
  const fault = await callerFault(context, sessionId);
  // nobody vouched for this caller, so the name they gave is not written into anybody's trail
  if (fault === "unauthenticated") return { ok: false, code: fault };
  let refused: RefusalCode | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const loaded = await store.load(sessionId);
    if (!loaded) return { ok: false, code: "session_not_found" };
    const current = SessionState.parse(loaded);
    if (current.session.id !== sessionId) return { ok: false, code: "session_not_found" };
    const step = fault ? refuseStep(current, fault, {}, context) : judge(current);
    const saved =
      step.audit.length === 0 ||
      (await store.commit({ expectedSeq: current.auditSeq, state: step.state, audit: step.audit }));
    refused = step.ok ? undefined : step.code;
    if (!saved) continue;
    return step.ok ? { ok: true, state: step.state } : { ok: false, code: step.code };
  }
  // a stranger told of a conflict would learn from it that there is a session
  return { ok: false, code: refused ?? "conflict" };
}

/**
 * Apply one command and save it. The actor has to be the one `authenticate` handed out for this
 * session. When somebody else saved in between, the command is judged again against what they
 * saved, so two starts of one task cannot both go through.
 */
export function dispatch(
  store: SessionStore,
  sessionId: string,
  command: unknown,
  context: CommandContext,
): Promise<DispatchResult> {
  return saveStep(store, sessionId, context, (state) => applyCommand(state, command, context));
}

/** Put a refusal that was decided outside the engine on the record. Nothing else changes. */
export function recordRefusal(
  store: SessionStore,
  sessionId: string,
  code: RefusalCode,
  about: Record<string, unknown>,
  context: CommandContext,
): Promise<DispatchResult> {
  return saveStep(store, sessionId, context, (state) => refuseStep(state, code, about, context));
}

export type RunHost = {
  clock: () => string;
  actor: Actor;
  /** Without it nothing is executed, except by a mock in this package's own tests. */
  authority?: ExecutionAuthority;
};

/** Whether this executor may carry out this kind of action. */
function isolated(executor: TaskExecutor, host: RunHost, session: ServerSession, kind: ServerActionKind): boolean {
  if (!host.authority) return testDoublesAllowed();
  return host.authority.workerBehind(executor.isolation, session, kind) !== undefined;
}

/**
 * Run one task. The executor is reached only after `task.start` was allowed and saved, so an
 * unapproved task never gets to it and there is a record even if the process dies half way.
 *
 * When a check or a save fails, the answer is `check_failed`. If that was the start, the executor
 * is not called. If that was the result, the task stays `running` until `reconcile` marks it
 * `unknown`, and nothing starts it again.
 *
 * While the executor works, the claim is kept alive. When it no longer stands, because access was
 * withdrawn or the ledger is gone, the executor is stopped and the task ends as `unknown`.
 */
export async function runTask(
  store: SessionStore,
  executor: TaskExecutor,
  sessionId: string,
  taskId: string,
  host: RunHost,
): Promise<DispatchResult> {
  const context = (): CommandContext => ({ now: host.clock(), actor: host.actor });
  try {
    const state = await store.load(sessionId);
    const waiting = state?.tasks.find((t) => t.id === taskId);
    if (state && waiting && !isolated(executor, host, state.session, waiting.action.kind)) {
      return await recordRefusal(store, sessionId, "executor_not_isolated", { command: "task.start", taskId }, context());
    }

    const started = await dispatch(store, sessionId, { type: "task.start", taskId }, context());
    if (!started.ok) return started;

    const task = started.state.tasks.find((t) => t.id === taskId) as RunningTask;
    const { outcome, grant, workerGone } = await carryOut(executor, host, sessionId, task);
    const ended = await dispatch(store, sessionId, resultCommand(taskId, outcome), context());
    // One that was cancelled has its ending, so the engine takes no other for it. A worker that may still be
    // there is left to the reconciler, which first makes sure that it is gone.
    const hasEnded = ended.ok || ended.code === "wrong_task_status";
    if (grant && workerGone && hasEnded) await host.authority?.settle(grant).catch(() => undefined);
    return ended;
  } catch {
    return { ok: false, code: "check_failed" };
  }
}

function resultCommand(taskId: string, outcome: TaskOutcome | LeaseLoss): SessionCommand {
  if ("lost" in outcome) return { type: "task.lose", taskId, reason: outcome.lost };
  if (outcome.ok) return { type: "task.succeed", taskId, ...(outcome.outputRef ? { outputRef: outcome.outputRef } : {}) };
  return { type: "task.fail", taskId, message: outcome.message, ...(outcome.unknown ? { outcomeUnknown: true } : {}) };
}

/** What came of it, and the grant it was done on if there was one. */
type Carried = { outcome: TaskOutcome | LeaseLoss; grant?: ExecutionGrant; workerGone?: boolean };

async function carryOut(
  executor: TaskExecutor,
  host: RunHost,
  sessionId: string,
  task: RunningTask,
): Promise<Carried> {
  if (!executor.handles.includes(task.action.kind)) {
    return { outcome: { ok: false, message: `no executor for ${task.action.kind}` } };
  }
  const { outcome, ...rest } = await execute(executor, host, sessionId, task);
  return { outcome: "lost" in outcome ? outcome : presentable(task, outcome), ...rest };
}

/** An outcome that can be saved and shown. */
function presentable(task: RunningTask, outcome: TaskOutcome): TaskOutcome {
  // an executor that handled a secret may quote it, so none of its own words are kept
  if (task.action.kind === "browser.fill_credential") {
    if (outcome.ok) return { ok: true };
    return { ok: false, message: "the credential was not entered", ...(outcome.unknown ? { unknown: true } : {}) };
  }
  // a result name nobody can store would be refused and leave the task running for ever
  if (outcome.ok && outcome.outputRef !== undefined && !Identifier.safeParse(outcome.outputRef).success) {
    // it did take effect, so the agent must not take the failure for a reason to do it again
    return { ok: false, message: "the action finished, but its result was saved under an unusable name", unknown: true };
  }
  return outcome;
}

async function execute(
  executor: TaskExecutor,
  host: RunHost,
  sessionId: string,
  task: RunningTask,
): Promise<Carried> {
  const { authority } = host;
  // only a mock gets here without an authority; `runTask` has already turned everything else away
  if (!authority) return { outcome: (await attempt(() => executor.execute(task))).outcome };

  const issued = await authority.issue({ sessionId, taskId: task.id, isolation: executor.isolation });
  if (!issued.ok) {
    return { outcome: { ok: false, message: `nothing was done, execution was refused: ${issued.code}` } };
  }
  const { grant } = issued;

  const lease = keepLease(authority, grant);
  let ended: Attempt | LeaseLoss;
  try {
    ended = await Promise.race([attempt(() => executor.execute(task, grant)), lease.lost]);
  } finally {
    lease.stop();
  }
  if ("lost" in ended) {
    const outcome = ended;
    const workerGone = await stopped(executor, task.id);
    await authority.revoke(grant).catch(() => false);
    return { outcome, grant, workerGone };
  }

  const { outcome, threw } = ended;
  // a sandbox rejects as well when it could not remove its worker
  const workerGone = threw && executor.cancelEndsWorker ? await stopped(executor, task.id) : true;
  const stood = await authority.revoke(grant).catch(() => false);
  if (outcome.ok && !stood) {
    const message = "the executor reported a result on a grant that it had not redeemed or that no longer stood";
    return { outcome: { ok: false, message, unknown: true }, grant, workerGone };
  }
  return { outcome, grant, workerGone };
}

/** Ask an executor to stop, without waiting for one that does not. Says whether its worker is known to be gone. */
async function stopped(executor: TaskExecutor, taskId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enough = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CANCEL_WAIT_MS);
  });
  const cancelled = executor.cancel(taskId).then(() => executor.cancelEndsWorker === true, () => false);
  const workerGone = await Promise.race([cancelled, enough]);
  clearTimeout(timer);
  return workerGone;
}

type Attempt = { outcome: TaskOutcome; threw: boolean };

/** An executor that throws may have acted before it did. */
async function attempt(run: () => Promise<TaskOutcome>): Promise<Attempt> {
  try {
    return { outcome: await run(), threw: false };
  } catch (err) {
    return { outcome: { ok: false, message: err instanceof Error ? err.message : String(err), unknown: true }, threw: true };
  }
}
