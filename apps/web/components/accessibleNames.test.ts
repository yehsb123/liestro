import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UIComponent } from "@particle/contracts";
import { DeveloperInspector } from "./DeveloperInspector";
import { Render } from "./Renderer";
import { HeldNotice } from "./workspace/HeldNotice";
import { PresencePanel } from "./workspace/PresencePanel";

/** What a screen reader is told where the eye is given a cross, an underline or a filled bar. */
const draw = (type: string, props: Record<string, unknown>, children?: UIComponent[]) =>
  renderToStaticMarkup(createElement(Render, { node: { id: "n", type, props, children } as UIComponent }));

describe("a button that is only a cross", () => {
  for (const [lang, name] of [["en", "Close"], ["ko", "닫기"]] as const) {
    it(`says what it does in ${lang}`, () => {
      const held = renderToStaticMarkup(createElement(HeldNotice, { lang, held: { codes: [], at: 0 }, onDismiss: () => {} }));
      const presence = renderToStaticMarkup(
        createElement(PresencePanel, { lang, presence: "observing", showPresence: true, setShowPresence: () => {}, autonomy: 2, debug: { traces: [], audit: [] }, approvals: [] }),
      );
      for (const html of [held, presence]) expect(html).toMatch(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>✕</button>`));
    });
  }
});

describe("tabs", () => {
  const selected = (html: string) => [...html.matchAll(/<button[^>]*role="tab"[^>]*aria-selected="(true|false)"/g)].map((m) => m[1]);

  it("say which one is open, in a blueprint", () => {
    const html = draw("Tabs", {}, ["a", "b"].map((id) => ({ id, type: "Text", props: { title: id } }) as UIComponent));
    expect(html).toContain('role="tablist"');
    expect(selected(html)).toEqual(["true", "false"]);
  });

  it("say which one is open, in the inspector", () => {
    const html = renderToStaticMarkup(createElement(DeveloperInspector, { debug: { traces: [], audit: [] }, openOn: "world" }));
    expect(html).toContain('role="tablist"');
    expect(selected(html)).toEqual(["false", "true", "false", "false", "false"]);
  });
});

describe("a progress bar", () => {
  it("is one, with a name and a value", () => {
    const html = draw("Progress", { value: 0.82, label: "confidence" });
    expect(html).toMatch(/role="progressbar"[^>]*aria-label="confidence"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"[^>]*aria-valuenow="82"/);
  });

  it("never reports a value outside its own range", () => {
    expect(draw("Progress", { value: 3 })).toContain('aria-valuenow="100"');
    expect(draw("Progress", { value: -1 })).toContain('aria-valuenow="0"');
  });
});
