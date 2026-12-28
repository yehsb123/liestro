import type { Problem, UIBlueprint, UIComponent, UIMorphIntent, UIPatch } from "@particle/contracts";
import { incidentPanel, incidentPatch, recoveryPatch, augmentPatch, type IncidentKind, type AugmentKind, AUGMENT_TITLES } from "./blueprints";

const INCIDENT_KINDS: IncidentKind[] = ["runtime_error", "build_failure", "test_failure", "security_alert", "network_failure"];
function knownKind(v: string | undefined): IncidentKind | undefined {
  return INCIDENT_KINDS.find((kind) => kind === v);
}

/** A problem still open, as far as choosing which panel to show is concerned. */
export type OpenProblem = Pick<Problem, "kind" | "severity">;

/** Which kind a panel on screen was built for, read off its title the way a context card is. */
function shownKind(panel: UIComponent): IncidentKind | undefined {
  return INCIDENT_KINDS.find((kind) => incidentPanel(kind).props?.title === panel.props?.title);
}

/**
 * May `next` take the place of the panel for `shown`? Not while the problem behind that panel is
 * open and graver: one panel is all there is, and a failing test must not cover an outage. Once
 * that problem is over the lesser one is the one worth showing.
 */
function mayReplace(shown: IncidentKind, next: IncidentKind, open: readonly OpenProblem[]): boolean {
  const critical = (kind: IncidentKind) => open.some((p) => p.kind === kind && p.severity === "critical");
  return !critical(shown) || critical(next);
}

function findById(node: UIComponent, id: string): UIComponent | undefined {
  if (node.id === id) return node;
  for (const c of node.children ?? []) {
    const f = findById(c, id);
    if (f) return f;
  }
  return undefined;
}

/**
 * The morphology planner: turn a decision's UI *intent* into a concrete, registry-valid
 * patch against the current blueprint. Idempotent — re-issuing the same intent when the UI
 * already reflects it yields `null` (no thrash). `open` is what is still wrong, so a lesser
 * problem does not take the panel from a graver one. This is the seam that keeps the decision
 * engine free of UI specifics.
 */
export function planMorph(
  current: UIBlueprint,
  intent: UIMorphIntent,
  decisionId = "decision",
  variant?: string,
  recurrence = 0,
  open: readonly OpenProblem[] = [],
): UIPatch | null {
  const incident = findById(current.root, "incident");
  switch (intent) {
    case "surface_incident": {
      const kind = knownKind(variant);
      const patch = incidentPatch(decisionId, kind ?? "runtime_error", recurrence);
      if (!incident) return patch;
      // A panel or a problem whose kind cannot be told gives no reason to believe they differ.
      const shown = shownKind(incident);
      if (!kind || !shown || kind === shown || !mayReplace(shown, kind, open)) return null;
      return {
        ...patch,
        operations: patch.operations.flatMap((op): UIPatch["operations"] => {
          if (op.op === "add") return [{ op: "replace", targetId: "incident", component: op.component }];
          return op.op === "highlight" ? [op] : []; // the files were folded away when the first one came
        }),
      };
    }
    case "restore_normal":
      return incident ? recoveryPatch(decisionId) : null;
    case "augment": {
      // one context card at a time; a different augment replaces the current one
      const kind: AugmentKind = variant === "stuck" || variant === "switching" ? variant : "returning";
      const existing = findById(current.root, "context");
      const patch = augmentPatch(decisionId, kind);
      if (existing) {
        if (existing.props?.title === AUGMENT_TITLES[kind]) return null;
        const add = patch.operations[0];
        if (add && add.op === "add") return { ...patch, operations: [{ op: "replace", targetId: "context", component: add.component }] };
      }
      return patch;
    }
    case "none":
    default:
      return null;
  }
}
