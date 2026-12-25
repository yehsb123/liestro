import { describe, it, expect } from "vitest";
import { createRuntimeCore } from "./factory";
import { findById } from "@particle/ui-protocol";
import type { MatterEvent } from "@particle/contracts";

/** Two problems at once: the panel follows the gravest one that is still open. */
function makeClock() {
  let n = 0;
  return { iso: () => `2026-12-25T00:00:${String(n % 60).padStart(2, "0")}Z`, ms: () => (++n) * 10_000 };
}
const ev = (id: string, type: string, severity: MatterEvent["severity"]): MatterEvent => ({
  id, sessionId: "s", timestamp: "2026-12-25T00:00:00Z", source: "development", type, severity, payload: {},
});
const title = (core: ReturnType<typeof createRuntimeCore>) => findById(core.getBlueprint("s").root, "incident")?.props?.title;

describe("the incident panel when problems overlap", () => {
  it("moves to a graver problem, back to the lesser one, and away when both are over", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.build_failed", "warning"));
    expect(title(core)).toBe("Build failure");
    await core.ingest(ev("e2", "development.server_error", "critical"));
    expect(title(core)).toBe("Runtime incident");
    await core.ingest(ev("e3", "development.server_recovered", "info"));
    expect(title(core)).toBe("Build failure"); // it used to go on showing the outage that was over
    await core.ingest(ev("e4", "development.build_succeeded", "info"));
    expect(title(core)).toBeUndefined();
  });

  it("stays on the graver one when a lesser one arrives", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.server_error", "critical"));
    const second = await core.ingest(ev("e2", "development.test_failed", "warning"));
    expect(second.morph.applied).toBe(false);
    expect(title(core)).toBe("Runtime incident");
  });

  it("is one step, and undo takes it back to the panel before it", async () => {
    const core = createRuntimeCore(makeClock());
    await core.ingest(ev("e1", "development.build_failed", "warning"));
    await core.ingest(ev("e2", "development.server_error", "critical"));
    core.undo("s", { componentId: "incident" });
    expect(title(core)).toBe("Build failure");
  });
});
