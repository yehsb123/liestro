import type { LossReason } from "./commands";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";

export type LeaseLoss = { lost: LossReason };

/**
 * Give signs of life for a claim until `stop` is called. `lost` resolves when the claim no longer
 * stands, and never otherwise. When the ledger cannot be reached it gives up after half the lease,
 * so that the work is stopped before somebody else may take it for abandoned.
 */
export function keepLease(authority: ExecutionAuthority, grant: ExecutionGrant): { lost: Promise<LeaseLoss>; stop: () => void } {
  const { ttlMs, heartbeatMs } = authority.lease;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => clearInterval(timer);

  const lost = new Promise<LeaseLoss>((resolve) => {
    const lose = (reason: LossReason) => {
      stop();
      resolve({ lost: reason });
    };
    // counted from when a heartbeat was sent, which is never later than when it was written down
    let heldAt = performance.now();
    let waiting = false;

    const beat = async () => {
      const sentAt = performance.now();
      // looked at first, so a ledger that never answers counts as one that is gone
      if (sentAt - heldAt >= ttlMs / 2) return lose("lease_lost");
      if (waiting) return;
      waiting = true;
      try {
        const answer = await authority.heartbeat(grant);
        if (answer === "ok") heldAt = sentAt;
        else lose(answer);
      } catch {
        // tried again at the next beat, until the time above is up
      } finally {
        waiting = false;
      }
    };
    timer = setInterval(() => void beat(), heartbeatMs);
  });
  return { lost, stop };
}
