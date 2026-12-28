import { describe, it, expect } from "vitest";
import type { AutonomyLevel } from "@particle/contracts";
import { canReshape } from "./autonomy";

describe("who may reshape the interface unasked", () => {
  it("is nobody below the adaptive level, and everybody from there up", () => {
    expect(([0, 1, 2, 3, 4] as AutonomyLevel[]).map(canReshape)).toEqual([false, false, true, true, true]);
  });
});
