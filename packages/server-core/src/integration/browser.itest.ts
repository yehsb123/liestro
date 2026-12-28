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

  /** The plugin acts on pages of the web only, so `html` stands in for one. `meanwhile` is told of each look at the fields. */
  const shopWith = async (page: DriverPage, html: string, meanwhile = async (_look: number): Promise<void> => {}) => {
    await page.goto(`data:text/html,${encodeURIComponent(html)}`, { timeout: 15_000, waitUntil: "domcontentloaded" });
    let looks = 0;
    const shop: DriverPage = {
      url: () => "https://shop.example.com/", title: () => page.title(), goto: async () => undefined,
      $$: async (selector) => {
        if (selector.startsWith("input:not")) await meanwhile((looks += 1));
        return page.$$(selector);
      },
    };
    const outputs: string[] = [];
    const plugin = new ChromiumPlugin("s", shop, new Map(), async (text) => `out-${outputs.push(text)}`);
    const perform = (action: ServerAction) => plugin.perform({ sessionId: "s", taskId: "t", action });
    const read = async () => {
      await perform({ kind: "browser.read" });
      return (JSON.parse(outputs.at(-1)!) as PageReading).elements;
    };
    return { perform, read, elements: await read() };
  };

  it("presses a button in a row that shows more while the mouse is over it", async () => {
    const { page, close } = await launch(`it-${randomUUID()}`);
    try {
      const remove = `<button onclick="document.title = 'deleted ' + this.parentElement.dataset.name">Delete</button>`;
      const edit = `<span class="more">2 days ago <button>Edit</button></span>`;
      const style = "<style>.more { display: none } li:hover .more { display: inline }</style>";
      // in the second list the button moves aside to make room, and in the third no space parts the words
      for (const inRow of [`${remove} ${edit}`, `${edit} ${remove}`, `${remove}${edit}`]) {
        const rows = ["Apple", "Pear"].map((name) => `<li data-name="${name}">${name} ${inRow}</li>`).join("");
        const { perform, elements } = await shopWith(page, `<title>list</title>${style}<ul>${rows}</ul>`);
        const pear = elements.find((e) => e.label === "Delete" && e.near?.startsWith("Pear"));
        expect(elements.map((e) => e.label)).toEqual(["Delete", "Delete"]);
        expect(await perform({ kind: "browser.click", element: pear!.id }), inRow).toEqual({ status: "done" });
        expect(await page.title()).toBe("deleted Pear");
      }
    } finally {
      await close();
    }
  });

  it("presses one row after another, though the mouse stays in the middle of the page", async () => {
    const { page, close } = await launch(`it-${randomUUID()}`);
    try {
      const press = (what: string) => `onclick="document.title = '${what} ' + this.closest('li').dataset.name"`;
      const row = (n: number) => `<li data-name="${n}">Order ${n} <button ${press("deleted")}>Delete</button> <span class="more">2 days ago <button ${press("edited")}>Edit</button></span></li>`;
      const style = "<style>li { height: 40px } .more { display: none } li:hover .more { display: inline }</style>";
      const { perform, read, elements } = await shopWith(page, `<title>list</title>${style}<ul>${Array.from({ length: 60 }, (_, n) => row(n)).join("")}</ul>`);
      const pressed = async (from: PageReading["elements"], label: string, near: RegExp) => {
        const result = await perform({ kind: "browser.click", element: from.find((e) => e.label === label && near.test(e.near ?? ""))!.id });
        return [result, await page.title()];
      };
      expect(await pressed(elements, "Delete", /^Order 20 /)).toEqual([{ status: "done" }, "deleted 20"]);
      expect(await pressed(elements, "Delete", /^Order 30 /)).toEqual([{ status: "done" }, "deleted 30"]);
      // what is there only while the mouse is can be pressed too
      const later = await read();
      expect(later.filter((e) => e.label === "Edit")).toHaveLength(1);
      const edit = later.find((e) => e.label === "Edit")!;
      expect(await perform({ kind: "browser.click", element: edit.id })).toEqual({ status: "done" });
      expect(await page.title()).toBe("edited 30");
      expect(await pressed(later, "Delete", /^Order 31 /)).toEqual([{ status: "done" }, "deleted 31"]);
    } finally {
      await close();
    }
  });

  it("does not press a button that changed while the page was looked through, or when the mouse came", async () => {
    const { page, close } = await launch(`it-${randomUUID()}`);
    try {
      const button = (more = "") => `<button ${more} onclick="document.title = 'pressed ' + this.parentElement.innerText">Order 2</button>`;
      const cases = [
        ["its words", `<p>${button()}</p>`, "document.querySelector('button').textContent = 'Order 5'"],
        // the elements stay the same ones, as in a list that fills its rows anew
        ["its row", `<ul><li><b>Apple</b> ${button()}</li><li><b>Pear</b> ${button()}</li></ul>`, "document.querySelectorAll('b')[1].textContent = 'Fig'"],
        ["the mouse", `<p>${button(`onmouseenter="this.textContent = 'Order 5'"`)}</p>`, ""],
        // far into the row, and more words come in as well
        ["the mouse, its row", `<ul><li onmouseenter="this.querySelector('b').textContent = 'number 5'; this.append('just now')">${"word ".repeat(30)}<b>number 2</b> ${button()}</li></ul>`, ""],
      ] as const;
      for (const [what, html, change] of cases) {
        // typing into the field is the test's way to change the page. The third look is the one right before the press.
        const field = `<input name="change" oninput="${change}">`;
        const { perform, elements } = await shopWith(page, `<title>shop</title>${html}${field}`, async (look) => {
          if (change && look === 3) await (await page.$$("input"))[0]!.fill("x", { timeout: 5_000 });
        });
        const wanted = elements.filter((e) => e.label === "Order 2").at(-1)!;
        expect(await perform({ kind: "browser.click", element: wanted.id }), what).toEqual({ status: "element_changed" });
        expect(await page.title(), what).toBe("shop");
      }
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
