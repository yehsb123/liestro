import type { AutonomyLevel } from "@particle/contracts";
import { classify, type PermissionOutcome } from "@particle/permission-engine";
import { riskOf, type ServerAction } from "./actions";

/**
 * May this action run on its own, must a person be asked, or may it not even be asked for?
 *
 * The permission engine's answer, made stricter in one place and looser in another:
 *
 * - An external effect always needs a person here, even at level 4 where the permission engine
 *   would let it through. Nobody is sitting in front of this server watching it happen.
 * - Below level 2 the agent may not ask, but a person who asked for something themselves is not
 *   turned away. They are asked to confirm it.
 */
export function gateAction(
  action: ServerAction,
  level: AutonomyLevel,
  submittedBy: "user" | "agent" | "system",
): PermissionOutcome {
  const risk = riskOf(action);
  const outcome = classify(risk, level);
  if (outcome === "denied") return submittedBy === "user" ? "needs_approval" : "denied";
  if (risk === "external_effect" || risk === "destructive") return "needs_approval";
  return outcome;
}
