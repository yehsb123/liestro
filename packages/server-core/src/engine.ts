import {
  AutonomyLevel,
  IsoTimestamp,
  MAX_FAILURE_MESSAGE,
  SessionId,
  type AuditRecord,
} from "@particle/contracts";
import { argsHashOf, auditTarget, resourceOf, riskOf } from "./actions";
import {
  APPROVAL_TTL_MS,
  actionIdOf,
  approvalDigest,
  approvalFor,
  decisionDigest,
  grantFault,
  questionFault,
  repeatsUnknownOutcome,
} from "./approval";
import { COMMAND_ACTORS, SessionCommand, type RefusalCode } from "./commands";
import { gateAction } from "./gate";
import { forbiddenByPolicy, policyVersion } from "./policy";
import {
  Actor,
  TASK_TRANSITIONS,
  isFinished,
  type ServerTask,
  type SessionState,
  type SessionStatus,
  type TaskApproval,
  type TaskStatus,
} from "./state";
import { subjectKey, subjectsOf } from "./subjects";

/** Work that has not finished yet, per session. Past this the agent has run away. */
export const MAX_OPEN_TASKS = 100;

/** The time and the authenticated caller. Passed in, so the same input gives the same output. */
export type CommandContext = { now: string; actor: Actor };

/**
 * `audit` holds the records this step produced, to be saved together with `state`. A refusal is
 * a step too: nothing moves except `auditSeq`, and the attempt is on the record.
 */
export type StepResult =
  | { ok: true; state: SessionState; audit: AuditRecord[] }
  | { ok: false; code: RefusalCode; state: SessionState; audit: AuditRecord[] };

/** A private copy being worked on. `note` is the only thing that writes audit records. */
type Work = { state: SessionState; audit: AuditRecord[]; now: string; actor: Actor };

function begin(state: SessionState, ctx: CommandContext): Work {
  return { state: structuredClone(state), audit: [], now: ctx.now, actor: ctx.actor };
}

function note(work: Work, kind: string, detail: Record<string, unknown>): void {
  const seq = work.state.auditSeq + 1;
  work.state.auditSeq = seq;
  work.audit.push({
    id: `${work.state.session.id}:${seq}`,
    at: work.now,
    sessionId: work.state.session.id,
    kind,
    detail: { seq, actor: { ...work.actor }, ...detail },
  });
}

function moveSession(work: Work, to: SessionStatus): void {
  const session = work.state.session;
  const from = session.status;
  session.status = to;
  session.updatedAt = work.now;
  note(work, "session.status_changed", { from, to });
}

function describe(task: ServerTask): Record<string, unknown> {
  const target = auditTarget(task.action);
  return {
    taskId: task.id,
    action: task.action.kind,
    risk: riskOf(task.action),
    ...(target ? { target } : {}),
    ...(task.outcomeUnknown ? { outcomeUnknown: true } : {}),
  };
}

/** The one place a task's status changes, so no path reaches `running` around the check. */
function moveTask(work: Work, task: ServerTask, to: TaskStatus): void {
  const from = task.status;
  if (!TASK_TRANSITIONS[from].includes(to)) throw new Error(`task ${task.id} cannot go from ${from} to ${to}`);
  if (to === "running") {
    const blocked = startBlockedBy(work.state, task, work.now);
    if (blocked) throw new Error(`task ${task.id} cannot run: ${blocked}`);
  }
  task.status = to;
  task.updatedAt = work.now;
  note(work, "task.status_changed", { ...describe(task), from, to });
}

function moveApproval(work: Work, approval: TaskApproval, to: TaskApproval["status"]): void {
  const from = approval.status;
  approval.status = to;
  if (to === "approved" || to === "rejected") {
    approval.decidedAt = work.now;
    approval.decidedBy = { ...work.actor };
    approval.decisionDigest = decisionDigest(approval);
  }
  note(work, "approval.status_changed", { taskId: approval.taskId, approvalId: approval.id, from, to });
}

function askApproval(work: Work, task: ServerTask): void {
  const { session } = work.state;
  const risk = riskOf(task.action);
  const question: Omit<TaskApproval, "digest"> = {
    id: `approval:${task.id}`,
    sessionId: session.id,
    taskId: task.id,
    actionId: actionIdOf(session.id, task),
    capabilityId: task.action.kind,
    action: structuredClone(task.action),
    target: resourceOf(task.action),
    argsHash: argsHashOf(task.action),
    policyVersion: policyVersion(),
    risk,
    reason: `${risk} at autonomy level ${session.autonomyLevel}`,
    reasonCode: "risk_above_autonomy",
    missingPermissions: [],
    createdAt: work.now,
    expiresAt: new Date(Date.parse(work.now) + APPROVAL_TTL_MS).toISOString(),
    status: "pending",
  };
  const approval: TaskApproval = { ...question, digest: approvalDigest(question) };
  work.state.approvals.push(approval);
  // the hash of the arguments stays out of the trail: short text could be guessed from it
  note(work, "approval.requested", {
    ...describe(task),
    approvalId: approval.id,
    actionId: approval.actionId,
    policyVersion: approval.policyVersion,
    expiresAt: approval.expiresAt,
  });
}

function hasLapsed(approval: TaskApproval, now: string): boolean {
  return Date.parse(now) >= Date.parse(approval.expiresAt);
}

/**
 * Why this task may not start right now, or nothing if it may. It works the answer out again
 * from the action, the current level and the approval record rather than trusting that a task
 * marked `queued` was put there properly.
 */
export function startBlockedBy(state: SessionState, task: ServerTask, now: string): RefusalCode | undefined {
  if (state.session.status !== "ready") return "session_not_ready";
  if (task.status === "awaiting_approval") return "approval_required";
  if (task.status !== "queued") return "wrong_task_status";
  if (forbiddenByPolicy(task.action)) return "policy_denied";
  if (repeatsUnknownOutcome(state, task)) return "outcome_unknown";
  if (gateAction(task.action, state.session.autonomyLevel, task.submittedBy.kind) === "authorized") return undefined;
  const approval = approvalFor(state, task.id);
  if (approval?.usedAt !== undefined) return "approval_used";
  const fault = grantFault(state.session, task, approval);
  if (fault) return fault;
  return !approval || hasLapsed(approval, now) ? "approval_expired" : undefined;
}

/** Cancel one unfinished task. The approval of a task already running was used, so it stays. */
function cancelTask(work: Work, task: ServerTask): void {
  const approval = approvalFor(work.state, task.id);
  if (approval && task.status !== "running" && (approval.status === "pending" || approval.status === "approved")) {
    moveApproval(work, approval, "cancelled");
  }
  // stopped half way: nobody can say how much of it was done
  if (task.status === "running" && riskOf(task.action) !== "read") task.outcomeUnknown = true;
  moveTask(work, task, "cancelled");
}

/** Carry out a command on the working copy, or say why not. A refusal discards the copy. */
function carryOut(work: Work, command: SessionCommand): RefusalCode | undefined {
  const { session, tasks, approvals } = work.state;

  switch (command.type) {
    case "session.ready":
      if (session.status !== "provisioning") return "wrong_session_status";
      moveSession(work, "ready");
      return undefined;

    case "session.pause":
      if (session.status !== "ready") return "wrong_session_status";
      moveSession(work, "paused");
      return undefined;

    case "session.resume":
      if (session.status !== "paused") return "wrong_session_status";
      moveSession(work, "ready");
      return undefined;

    case "session.stop":
      for (const task of tasks) if (!isFinished(task.status)) cancelTask(work, task);
      moveSession(work, "stopped");
      return undefined;

    case "session.set_autonomy": {
      const from = session.autonomyLevel;
      if (from === command.level) return undefined;
      session.autonomyLevel = command.level;
      session.updatedAt = work.now;
      note(work, "session.autonomy_changed", { from, to: command.level });
      // work waiting on the old level's say-so is judged again; what a person approved stands
      for (const task of tasks) {
        if (task.status !== "queued" || approvalFor(work.state, task.id)) continue;
        const outcome = gateAction(task.action, command.level, task.submittedBy.kind);
        if (outcome === "denied") moveTask(work, task, "denied");
        if (outcome === "needs_approval") {
          askApproval(work, task);
          moveTask(work, task, "awaiting_approval");
        }
      }
      return undefined;
    }

    case "session.set_hosts": {
      const hosts = [...new Set(command.hosts)].sort();
      session.allowedHosts = hosts;
      session.updatedAt = work.now;
      note(work, "session.hosts_changed", { hosts });
      return undefined;
    }

    case "task.submit": {
      if (tasks.some((t) => t.id === command.taskId)) return "duplicate_task";
      if (tasks.filter((t) => !isFinished(t.status)).length >= MAX_OPEN_TASKS) return "too_many_open_tasks";
      if (forbiddenByPolicy(command.action)) return "policy_denied";
      if (repeatsUnknownOutcome(work.state, { id: command.taskId, action: command.action, submittedBy: work.actor })) {
        return "outcome_unknown";
      }
      const outcome = gateAction(command.action, session.autonomyLevel, work.actor.kind);
      const task: ServerTask = {
        id: command.taskId,
        action: command.action,
        status: outcome === "authorized" ? "queued" : outcome === "denied" ? "denied" : "awaiting_approval",
        submittedBy: { ...work.actor },
        reasonSummary: command.reasonSummary,
        createdAt: work.now,
        updatedAt: work.now,
      };
      tasks.push(task);
      note(work, "task.submitted", { ...describe(task), to: task.status });
      if (outcome === "needs_approval") askApproval(work, task);
      return undefined;
    }

    case "access.revoke": {
      const { subject, by } = command;
      const key = subjectKey(subject);
      note(work, "access.revoked", { subject, revokedBy: by });
      for (const task of tasks) {
        if (isFinished(task.status)) continue;
        if (subjectsOf(session, task, approvalFor(work.state, task.id)).includes(key)) cancelTask(work, task);
      }
      // without its owner or itself there is nothing left for the session to do
      const over =
        (subject.kind === "session" && subject.sessionId === session.id) ||
        (subject.kind === "user" && subject.userId === session.ownerId);
      if (over) moveSession(work, "stopped");
      return undefined;
    }

    case "approvals.expire":
      for (const approval of approvals) {
        if (!hasLapsed(approval, work.now)) continue;
        if (approval.status !== "pending" && approval.status !== "approved") continue;
        const task = tasks.find((t) => t.id === approval.taskId);
        if (!task || (task.status !== "awaiting_approval" && task.status !== "queued")) continue;
        moveApproval(work, approval, "expired");
        moveTask(work, task, "expired");
      }
      return undefined;

    case "desktop.share":
      note(work, "desktop.share", { change: command.change, input: command.input });
      return undefined;

    default:
      break;
  }

  // everything left names a task that has to exist
  const task = tasks.find((t) => t.id === command.taskId);
  if (!task) return "task_not_found";

  switch (command.type) {
    case "task.start": {
      const blocked = startBlockedBy(work.state, task, work.now);
      if (blocked) return blocked;
      moveTask(work, task, "running");
      const approval = approvalFor(work.state, task.id);
      if (approval?.status === "approved") approval.usedAt = work.now;
      return undefined;
    }

    case "task.succeed":
      if (task.status !== "running") return "wrong_task_status";
      if (command.outputRef) task.outputRef = command.outputRef;
      moveTask(work, task, "succeeded");
      return undefined;

    case "task.fail":
      if (task.status !== "running") return "wrong_task_status";
      // kept on the task for the person; the trail only says that it failed
      task.failure = command.message.slice(0, MAX_FAILURE_MESSAGE);
      if (command.outcomeUnknown && riskOf(task.action) !== "read") task.outcomeUnknown = true;
      moveTask(work, task, "failed");
      return undefined;

    case "task.lose":
      if (task.status !== "running") return "wrong_task_status";
      if (riskOf(task.action) !== "read") task.outcomeUnknown = true;
      note(work, "task.lost", { taskId: task.id, reason: command.reason });
      moveTask(work, task, "unknown");
      return undefined;

    case "task.cancel":
      if (isFinished(task.status)) return "wrong_task_status";
      cancelTask(work, task);
      return undefined;

    case "approval.approve":
    case "approval.reject": {
      const approval = approvalFor(work.state, task.id);
      if (approval?.status !== "pending") return "approval_not_pending";
      const approve = command.type === "approval.approve";
      if (approve && hasLapsed(approval, work.now)) return "approval_expired";
      // a yes is to the question the person was shown, and that may not be the one that is here now
      if (command.type === "approval.approve" && command.digest !== undefined && command.digest !== approval.digest) {
        return "approval_mismatch";
      }
      // saying no is always possible; saying yes to a question that was changed is not
      const fault = approve ? questionFault(session, task, approval) : undefined;
      if (fault) return fault;
      moveApproval(work, approval, approve ? "approved" : "rejected");
      moveTask(work, task, approve ? "queued" : "rejected");
      return undefined;
    }
  }
}

function checkContext(ctx: CommandContext): CommandContext {
  // a wrong clock or caller is a bug in the host, so it throws rather than being refused
  return { now: IsoTimestamp.parse(ctx.now), actor: Actor.parse(ctx.actor) };
}

/** Open a session for the person asking. It belongs to them and to nobody else. */
export function createSession(
  input: { sessionId: string; autonomyLevel?: AutonomyLevel },
  context: CommandContext,
): { ok: true; state: SessionState; audit: AuditRecord[] } | { ok: false; code: RefusalCode } {
  const ctx = checkContext(context);
  if (ctx.actor.kind !== "user") return { ok: false, code: "actor_not_allowed" };
  const id = SessionId.safeParse(input.sessionId);
  const level = AutonomyLevel.safeParse(input.autonomyLevel ?? 2);
  if (!id.success || !level.success) return { ok: false, code: "invalid_command" };
  const work = begin(
    {
      session: {
        id: id.data,
        ownerId: ctx.actor.id,
        status: "provisioning",
        autonomyLevel: level.data,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      },
      tasks: [],
      approvals: [],
      auditSeq: 0,
    },
    ctx,
  );
  note(work, "session.created", { to: "provisioning", autonomyLevel: level.data });
  return { ok: true, state: work.state, audit: work.audit };
}

/** A refusal as a step of its own, also for checks made outside the engine. */
export function refuseStep(
  state: SessionState,
  code: RefusalCode,
  about: Record<string, unknown>,
  context: CommandContext,
): StepResult {
  const work = begin(state, checkContext(context));
  note(work, "command.refused", { code, ...about });
  return { ok: false, code, state: work.state, audit: work.audit };
}

/**
 * Apply one command to a session. Pure: the state passed in is never touched, and the clock and
 * the caller come in as arguments. The command is `unknown` because it may come from a model or
 * a phone, and it is validated here before anything reads it.
 *
 * It takes the actor as given. `dispatch` is what makes sure the actor came from `authenticate`.
 */
export function applyCommand(state: SessionState, command: unknown, context: CommandContext): StepResult {
  const ctx = checkContext(context);
  const refuse = (code: RefusalCode, about: Record<string, unknown>) => refuseStep(state, code, about, ctx);
  const stranger = ctx.actor.kind === "user" && ctx.actor.id !== state.session.ownerId;

  const parsed = SessionCommand.safeParse(command);
  // what an unreadable command said is not copied into the trail
  // a stranger hears the same whatever they sent, or the answer tells them that there is a session
  if (!parsed.success) return refuse(stranger ? "not_owner" : "invalid_command", {});
  const cmd = parsed.data;
  const about = { command: cmd.type, ...("taskId" in cmd ? { taskId: cmd.taskId } : {}) };

  if (stranger) return refuse("not_owner", about);
  if (!COMMAND_ACTORS[cmd.type].includes(ctx.actor.kind)) return refuse("actor_not_allowed", about);
  if (state.session.status === "stopped") return refuse("session_stopped", about);

  const work = begin(state, ctx);
  const code = carryOut(work, cmd);
  if (code) return refuse(code, about);
  return { ok: true, state: work.state, audit: work.audit };
}
