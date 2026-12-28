import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_PROGRAM,
  CdpBrowser,
  CdpConnection,
  NO_CHROMIUM_SANDBOX,
  chromiumArgs,
  chromiumLaunch,
  workerSpec,
  type DriverTab,
  type LetThrough,
} from "./index";

// what is said to Chromium and what is made of its answers; no Chromium is started

type Asked = { id: number; method: string; params: any; sessionId?: string };
type Answers = Record<string, (params: any, say: (message: object) => void) => unknown>;

const attached = (n: number) => ({
  method: "Target.attachedToTarget",
  params: { sessionId: `S${n}`, targetInfo: { targetId: `T${n}`, type: "page" }, waitingForDebugger: n > 1 },
});
const inTab = (method: string, params: object) => ({ sessionId: "S1", method, params });
const shown = (loaderId: string, url: string) => inTab("Page.frameNavigated", { frame: { id: "F", loaderId, url } });
const read = (loaderId: string) => inTab("Page.lifecycleEvent", { frameId: "F", loaderId, name: "DOMContentLoaded" });

/** Where a button is, what it says there, and the words of its row. */
const at = (x: number, look = "Order 2", row: string[] = []) => ({ x, y: x, look, row });

const DEFAULTS: Answers = {
  "Target.setAutoAttach": (_params, say) => (say(attached(1)), {}),
  "Page.getFrameTree": () => ({ frameTree: { frame: { id: "F", loaderId: "L0", url: "about:blank" } } }),
  "Page.createIsolatedWorld": () => ({ executionContextId: 7 }),
  "Runtime.evaluate": () => ({ result: { type: "object", objectId: "list" } }),
  "Runtime.getProperties": () => ({ result: [{ name: "0", value: { objectId: "e0" } }, { name: "length", value: { type: "number" } }] }),
};

async function open(answers: Answers = {}, letThrough?: LetThrough) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const asked: Asked[] = [];
  const say = (message: object) => void output.write(`${JSON.stringify(message)}\0`);
  let held = "";
  input.on("data", (chunk: Buffer) => {
    const parts = (held + chunk.toString("utf8")).split("\0");
    held = parts.pop() ?? "";
    for (const part of parts) {
      const message = JSON.parse(part) as Asked;
      asked.push(message);
      const answer = (answers[message.method] ?? DEFAULTS[message.method] ?? (() => ({})))(message.params, say);
      say(answer instanceof Error ? { id: message.id, error: { message: answer.message } } : { id: message.id, result: answer });
    }
  });
  const connection = new CdpConnection({ input, output });
  const browser = await CdpBrowser.connect(connection, letThrough);
  return { browser, connection, output, asked, say, page: browser.pages()[0]!, methods: () => asked.map((a) => a.method) };
}

describe("the protocol of Chromium", () => {
  it("refuses downloads and service workers before a page is opened", async () => {
    const { asked, methods, page } = await open();
    expect(asked.find((a) => a.method === "Browser.setDownloadBehavior")?.params).toEqual({ behavior: "deny" });
    expect(methods()).toContain("Network.setBypassServiceWorker");
    expect(page.url()).toBe("about:blank");
  });

  it("puts a message together that comes in pieces", async () => {
    const { connection, output } = await open({ "Browser.getVersion": () => undefined });
    const heard: unknown[] = [];
    connection.on(({ method, params }) => heard.push([method, params]));
    const bytes = Buffer.from(`${JSON.stringify({ method: "A", params: { text: "가" } })}\0${JSON.stringify({ method: "B" })}\0`);
    for (const byte of bytes) output.write(Buffer.from([byte]));
    await new Promise((done) => setImmediate(done));
    expect(heard).toEqual([["A", { text: "가" }], ["B", undefined]]);
  });

  it("waits until the page was read, also when it leads on to another", async () => {
    const { page, say } = await open({
      "Page.navigate": (_params, tell) => (tell(shown("L1", "https://example.com/")), { frameId: "F", loaderId: "L1" }),
    });
    let there = false;
    const going = page.goto("https://example.com/", { timeout: 1_000, waitUntil: "domcontentloaded" }).then(() => (there = true));
    await new Promise((done) => setTimeout(done, 20));
    say(shown("L2", "https://example.com/next"));
    say(read("L1"));
    await new Promise((done) => setTimeout(done, 20));
    expect(there).toBe(false);
    say(read("L2"));
    await going;
    expect(page.url()).toBe("https://example.com/next");
  });

  it("says that a page is slow or cannot be opened, and not which one", async () => {
    const slow = await open({ "Page.navigate": () => ({ frameId: "F", loaderId: "L1" }) });
    const url = "https://example.com/?token=private";
    const go = (page: DriverTab) => page.goto(url, { timeout: 30, waitUntil: "domcontentloaded" }).catch((error: Error) => error);
    expect(await go(slow.page)).toMatchObject({ name: "TimeoutError" });
    const failed = await go((await open({ "Page.navigate": () => ({ frameId: "F", errorText: `net::ERR ${url}` }) })).page);
    expect(failed).toBeInstanceOf(Error);
    expect(String(failed)).not.toContain("private");
  });

  it("tells a page the proxy had no way to apart from a browser that broke", async () => {
    const { page } = await open({ "Page.navigate": () => ({ frameId: "F", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }) });
    const going = page.goto("https://example.com/", { timeout: 30, waitUntil: "domcontentloaded" });
    await expect(going).rejects.toMatchObject({ name: "UnreachableError" });
  });

  it("says that nothing was sent only while the proxy never let the browser through to that host", async () => {
    const asked = inTab("Network.requestWillBeSent", { requestId: "L1", loaderId: "L1", type: "Document" });
    const go = async (has?: (host: string) => boolean, told: object[] = [asked], more = 0) => {
      let times = 3;
      const failing: Answers = {
        "Page.navigate": (_params, tell) => {
          for (const event of told) tell(event);
          times += more;
          return { frameId: "F", loaderId: "L1", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" };
        },
      };
      const { page } = await open(failing, has && { has, times: () => times });
      return page.goto("https://Shop.example.com/a", { timeout: 30, waitUntil: "domcontentloaded" }).catch((error: Error) => error);
    };
    expect(await go(() => false)).toMatchObject({ name: "UnreachableError", nothingSent: true });
    // it was asked, and may have led on to the one that could not be reached
    expect(await go((host) => host === "shop.example.com")).toMatchObject({ name: "UnreachableError", nothingSent: false });
    expect(await go()).toMatchObject({ name: "UnreachableError", nothingSent: false });
    // a redirect out of the cache, which the proxy never hears of
    const redirected = inTab("Network.requestWillBeSent", { requestId: "L1", loaderId: "L1", type: "Document", redirectResponse: { status: 301, fromDiskCache: true } });
    expect(await go(() => false, [asked, redirected])).toMatchObject({ nothingSent: false });
    expect(await go(() => false, [redirected])).toMatchObject({ nothingSent: false });
    // the proxy let it through to some host in the meantime, or Chromium did not say what it asked for
    expect(await go(() => false, [asked], 1)).toMatchObject({ nothingSent: false });
    expect(await go(() => false, [])).toMatchObject({ nothingSent: false });
  });

  it("presses an element only while it lies on top", async () => {
    let looks = 0;
    // it is covered at first, and moves once when the mouse comes
    const points = [null, at(5), at(9), at(9), at(9)];
    const { page, asked } = await open({ "Runtime.callFunctionOn": () => ({ result: { value: points[looks++] ?? null } }) });
    const [element] = await page.$$("button");
    await element!.click({ timeout: 2_000, again: async () => element });
    const pressed = asked.filter((a) => a.method === "Input.dispatchMouseEvent" && a.params.type !== "mouseMoved");
    expect(pressed.map(({ params }) => [params.type, params.x])).toEqual([["mousePressed", 9], ["mouseReleased", 9]]);

    const covered = await open({ "Runtime.callFunctionOn": () => ({ result: { value: null } }) });
    const [under] = await covered.page.$$("button");
    await expect(under!.click({ timeout: 0, again: async () => under })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(covered.methods()).not.toContain("Input.dispatchMouseEvent");
  });

  it("asks once more right before it presses, and does not press another element", async () => {
    // it is covered at first, and by the time it is not, the approved id is nowhere or belongs to another button
    for (const isElsewhere of [false, true]) {
      let looks = 0;
      const { page, methods } = await open({
        "Runtime.callFunctionOn": ({ arguments: args }) => ({ result: { value: args[0]?.objectId ? false : looks++ ? at(5) : null } }),
      });
      const [element] = await page.$$("button");
      const [other] = await page.$$("button");
      const again = vi.fn(async () => (isElsewhere ? other : undefined));
      await expect(element!.click({ timeout: 2_000, again })).rejects.toMatchObject({ name: "ElementChangedError" });
      expect(again).toHaveBeenCalledTimes(1);
      expect(methods()).not.toContain("Input.dispatchMouseEvent");
    }
  });

  it("does not press what says something else once the mouse is over it", async () => {
    const points = [at(5), at(5, "Order 5")];
    const { page, asked } = await open({ "Runtime.callFunctionOn": () => ({ result: { value: points.shift() ?? at(5, "Order 5") } }) });
    const [element] = await page.$$("button");
    await expect(element!.click({ timeout: 2_000, again: async () => element })).rejects.toMatchObject({ name: "ElementChangedError" });
    expect(asked.filter((a) => a.method === "Input.dispatchMouseEvent").map((a) => a.params.type)).toEqual(["mouseMoved"]);
  });

  it("does not press when words of the row are gone once the mouse is over it, and does when there are more", async () => {
    const long = Array.from({ length: 100 }, (_, i) => `word${i}`);
    const cases: [string[], string[], string][] = [
      [["Order", "2", "Delete"], ["Order", "2", "Delete"], "pressed"],
      [["Order", "2", "Delete"], ["New", "Order", "2", "Edit", "Delete", "now"], "pressed"],
      [["Order", "2", "Delete"], ["Order", "5", "Delete"], "changed"],
      [["Order", "2", "Delete"], ["Order", "Delete"], "changed"],
      [["Order", "2", "Delete"], ["2", "Order", "Delete"], "changed"],
      [["Order", "2", "Delete"], [], "changed"],
      [[], ["Edit"], "pressed"],
      // more comes in at the front, and the end of a long row is not what was shown
      [long, ["Edit", ...long], "pressed"],
      [long, long.slice(0, 60), "pressed"],
      [long, ["other", ...long.slice(1)], "changed"],
    ];
    await Promise.all(cases.map(async ([before, after, expected]) => {
      const spots = [at(5, "Delete", before)];
      const { page, methods } = await open({ "Runtime.callFunctionOn": () => ({ result: { value: spots.shift() ?? at(5, "Delete", after) } }) });
      const [element] = await page.$$("button");
      const outcome = await element!.click({ timeout: 2_000, again: async () => element }).then(() => "pressed", (error: Error) => (error.name === "ElementChangedError" ? "changed" : error.name));
      expect(outcome, `${before.slice(0, 3)} > ${after.slice(0, 5)}`).toBe(expected);
      expect(methods().filter((m) => m === "Input.dispatchMouseEvent")).toHaveLength(expected === "pressed" ? 3 : 1);
    }));
  });

  it("takes the mouse it left on the page away before it says that an element changed", async () => {
    const { page, asked } = await open({ "Runtime.callFunctionOn": () => ({ result: { value: at(5) } }) });
    const [element] = await page.$$("button");
    await element!.click({ timeout: 2_000, again: async () => element });
    const before = asked.length;
    const mouse = () => asked.slice(before).filter((a) => a.method === "Input.dispatchMouseEvent").map(({ params }) => [params.type, Number(params.x) < 0]);
    // the row under the mouse shows more, and is found once the mouse is gone
    const again = vi.fn(async () => (mouse().length ? element : undefined));
    await element!.click({ timeout: 2_000, again });
    expect(again).toHaveBeenCalledTimes(2);
    expect(mouse()).toEqual([["mouseMoved", true], ["mouseMoved", false], ["mousePressed", false], ["mouseReleased", false]]);

    const never = vi.fn(async () => undefined);
    await expect(element!.click({ timeout: 2_000, again: never })).rejects.toMatchObject({ name: "ElementChangedError" });
    expect(never).toHaveBeenCalledTimes(2);
    expect(mouse().slice(4)).toEqual([["mouseMoved", true]]);
  });

  it("looks for the element once and before the mouse comes, and follows it when it moves because of that", async () => {
    const points = [at(5), at(9), at(9), at(9)];
    const { page, asked } = await open({ "Runtime.callFunctionOn": () => ({ result: { value: points.shift() ?? null } }) });
    const [element] = await page.$$("button");
    const mouse = () => asked.filter((a) => a.method === "Input.dispatchMouseEvent").map(({ params }) => [params.type, params.x]);
    const again = vi.fn(async () => (expect(mouse()).toEqual([]), element));
    await element!.click({ timeout: 2_000, again });
    expect(again).toHaveBeenCalledTimes(1);
    expect(mouse()).toEqual([["mouseMoved", 5], ["mouseMoved", 9], ["mousePressed", 9], ["mouseReleased", 9]]);
  });

  it("does not press when the time ran out while it looked", async () => {
    const { page, methods } = await open({ "Runtime.callFunctionOn": () => ({ result: { value: at(5) } }) });
    const [element] = await page.$$("button");
    const again = async () => (await new Promise((done) => setTimeout(done, 60)), element);
    await expect(element!.click({ timeout: 20, again })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(methods().filter((m) => m === "Input.dispatchMouseEvent").length).toBeLessThan(2);
  });

  it("types what it is given as a value, and never repeats it", async () => {
    const { page, asked } = await open({ "Runtime.callFunctionOn": () => new Error("could not set hunter2") });
    const [field] = await page.$$("input");
    const failed = await field!.fill("hunter2", { timeout: 1_000 }).catch((error: Error) => error);
    expect(String(failed)).not.toContain("hunter2");
    const { functionDeclaration, arguments: values } = asked.find((a) => a.method === "Runtime.callFunctionOn")!.params;
    expect(functionDeclaration).not.toContain("hunter2");
    expect(values).toEqual([{ value: "hunter2" }]);
  });

  it("answers no to a page that asks, and hands over a new tab before it loads anything", async () => {
    const { browser, say, asked } = await open();
    const popups: DriverTab[] = [];
    browser.on("page", (tab) => void popups.push(tab));
    say(inTab("Page.javascriptDialogOpening", { type: "confirm", message: "?", url: "https://example.com" }));
    say(attached(2));
    await new Promise((done) => setTimeout(done, 20));
    expect(asked.find((a) => a.method === "Page.handleJavaScriptDialog")?.params).toEqual({ accept: false });
    expect(popups).toHaveLength(1);
    await popups[0]!.close();
    expect(asked.at(-1)).toMatchObject({ method: "Target.closeTarget", params: { targetId: "T2" } });
    expect(asked.some((a) => a.sessionId === "S2")).toBe(false);
  });

  it("gives up when Chromium is gone, and says why when it knows", async () => {
    const { page, output, say } = await open({ "Page.navigate": (_params, tell) => (tell({ method: NO_CHROMIUM_SANDBOX }), {}) });
    await page.goto("https://example.com", { timeout: 100, waitUntil: "domcontentloaded" });
    say({ method: "x" });
    output.end();
    await expect(page.title()).rejects.toThrow("own sandbox");
  });
});

describe("the worker of a browser", () => {
  const launch = chromiumLaunch(workerSpec({ profile: "browser", image: `bwrap.local/system@sha256:${"a".repeat(64)}`, sessionId: "s" }));

  it("starts Chromium with its sandbox, one way out and no open port", () => {
    const args = chromiumArgs(launch);
    expect(args).toEqual(expect.arrayContaining(["--proxy-server=http://127.0.0.1:3128", "--remote-debugging-pipe", ...launch.options.args]));
    expect(args.join(" ")).not.toMatch(/no-sandbox|disable-web-security|remote-debugging-port/);
  });

  it("ties Chromium's two pipes to its own input and output, and ends with it", async () => {
    const profile = await mkdtemp(join(tmpdir(), "liestro-profile-"));
    try {
      // a stand-in that sends back whatever it is told
      const echo = 'const fs = require("fs"); fs.createReadStream("", { fd: 3 }).pipe(fs.createWriteStream("", { fd: 4 }));';
      const settings = { bin: process.execPath, args: ["-e", echo], profile, port: 0, socket: join(profile, "none") };
      const child = spawn(process.execPath, ["-e", BROWSER_PROGRAM, JSON.stringify(settings)], { stdio: ["pipe", "pipe", "inherit"] });
      let said = "";
      child.stdout.on("data", (chunk: Buffer) => void (said += chunk.toString("utf8")));
      const ended = new Promise<number | null>((done) => child.on("close", done));
      child.stdin.end('{"id":1}\0');
      expect(await ended).toBe(0);
      expect(said).toBe('{"id":1}\0');
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
});
