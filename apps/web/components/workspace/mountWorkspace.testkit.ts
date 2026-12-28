/**
 * The whole body, mounted in a page, against a runtime that lives in this file.
 *
 * The connection, the timers and the restore are effects, and static markup never runs one. Only
 * the two doors to the network are stood in for; everything behind them is the shipped code.
 */
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { UI_SCHEMA_VERSION } from "@particle/contracts";

export const bodySaying = (text: string) => ({
  schemaVersion: UI_SCHEMA_VERSION,
  workspaceId: "ws",
  mode: "development",
  root: { id: "root", type: "Stack", children: [{ id: "said", type: "Text", props: { text } }] },
  metadata: { generatedAt: "2026-09-04T00:00:00Z", decisionId: "d", confidence: 1 },
});

export const approvalFor = (capabilityId: string, status = "pending") => ({
  id: `appr-${capabilityId}`,
  sessionId: "session-local",
  capabilityId,
  risk: "external_effect",
  reason: "r",
  createdAt: "2026-09-04T00:00:00Z",
  status,
});

/** A socket that opens and closes a moment later, the way a real one does. */
export class PageSocket {
  static all: PageSocket[] = [];
  static live = () => PageSocket.all.filter((s) => s.state !== "closed");
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  state: "connecting" | "open" | "closed" = "connecting";
  constructor(readonly url: string) {
    PageSocket.all.push(this);
    setTimeout(() => {
      if (this.state !== "connecting") return;
      this.state = "open";
      this.onopen?.();
    }, 5);
  }
  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    setTimeout(() => this.onclose?.(), 10);
  }
  say(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ sessionId: "session-local", ...frame }) });
  }
}

/** What the runtime would answer right now. */
export const server: { ui: unknown; approvals: unknown[]; sim?: Promise<unknown> } = { ui: bodySaying("server body"), approvals: [] };

let root: Root | null = null;

export async function mountWorkspace(search = "", { strict = false } = {}): Promise<void> {
  vi.useFakeTimers();
  vi.resetModules(); // the session and the auto-connect flag are read off the address once, at import
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  PageSocket.all = [];
  server.ui = bodySaying("server body");
  server.approvals = [];
  server.sim = undefined;
  localStorage.clear();
  window.history.replaceState(null, "", `/${search}`);
  vi.stubGlobal("WebSocket", PageSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/api/sim/") && server.sim) return { ok: true, status: 200, json: () => server.sim };
      const body = url.endsWith("/ui") ? server.ui : url.endsWith("/approvals") ? { approvals: server.approvals } : { sessions: [] };
      return { ok: true, status: 200, json: async () => body };
    }),
  );
  const { Workspace } = await import("../Workspace");
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const page = createElement(Workspace);
  await act(async () => root!.render(strict ? createElement(StrictMode, null, page) : page));
  await pass(50);
}

export async function unmountWorkspace(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

export const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

export const stage = () => document.querySelector("main.stage")!.textContent ?? "";
export const buttons = (name: string) => [...document.querySelectorAll("button")].filter((b) => (b.textContent ?? "").includes(name));

/** Press the button without letting anything it started finish. */
export function press(name: string): void {
  const [button] = buttons(name);
  if (!button) throw new Error(`no button says "${name}"`);
  button.click();
}

export async function click(name: string): Promise<void> {
  await act(async () => press(name));
  await pass(50);
}
