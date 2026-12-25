import { describe, it, expect } from "vitest";
import type { MatterEvent, RuntimeDecision } from "@particle/contracts";
import { deterministicDecision, type DecisionContext, type IntelligenceProvider } from "@particle/intelligence";
import { findById } from "@particle/ui-protocol";
import { createRuntimeCore } from "./factory";

/**
 * A model's answer can pass the schema and still say things that are not its to say: what the
 * decision is called, and that a capability exists. Both end up in approvals and in the trail.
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

describe("a model that is only fairly sure", () => {
  const unsure = (d: RuntimeDecision): RuntimeDecision => ({ ...d, uiPlan: { ...d.uiPlan!, confidence: 0.8 } });

  it("holds the incident as too uncertain, rather than as impossible", async () => {
    const { core, steps } = await run(unsure, [ev("e1", "development.build_failed", "warning")]);
    expect(steps[0]?.morph.applied).toBe(false);
    expect(steps[0]?.morph.guardReasonCodes).toEqual(["structural_confidence_below_min"]);
    expect(findById(core.getBlueprint("s").root, "incident")).toBeUndefined();
  });

  it("does not fold the files away beside an incident that never came", async () => {
    const { core } = await run(unsure, [ev("e1", "development.build_failed", "warning")]);
    expect(findById(core.getBlueprint("s").root, "files")?.props?.__collapsed).toBeUndefined();
    expect(core.canUndo("s")).toBe(false);
  });
});
