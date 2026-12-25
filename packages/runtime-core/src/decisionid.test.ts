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

describe("what a decision is called", () => {
  const sameName = (d: RuntimeDecision): RuntimeDecision => ({ ...d, id: "dec-1" });

  it("is the runtime's to say, not the model's", async () => {
    const { steps } = await run(sameName, [ev("e1")]);
    expect(steps[0]?.providerId).toBe("anthropic");
    expect(steps[0]?.usedFallback).toBe(false);
    expect(steps[0]?.decision?.id).toBe("dec-e1");
    expect(steps[0]?.audit[0]?.detail.id).toBe("dec-e1");
  });

  it("asks again the second time, though the model used one name for both", async () => {
    // an approval is keyed by the decision's id, so a reused one was taken for already asked
    const { steps } = await run(sameName, [ev("e1"), ev("e2")]);
    expect(steps[0]?.pendingApprovals.map((a) => a.capabilityId)).toEqual(["development.revert_diff"]);
    expect(steps[1]?.pendingApprovals.map((a) => a.capabilityId)).toEqual(["development.revert_diff"]);
  });

  it("is the same on every run of the same events", async () => {
    const random = (d: RuntimeDecision): RuntimeDecision => ({ ...d, id: `m-${Math.random()}` });
    const events = [ev("e1"), ev("e2", "development.server_recovered", "info")];
    const [a, b] = [await run(random, events), await run(random, events)];
    expect(b.steps.flatMap((s) => s.audit)).toEqual(a.steps.flatMap((s) => s.audit));
    expect(b.steps.map((s) => s.decision?.id)).toEqual(["dec-e1", "dec-e2"]);
  });
});
