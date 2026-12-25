// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UIComponent } from "@particle/contracts";
import { MAX_TEXT, Render, RendererProvider, type RendererCtx } from "./Renderer";
import { tr } from "../lib/i18n";

/**
 * What one component gets wrong stays inside that component. An option that was an object threw
 * in the render, and with nothing above it to catch the throw the whole body went blank.
 */
let host: HTMLElement;
let root: Root;
const ctx: RendererCtx = {
  emitAction: () => {},
  setFocus: () => {},
  clearFocus: () => {},
  tr: (s) => {
    if (s === "boom") throw new Error("boom");
    return tr(s, "ko");
  },
};
const node = (type: string, props: Record<string, unknown>, children?: UIComponent[], id = type): UIComponent =>
  ({ id, type, props, children }) as UIComponent;
const draw = (n: UIComponent) => act(async () => root.render(createElement(RendererProvider, { value: ctx, children: createElement(Render, { node: n }) })));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("a Select whose options are not all text", () => {
  it("draws the ones that are, and never throws over the ones that are not", async () => {
    const warned = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await draw(node("Select", { options: ["one", { label: "x" }, 3, ["a"], null, "one", "z".repeat(MAX_TEXT * 2)] }));
    const options = [...host.querySelectorAll("option")].map((o) => o.textContent ?? "");
    expect(options.slice(0, 6)).toEqual(["one", "", "3", "", "", "one"]);
    expect(options[6]!.length).toBeLessThanOrEqual(MAX_TEXT + 1);
    expect(warned).not.toHaveBeenCalled();
  });
});

describe("a component that throws while it is drawn", () => {
  const broken = node("Stack", {}, [node("Text", { text: "before" }, undefined, "a"), node("Text", { text: "boom" }, undefined, "b"), node("Text", { text: "after" }, undefined, "c")]);

  it("is replaced by a notice, and the ones around it are still there", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await draw(broken);
    expect(host.textContent).toContain("before");
    expect(host.textContent).toContain("after");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("이 부분을 표시할 수 없습니다.");
  });

  it("is drawn again once the runtime sends one that can be", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await draw(broken);
    await draw(node("Stack", {}, [node("Text", { text: "mended" }, undefined, "b")]));
    expect(host.textContent).toContain("mended");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("switching tabs", () => {
  it("does not carry what was typed in one tab into the next", async () => {
    await draw(node("Tabs", {}, [node("CodeEditor", { title: "a.ts", value: "file a" }, undefined, "a"), node("CodeEditor", { title: "b.ts", value: "file b" }, undefined, "b")]));
    host.querySelector("textarea")!.value = "typed into a";
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "b.ts")!.click());
    expect(host.querySelector("textarea")!.value).toBe("file b");
  });
});
