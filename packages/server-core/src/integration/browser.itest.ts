import { execFile } from "node:child_process";
import { X509Certificate, createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BwrapBrowserWorkers, ChromiumPlugin, createBrowserLauncher, workerSpec,
  type BrowserWorkers, type BwrapBrowserDeps, type DriverPage, type PageReading, type ServerAction,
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
  const launch = async (sessionId: string, egress?: BwrapBrowserDeps["egress"], extra: string[] = []) => {
    const spec = workerSpec({ profile: "browser", image: await world.sandboxes.image(), sessionId });
    const real = workersFor(CHROMIUM, egress);
    const workers: BrowserWorkers = {
      start: async (input) => {
        const worker = await real.start(input);
        return {
          ...worker,
          startChromium: ({ userDataDir, options }) => worker.startChromium({ userDataDir, options: { ...options, args: [...options.args, ...extra] } }),
        };
      },
    };
    return createBrowserLauncher({ workers }).launch({ sessionId, workerId: `b-${randomUUID()}`, spec });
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

  it("does not claim it either when a redirect kept from an earlier browser led to a host that was asked", async () => {
    // three sites behind one certificate, which only the browsers of this test believe
    const [key, cert] = [join(folder, "key.pem"), join(folder, "cert.pem")];
    const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=example.com", "-addext", "subjectAltName=DNS:*.example.com"];
    await promisify(execFile)("openssl", [...request, "-keyout", key, "-out", cert]);
    const pem = await readFile(cert);
    const pin = createHash("sha256").update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" })).digest("base64");
    const asked: string[] = [];
    const leads: Record<string, [number, Record<string, string>]> = {
      "old.example.com": [301, { location: "https://shop.example.com/", "cache-control": "max-age=3600" }],
      "shop.example.com": [302, { location: "https://off.example.com/", "cache-control": "no-store" }],
    };
    const sites = createServer({ key: await readFile(key), cert: pem }, (req, res) => {
      const host = req.headers.host ?? "";
      if (req.url === "/") asked.push(host);
      const [status, headers] = leads[host] ?? [200, { "content-type": "text/html" }];
      res.writeHead(status, headers).end("<title>there</title>");
    });
    await new Promise<void>((done) => sites.listen(0, "127.0.0.1", done));
    const { port } = sites.address() as AddressInfo;

    const sessionId = `it-${randomUUID()}`;
    const { send, owner } = await world.openFor(sessionId);
    const allow = async (...hosts: string[]) => expect(await send(owner, { type: "session.set_hosts", hosts })).toBe("ok");
    await allow("old.example.com", "shop.example.com");
    const open = () => launch(sessionId, { resolve: async () => ["93.184.216.34"], dial: () => connect({ host: "127.0.0.1", port }) }, [`--ignore-certificate-errors-spki-list=${pin}`]);
    const unclear = { name: "UnreachableError", nothingSent: false };
    try {
      const first = await open();
      const goIn = ({ page }: typeof first, url: string) => page.goto(url, { timeout: 15_000, waitUntil: "domcontentloaded" });
      await expect(goIn(first, "https://old.example.com/").finally(first.close)).rejects.toMatchObject(unclear);
      expect(asked).toEqual(["old.example.com", "shop.example.com"]);

      // off the list, because Chromium may connect ahead to a host it then has an answer of in its cache
      await allow("shop.example.com");
      const next = await open();
      try {
        // the first one answers out of the cache now, and the proxy never let anything through to it
        await expect(goIn(next, "https://old.example.com/")).rejects.toMatchObject(unclear);
        expect(asked.slice(2)).toEqual(["shop.example.com"]);
        // and the second time not of the other one either, whose connection is still open
        await expect(goIn(next, "https://old.example.com/")).rejects.toMatchObject(unclear);
        expect(asked.slice(3)).toEqual(["shop.example.com"]);

        await expect(goIn(next, "https://off.example.com/")).rejects.toMatchObject({ name: "UnreachableError", nothingSent: true });
        expect(asked).not.toContain("off.example.com");
        await allow("shop.example.com", "off.example.com");
        await goIn(next, "https://off.example.com/");
        expect(await next.page.title()).toBe("there");
      } finally {
        await next.close();
      }
    } finally {
      sites.closeAllConnections();
      await new Promise((done) => sites.close(done));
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
