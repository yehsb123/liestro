// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The options page, against the page it really ships with.
 *
 * It writes its whole form at once, so everything the form shows has to be what is stored. A tab
 * left open went on showing the consent it had loaded, and the next click in it, on any box,
 * wrote that back: a layer somebody had switched off in another tab came on again.
 */
const HTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../public/options.html"), "utf8");
type Stored = Record<string, unknown>;
type Changes = Record<string, { newValue?: unknown }>;

function harness(initial: Stored) {
  const stored: Stored = { ...initial };
  const listeners: ((changes: Changes, area: string) => void)[] = [];
  let answer = () => {};
  /** Storage as every tab sees it: a write lands, then each open page hears of what changed. */
  const write = (next: Stored): void => {
    const changes: Changes = {};
    for (const [key, value] of Object.entries(next)) {
      if (JSON.stringify(stored[key]) !== JSON.stringify(value)) changes[key] = { newValue: value };
      stored[key] = value;
    }
    for (const fn of listeners) fn(changes, "sync");
  };
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      sync: {
        get: () => {
          const asked = { ...stored }; // what was stored when the question was put
          return new Promise<Stored>((done) => (answer = () => done(asked)));
        },
        set: async (next: Stored) => write(next),
      },
      onChanged: { addListener: (fn: (typeof listeners)[number]) => void listeners.push(fn) },
    },
  };
  return { stored, elsewhere: write, loaded: async () => { answer(); await settle(); } };
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const box = (id: string) => document.getElementById(id) as HTMLInputElement;
const ON = { interactions: true, tabs: true, network: true, page: true };

beforeEach(() => {
  vi.resetModules();
  document.body.innerHTML = new DOMParser().parseFromString(HTML, "text/html").body.innerHTML;
});
afterEach(() => {
  delete (globalThis as Record<string, unknown>).chrome;
});

describe("an options tab left open while another one changes something", () => {
  it("does not turn a layer back on that was turned off in the other tab", async () => {
    const h = harness({ consent: ON });
    await import("./options");
    await h.loaded();
    h.elsewhere({ consent: { ...ON, page: false } });
    await settle();
    expect(box("page").checked).toBe(false);
    box("tabs").click(); // an unrelated box, in the tab that was left open
    await settle();
    expect(h.stored.consent).toEqual({ ...ON, page: false, tabs: false });
  });

  it("does not put back a token or an address that was replaced in the other tab", async () => {
    const h = harness({ consent: ON, token: "old", runtimeUrl: "http://old.example:8787" });
    await import("./options");
    await h.loaded();
    h.elsewhere({ token: "new", runtimeUrl: "http://new.example:8787" });
    await settle();
    box("tabs").click();
    await settle();
    expect(h.stored).toMatchObject({ token: "new", runtimeUrl: "http://new.example:8787" });
    expect(document.getElementById("runtimeDestination")?.textContent).toBe("http://new.example:8787");
  });

  it("keeps a change that arrives before its own first read has answered", async () => {
    const h = harness({ consent: ON });
    await import("./options");
    h.elsewhere({ consent: { ...ON, page: false } });
    await h.loaded();
    expect(box("page").checked).toBe(false);
  });

  it("leaves a token being typed alone when something else changed", async () => {
    const h = harness({ consent: ON, token: "" });
    await import("./options");
    await h.loaded();
    box("token").value = "half-typ";
    h.elsewhere({ consent: { ...ON, page: false } });
    await settle();
    expect(box("token").value).toBe("half-typ");
  });
});
