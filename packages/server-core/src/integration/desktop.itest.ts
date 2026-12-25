import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { BwrapDesktopWorkers, DESKTOP_VIDEO } from "../index";
import { createWorld, until } from "./world";

/** A real screen in a real worker. It needs Xvfb, openbox, ffmpeg and xdotool, and no WebRTC library. */

let folder = "";
let world: ReturnType<typeof createWorld>;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "liestro-desk-"));
  await chmod(folder, 0o711);
  world = createWorld({ stateDir: join(folder, "state"), installationId: `it-${randomUUID()}` });
});

afterAll(async () => {
  for (const { workerId } of await world.sandboxes.list().catch(() => [])) {
    await world.sandboxes.remove(workerId).catch(() => undefined);
  }
  await rm(folder, { recursive: true, force: true });
});

it("shows a screen, goes on after input, and is gone when it is closed", async () => {
  let packets = 0;
  const workers = new BwrapDesktopWorkers({
    host: world.sandboxes,
    makeTrack: () => ({ track: undefined, send: () => void (packets += 1) }),
  });
  const desktop = await workers.open(`it-${randomUUID()}`, DESKTOP_VIDEO);
  try {
    let stopped = false;
    void desktop.ended?.then(() => (stopped = true));
    desktop.input({ type: "move", x: 0.5, y: 0.5 });
    desktop.input({ type: "key", key: "a", down: true });
    desktop.input({ type: "key", key: "a", down: false });
    const before = packets;
    await until("more of the picture has come", async () => packets > before + 20);
    expect(stopped).toBe(false);
  } finally {
    await desktop.close();
  }
  expect(await world.sandboxes.list()).toEqual([]);
});
