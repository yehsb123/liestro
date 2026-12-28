import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BwrapBrowserWorkers, createBrowserLauncher, workerSpec } from "../index";
import { createWorld } from "./world";

/** A real Chromium with its own sandbox in a real worker. The paths are Debian's; without it this is skipped. */
const CHROMIUM = "/usr/lib/chromium/chromium";

let folder = "";
let world: ReturnType<typeof createWorld>;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "liestro-web-"));
  await chmod(folder, 0o711);
  world = createWorld({ stateDir: join(folder, "state"), installationId: `it-${randomUUID()}` });
});

afterAll(async () => {
  for (const { workerId } of await world.sandboxes.list().catch(() => [])) {
    await world.sandboxes.remove(workerId).catch(() => undefined);
  }
  await rm(folder, { recursive: true, force: true });
});

describe.skipIf(!existsSync(CHROMIUM))("a real Chromium in a worker", () => {
  const workersFor = (chromium: string) =>
    new BwrapBrowserWorkers({ host: world.sandboxes, chromium, sessions: world.store, log: { add: async () => undefined } });

  it("starts, and leaves nothing running", async () => {
    await workersFor(CHROMIUM).check();
    expect(await world.sandboxes.list()).toEqual([]);
  });

  it("names the program to use when it is given Debian's script, which cannot run in a worker", async () => {
    await expect(workersFor("/usr/bin/chromium").check()).rejects.toThrow(/script.*\/usr\/lib\/chromium\/chromium/);
  });

  it("cannot reach a host that is not on the session's list", async () => {
    const [sessionId, workerId] = [`it-${randomUUID()}`, `b-${randomUUID()}`];
    const spec = workerSpec({ profile: "browser", image: await world.sandboxes.image(), sessionId });
    const { page, close } = await createBrowserLauncher({ workers: workersFor(CHROMIUM) }).launch({ sessionId, workerId, spec });
    try {
      const going = page.goto("https://example.com/", { timeout: 15_000, waitUntil: "domcontentloaded" });
      await expect(going).rejects.toMatchObject({ name: "UnreachableError" });
    } finally {
      await close();
    }
  });
});
