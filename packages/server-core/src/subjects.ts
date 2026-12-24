import { z } from "zod";
import { Identifier, SessionId } from "@particle/contracts";
import { canonicalJson } from "./digest";
import type { ServerSession, ServerTask, TaskApproval } from "./state";

/**
 * Whose access can be withdrawn. A device is named together with its person and an agent together
 * with its session, so that withdrawing one never reaches a namesake that belongs to somebody else.
 */
export const RevocationSubject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), userId: Identifier }).strict(),
  z.object({ kind: z.literal("device"), userId: Identifier, deviceId: Identifier }).strict(),
  z.object({ kind: z.literal("session"), sessionId: SessionId }).strict(),
  z.object({ kind: z.literal("agent"), sessionId: SessionId, agentId: Identifier }).strict(),
]);
export type RevocationSubject = z.infer<typeof RevocationSubject>;

/** One spelling per subject, for a store to compare. */
export function subjectKey(subject: RevocationSubject): string {
  return canonicalJson(subject);
}

/** Everyone a task depends on. It loses its leave to run as soon as one of them is withdrawn. */
export function subjectsOf(
  session: ServerSession,
  task: Pick<ServerTask, "submittedBy">,
  approval: TaskApproval | undefined,
): string[] {
  const subjects: RevocationSubject[] = [
    { kind: "session", sessionId: session.id },
    { kind: "user", userId: session.ownerId },
  ];
  if (task.submittedBy.kind === "agent") {
    subjects.push({ kind: "agent", sessionId: session.id, agentId: task.submittedBy.id });
  }
  for (const person of [task.submittedBy, approval?.decidedBy]) {
    if (person?.kind !== "user" || person.deviceId === undefined) continue;
    subjects.push({ kind: "device", userId: person.id, deviceId: person.deviceId });
  }
  return [...new Set(subjects.map(subjectKey))];
}
