// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { emptyWorldState } from "@particle/contracts";
import { PageSocket, approvalFor, bodySaying, buttons, click, mountWorkspace, pass, press, server, stage, unmountWorkspace } from "./mountWorkspace.testkit";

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

describe("what the server and the local runtime each say", () => {
  const level = () => document.querySelector<HTMLSelectElement>("select[aria-label*='utonomy']")!;

  it("shows the level the server works at, and the local one again on return", async () => {
    await mountWorkspace();
    await act(async () => {
      level().value = "1";
      level().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Runtime: local");
    await act(async () => PageSocket.live()[0]!.say({ kind: "world_state_changed", worldState: { ...emptyWorldState("session-local", "2026-09-04T00:00:00Z"), autonomy: { level: 3 } } }));
    expect(level().value).toBe("3");
    await click("Runtime: server");
    expect(level().value).toBe("1");
  }, 30_000);

  it("drops an answer of the server that comes after the switch back", async () => {
    await mountWorkspace();
    await click("Runtime: local");
    let answer: (body: unknown) => void = () => undefined;
    server.sim = new Promise((resolve) => { answer = resolve; });
    await click("HTTP 500");
    await click("Runtime: server");
    await act(async () => answer({ pendingApprovals: [approvalFor("development.revert_diff")] }));
    await pass(50);
    expect(buttons("Approve")).toHaveLength(0);
  }, 30_000);

  it("reads the server again once the socket is up, for what changed on the way there", async () => {
    await mountWorkspace();
    await act(async () => {
      press("Runtime: local");
      await Promise.resolve();
    });
    await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
    server.ui = bodySaying("changed on the way");
    await pass(100);
    expect(stage()).toContain("changed on the way");
  }, 30_000);
});

describe("coming back to the local runtime", () => {
  it("offers to undo what the local runtime did, and only that", async () => {
    const undo = () => buttons("Undo last morph")[0]!.disabled;
    await mountWorkspace();
    await act(async () => {
      press("HTTP 500");
      press("Runtime: local");
    });
    await pass(1_000);
    await click("Runtime: server");
    expect(stage()).toContain("Runtime incident");
    expect(undo()).toBe(false);
    await click("Undo last morph");
    expect(undo()).toBe(true);
    await click("Runtime: local");
    await act(async () => PageSocket.live()[0]!.say({ kind: "ui_patch", blueprint: bodySaying("patched") }));
    await click("Runtime: server");
    expect(undo()).toBe(true);
  }, 30_000);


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
