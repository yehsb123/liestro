import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  runInBrowser,
  signIsolation,
  workerSpec,
  type BrowserHost,
  type BrowserPlugin,
  type BrowserRequest,
  type ServerAction,
} from "./index";
import { createWorld } from "./integration/world";
import { allowTestDoubles } from "./test-doubles";

// real identities, approvals, grants and proofs; only the browser itself is not one
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

const IMAGE = `ghcr.io/example/browser@sha256:${"a".repeat(64)}`;
const CLICK: ServerAction = { kind: "browser.click", element: "send-button" };

async function setup() {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const people = await world.openFor("s");
  await people.send(people.agent, { type: "task.submit", taskId: "t", action: CLICK, reasonSummary: "because" });
  const performed: BrowserRequest[] = [];
  let opened = 0;
  let closed = 0;
  /** A browser made for `madeFor`, whatever session it is asked for. */
  const hostFor = (madeFor: string): BrowserHost => ({
    open: async () => {
      opened += 1;
      const workerId = `browser-${opened}`;
      const observedAt = world.clock();
      const expiresAt = new Date(Date.parse(observedAt) + 60_000).toISOString();
      const spec = workerSpec({ profile: "browser", image: IMAGE, sessionId: madeFor });
      const plugin: BrowserPlugin = {
        manifest: { contract: 1, name: "fake", version: "0", actions: ["browser.click"] },
        currentOrigin: async () => "https://example.com",
        perform: async (request) => (performed.push(request), { status: "done" }),
        fillSecret: async () => ({ status: "failed", reason: "unsupported" }),
        cancel: async () => undefined,
      };
      return {
        plugin,
        worker: {
          authority: world.authority,
          identity: await world.identityFor(workerId, madeFor),
          isolation: signIsolation({ workerId, sessionId: madeFor, tool: "fake", spec, observedAt, expiresAt }, world.isolationKey),
        },
        close: async () => void (closed += 1),
      };
    },
  });
  const run = async (browsers: BrowserHost) => {
    const host = { clock: world.clock, actor: people.system, authority: world.authority };
    const result = await runInBrowser(world.store, browsers, "s", "t", host);
    return result.ok ? "ok" : result.code;
  };
  const approve = () => people.send(people.owner, { type: "approval.approve", taskId: "t" });
  const status = async () => (await world.task("s", "t"))?.status;
  return { world, performed, hostFor, run, approve, status, counts: () => ({ opened, closed }) };
}

describe("a task for the browser", () => {
  it("opens no browser before it is approved, and leaves the refusal on the record", async () => {
    const { world, performed, hostFor, run, status, counts } = await setup();
    expect(await run(hostFor("s"))).toBe("approval_required");
    expect(counts()).toEqual({ opened: 0, closed: 0 });
    expect(performed).toEqual([]);
    expect(await status()).toBe("awaiting_approval");
    expect((await world.store.listAudit("s")).at(-1)).toMatchObject({ detail: { code: "approval_required", taskId: "t" } });
  });

  it("is carried out once after that, in a browser that is gone afterwards", async () => {
    const { performed, hostFor, run, approve, status, counts } = await setup();
    expect(await approve()).toBe("ok");
    expect(await run(hostFor("s"))).toBe("ok");
    expect(performed).toEqual([{ sessionId: "s", taskId: "t", action: CLICK }]);
    expect(await status()).toBe("succeeded");
    expect(counts().closed).toBeGreaterThan(0);

    expect(await run(hostFor("s"))).toBe("wrong_task_status");
    expect(performed).toHaveLength(1);
    expect(counts().opened).toBe(1);
  });

  it("does not use the browser of another session", async () => {
    const { performed, hostFor, run, approve, status, counts } = await setup();
    await approve();
    expect(await run(hostFor("other"))).toBe("executor_not_isolated");
    expect(performed).toEqual([]);
    expect(await status()).toBe("queued");
    expect(counts()).toEqual({ opened: 1, closed: 1 });
  });

  it("waits in the queue when there is no browser to be had", async () => {
    const { run, approve, status } = await setup();
    await approve();
    expect(await run({ open: () => Promise.reject(new Error("no egress proxy")) })).toBe("sandbox_unavailable");
    expect(await status()).toBe("queued");
  });
});
