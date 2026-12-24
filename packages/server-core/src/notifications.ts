import type { SessionStore } from "./ports";
import { TaskStatus, isFinished } from "./state";

/**
 * Something happened that a person may want to look at. It says where and never what, because it may
 * end up on a locked screen or pass through a push service. The app shows the rest.
 */
export type Notice = { kind: "approval_needed" | "task_finished" | "session_changed"; sessionId: string };

export type NoticeHub = {
  publish(ownerId: string, notice: Notice): void;
  /** Answers with the way to stop. */
  subscribe(ownerId: string, listener: (notice: Notice) => void): () => void;
};

/** Passes notices on within this process. A listener that throws harms nobody else. */
export function createNoticeHub(): NoticeHub {
  const listeners = new Map<string, Set<(notice: Notice) => void>>();
  return {
    publish: (ownerId, notice) => {
      for (const listener of [...(listeners.get(ownerId) ?? [])]) {
        try {
          listener(notice);
        } catch {
          // its own problem
        }
      }
    },
    subscribe: (ownerId, listener) => {
      const held = listeners.get(ownerId) ?? new Set();
      listeners.set(ownerId, held.add(listener));
      return () => {
        held.delete(listener);
        if (held.size === 0 && listeners.get(ownerId) === held) listeners.delete(ownerId);
      };
    },
  };
}

/**
 * The same store, which also tells the owner about what was saved. Whoever saves, a request, a runner
 * or the clean-up, a notice comes from the record that is on the trail by then.
 */
export function withNotices(store: SessionStore, hub: NoticeHub): SessionStore {
  return {
    load: (sessionId) => store.load(sessionId),
    listAudit: (sessionId) => store.listAudit(sessionId),
    listAuditChain: (sessionId) => store.listAuditChain(sessionId),
    list: (filter) => store.list(filter),
    commit: async (change) => {
      const saved = await store.commit(change);
      if (!saved) return false;
      const { id: sessionId, ownerId } = change.state.session;
      const kinds = new Set<Notice["kind"]>();
      for (const { kind, detail } of change.audit) {
        if (kind === "command.refused") continue;
        const to = TaskStatus.safeParse(detail.to);
        if (kind === "approval.requested") kinds.add("approval_needed");
        else if (kind === "task.status_changed" && to.success && isFinished(to.data)) kinds.add("task_finished");
        else kinds.add("session_changed");
      }
      for (const kind of kinds) hub.publish(ownerId, { kind, sessionId });
      return true;
    },
  };
}
