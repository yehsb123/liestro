import type { RefusalCode } from "./commands";
import { dispatch, recordRefusal } from "./dispatch";
import type { GrantLedger } from "./grant-ledger";
import { isIdentityRevoked, isVerifiedOwner, isVerifiedSystem } from "./identity";
import type { SessionStore } from "./ports";
import { SessionState, type Actor } from "./state";
import { RevocationSubject, subjectKey } from "./subjects";

export type RevocationResult =
  | {
      ok: true;
      /** sessions whose tasks were stopped and whose trail says so */
      sessions: string[];
      /** sessions where that could not be saved. The access is gone all the same; ask again. */
      pending: string[];
    }
  | { ok: false; code: RefusalCode };

/**
 * Withdraw a person's, a device's, a session's or an agent's access, for good.
 *
 * The ledger comes first and takes effect at once: no claim that depends on the subject can be
 * made, redeemed, kept alive or used from then on, and no identity of theirs is accepted. The
 * sessions come second: unfinished tasks are cancelled and approvals voided, on the record. The
 * runner of a task that is running stops it at its next heartbeat.
 */
export async function revokeAccess(
  deps: { ledger: GrantLedger; sessions: SessionStore; system: Actor; clock: () => string },
  requested: unknown,
  by: Actor,
): Promise<RevocationResult> {
  const { ledger, sessions, system, clock } = deps;
  const parsed = RevocationSubject.safeParse(requested);
  if (!parsed.success) return { ok: false, code: "invalid_command" };
  const subject = parsed.data;

  let ownerId: string;
  if (subject.kind === "session" || subject.kind === "agent") {
    const loaded = await sessions.load(subject.sessionId);
    if (!loaded) return { ok: false, code: "session_not_found" };
    ownerId = SessionState.parse(loaded).session.ownerId;
  } else {
    ownerId = subject.userId;
  }

  const now = clock();
  const allowed = isVerifiedOwner(by, ownerId, now) || isVerifiedSystem(by, now);
  if (!allowed || (await isIdentityRevoked(by))) {
    if (!("sessionId" in subject)) return { ok: false, code: "actor_not_allowed" };
    const refusal = await recordRefusal(sessions, subject.sessionId, "actor_not_allowed", { command: "access.revoke" }, { now, actor: by });
    return refusal.ok ? { ok: false, code: "actor_not_allowed" } : refusal;
  }

  await ledger.revoke(subjectKey(subject), JSON.stringify(by));

  const affected = "sessionId" in subject ? [subject.sessionId] : await sessions.list({ ownerId });
  const done: string[] = [];
  const pending: string[] = [];
  for (const sessionId of affected) {
    const command = { type: "access.revoke", subject, by: { ...by } };
    const saved = await dispatch(sessions, sessionId, command, { now: clock(), actor: system }).catch(() => undefined);
    // a session that was already stopped has nothing left to stop
    const settled = saved?.ok || (saved && !saved.ok && saved.code === "session_stopped");
    (settled ? done : pending).push(sessionId);
  }
  return { ok: true, sessions: done, pending };
}
