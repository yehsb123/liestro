// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { act } from "react";
import { bodySaying, click, mountWorkspace, pass, server, unmountWorkspace } from "./mountWorkspace.testkit";

/**
 * The server decides what happens to the panel somebody is typing in, and it cannot see the
 * cursor. Nothing told it, so its protection never had anything to protect.
 */
afterEach(unmountWorkspace);

const reported = () =>
  vi.mocked(fetch).mock.calls.flatMap(([url, init]) => {
    if (!String(url).endsWith("/api/events")) return [];
    const event = JSON.parse(String(init?.body));
    return event.type === "user.focus_changed" ? [event.payload] : [];
  });

describe("where the cursor is, while the server draws the body", () => {
  it("is told to it when a box takes focus and when it loses it", async () => {
    await mountWorkspace();
    const body = bodySaying("server body");
    server.ui = { ...body, root: { ...body.root, children: [{ id: "note", type: "CodeEditor", props: {} }] } };
    await click("Runtime: local");
    await pass(50);
    expect(reported()).toEqual([{ typing: false }]); // what an earlier tab left behind is over

    const box = document.querySelector<HTMLElement>("main.stage textarea, main.stage input")!;
    await act(async () => box.focus());
    await pass(50);
    await act(async () => box.blur());
    await pass(50);
    expect(reported().slice(1)).toEqual([{ componentId: "note", typing: true }, { typing: false }]);
  }, 30_000);

  it("is told to nobody while the local runtime draws it", async () => {
    await mountWorkspace();
    await pass(1_000);
    expect(reported()).toEqual([]);
  }, 30_000);
});
