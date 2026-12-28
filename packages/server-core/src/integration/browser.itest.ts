import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect } from "node:net";
import {
  BwrapBrowserWorkers, ChromiumPlugin, createBrowserLauncher, workerSpec,
  type BwrapBrowserDeps, type DriverPage, type PageReading, type ServerAction,
} from "../index";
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
  const workersFor = (chromium: string, egress: BwrapBrowserDeps["egress"] = {}) =>
    new BwrapBrowserWorkers({ host: world.sandboxes, chromium, sessions: world.store, log: { add: async () => undefined }, egress });
  const launch = async (sessionId: string, egress?: BwrapBrowserDeps["egress"]) => {
    const spec = workerSpec({ profile: "browser", image: await world.sandboxes.image(), sessionId });
    return createBrowserLauncher({ workers: workersFor(CHROMIUM, egress) }).launch({ sessionId, workerId: `b-${randomUUID()}`, spec });
  };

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

  it("knows that nothing was sent to a host off the list, and does not claim it for one that was let through", async () => {
    const sessionId = `it-${randomUUID()}`;
    const { send, owner } = await world.openFor(sessionId);
    expect(await send(owner, { type: "session.set_hosts", hosts: ["on.example.com"] })).toBe("ok");
    // the host on the list has an address where nobody answers
    const { page, close } = await launch(sessionId, { resolve: async () => ["93.184.216.34"], dial: () => connect({ host: "127.0.0.1", port: 9 }) });
    try {
      const go = (url: string) => page.goto(url, { timeout: 15_000, waitUntil: "domcontentloaded" });
      await expect(go("https://off.example.com/")).rejects.toMatchObject({ name: "UnreachableError", nothingSent: true });
      await expect(go("https://on.example.com/")).rejects.toMatchObject({ name: "UnreachableError", nothingSent: false });
    } finally {
      await close();
    }
  });

  it("presses a button that was covered for a while, and not when it says something else by then", async () => {
    const { page, close } = await launch(`it-${randomUUID()}`);
    try {
      for (const [later, expected, title] of [["Order 2", "done", "pressed Order 2"], ["Order 5", "element_changed", "shop"]] as const) {
        const script = `const b = document.querySelector("button"); b.onclick = () => { document.title = "pressed " + b.textContent; };
          setTimeout(() => { b.textContent = "${later}"; document.querySelector("div").remove(); }, 4000);`;
        const html = `<title>shop</title><button>Order 2</button><div style="position:fixed;inset:0;background:white"></div><script>${script}</script>`;
        await page.goto(`data:text/html,${encodeURIComponent(html)}`, { timeout: 15_000, waitUntil: "domcontentloaded" });
        // the plugin acts on pages of the web only, and this one stands in for such a page
        const shop: DriverPage = { url: () => "https://shop.example.com/", title: () => page.title(), goto: async () => undefined, $$: (s) => page.$$(s) };
        const outputs: string[] = [];
        const plugin = new ChromiumPlugin("s", shop, new Map(), async (text) => `out-${outputs.push(text)}`);
        const perform = (action: ServerAction) => plugin.perform({ sessionId: "s", taskId: "t", action });
        await perform({ kind: "browser.read" });
        const [button] = (JSON.parse(outputs[0]!) as PageReading).elements;
        expect(button?.label).toBe("Order 2");
        expect(await perform({ kind: "browser.click", element: button!.id })).toEqual({ status: expected });
        expect(await page.title()).toBe(title);
      }
    } finally {
      await close();
    }
  });
});
