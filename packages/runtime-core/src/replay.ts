import type { IngestResult, RuntimeClock, RuntimeCore } from "./index";
import type { AutonomyLevel, MatterEvent } from "@particle/contracts";
import { createRuntimeCore } from "./factory";

export type ReplayResult = {
  core: RuntimeCore;
  steps: IngestResult[];
};

/**
 * Replay an event log through a fresh RuntimeCore. Because every stage is deterministic
 * given the clock and the mock brain, replaying the same events reproduces the exact same
 * world state, UI, and audit trail — the property that makes the runtime debuggable.
 */
export async function replay(
  events: MatterEvent[],
  clock?: RuntimeClock,
  opts: { memory?: { preferences?: { key: string; weight: number }[] } | null; autonomyLevel?: AutonomyLevel | ((event: MatterEvent) => AutonomyLevel | undefined) } = {},
): Promise<ReplayResult> {
  // Event-sourced clock: "now" is the timestamp of the event being replayed, so cooldown/dwell
  // guards see the same gaps they saw live. A wall clock would collapse minutes into microseconds
  // and reject morphs that were allowed the first time.
  // It only ever moves forward. A log is in the order the runtime received events, but their
  // timestamps come from whichever machine sent them, so two sensors with slightly different
  // clocks can put an earlier time after a later one. Live, guards ran against the server's own
  // clock and never saw time go backwards; letting it here would block morphs on a cooldown that
  // has not actually elapsed and make a replay disagree with the run it is meant to reproduce.
  // The first event seeds the clock, and its timestamp comes from whichever machine sent it. One
  // that cannot be read left currentMs as NaN, and every comparison below against NaN is false —
  // so the clock never moved again and every record in the replay was stamped with a string
  // nothing can parse. The explicit finiteness test in the loop reads as intent; this is where it
  // actually decides anything.
  const EPOCH = new Date(0).toISOString();
  let current = events[0]?.timestamp ?? EPOCH;
  let currentMs = Date.parse(current);
  if (!Number.isFinite(currentMs)) {
    current = EPOCH;
    currentMs = 0;
  }
  const eventClock: RuntimeClock = { iso: () => current, ms: () => currentMs };
  const core = createRuntimeCore(clock ?? eventClock);
  // nor is the autonomy level, and a body that was not let to change must not change here
  const { autonomyLevel } = opts;
  // learned preferences are not events — seed them so a verify run judges the log the same way
  if (opts.memory && events[0]) core.importMemory(events[0].sessionId, opts.memory);
  const steps: IngestResult[] = [];
  for (const event of events) {
    const at = Date.parse(event.timestamp);
    if (Number.isFinite(at) && at >= currentMs) {
      current = event.timestamp;
      currentMs = at;
    }
    const level = typeof autonomyLevel === "function" ? autonomyLevel(event) : autonomyLevel;
    if (level !== undefined) core.setAutonomyLevel(level);
    steps.push(await core.ingest(event));
  }
  return { core, steps };
}
