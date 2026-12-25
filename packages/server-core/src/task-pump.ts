import { dispatch, type DispatchResult } from "./dispatch";
import type { SessionStore } from "./ports";
import { SessionState, type Actor, type ServerTask } from "./state";
import { surfaceOf } from "./surface-locks";

export const DEFAULT_PARALLEL_TASKS = 4;

export type TaskPump = {
  /** Look for queued work in a session. To be called after anything that may have queued some. */
  kick(sessionId: string): void;
  /** Start nothing more. What is running is the server's to end. */
  close(): void;
};

type Lane = { key: string; sessionId: string };

const laneOf = (sessionId: string, { submittedBy }: ServerTask): Lane => ({
  key: JSON.stringify([sessionId, submittedBy.kind, submittedBy.id]),
  sessionId,
});

/**
 * Hands queued tasks to `RunningServer.run`. Tasks of one submitter run one after the other, in the
 * order they were submitted, because an agent's later step usually needs its earlier one. Different
 * agents run side by side, up to `maxParallel` in the whole server.
 *
 * It decides nothing: `run` asks the engine again whether the task may start. A task that could not
 * start stays queued and is tried once per kick. One that found the session's browser or desktop in use
 * holds back the later ones of its submitter, and is tried again when a task that used either has ended.
 * In every other case, a person who had the desktop for one, the next sweep tries again.
 */
export function createTaskPump(deps: {
  sessions: SessionStore;
  run: (sessionId: string, taskId: string) => Promise<DispatchResult>;
  say: (line: string) => void;
  maxParallel?: number;
}): TaskPump {
  const { sessions, run, say, maxParallel = DEFAULT_PARALLEL_TASKS } = deps;
  const active = new Set<string>();
  /** lanes to look at again: they were kicked while busy, or while every place was taken */
  const waiting = new Map<string, Lane>();
  /** sessions with a task that found a browser or a desktop in use */
  const blocked = new Set<string>();
  let closed = false;

  const queued = async (sessionId: string): Promise<ServerTask[]> => {
    const loaded = await sessions.load(sessionId);
    if (!loaded) return [];
    const { session, tasks } = SessionState.parse(loaded);
    return session.status === "ready" ? tasks.filter((t) => t.status === "queued") : [];
  };

  const start = (lane: Lane): void => {
    if (closed) return;
    if (active.has(lane.key) || active.size >= maxParallel) {
      waiting.set(lane.key, lane);
      return;
    }
    active.add(lane.key);
    void work(lane)
      .catch(() => say("queued work could not be read, it stays in the queue"))
      .finally(() => {
        active.delete(lane.key);
        const next = [...waiting.values()];
        waiting.clear();
        next.forEach(start);
      });
  };

  const work = async ({ key, sessionId }: Lane): Promise<void> => {
    const tried = new Set<string>();
    while (!closed) {
      const next = (await queued(sessionId)).find((t) => laneOf(sessionId, t).key === key && !tried.has(t.id));
      if (!next) return;
      tried.add(next.id);
      const result = await run(sessionId, next.id);
      if (!result.ok && result.code === "resource_busy") {
        blocked.add(sessionId);
        return;
      }
      // only when it was carried out: two tasks that cannot start would wake each other for ever
      if (result.ok && surfaceOf(next.action.kind) && blocked.delete(sessionId)) kick(sessionId);
    }
  };

  const kick = (sessionId: string): void => {
    if (closed) return;
    queued(sessionId).then(
      (tasks) => new Map(tasks.map((t) => laneOf(sessionId, t)).map((lane) => [lane.key, lane])).forEach(start),
      () => say("queued work could not be read, it stays in the queue"),
    );
  };

  return {
    kick,
    close: () => {
      closed = true;
      waiting.clear();
    },
  };
}

/**
 * Go over every session: let approvals lapse that nobody used in time, and kick what is queued, which
 * after a restart is everything. One session that cannot be read does not hold up the others.
 */
export async function sweepSessions(deps: {
  sessions: SessionStore;
  system: () => Promise<Actor>;
  clock: () => string;
  pump: TaskPump;
  say: (line: string) => void;
}): Promise<void> {
  const { sessions, clock, pump, say } = deps;
  const actor = await deps.system();
  for (const sessionId of await sessions.list({})) {
    try {
      const loaded = await sessions.load(sessionId);
      if (!loaded || loaded.session.status === "stopped") continue;
      const state = SessionState.parse(loaded);
      const lapsing = state.approvals.some((a) => a.status === "pending" || a.status === "approved");
      if (lapsing) await dispatch(sessions, sessionId, { type: "approvals.expire" }, { now: clock(), actor });
      if (state.tasks.some((t) => t.status === "queued")) pump.kick(sessionId);
    } catch {
      say("a session could not be gone over, trying again later");
    }
  }
}
