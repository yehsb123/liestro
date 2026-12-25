import type { AuditRecord } from "@particle/contracts";
import { chainHead, extendChain, type ChainedAuditRecord } from "./audit-chain";
import type { SessionEraser } from "./owner-data";
import { assertAccountedFor, type SessionChange, type SessionStore } from "./ports";
import type { SessionState } from "./state";

/**
 * A store for tests and local runs. It keeps everything until the process ends.
 *
 * It refuses a change whose records do not account for it, so a caller that dropped the audit
 * trail on the way here finds out instead of saving a change nobody can explain.
 */
export class InMemorySessionStore implements SessionStore, SessionEraser {
  private readonly sessions = new Map<string, { state: SessionState; chain: ChainedAuditRecord[] }>();

  async load(sessionId: string): Promise<SessionState | undefined> {
    const held = this.sessions.get(sessionId);
    return held && structuredClone(held.state);
  }

  async commit(change: SessionChange): Promise<boolean> {
    assertAccountedFor(change);
    const { expectedSeq, state, audit } = change;
    const id = state.session.id;
    const held = this.sessions.get(id);
    if ((held?.state.auditSeq ?? 0) !== expectedSeq) return false;
    const chain = held?.chain ?? [];
    this.sessions.set(id, {
      state: structuredClone(state),
      chain: [...chain, ...extendChain(chainHead(id, chain), structuredClone([...audit]))],
    });
    return true;
  }

  async listAudit(sessionId: string): Promise<AuditRecord[]> {
    return (await this.listAuditChain(sessionId)).map((entry) => entry.record);
  }

  async listAuditChain(sessionId: string): Promise<ChainedAuditRecord[]> {
    return structuredClone(this.sessions.get(sessionId)?.chain ?? []);
  }

  async list({ ownerId, running }: { ownerId?: string; running?: true }): Promise<string[]> {
    return [...this.sessions.values()]
      .filter(({ state }) => ownerId === undefined || state.session.ownerId === ownerId)
      .filter(({ state }) => !running || state.tasks.some((t) => t.status === "running"))
      .map(({ state }) => state.session.id);
  }

  async erase(sessionId: string, ownerId: string): Promise<boolean> {
    return this.sessions.get(sessionId)?.state.session.ownerId === ownerId && this.sessions.delete(sessionId);
  }
}
