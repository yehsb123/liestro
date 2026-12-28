import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ChromiumHost,
  KeptBrowsers,
  reconcile,
  startServer,
  type BrowserLauncher,
  type DriverElement,
  type DriverPage,
  type PageReading,
  type RunningServer,
  type SandboxHost,
  type ServerAction,
} from "./index";
import { createWorld, until } from "./integration/world";
import { allowTestDoubles } from "./test-doubles";

// real identities, approvals, grants and proofs; there is no Chromium and no worker behind the page
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.stop().catch(() => undefined);
  server = undefined;
});

/** A sign-in form that remembers what was typed for as long as the page is there. */
class SignInPage implements DriverPage {
  at = "about:blank";
  readonly typed: Record<string, string> = {};
  readonly sent: Record<string, string>[] = [];
  failing = false;
  url = () => this.at;
  title = async () => "Sign in";
  goto = async (url: string) => void (this.at = url);
  $$ = async (selector: string): Promise<DriverElement[]> => {
    if (selector.startsWith("button")) return [this.element("send")];
    return selector.startsWith("input:not") ? [this.element("user"), this.element("code")] : [];
  };
  private element(name: string): DriverElement {
    return {
      getAttribute: async (attribute) => (attribute === "name" ? name : null),
      innerText: async () => "",
      isVisible: async () => true,
      surroundings: async () => ({ sendsTo: "", near: "" }),
      click: async () => {
        if (this.failing) throw new Error("the tab is gone");
        this.sent.push({ ...this.typed });
      },
      fill: async (text) => void (this.typed[name] = text),
    };
  }
}

type Launched = { sessionId: string; workerId: string; page: SignInPage; sound: boolean; closed: boolean };

function setup(options: { idleMs?: number; maxIdle?: number; lookMs?: number } = {}) {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const launched: Launched[] = [];
  const outputs: string[] = [];
  let stuck = false;
  const launcher: BrowserLauncher = {
    launch: async ({ sessionId, workerId, spec }) => {
      const one: Launched = { sessionId, workerId, page: new SignInPage(), sound: true, closed: false };
      launched.push(one);
      return {
        page: one.page,
        observed: spec,
        inspect: async () => (one.sound ? spec : { faults: ["gone"] }),
        close: async () => {
          if (stuck) throw new Error("it does not go");
          one.closed = true;
        },
      };
    },
  };
  const chromium = new ChromiumHost({
    launcher,
    image: `ghcr.io/example/browser@sha256:${"a".repeat(64)}`,
    isolationKey: world.isolationKey,
    authority: world.authority,
    identityFor: world.identityFor,
    clock: world.clock,
    saveOutput: async (text) => `out-${outputs.push(text)}`,
  });
  const browsers = new KeptBrowsers({ browsers: chromium, sessions: world.store, lookMs: 5, ...options });
  const host: SandboxHost = {
    deps: { authority: world.authority },
    open: () => Promise.reject(new Error("no worker")),
    list: async () => [],
    remove: async () => undefined,
  };
  const start = async () =>
    (server = await startServer({
      preference: "auto",
      candidates: [{ kind: "bwrap", host, check: async () => undefined }],
      sessions: world.store,
      ledger: world.ledger,
      tools: [],
      browsers,
      system: () => world.actor("system", "runner"),
      clock: world.clock,
      say: () => undefined,
      drainMs: 20,
      closeMs: 500,
    }));
  /** One browser task after the other, each with an approval of its own. */
  const visit = async (sessionId: string) => {
    const people = await world.openFor(sessionId);
    let count = 0;
    const act = async (action: ServerAction) => {
      const taskId = `t-${(count += 1)}`;
      if (action.kind === "browser.read") {
        await people.send(people.agent, { type: "task.submit", taskId, action, reasonSummary: "because" });
      } else {
        await people.ready(taskId, action);
      }
      await server!.run(sessionId, taskId);
      return world.task(sessionId, taskId);
    };
    const read = async () => {
      expect((await act({ kind: "browser.read" }))?.status).toBe("succeeded");
      const { elements } = JSON.parse(outputs.at(-1) ?? "") as PageReading;
      return (label: string) => elements.find((e) => e.label === label)?.id ?? "";
    };
    return { people, act, read };
  };
  return { world, browsers, launched, start, visit, stick: (on: boolean) => (stuck = on) };
}

const OPEN: ServerAction = { kind: "browser.open", url: "https://example.com/login" };

describe("a browser that is kept between tasks", () => {
  it("signs in over several tasks, each with its own approval, on one page", async () => {
    const { launched, start, visit, browsers } = setup();
    await start();
    const { act, read } = await visit("s");
    await act(OPEN);
    const idOf = await read();
    await act({ kind: "browser.fill", element: idOf("user"), text: "kim" });
    await act({ kind: "browser.fill", element: idOf("code"), text: "123456" });
    expect((await act({ kind: "browser.click", element: idOf("send") }))?.status).toBe("succeeded");

    expect(launched).toHaveLength(1);
    expect(launched[0]!.page.sent).toEqual([{ user: "kim", code: "123456" }]);
    expect(browsers.keptWorkers()).toEqual([launched[0]!.workerId]);
  });

  it("is never shared with another session", async () => {
    const { launched, start, visit } = setup();
    await start();
    await (await visit("a")).act(OPEN);
    await (await visit("b")).act(OPEN);
    expect(launched.map((l) => l.sessionId)).toEqual(["a", "b"]);
  });

  it("stays after an element that changed, and goes after a task nobody knows the end of", async () => {
    const { launched, start, visit } = setup();
    await start();
    const { act, read } = await visit("s");
    await act(OPEN);
    const idOf = await read();
    expect(await act({ kind: "browser.click", element: "e-gone" })).toMatchObject({ status: "failed" });
    expect(launched[0]!.closed).toBe(false);
    launched[0]!.page.failing = true;
    expect(await act({ kind: "browser.click", element: idOf("send") })).toMatchObject({ status: "failed", outcomeUnknown: true });
    expect(launched[0]!.closed).toBe(true);
    await act(OPEN);
    expect(launched).toHaveLength(2);
  });

  it("is replaced when its worker is not what it was any more", async () => {
    const { launched, start, visit } = setup();
    await start();
    const { act } = await visit("s");
    await act(OPEN);
    launched[0]!.sound = false;
    expect((await act(OPEN))?.status).toBe("succeeded");
    expect(launched.map((l) => l.closed)).toEqual([true, false]);
  });

  it("is ended when it was idle for too long, and when its session was stopped", async () => {
    const idle = setup({ idleMs: 10 });
    await idle.start();
    await (await idle.visit("s")).act(OPEN);
    await until("the idle one is gone", async () => idle.launched[0]!.closed);
    await server?.stop();

    const stopped = setup();
    await stopped.start();
    const { people, act } = await stopped.visit("s");
    await act(OPEN);
    expect(await people.send(people.owner, { type: "session.stop" })).toBe("ok");
    await until("the stopped session's is gone", async () => stopped.launched[0]!.closed);
    expect(stopped.browsers.keptWorkers()).toEqual([]);
  });

  it("makes room by ending the one that has waited longest", async () => {
    const { launched, start, visit } = setup({ maxIdle: 1 });
    await start();
    await (await visit("a")).act(OPEN);
    await (await visit("b")).act(OPEN);
    expect(launched.map((l) => l.closed)).toEqual([true, false]);
  });

  it("opens no second browser on a profile while the first does not go", async () => {
    const { launched, start, visit, browsers, stick } = setup({ lookMs: 60_000 });
    await start();
    const { act } = await visit("s");
    await act(OPEN);
    stick(true);
    await expect(browsers.endSession("s")).rejects.toThrow("does not go");
    expect(browsers.keptWorkers()).toEqual([]); // so that the reconciler may try as well
    expect((await act(OPEN))?.status).toBe("queued");
    expect(launched).toHaveLength(1);
    stick(false);
    expect((await act(OPEN))?.status).toBe("succeeded");
    expect(launched).toHaveLength(2);
  });

  it("is gone when an erasure was told so, and when the server has stopped", async () => {
    const { launched, start, visit, browsers } = setup();
    const running = await start();
    await (await visit("a")).act(OPEN);
    await (await visit("b")).act(OPEN);
    await running.settled(["a"]);
    expect(launched.map((l) => l.closed)).toEqual([true, false]);
    await running.stop();
    expect(launched.map((l) => l.closed)).toEqual([true, true]);
    await expect(browsers.open("a")).rejects.toThrow("stopping");
  });

  it("says so when one had not ended as the server stopped", async () => {
    const { start, visit, stick } = setup();
    const running = await start();
    await (await visit("s")).act(OPEN);
    stick(true);
    await expect(running.stop()).rejects.toThrow("a browser had not ended");
  });
});

describe("the reconciler", () => {
  it("leaves a worker alone that is kept, and removes the others", async () => {
    const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
    const remove = vi.fn(async (_workerId: string) => undefined);
    const containers = { list: async () => ["kept", "forgotten"].map((workerId) => ({ workerId, createdAt: 0 })), remove };
    const system = await world.actor("system", "runner");
    const { orphans } = await reconcile({ sessions: world.store, ledger: world.ledger, containers, system, clock: world.clock, kept: () => ["kept"] });
    expect(orphans).toEqual(["forgotten"]);
    expect(remove.mock.calls).toEqual([["forgotten"]]);
  });
});
