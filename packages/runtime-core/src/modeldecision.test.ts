import { describe, it, expect } from "vitest";
import type { MatterEvent, RuntimeDecision } from "@particle/contracts";
import { deterministicDecision, type DecisionContext, type IntelligenceProvider } from "@particle/intelligence";
import { findById } from "@particle/ui-protocol";
import { createRuntimeCore } from "./factory";

/**
 * A model's answer can pass the schema and still name a capability that does not exist. Nobody
 * registered it, so nobody can say what it does, and a person was asked to approve it anyway.
 */
function makeClock() {
  let n = 0;
  return { iso: () => `2026-12-25T00:00:${String(n % 60).padStart(2, "0")}Z`, ms: () => (++n) * 10_000 };
}
const ev = (id: string, type = "development.server_error", severity: MatterEvent["severity"] = "critical"): MatterEvent => ({
  id, sessionId: "s", timestamp: "2026-12-25T00:00:00Z", source: "development", type, severity, payload: {},
});
/** A brain that answers like the built-in one, except for what `change` says. */
const brain = (change: (d: RuntimeDecision) => RuntimeDecision): IntelligenceProvider => ({
  id: "anthropic",
  capabilities: ["reason.deep"],
  evaluate: async (request) => {
    const context = request.context as unknown as DecisionContext;
    return { providerId: "anthropic", modelId: "m", data: change(deterministicDecision(context)), tier: "premium", latencyMs: 0 };
  },
  health: async () => ({ id: "anthropic", healthy: true }),
});
const run = async (change: (d: RuntimeDecision) => RuntimeDecision, events: MatterEvent[]) => {
  const core = createRuntimeCore(makeClock(), [brain(change)]);
  const steps = [];
  for (const e of events) steps.push(await core.ingest(e));
  return { core, steps };
};

describe("a capability nobody registered", () => {
  const invents = (d: RuntimeDecision): RuntimeDecision => ({
    ...d,
    capabilityPlan: { capabilities: [{ capabilityId: "shell.run_anything", input: { cmd: "secret-argument" } }, ...d.capabilityPlan.capabilities] },
  });

  it("is dropped before anybody is asked to approve it", async () => {
    const { core, steps } = await run(invents, [ev("e1")]);
    const step = steps[0]!;
    expect(step.pendingApprovals.map((a) => a.capabilityId)).toEqual(["development.revert_diff"]);
    expect(core.approvalsFor("s").map((a) => a.capabilityId)).not.toContain("shell.run_anything");
    expect(step.decision?.capabilityPlan.capabilities.map((c) => c.capabilityId)).not.toContain("shell.run_anything");
    expect(step.capabilityRuns).toHaveLength(3); // the ones that do exist still ran
  });

  it("is written down by name, without what the model wanted to hand it", async () => {
    const { steps } = await run(invents, [ev("e1")]);
    const rec = steps[0]?.audit.find((a) => a.kind === "capability_unregistered");
    expect(rec?.detail).toEqual({ decisionId: "dec-e1", capabilityIds: ["shell.run_anything"] });
  });

  it("leaves no record when the plan names only what exists", async () => {
    const { steps } = await run((d) => d, [ev("e1")]);
    expect(steps[0]?.audit.some((a) => a.kind === "capability_unregistered")).toBe(false);
  });
});
