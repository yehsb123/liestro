/** What is written down when a worker claims an action. */
export type ExecutionClaim = {
  /** The idempotency key. It names one submission, and one submission is claimed once, ever. */
  actionId: string;
  grantId: string;
  sessionId: string;
  taskId: string;
  workerId: string;
  /** What the action changes. Missing for a read. One claim at a time may hold a resource. */
  resource?: string;
  /** Everyone this claim depends on; see `subjectsOf`. */
  subjects: readonly string[];
};

export type OpenResult = { ok: true; fence: number } | { ok: false; reason: "used" | "busy" | "revoked" };

export type EndReason = "finished" | "revoked" | "lapsed";

/** One claim as a store reads it, at one moment. */
export type HeldGrant = {
  redeemed: boolean;
  lent: boolean;
  ended?: EndReason;
  /** the lease has not run out */
  live: boolean;
  /** somebody it depends on was withdrawn */
  revoked: boolean;
  /** a claim with a higher fence exists for the same resource */
  superseded: boolean;
};

export type LeaseAnswer = "ok" | "revoked" | "lapsed" | "stale" | "unknown";
export type RedeemAnswer = LeaseAnswer | "used";

/** Whether a claim still stands. Every store decides with this, so they cannot come to differ. */
export function leaseAnswer(held: HeldGrant | undefined): LeaseAnswer {
  if (!held) return "unknown";
  if (held.ended === "lapsed") return "lapsed";
  if (held.ended !== undefined || held.revoked) return "revoked";
  if (!held.live) return "lapsed";
  return held.superseded ? "stale" : "ok";
}

export function redeemAnswer(held: HeldGrant | undefined): RedeemAnswer {
  return held?.redeemed ? "used" : leaseAnswer(held);
}

/** Whether a worker that already spent its grant may still touch something protected. */
export function accessAnswer(held: HeldGrant | undefined): LeaseAnswer {
  const answer = leaseAnswer(held);
  return answer === "ok" && !held?.redeemed ? "unknown" : answer;
}

/** A claim that is over, or whose holder went silent, and has not been cleaned up after. */
export type UnsettledExecution = {
  actionId: string;
  grantId: string;
  sessionId: string;
  taskId: string;
  workerId: string;
  redeemed: boolean;
  ended: EndReason;
};

/**
 * Every claim ever made, and whose access was withdrawn. Every method has to be one atomic step in
 * whatever stores it: two callers asking at the same moment must not both be told yes. The records
 * are never deleted, because a claim that is forgotten can be made again. Leases run on the
 * store's own clock, so that hosts do not have to agree on the time.
 */
export interface GrantLedger {
  /** Claim an action. The fence is higher than that of every earlier claim. */
  open(claim: ExecutionClaim, leaseMs: number): Promise<OpenResult>;
  redeem(grantId: string): Promise<RedeemAnswer>;
  /** Mark that a credential was lent on it. True once, for a redeemed grant that still stands. */
  lend(grantId: string): Promise<boolean>;
  /** Whether the holder may touch a protected resource right now. */
  access(grantId: string): Promise<LeaseAnswer>;
  /** Extend the lease. A lease that ran out is not brought back. */
  heartbeat(grantId: string, leaseMs: number): Promise<LeaseAnswer>;
  /**
   * Nothing can be done with it from here on. True when it had been redeemed and stood until now,
   * so that what its holder reports can be believed.
   */
  end(grantId: string): Promise<boolean>;

  /** Withdraw a subject for good, and end every open claim that depends on it, in one step. */
  revoke(subject: string, by: string): Promise<void>;
  isRevoked(subjects: readonly string[]): Promise<boolean>;

  /** End every claim whose lease ran out. */
  lapse(): Promise<void>;
  /** Ended and not settled. One that finished by itself is left out for `graceMs`. */
  unsettled(graceMs: number): Promise<UnsettledExecution[]>;
  /** Its container is gone and its task has an ending. Frees the resource. */
  settle(grantId: string): Promise<void>;
  /** Workers whose claim has not ended. */
  busyWorkers(): Promise<string[]>;
}

type Entry = ExecutionClaim & {
  fence: number;
  leaseUntil: number;
  redeemed: boolean;
  lent: boolean;
  ended?: { reason: EndReason; at: number };
  settled: boolean;
};

/** A ledger for tests and local runs. Nothing is awaited inside a method, so each one is atomic. */
export class InMemoryGrantLedger implements GrantLedger {
  private readonly entries: Entry[] = [];
  private readonly revocations = new Map<string, string>();

  constructor(private readonly now: () => number = Date.now) {}

  async open(claim: ExecutionClaim, leaseMs: number): Promise<OpenResult> {
    if (this.anyRevoked(claim.subjects)) return { ok: false, reason: "revoked" };
    if (this.entries.some((e) => e.actionId === claim.actionId || e.grantId === claim.grantId)) {
      return { ok: false, reason: "used" };
    }
    if (claim.resource !== undefined && this.entries.some((e) => !e.settled && e.resource === claim.resource)) {
      return { ok: false, reason: "busy" };
    }
    const fence = this.entries.length + 1;
    const leaseUntil = this.now() + leaseMs;
    this.entries.push({ ...claim, fence, leaseUntil, redeemed: false, lent: false, settled: false });
    return { ok: true, fence };
  }

  async redeem(grantId: string): Promise<RedeemAnswer> {
    const entry = this.find(grantId);
    const answer = redeemAnswer(this.read(entry));
    if (entry && answer === "ok") entry.redeemed = true;
    return answer;
  }

  async lend(grantId: string): Promise<boolean> {
    const entry = this.find(grantId);
    if (!entry || entry.lent || accessAnswer(this.read(entry)) !== "ok") return false;
    entry.lent = true;
    return true;
  }

  async access(grantId: string): Promise<LeaseAnswer> {
    return accessAnswer(this.read(this.find(grantId)));
  }

  async heartbeat(grantId: string, leaseMs: number): Promise<LeaseAnswer> {
    const entry = this.find(grantId);
    const answer = leaseAnswer(this.read(entry));
    if (entry && answer === "ok") entry.leaseUntil = this.now() + leaseMs;
    return answer;
  }

  async end(grantId: string): Promise<boolean> {
    const entry = this.find(grantId);
    if (!entry) return false;
    const stood = accessAnswer(this.read(entry)) === "ok";
    this.finish(entry, "finished");
    return stood;
  }

  async revoke(subject: string, by: string): Promise<void> {
    if (!this.revocations.has(subject)) this.revocations.set(subject, by);
    for (const entry of this.entries) if (entry.subjects.includes(subject)) this.finish(entry, "revoked");
  }

  async isRevoked(subjects: readonly string[]): Promise<boolean> {
    return this.anyRevoked(subjects);
  }

  async lapse(): Promise<void> {
    for (const entry of this.entries) if (entry.leaseUntil <= this.now()) this.finish(entry, "lapsed");
  }

  async unsettled(graceMs: number): Promise<UnsettledExecution[]> {
    return this.entries.flatMap((entry) => {
      const { ended, actionId, grantId, sessionId, taskId, workerId, redeemed } = entry;
      if (!ended || entry.settled) return [];
      if (ended.reason === "finished" && ended.at > this.now() - graceMs) return [];
      return [{ actionId, grantId, sessionId, taskId, workerId, redeemed, ended: ended.reason }];
    });
  }

  async settle(grantId: string): Promise<void> {
    const entry = this.find(grantId);
    if (entry?.ended) entry.settled = true;
  }

  async busyWorkers(): Promise<string[]> {
    return this.entries.filter((e) => !e.ended).map((e) => e.workerId);
  }

  private find(grantId: string): Entry | undefined {
    return this.entries.find((e) => e.grantId === grantId);
  }

  private anyRevoked(subjects: readonly string[]): boolean {
    return subjects.some((s) => this.revocations.has(s));
  }

  private finish(entry: Entry, reason: EndReason): void {
    entry.ended ??= { reason, at: this.now() };
  }

  private read(entry: Entry | undefined): HeldGrant | undefined {
    return (
      entry && {
        redeemed: entry.redeemed,
        lent: entry.lent,
        ...(entry.ended ? { ended: entry.ended.reason } : {}),
        live: entry.leaseUntil > this.now(),
        revoked: this.anyRevoked(entry.subjects),
        superseded:
          entry.resource !== undefined &&
          this.entries.some((e) => e.resource === entry.resource && e.fence > entry.fence),
      }
    );
  }
}
