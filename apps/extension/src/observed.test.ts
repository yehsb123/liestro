import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { isSelfHost } from "./shape";

/**
 * Which pages the worker takes a report about, driven through the worker itself.
 *
 * `docs/PRIVACY.md` promises that the extension never observes its own pages, browser-internal
 * pages or the runtime host. Only the network layer kept the whole of that: the content script
 * runs on every page it matches, and what it relayed was sent on without asking which page it
 * came from. A runtime on another machine was observed by the tab layer as well.
 */
type Relayed = { kind: string; payload: Record<string, unknown> };
type Sender = { url?: string };

function harness(runtimeUrl?: string) {
  const onMessage: ((msg: Relayed, sender: Sender) => void)[] = [];
  const onCommitted: ((d: { frameId: number; url: string }) => void)[] = [];
  const noop = { addListener: () => {} };
  const consent = { interactions: true, tabs: true, network: false, page: true };
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      sync: { get: async () => ({ consent, runtimeUrl }) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: noop,
    },
    windows: { onFocusChanged: noop, WINDOW_ID_NONE: -1 },
    webNavigation: { onCommitted: { addListener: (fn: (typeof onCommitted)[number]) => void onCommitted.push(fn) } },
    webRequest: { onBeforeRequest: noop, onCompleted: noop, onErrorOccurred: noop },
    runtime: { onMessage: { addListener: (fn: (typeof onMessage)[number]) => void onMessage.push(fn) } },
    action: { onClicked: noop },
    sidePanel: { open: async () => {} },
  };
  const posted: string[] = [];
  (globalThis as Record<string, unknown>).fetch = async (_url: unknown, init: { body: string }) => {
    posted.push((JSON.parse(init.body) as { type: string }).type);
    return { ok: true, status: 202, json: async () => ({ accepted: true }) };
  };
  return {
    /** What was sent on, leaving out the layers the worker announces for itself. */
    sent: () => posted.filter((type) => type !== "sensor.layers_changed"),
    relay: (kind: string, sender: Sender) => {
      for (const fn of onMessage) fn({ kind, payload: { count: 1, seconds: 60, visible: true, awaySeconds: 60, title: "a page" } }, sender);
    },
    navigate: (url: string) => {
      for (const fn of onCommitted) fn({ frameId: 0, url });
    },
    settle: () => new Promise((r) => setTimeout(r, 10)),
  };
}

beforeEach(() => void vi.resetModules());
afterEach(() => {
  delete (globalThis as Record<string, unknown>).chrome;
  delete (globalThis as Record<string, unknown>).fetch;
});

const KINDS = ["interaction", "idle", "visibility", "page"];
const REMOTE = "http://runtime.example.com:8787";

describe("a report from a page this sensor promised not to observe", () => {
  const refused: [string, Sender][] = [
    ["the body on this machine", { url: "http://localhost:3000/?connect=1" }],
    ["the body by address", { url: "http://127.0.0.1:3000/" }],
    ["the body under a name of this machine", { url: "https://liestro.localhost/" }],
    ["the runtime host somebody configured", { url: "http://runtime.example.com:3000/" }],
    ["a file on this machine", { url: "file:///C:/Users/me/private.html" }],
    ["a page of the extension", { url: "chrome-extension://abc/options.html" }],
    ["a sender that does not say which page it is", {}],
  ];
  for (const [what, sender] of refused) {
    it(`is not sent on: ${what}`, async () => {
      const h = harness(REMOTE);
      await import("./background");
      for (const kind of KINDS) h.relay(kind, sender);
      await h.settle();
      expect(h.sent()).toEqual([]);
    });
  }

  it("is sent on from an ordinary site, in every layer", async () => {
    const h = harness(REMOTE);
    await import("./background");
    for (const kind of KINDS) h.relay(kind, { url: "https://example.com/some/path" });
    await vi.waitFor(() => expect(h.sent()).toEqual(["user.interaction", "user.idle", "user.visibility", "sensor.read_page"]));
  });
});

describe("a navigation", () => {
  it("to the runtime host somebody configured is not reported", async () => {
    const h = harness(REMOTE);
    await import("./background");
    h.navigate("http://runtime.example.com:3000/");
    await h.settle();
    expect(h.sent()).toEqual([]);
  });

  it("to an ordinary site still is", async () => {
    const h = harness(REMOTE);
    await import("./background");
    h.navigate("https://example.com/");
    await vi.waitFor(() => expect(h.sent()).toEqual(["user.opened_file"]));
  });
});

describe("the names of this machine", () => {
  it("include everything under .localhost, which a browser never looks up anywhere else", () => {
    for (const h of ["liestro.localhost", "spaces.localhost", "A.LOCALHOST"]) expect(isSelfHost(h), h).toBe(true);
    for (const h of ["localhost.evil.com", "notlocalhost", "evil-localhost.com"]) expect(isSelfHost(h), h).toBe(false);
  });
});
