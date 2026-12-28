import { describe, it, expect } from "vitest";
import type { Problem, UIBlueprint, UIComponent } from "@particle/contracts";
import { developmentBlueprint, incidentPatch, type IncidentKind } from "./blueprints";
import { planMorph } from "./morphology";

/**
 * One incident panel at a time, so the panel has to become another one when the problem does.
 * A body that stayed on the first kind it showed went on explaining a failure that was over.
 */
const T = "2026-12-25T00:00:00Z";
const open = (kind: IncidentKind, severity: Problem["severity"]) => ({ kind, severity });

/** The development body with the panel for `kind` already up. */
function showing(kind: IncidentKind): UIBlueprint {
  const add = incidentPatch("d0", kind).operations.find((o) => o.op === "add");
  const panel = (add as { component: UIComponent }).component;
  const base = developmentBlueprint(T);
  return { ...base, root: { ...base.root, children: [...(base.root.children ?? []), panel] } };
}
const plannedTitle = (...args: Parameters<typeof planMorph>) => {
  const op = planMorph(...args)?.operations[0];
  return op?.op === "replace" ? `${op.targetId}:${String(op.component.props?.title)}` : null;
};

describe("an incident of another kind", () => {
  it("replaces the panel instead of being ignored", () => {
    const patch = planMorph(showing("build_failure"), "surface_incident", "d1", "runtime_error");
    expect(patch?.operations.map((o) => o.op)).toEqual(["replace", "highlight"]);
    expect(plannedTitle(showing("build_failure"), "surface_incident", "d1", "runtime_error")).toBe("incident:Runtime incident");
  });

  it("can be told apart for every pair of kinds", () => {
    const kinds: IncidentKind[] = ["runtime_error", "build_failure", "test_failure", "security_alert", "network_failure"];
    for (const from of kinds) for (const to of kinds) {
      expect(planMorph(showing(from), "surface_incident", "d1", to) === null, `${from} -> ${to}`).toBe(from === to);
    }
  });

  it("keeps the badge that says it has happened before", () => {
    expect(JSON.stringify(planMorph(showing("build_failure"), "surface_incident", "d1", "runtime_error", 3))).toContain("×3");
  });
});

describe("what may not push a panel aside", () => {
  it("is a lesser problem, while the graver one is still open", () => {
    const both = [open("runtime_error", "critical"), open("build_failure", "warning")];
    expect(planMorph(showing("runtime_error"), "surface_incident", "d1", "build_failure", 0, both)).toBeNull();
    expect(plannedTitle(showing("build_failure"), "surface_incident", "d1", "runtime_error", 0, both)).toBe("incident:Runtime incident");
  });

  it("is not a lesser problem once the graver one is over", () => {
    expect(plannedTitle(showing("runtime_error"), "surface_incident", "d1", "build_failure", 0, [open("build_failure", "warning")])).toBe("incident:Build failure");
  });

  it("is a kind nobody knows, which would come out as a runtime error", () => {
    expect(planMorph(showing("build_failure"), "surface_incident", "d1", "meteor_strike")).toBeNull();
    expect(planMorph(showing("build_failure"), "surface_incident", "d1", undefined)).toBeNull();
  });
});
