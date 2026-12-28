import { randomUUID } from "node:crypto";
import { actionIdOf } from "./approval";
import type { LossReason, SessionCommand } from "./commands";
import { dispatch } from "./dispatch";
import type { WorkerContainer } from "./docker-sandbox";
import type { EndReason, GrantLedger, UnsettledExecution } from "./grant-ledger";
import { MAX_ISOLATION_PROOF_TTL_MS } from "./isolation-proof";
import type { SessionStore } from "./ports";
import { SessionState, type Actor } from "./state";

/** The containers of this installation. `DockerSandboxHost` is one of these. */
export interface WorkerContainers {
  list(): Promise<WorkerContainer[]>;
  /** Resolves only when the container is gone. */
  remove(workerId: string): Promise<void>;
  /** Workers `list` leaves out, because what was written down about them cannot be read. */
  unreadable?(): Promise<string[]>;
}

export type ReconcileReport = {
  /** tasks that may have taken effect, as `session/task` */
  unknown: string[];
  /** tasks that were marked running and had never got as far as a worker */
  notStarted: string[];
  /** workers whose container was removed without there being a claim for it */
  orphans: string[];
  /** what could not be done this time, and will be tried again the next */
  failures: string[];
};

const REASON: Record<EndReason, LossReason> = {
  lapsed: "lease_lost",
  revoked: "grant_revoked",
  finished: "result_lost",
};

/**
 * Clean up after runners that died, lost their lease or could not save a result. To be called when
 * a server starts and every so often after that. Several may run at once.
 *
 * It ends claims, removes containers and gives tasks an ending. It starts nothing again, and it
 * deletes no session, no audit record and no volume.
 */
export async function reconcile(deps: {
  sessions: SessionStore;
  ledger: GrantLedger;
  containers: WorkerContainers;
  system: Actor;
  clock: () => string;
  /**
   * How long something may look abandoned before it counts as that. A container younger than this
   * may still be waiting for its task, for as long as its isolation proof is good.
   */
  graceMs?: number;
  /** Workers that wait for their next task without a claim. Whoever keeps them ends them. */
  kept?: () => readonly string[];
}): Promise<ReconcileReport> {
  const { sessions, ledger, containers, system, clock, graceMs = MAX_ISOLATION_PROOF_TTL_MS, kept } = deps;
  const report: ReconcileReport = { unknown: [], notStarted: [], orphans: [], failures: [] };
  const attempt = async (what: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      report.failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** Give a task its ending, if it is still the submission that was claimed and has none yet. */
  const finish = async (run: Omit<UnsettledExecution, "grantId" | "workerId">): Promise<void> => {
    const { sessionId, taskId } = run;
    const loaded = await sessions.load(sessionId);
    const task = loaded && SessionState.parse(loaded).tasks.find((t) => t.id === taskId);
    if (task?.status !== "running" || actionIdOf(sessionId, task) !== run.actionId) return;
    const command: SessionCommand = run.redeemed
      ? { type: "task.lose", taskId, reason: REASON[run.ended] }
      : { type: "task.fail", taskId, message: "nothing was done, the task never reached its worker" };
    const saved = await dispatch(sessions, sessionId, command, { now: clock(), actor: system });
    if (saved.ok) (run.redeemed ? report.unknown : report.notStarted).push(`${sessionId}/${taskId}`);
    // somebody else ending it first is as good
    else if (saved.code !== "wrong_task_status" && saved.code !== "session_stopped") throw new Error(saved.code);
  };

  await attempt("leases", () => ledger.lapse());

  // Not a failure, or one damaged file would keep the server from starting until somebody deletes it.
  const unreadable = new Set<string>();
  await attempt("unreadable records", async () => {
    for (const workerId of (await containers.unreadable?.()) ?? []) unreadable.add(workerId);
  });

  await attempt("claims", async () => {
    for (const run of await ledger.unsettled(graceMs)) {
      let gone = false;
      await attempt(`container of ${run.workerId}`, async () => {
        if (unreadable.has(run.workerId)) return;
        await containers.remove(run.workerId);
        gone = true;
      });
      await attempt(`task ${run.sessionId}/${run.taskId}`, async () => {
        await finish(run);
        // until the container is gone it may still write, so what it held stays held
        if (gone) await ledger.settle(run.grantId);
      });
    }
  });

  await attempt("tasks without a claim", async () => {
    for (const sessionId of await sessions.list({ running: true })) {
      await attempt(`session ${sessionId}`, async () => {
        const loaded = await sessions.load(sessionId);
        for (const task of loaded ? SessionState.parse(loaded).tasks : []) {
          if (task.status !== "running" || Date.parse(clock()) - Date.parse(task.updatedAt) < graceMs) continue;
          // claiming it here is what makes sure that its runner cannot still do so
          const actionId = actionIdOf(sessionId, task);
          const grantId = randomUUID();
          const claim = { actionId, grantId, sessionId, taskId: task.id, workerId: `none-${grantId}`, subjects: [] };
          if (!(await ledger.open(claim, 1)).ok) continue;
          await ledger.end(grantId);
          await finish({ actionId, sessionId, taskId: task.id, redeemed: false, ended: "finished" });
          await ledger.settle(grantId);
        }
      });
    }
  });

  await attempt("containers", async () => {
    // listed before the claims are read, so a claim made in between is seen
    const found = await containers.list();
    const busy = new Set([...(await ledger.busyWorkers()), ...(kept?.() ?? [])]);
    for (const { workerId, createdAt } of found) {
      if (busy.has(workerId) || Date.parse(clock()) - createdAt < graceMs) continue;
      await attempt(`container of ${workerId}`, async () => {
        await containers.remove(workerId);
        report.orphans.push(workerId);
      });
    }
  });

  return report;
}
