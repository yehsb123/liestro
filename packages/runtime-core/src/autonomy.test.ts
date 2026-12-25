import { describe, it, expect } from "vitest";
import { createRuntimeCore } from "./factory";
import { replay } from "./replay";
import { findById } from "@particle/ui-protocol";
import type { AutonomyLevel, MatterEvent } from "@particle/contracts";

/**
 * Level 0 answers only what was asked for and level 1 may only recommend. Reshaping the body is
 * the most visible thing the runtime does on its own, and it did it at both.
 */
function makeClock() {
  let n = 0;
  return { iso: () => `2026-12-25T00:00:${String(n % 60).padStart(2, "0")}Z`, ms: () => (++n) * 10_000 };
}
const ev = (id: string, type = "development.server_error", severity: MatterEvent["severity"] = "critical"): MatterEvent => ({
  id, sessionId: "s", timestamp: "2026-12-25T00:00:00Z", source: "development", type, severity, payload: {},
});

describe("below the adaptive level the body is not reshaped", () => {
  for (const level of [0, 1] as AutonomyLevel[]) {
    it(`holds the morph at level ${level}, and says why`, async () => {
      const core = createRuntimeCore(makeClock());
      core.setAutonomyLevel(level);
      const before = core.getBlueprint("s").root;

      const res = await core.ingest(ev("e1"));
      expect(res.decision?.uiPlan?.intent).toBe("surface_incident"); // the recommendation is still there to read
      expect(res.morph.applied).toBe(false);
      expect(res.morph.guardReasonCodes).toEqual(["autonomy_below_adaptive"]);
      expect(res.retryAfterMs).toBeUndefined(); // waiting does not change what is allowed
      expect(core.getBlueprint("s").root).toEqual(before);
      expect(core.canUndo("s")).toBe(false);
      expect(res.audit.find((a) => a.kind === "morph_blocked")?.detail).toMatchObject({
        intent: "surface_incident",
        reasonCodes: ["autonomy_below_adaptive"],
        autonomyLevel: level,
      });
    });
  }

  it("leaves what is on screen alone when the level drops, the way back included", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1"));
    core.setAutonomyLevel(1);
    const rec = await core.ingest(ev("e2", "development.server_recovered", "info"));
    expect(rec.morph.applied).toBe(false);
    expect(findById(core.getBlueprint("s").root, "incident")).toBeDefined();
    expect(core.undo("s")).not.toBeNull(); // asked for by a person, so it is still theirs to take back
  });

  it("comes out the same in a replay that knows the level each event met", async () => {
    const events = [ev("e1"), ev("e2", "development.server_recovered", "info")];
    const level = (e: MatterEvent): AutonomyLevel => (e.id === "e1" ? 2 : 1);
    const { core } = await replay(events, makeClock(), { autonomyLevel: level });
    expect(findById(core.getBlueprint("s").root, "incident")).toBeDefined();
  });

  it("writes nothing down when there was no change to hold", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1"));
    core.setAutonomyLevel(1);
    const again = await core.ingest(ev("e2"));
    expect(again.audit.some((a) => a.kind === "morph_blocked")).toBe(false);
  });

  it("reshapes again from level 2 up", async () => {
    for (const level of [2, 3, 4] as AutonomyLevel[]) {
      const core = createRuntimeCore(makeClock());
      core.setAutonomyLevel(level);
      expect((await core.ingest(ev("e1"))).morph.applied, String(level)).toBe(true);
    }
  });
});

describe("the level a session's belief says it is at", () => {
  it("follows the level in live sessions, new ones and ones only looked at", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1"));
    core.setAutonomyLevel(1);
    expect(core.getWorld("s").autonomy.level).toBe(1);
    expect(core.peekWorld("ghost").autonomy.level).toBe(1);
    expect(core.getWorld("new").autonomy.level).toBe(1);
  });

  it("is not set back by a snapshot written at another level", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1"));
    const written = core.getWorld("s");
    const later = createRuntimeCore(makeClock());
    later.setAutonomyLevel(1);
    expect(later.hydrate("s", { world: written }).world).toBe(true);
    expect(later.getWorld("s").autonomy.level).toBe(1);
  });
});
