import type { AuditRecord } from "@particle/contracts";
import type { ServerActionKind } from "./actions";
import type { ChainedAuditRecord } from "./audit-chain";
import type { ExecutionGrant } from "./execution";
import type { IsolationProof } from "./isolation-proof";
import type { ServerTask, SessionState } from "./state";

/**
 * What this package needs from the outside. The store is in memory here and in Postgres in
 * `@particle/persistence/server`. Containers come from `docker-sandbox.ts`. There is no virtual
 * machine, browser, desktop or coding agent behind these yet.
 */

/** One step to save: the new state and the records that explain it. */
export type SessionChange = {
  /** the `auditSeq` the step started from; 0 for a new session */
  expectedSeq: number;
  state: SessionState;
  audit: readonly AuditRecord[];
};

export interface SessionStore {
  load(sessionId: string): Promise<SessionState | undefined>;
  /**
   * Save the state and its records together or not at all. False means somebody else saved
   * first, and nothing was written.
   */
  commit(change: SessionChange): Promise<boolean>;
  listAudit(sessionId: string): Promise<AuditRecord[]>;
  /** The same records with their hashes. `commit` extends the chain in the same write. */
  listAuditChain(sessionId: string): Promise<ChainedAuditRecord[]>;
  /** The ids of the sessions that belong to `ownerId`, or that have a task marked `running`. */
  list(filter: { ownerId?: string; running?: true }): Promise<string[]>;
}

/** Throws when the records do not account for the change, so nobody saves one without its trail. */
export function assertAccountedFor({ expectedSeq, state, audit }: SessionChange): void {
  const contiguous = audit.every((record, i) => record.detail.seq === expectedSeq + i + 1);
  if (audit.length === 0 || !contiguous || state.auditSeq !== expectedSeq + audit.length) {
    throw new Error("a session change must be saved with the audit records it produced");
  }
}

/** A task the engine has let start. An executor takes nothing else. */
export type RunningTask = ServerTask & { status: "running" };

/** `unknown` says that nobody can tell whether the action took effect, so it must not be repeated. */
export type TaskOutcome = { ok: true; outputRef?: string } | { ok: false; message: string; unknown?: true };

/**
 * Carries out actions on one surface: files, memory, the browser, the desktop, the coding agent
 * or Spaces. An executor never decides whether an action is allowed. It must refuse when the
 * element it was given is no longer the one that was read.
 */
export interface TaskExecutor {
  readonly handles: readonly ServerActionKind[];
  /**
   * The `ServerHost`'s signed statement of how the worker behind this executor was started. One
   * without it is a mock, and `runTask` does not use it outside this package's tests.
   */
  readonly isolation?: IsolationProof;
  /**
   * `grant` has to be redeemed at the `ExecutionAuthority`, with the worker's own identity, right
   * before the action is carried out. It is missing only for a mock.
   */
  execute(task: RunningTask, grant?: ExecutionGrant): Promise<TaskOutcome>;
  /** Stop a task that was cancelled while running. What it already did is not undone. */
  cancel(taskId: string): Promise<void>;
  /** Set when `cancel` resolves only once nothing of the worker is running any more. */
  readonly cancelEndsWorker?: boolean;
}

/**
 * Creates and removes the isolated machine a session lives in. Every container it starts has to
 * come from a spec `WorkerSpec` accepts.
 */
export interface ServerHost {
  provision(sessionId: string): Promise<void>;
  /** Stops everything running in it and keeps the files. */
  stop(sessionId: string): Promise<void>;
  /** Removes it, files and memory included. */
  destroy(sessionId: string): Promise<void>;
}
