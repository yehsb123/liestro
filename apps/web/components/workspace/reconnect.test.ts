// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { PageSocket, approvalFor, bodySaying, mountWorkspace, pass, server, stage, unmountWorkspace } from "./mountWorkspace.testkit";

/**
 * Frames sent while the socket was down are gone: the runtime does not keep them for anybody. A
 * body that only reopened its socket went on showing the screen and the questions from before the
 * drop, including questions somebody else had already answered.
 */
afterEach(unmountWorkspace);

const rail = () => document.querySelector("aside.rail")!.textContent ?? "";
const drop = () => act(async () => PageSocket.live()[0]!.close());

describe("a body whose socket came back", () => {
  it("shows the screen and the questions the runtime has now", async () => {
    await mountWorkspace("?connect=1");
    await act(async () => PageSocket.live()[0]!.say({ kind: "approval_asked", approvals: [approvalFor("old.question")] }));
    expect(rail()).toContain("old.question");

    server.ui = bodySaying("changed while away");
    server.approvals = [approvalFor("new.question"), approvalFor("settled.question", "approved")];
    await drop();
    await pass(2_000);

    expect(PageSocket.live()).toHaveLength(1);
    expect(stage()).toContain("changed while away");
    expect(rail()).toContain("new.question");
    expect(rail()).not.toContain("old.question");
    expect(rail()).not.toContain("settled.question");
  }, 30_000);

  it("shows questions that were already open when it first connected", async () => {
    await mountWorkspace();
    server.approvals = [approvalFor("open.question")];
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Runtime: local"))!.click());
    await pass(50);
    expect(rail()).toContain("open.question");
  }, 30_000);

  it("does not let an answer that was already travelling undo a newer frame", async () => {
    await mountWorkspace("?connect=1");
    const answer = globalThis.fetch;
    let held: (() => void) | undefined;
    // the first read of the body after the drop is answered late, with what was true before
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const res = await answer(url, init);
      if (!url.endsWith("/ui") || held) return res;
      const stale = await res.json();
      await new Promise<void>((r) => { held = r; });
      return { ok: true, status: 200, json: async () => stale } as Response;
    }) as typeof fetch;
    await drop();
    await pass(2_000);
    expect(held).toBeDefined();
    server.ui = bodySaying("newest");
    await act(async () => PageSocket.live()[0]!.say({ kind: "ui_patch", blueprint: server.ui }));
    held!();
    await pass(50);
    expect(stage()).toContain("newest");
  }, 30_000);
});
