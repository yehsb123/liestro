import { z } from "zod";
import { AutonomyLevel, Identifier, MAX_REASON_SUMMARY } from "@particle/contracts";
import { ServerAction } from "./actions";
import { Sha256 } from "./digest";
import { Actor, AllowedHost, MAX_ALLOWED_HOSTS, type ActorKind } from "./state";
import { RevocationSubject } from "./subjects";

/** Why nobody saw how a task ended. */
export const LossReason = z.enum(["lease_lost", "grant_revoked", "fence_stale", "result_lost"]);
export type LossReason = z.infer<typeof LossReason>;

/** Everything that can change a session. There is no other way to change one. */
export const SessionCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.ready") }).strict(),
  z.object({ type: z.literal("session.pause") }).strict(),
  z.object({ type: z.literal("session.resume") }).strict(),
  z.object({ type: z.literal("session.stop") }).strict(),
  z.object({ type: z.literal("session.set_autonomy"), level: AutonomyLevel }).strict(),
  /** everything the session's browser and desktop may reach, in place of the list before */
  z.object({ type: z.literal("session.set_hosts"), hosts: z.array(AllowedHost).max(MAX_ALLOWED_HOSTS) }).strict(),
  z
    .object({
      type: z.literal("task.submit"),
      taskId: Identifier,
      action: ServerAction,
      reasonSummary: z.string().min(1).max(MAX_REASON_SUMMARY),
    })
    .strict(),
  z.object({ type: z.literal("task.start"), taskId: Identifier }).strict(),
  z.object({ type: z.literal("task.succeed"), taskId: Identifier, outputRef: Identifier.optional() }).strict(),
  z
    .object({
      type: z.literal("task.fail"),
      taskId: Identifier,
      message: z.string(),
      /** nobody can say whether the action took effect */
      outcomeUnknown: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal("task.lose"), taskId: Identifier, reason: LossReason }).strict(),
  /** `by` is who asked for it; the server itself sends the command, see `revokeAccess` */
  z.object({ type: z.literal("access.revoke"), subject: RevocationSubject, by: Actor }).strict(),
  z.object({ type: z.literal("task.cancel"), taskId: Identifier }).strict(),
  /** `digest` is that of the question the person saw. The way in over HTTP always sends it. */
  z.object({ type: z.literal("approval.approve"), taskId: Identifier, digest: Sha256.optional() }).strict(),
  z.object({ type: z.literal("approval.reject"), taskId: Identifier }).strict(),
  z.object({ type: z.literal("approvals.expire") }).strict(),
  /** the owner began or stopped watching the desktop; `input` says whether they could also use it */
  z.object({ type: z.literal("desktop.share"), change: z.enum(["opened", "closed"]), input: z.boolean() }).strict(),
]);
export type SessionCommand = z.infer<typeof SessionCommand>;
export type SessionCommandType = SessionCommand["type"];

/** Who may send what. The agent can ask for work and nothing else. */
export const COMMAND_ACTORS: Record<SessionCommandType, readonly ActorKind[]> = {
  "session.ready": ["system"],
  "session.pause": ["user", "system"],
  "session.resume": ["user"],
  "session.stop": ["user", "system"],
  "session.set_autonomy": ["user"],
  "session.set_hosts": ["user"],
  "task.submit": ["user", "agent"],
  "task.start": ["system"],
  "task.succeed": ["system"],
  "task.fail": ["system"],
  "task.lose": ["system"],
  "access.revoke": ["system"],
  "task.cancel": ["user"],
  "approval.approve": ["user"],
  "approval.reject": ["user"],
  "approvals.expire": ["system"],
  "desktop.share": ["user", "system"],
};

export type RefusalCode =
  | "invalid_command"
  | "actor_not_allowed"
  | "not_owner"
  | "session_not_found"
  | "session_exists"
  | "session_not_ready"
  | "session_stopped"
  | "wrong_session_status"
  | "duplicate_task"
  | "too_many_open_tasks"
  | "task_not_found"
  | "wrong_task_status"
  | "approval_required"
  | "approval_not_pending"
  | "approval_mismatch"
  | "approval_expired"
  | "approval_tampered"
  | "approval_used"
  | "approval_policy_changed"
  | "presence_required"
  | "policy_denied"
  | "outcome_unknown"
  | "unauthenticated"
  | "identity_expired"
  | "identity_revoked"
  | "wrong_session"
  | "executor_not_isolated"
  | "sandbox_unavailable"
  | "resource_busy"
  | "lease_lost"
  | "fence_stale"
  | "grant_invalid"
  | "grant_expired"
  | "grant_revoked"
  | "grant_used"
  | "check_failed"
  | "conflict";
