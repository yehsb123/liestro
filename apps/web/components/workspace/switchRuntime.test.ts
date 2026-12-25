// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { buttons, click, mountWorkspace, pass, press, stage, unmountWorkspace } from "./mountWorkspace.testkit";

/**
 * Two runtimes share one screen, and only the one in charge may draw on it. The local loop keeps
 * a timer for a morph it had to hold; switching to the server left that timer running, and when
 * it fired the local body was drawn over the server's.
 */
afterEach(unmountWorkspace);

/** A second failure right after a recovery is held by the cooldown, and arms the catch-up tick. */
async function holdOneMorph(): Promise<void> {
  await click("Build failed");
  await pass(60_000);
  await click("Build succeeded");
  await click("Build failed");
  expect(document.querySelector(".held")).not.toBeNull();
  expect(stage()).not.toContain("Compiler errors");
}

describe("switching from the local runtime to the server", () => {
  it("does not let a held local morph draw over the server's body", async () => {
    await mountWorkspace();
    await holdOneMorph();
    await click("Runtime: local");
    expect(stage()).toContain("server body");
    await pass(120_000);
    expect(stage()).toContain("server body");
    expect(stage()).not.toContain("Compiler errors");
    expect(document.querySelector(".held")).toBeNull(); // it promised a catch-up this body will not do
  }, 30_000);

  it("does not let an event still being judged draw over it either", async () => {
    await mountWorkspace();
    await act(async () => {
      press("HTTP 500");
      press("Runtime: local");
    });
    await pass(1_000);
    expect(stage()).toContain("server body");
    expect(stage()).not.toContain("Runtime incident");
    expect(buttons("Approve")).toHaveLength(0);
  }, 30_000);
});

describe("coming back to the local runtime", () => {
  it("still catches up on the morph that was held when it left", async () => {
    await mountWorkspace();
    await holdOneMorph();
    await click("Runtime: local");
    await click("Runtime: server");
    await pass(120_000);
    expect(stage()).toContain("Compiler errors");
  }, 30_000);

  it("asks again what it was still waiting for an answer to", async () => {
    await mountWorkspace();
    await click("HTTP 500");
    const asked = buttons("Approve").length;
    expect(asked).toBeGreaterThan(0);
    await click("Runtime: local");
    expect(buttons("Approve")).toHaveLength(0);
    await click("Runtime: server");
    expect(buttons("Approve")).toHaveLength(asked);
  }, 30_000);

  it("does not ask again about what was already approved", async () => {
    await mountWorkspace();
    await click("HTTP 500");
    while (buttons("Approve").length > 0) await click("Approve");
    await click("Runtime: local");
    await click("Runtime: server");
    expect(buttons("Approve")).toHaveLength(0);
  }, 30_000);
});
