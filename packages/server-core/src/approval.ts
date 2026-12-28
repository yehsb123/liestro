import { argsHashOf, resourceOf, riskOf, sameAction } from "./actions";
import type { RefusalCode } from "./commands";
import { digestOf } from "./digest";
import { gateAction } from "./gate";
import { forbiddenByPolicy, policyVersion } from "./policy";
import type { RunningTask } from "./ports";
import type { ServerSession, ServerTask, SessionState, TaskApproval } from "./state";

/** How long an approval stands. It covers the wait for an answer and the wait to start. */
export const APPROVAL_TTL_MS = 15 * 60 * 1_000;

export function approvalFor(state: SessionState, taskId: string): TaskApproval | undefined {
  return state.approvals.find((a) => a.taskId === taskId);
}

/** Names one submission. A task made later under the same name gets a different one. */
export function actionIdOf(sessionId: string, task: Pick<ServerTask, "id" | "createdAt">): string {
  return digestOf("doom.action.id.v1", { sessionId, taskId: task.id, createdAt: task.createdAt });
}

/**
 * A digest of what the person is asked about. It has no key, so it catches a row that was edited
 * and not somebody who can also work the digest out again. The signed audit checkpoint is for that.
 */
export function approvalDigest(approval: Omit<TaskApproval, "digest">): string {
  const { id, sessionId, taskId, actionId, capabilityId, action, target, argsHash, policyVersion: policy } = approval;
  const { risk, createdAt, expiresAt } = approval;
  return digestOf("doom.approval.v2", {
    id, sessionId, taskId, actionId, capabilityId, action, target, argsHash, policy, risk, createdAt, expiresAt,
  });
}

/** Ties the answer to the question, the person who gave it and the moment they did. */
export function decisionDigest({ digest, decidedBy, decidedAt }: TaskApproval): string {
  return digestOf("doom.approval.decision.v1", { digest, decidedBy, decidedAt });
}

/** Whether the question itself is still the one that was asked, about this task. */
export function questionFault(session: ServerSession, task: ServerTask, approval: TaskApproval): RefusalCode | undefined {
  const intact =
    approval.digest === approvalDigest(approval) &&
    approval.sessionId === session.id &&
    approval.taskId === task.id &&
    approval.actionId === actionIdOf(session.id, task) &&
    approval.capabilityId === approval.action.kind &&
    approval.target === resourceOf(approval.action) &&
    approval.argsHash === argsHashOf(approval.action) &&
    approval.risk === riskOf(approval.action) &&
    Date.parse(approval.expiresAt) - Date.parse(approval.createdAt) <= APPROVAL_TTL_MS;
  if (!intact) return "approval_tampered";
  if (!sameAction(approval.action, task.action)) return "approval_mismatch";
  return approval.policyVersion === policyVersion() ? undefined : "approval_policy_changed";
}

/** Whether the owner said yes to exactly this task while the question was open. */
export function grantFault(
  session: ServerSession,
  task: ServerTask,
  approval: TaskApproval | undefined,
): RefusalCode | undefined {
  if (approval?.status !== "approved") return "approval_required";
  if (approval.decidedBy?.kind !== "user" || approval.decidedBy.id !== session.ownerId) return "approval_required";
  const fault = questionFault(session, task, approval);
  if (fault) return fault;
  if (approval.decisionDigest !== decisionDigest(approval)) return "approval_tampered";
  return within(approval, approval.decidedAt) ? undefined : "approval_tampered";
}

function within(approval: TaskApproval, time: string | undefined): boolean {
  if (time === undefined) return false;
  const at = Date.parse(time);
  return at >= Date.parse(approval.createdAt) && at < Date.parse(approval.expiresAt);
}

/**
 * Whether this would repeat something that may already have happened. The agent may not do that by
 * itself. A person may, by submitting the action themselves, and once theirs has succeeded the
 * question is settled for the agent too. Repeating a read harms nothing.
 *
 * A task still marked `running` counts too: its runner may have died before it could say anything.
 *
 * Code is the exception once its run has ended. It has no network, so all it can have changed is the
 * session's own files, and a person approves every run (ADR 0024).
 */
export function repeatsUnknownOutcome(state: SessionState, task: Pick<ServerTask, "id" | "action" | "submittedBy">): boolean {
  if (task.submittedBy.kind === "user" || riskOf(task.action) === "read") return false;
  const same = (other: ServerTask) => other.id !== task.id && sameAction(other.action, task.action);
  const open = state.tasks.filter((t) => ((t.outcomeUnknown && t.action.kind !== "code.run") || t.status === "running") && same(t));
  if (open.length === 0) return false;
  const settled = state.tasks.filter((t) => t.status === "succeeded" && t.submittedBy.kind === "user" && same(t));
  return open.some((u) => !settled.some((s) => Date.parse(s.createdAt) >= Date.parse(u.updatedAt)));
}

/**
 * The running task a side effect is about to be carried out for, or why there is none. Drivers
 * and the secret broker ask this again instead of trusting the caller that reached them.
 */
export function findRunningTask(
  state: SessionState,
  taskId: string,
): { ok: true; task: RunningTask } | { ok: false; code: RefusalCode } {
  if (state.session.status === "stopped") return { ok: false, code: "session_stopped" };
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, code: "task_not_found" };
  if (task.status === "awaiting_approval") return { ok: false, code: "approval_required" };
  if (task.status !== "running") return { ok: false, code: "wrong_task_status" };
  if (forbiddenByPolicy(task.action)) return { ok: false, code: "policy_denied" };
  if (gateAction(task.action, state.session.autonomyLevel, task.submittedBy.kind) !== "authorized") {
    const approval = approvalFor(state, taskId);
    const fault = grantFault(state.session, task, approval);
    if (fault) return { ok: false, code: fault };
    // running on an approval means `task.start` spent it, and did so in time
    if (!approval || !within(approval, approval.usedAt)) return { ok: false, code: "approval_tampered" };
  }
  return { ok: true, task: task as RunningTask };
}
