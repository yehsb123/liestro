import { randomUUID, type KeyObject } from "node:crypto";
import { z } from "zod";
import { Identifier, IsoTimestamp, SessionId } from "@particle/contracts";
import { argsHashOf, resourceOf, riskOf, type ServerAction, type ServerActionKind } from "./actions";
import { actionIdOf, approvalFor, findRunningTask } from "./approval";
import type { LossReason, RefusalCode } from "./commands";
import { Sha256, digestOf, macMatches, macOf } from "./digest";
import type { GrantLedger } from "./grant-ledger";
import { isIdentityRevoked, workerFault, type WorkerIdentity } from "./identity";
import { openIsolationProof, type IsolationReport } from "./isolation-proof";
import { policyVersion } from "./policy";
import type { RunningTask, SessionStore } from "./ports";
import { SessionState, type ServerSession } from "./state";
import { subjectsOf } from "./subjects";
import { surfaceOf } from "./surface-locks";

/** How long a worker has between being handed a task and acting on it. */
export const GRANT_TTL_MS = 60 * 1_000;

/** Leave for one worker to carry out one action, once. */
export const GrantClaims = z
  .object({
    grantId: Identifier,
    sessionId: SessionId,
    taskId: Identifier,
    actionId: Sha256,
    /** the fencing token: whatever the holder touches can refuse it once it has seen a higher one */
    fence: z.number().int().positive(),
    argsHash: Sha256,
    policyVersion: Sha256,
    workerId: Identifier,
    tool: Identifier,
    issuedAt: IsoTimestamp,
    expiresAt: IsoTimestamp,
  })
  .strict();
export type GrantClaims = z.infer<typeof GrantClaims>;

export const ExecutionGrant = z.object({ claims: GrantClaims, mac: Sha256 }).strict();
export type ExecutionGrant = z.infer<typeof ExecutionGrant>;

/**
 * How long a claim stands without a sign of life from its runner, and how often the runner gives
 * one. A withdrawal reaches a running task within one heartbeat.
 */
export type LeaseTerms = { ttlMs: number; heartbeatMs: number };
export const DEFAULT_LEASE: LeaseTerms = { ttlMs: 30_000, heartbeatMs: 2_000 };

type Refused = { ok: false; code: RefusalCode };
export type IssueResult = { ok: true; grant: ExecutionGrant } | Refused;
export type RedeemResult = { ok: true; claims: GrantClaims; task: RunningTask } | Refused;

const PURPOSE = "doom.execution.grant.v1";
const refused = (code: RefusalCode): Refused => ({ ok: false, code });

/** A check that could not be made counts as a no. */
async function failClosed<T>(check: () => Promise<T>): Promise<T | Refused> {
  try {
    return await check();
  } catch {
    return refused("check_failed");
  }
}

const FAULT = {
  used: "grant_used",
  busy: "resource_busy",
  revoked: "grant_revoked",
  unknown: "grant_invalid",
  lapsed: "lease_lost",
  stale: "fence_stale",
} as const;

/**
 * What an action changes, so that two claims on one thing can be told apart from two things. A session
 * has one browser and one desktop, so everything done with either is one thing, reading included.
 */
function resourceKey(sessionId: string, action: ServerAction): string | undefined {
  const surface = surfaceOf(action.kind);
  if (surface) return digestOf("liestro.surface.v1", { sessionId, surface });
  if (riskOf(action) === "read") return undefined;
  return digestOf("liestro.resource.v1", { sessionId, resource: resourceOf(action) });
}

/**
 * Hands out and takes back execution grants. It lives in the control area with both keys. A worker
 * gets a grant and has to come back here with its own identity before it acts.
 */
export class ExecutionAuthority {
  readonly lease: LeaseTerms;

  constructor(
    private readonly deps: {
      /** signs grants; held nowhere else */
      grantKey: KeyObject;
      /** the `ServerHost`'s key for its isolation reports */
      isolationKey: KeyObject;
      ledger: GrantLedger;
      sessions: SessionStore;
      clock: () => string;
      lease?: LeaseTerms;
    },
  ) {
    this.lease = deps.lease ?? DEFAULT_LEASE;
    // a runner gives up after half the lease, so it needs a few heartbeats inside that
    if (!(this.lease.heartbeatMs > 0 && this.lease.heartbeatMs * 4 <= this.lease.ttlMs)) {
      throw new Error("a lease has to outlast at least four heartbeats");
    }
  }

  /** The isolated worker a proof speaks for, if it is fit for this action in this session now. */
  workerBehind(
    proof: unknown,
    session: Pick<ServerSession, "id" | "ownerId">,
    action: ServerActionKind,
  ): IsolationReport | undefined {
    const { isolationKey, clock } = this.deps;
    return openIsolationProof(proof, { key: isolationKey, sessionId: session.id, ownerId: session.ownerId, action, now: clock() });
  }

  /** One grant for a task that is running, made out to the worker in the proof. Never a second one. */
  issue(request: { sessionId: string; taskId: string; isolation: unknown }): Promise<IssueResult> {
    const { sessionId, taskId } = request;
    return failClosed<IssueResult>(async () => {
      const running = await this.runningTask(sessionId, taskId);
      if (!running.ok) return running;
      const { task, state } = running;
      const { action } = task;
      const worker = this.workerBehind(request.isolation, state.session, action.kind);
      if (!worker) return refused("executor_not_isolated");

      const names = {
        grantId: randomUUID(),
        sessionId,
        taskId,
        actionId: actionIdOf(sessionId, task),
        workerId: worker.workerId,
      };
      const subjects = subjectsOf(state.session, task, approvalFor(state, taskId));
      const claim = { ...names, resource: resourceKey(sessionId, action), subjects };
      const issuedAt = this.deps.clock();
      const opened = await this.deps.ledger.open(claim, this.lease.ttlMs);
      if (!opened.ok) return refused(FAULT[opened.reason]);

      const claims = GrantClaims.parse({
        ...names,
        fence: opened.fence,
        argsHash: argsHashOf(action),
        policyVersion: policyVersion(),
        tool: worker.tool,
        issuedAt,
        expiresAt: new Date(Date.parse(issuedAt) + GRANT_TTL_MS).toISOString(),
      });
      return { ok: true, grant: { claims, mac: macOf(PURPOSE, claims, this.deps.grantKey) } };
    });
  }

  /**
   * Spend a grant, right before acting. The saved session is read again, so a task that was
   * cancelled, or whose approval no longer holds, stops here. What comes back is the action to
   * carry out, whatever the worker was told before.
   */
  redeem(grant: unknown, worker: WorkerIdentity | undefined): Promise<RedeemResult> {
    return failClosed<RedeemResult>(async () => {
      const checked = await this.verify(grant, worker);
      if (!checked.ok) return checked;
      const spent = await this.deps.ledger.redeem(checked.claims.grantId);
      return spent === "ok" ? checked : refused(FAULT[spent]);
    });
  }

  /**
   * Whether the holder of a redeemed grant may touch something protected at this moment. To be
   * asked right before each use. A withdrawn subject, a lost lease and a newer fence all stop it.
   */
  access(grant: unknown, worker: WorkerIdentity | undefined): Promise<RedeemResult> {
    return failClosed<RedeemResult>(async () => {
      // the minute a grant is good for is the time to start in; from then on the lease counts
      const checked = await this.verify(grant, worker, "started");
      if (!checked.ok) return checked;
      const answer = await this.deps.ledger.access(checked.claims.grantId);
      return answer === "ok" ? checked : refused(FAULT[answer]);
    });
  }

  /**
   * A sign of life from the runner. The answer is no as well when the task was cancelled or its
   * session stopped, so that those end the work too. Rejects when a store cannot be reached.
   */
  async heartbeat(grant: ExecutionGrant): Promise<"ok" | LossReason> {
    const running = await this.runningTask(grant.claims.sessionId, grant.claims.taskId);
    if (!running.ok) return "grant_revoked";
    const answer = await this.deps.ledger.heartbeat(grant.claims.grantId, this.lease.ttlMs);
    if (answer === "ok") return "ok";
    return answer === "unknown" ? "lease_lost" : FAULT[answer];
  }

  /** The work is over, its container is gone and its result is saved. */
  settle(grant: ExecutionGrant): Promise<void> {
    return this.deps.ledger.settle(grant.claims.grantId);
  }

  /** Whether the holder of a redeemed grant may be lent a credential. Says yes once per grant. */
  lend(grant: unknown, worker: WorkerIdentity | undefined): Promise<RedeemResult> {
    return failClosed<RedeemResult>(async () => {
      const checked = await this.verify(grant, worker);
      if (!checked.ok) return checked;
      return (await this.deps.ledger.lend(checked.claims.grantId)) ? checked : refused("grant_used");
    });
  }

  /**
   * Take a grant back, or close it once the work is over. Answers whether it had been redeemed and
   * stood until now.
   */
  revoke(grant: ExecutionGrant): Promise<boolean> {
    return this.deps.ledger.end(grant.claims.grantId);
  }

  private async verify(
    grant: unknown,
    worker: WorkerIdentity | undefined,
    stage: "starting" | "started" = "starting",
  ): Promise<RedeemResult> {
    const parsed = ExecutionGrant.safeParse(grant);
    if (!parsed.success) return refused("grant_invalid");
    const { claims, mac } = parsed.data;
    if (!macMatches(mac, PURPOSE, claims, this.deps.grantKey)) return refused("grant_invalid");

    const running = await this.runningTask(claims.sessionId, claims.taskId);
    const revoked = worker !== undefined && (await isIdentityRevoked(worker));
    // the clock is read after the wait for the store
    const now = this.deps.clock();
    const fault = workerFault(worker, now);
    if (fault) return refused(fault);
    if (worker?.workerId !== claims.workerId || worker.sessionId !== claims.sessionId) return refused("grant_invalid");
    if (revoked) return refused("identity_revoked");
    if (stage === "starting" && !(Date.parse(now) < Date.parse(claims.expiresAt))) return refused("grant_expired");

    if (!running.ok) return running;
    const { task } = running;
    if (claims.actionId !== actionIdOf(claims.sessionId, task)) return refused("approval_mismatch");
    if (claims.argsHash !== argsHashOf(task.action)) return refused("approval_mismatch");
    if (claims.policyVersion !== policyVersion()) return refused("approval_policy_changed");
    return { ok: true, claims, task };
  }

  private async runningTask(
    sessionId: string,
    taskId: string,
  ): Promise<{ ok: true; task: RunningTask; state: SessionState } | Refused> {
    const loaded = await this.deps.sessions.load(sessionId);
    if (!loaded) return refused("session_not_found");
    const state = SessionState.parse(loaded);
    if (state.session.id !== sessionId) return refused("session_not_found");
    const found = findRunningTask(state, taskId);
    return found.ok ? { ok: true, task: found.task, state } : found;
  }
}
