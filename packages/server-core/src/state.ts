import { z } from "zod";
import {
  ApprovalRequest,
  AutonomyLevel,
  Identifier,
  IsoTimestamp,
  MAX_FAILURE_MESSAGE,
  MAX_REASON_SUMMARY,
  SessionId,
} from "@particle/contracts";
import { ServerAction, sameAction } from "./actions";
import { Sha256 } from "./digest";
import { gateAction } from "./gate";
import { isPublicHost } from "./policy";

/**
 * Who is behind a command: the person who owns the server, the agent working in it, or the
 * server's own machinery. The transport that authenticated the caller fills this in. It is never
 * read from the command itself, because a model may have written the command.
 */
export const Actor = z
  .object({
    kind: z.enum(["user", "agent", "system"]),
    id: Identifier,
    /** which phone or browser, so the trail can say where an approval came from */
    deviceId: Identifier.optional(),
  })
  .strict();
export type Actor = z.infer<typeof Actor>;
export type ActorKind = Actor["kind"];

export const SessionStatus = z.enum(["provisioning", "ready", "paused", "stopped"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const MAX_ALLOWED_HOSTS = 100;

/**
 * A host a session's browser and desktop may reach: a name, or `*.` and a name for everything below it.
 * At least two labels have to follow the star. An IP address is not a name.
 */
export const AllowedHost = z
  .string()
  .max(253)
  .toLowerCase()
  .regex(/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/)
  .refine((entry) => isPublicHost(entry.replace(/^\*\./, "")), { message: "not a host on the internet" });

export const ServerSession = z.object({
  id: SessionId,
  ownerId: Identifier,
  status: SessionStatus,
  autonomyLevel: AutonomyLevel,
  /** missing means none; see `sessionAllows` */
  allowedHosts: z.array(AllowedHost).max(MAX_ALLOWED_HOSTS).optional(),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
});
export type ServerSession = z.infer<typeof ServerSession>;

export const TaskStatus = z.enum([
  "awaiting_approval",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "rejected", // a person said no
  "denied", // the autonomy level does not let the agent ask
  "expired", // nobody answered, or the answer went unused, in time
  "unknown", // its runner or its access was lost while it ran, so nobody saw how it ended
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** Every move a task may make. A status with nothing after it is final; a retry is a new task. */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  awaiting_approval: ["queued", "rejected", "cancelled", "expired"],
  queued: ["running", "awaiting_approval", "denied", "cancelled", "expired"],
  running: ["succeeded", "failed", "cancelled", "unknown"],
  succeeded: [],
  failed: [],
  cancelled: [],
  rejected: [],
  denied: [],
  expired: [],
  unknown: [],
};

export function isFinished(status: TaskStatus): boolean {
  return TASK_TRANSITIONS[status].length === 0;
}

export const ServerTask = z.object({
  id: Identifier,
  /** never edited after submission: a different action is a different task */
  action: ServerAction,
  status: TaskStatus,
  submittedBy: Actor,
  /** what the person is shown. Safe to show, and never a chain of thought. */
  reasonSummary: z.string().min(1).max(MAX_REASON_SUMMARY),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
  /** where the result was saved, not the result */
  outputRef: Identifier.optional(),
  failure: z.string().max(MAX_FAILURE_MESSAGE).optional(),
  /** it ended without anybody knowing whether it took effect; see `repeatsUnknownOutcome` */
  outcomeUnknown: z.literal(true).optional(),
});
export type ServerTask = z.infer<typeof ServerTask>;

/**
 * The approval the runtime already has, tied to one task and to the exact action a person saw,
 * and good for a limited time.
 */
export const TaskApproval = ApprovalRequest.omit({ status: true }).extend({
  taskId: Identifier,
  /** this submission of the task and no other; see `actionIdOf` */
  actionId: Sha256,
  action: ServerAction,
  /** what the action touches; see `resourceOf` */
  target: z.string().min(1),
  argsHash: Sha256,
  /** the rules in force when the person was asked */
  policyVersion: Sha256,
  status: z.enum(["pending", "approved", "rejected", "expired", "cancelled"]),
  expiresAt: IsoTimestamp,
  decidedAt: IsoTimestamp.optional(),
  decidedBy: Actor.optional(),
  /** over the question together with who answered it and when; see `decisionDigest` */
  decisionDigest: Sha256.optional(),
  /** over the question as it was asked; see `approvalDigest` */
  digest: Sha256,
  /** when a task started on it. An approval that has this set starts nothing again. */
  usedAt: IsoTimestamp.optional(),
});
export type TaskApproval = z.infer<typeof TaskApproval>;

/**
 * Everything one session's server holds. `auditSeq` counts the audit records written so far, so
 * it moves on every change and doubles as the version a store compares before saving.
 *
 * The refinement is for state read back from storage. A row edited behind the engine's back must
 * not load as a risky task that is already running.
 */
export const SessionState = z
  .object({
    session: ServerSession,
    tasks: z.array(ServerTask),
    approvals: z.array(TaskApproval),
    auditSeq: z.number().int().nonnegative(),
  })
  .superRefine((state, ctx) => {
    for (const approval of state.approvals) {
      if (approval.status === "approved" && approval.decidedBy?.kind !== "user") {
        ctx.addIssue({ code: "custom", message: `approval ${approval.id} was not given by a person` });
      }
    }
    for (const task of state.tasks) {
      if (task.status !== "running") continue;
      // the most permissive level, so that only what always needs a person is held to it here
      if (gateAction(task.action, 4, task.submittedBy.kind) === "authorized") continue;
      const approval = state.approvals.find((a) => a.taskId === task.id);
      if (approval?.status !== "approved" || !sameAction(approval.action, task.action)) {
        ctx.addIssue({ code: "custom", message: `task ${task.id} is running without an approval` });
      }
    }
  });
export type SessionState = z.infer<typeof SessionState>;
