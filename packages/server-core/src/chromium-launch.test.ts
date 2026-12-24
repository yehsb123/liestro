import { describe, expect, it } from "vitest";
import {
  chromiumLaunch,
  createBrowserLauncher,
  workerSpec,
  type LaunchedWorker,
  type ChromiumLaunch,
  type DriverContext,
  type DriverTab,
} from "./index";

// the order of a launch and what it cleans up; no Chromium and no worker is started

const image = `ghcr.io/example/browser@sha256:${"a".repeat(64)}`;
const spec = workerSpec({ profile: "browser", image, sessionId: "s" });
const input = { sessionId: "s", workerId: "c-1", spec };

function setup(change: Partial<LaunchedWorker> = {}, tabs = 1) {
  const log: string[] = [];
  const launches: ChromiumLaunch[] = [];
  let onPage: (tab: DriverTab) => void = () => undefined;
  const tab = (name: string): DriverTab => ({
    url: () => "about:blank",
    title: async () => name,
    goto: async () => undefined,
    $$: async () => [],
    close: async () => void log.push(`close ${name}`),
  });
  const context: DriverContext = {
    pages: () => Array.from({ length: tabs }, (_, i) => tab(`tab-${i}`)),
    newPage: async () => tab("new"),
    on: (_event, listener) => (onPage = listener),
    close: async () => void log.push("close context"),
  };
  const worker: LaunchedWorker = {
    inspect: async () => (log.push("inspect"), spec),
    startChromium: async (launch) => (log.push("chromium"), launches.push(launch), context),
    remove: async () => void log.push("remove"),
    ...change,
  };
  const launcher = createBrowserLauncher({ workers: { start: async () => worker }, startMs: 30, closeMs: 30 });
  return { launcher, log, launches, context, open: (name: string) => onPage(tab(name)) };
}

describe("how Chromium is started", () => {
  it("keeps its own sandbox, has the proxy as its only way out and downloads nothing", () => {
    const { userDataDir, options } = chromiumLaunch(spec);
    expect(userDataDir).toBe("/home/worker/profile");
    expect(options).toMatchObject({ chromiumSandbox: true, acceptDownloads: false, ignoreHTTPSErrors: false });
    expect(options.proxy.server).toBe(spec.env.HTTPS_PROXY);
    expect(options.args.join(" ")).not.toMatch(/no-sandbox|disable-web-security|remote-debugging/);
    expect(JSON.parse(JSON.stringify(options))).toEqual(options);
  });

  it("is refused for the worker of anything else", () => {
    for (const profile of ["code", "desktop", "connector"] as const) {
      expect(() => chromiumLaunch(workerSpec({ profile, image, sessionId: "s" })), profile).toThrow();
    }
  });
});

describe("the browser launcher", () => {
  it("looks at the worker before and after Chromium starts, and removes it last", async () => {
    const { launcher, log } = setup();
    const { observed, close } = await launcher.launch(input);
    expect(observed).toEqual(spec);
    expect(log).toEqual(["inspect", "chromium", "inspect"]);
    await close();
    await close();
    expect(log.slice(3)).toEqual(["close context", "remove", "remove"]);
  });

  it("starts no Chromium in a worker that is not isolated", async () => {
    const { launcher, log } = setup({ inspect: async () => ({ ...spec, network: "none" }) });
    await expect(launcher.launch(input)).rejects.toThrow("not isolated");
    expect(log).toEqual(["remove"]);
  });

  it("leaves one tab", async () => {
    const { launcher, log, open } = setup({}, 3);
    const { page } = await launcher.launch(input);
    expect(await page.title()).toBe("tab-0");
    open("popup");
    expect(log.filter((line) => line.startsWith("close"))).toEqual(["close tab-1", "close tab-2", "close popup"]);
  });

  it("removes the worker when Chromium does not come, and when it does not go", async () => {
    const silent = setup({ startChromium: () => new Promise(() => undefined) });
    await expect(silent.launcher.launch(input)).rejects.toThrow("too long");
    expect(silent.log).toEqual(["inspect", "remove"]);

    const stuck = setup();
    stuck.context.close = () => new Promise(() => undefined);
    await (await stuck.launcher.launch(input)).close();
    expect(stuck.log.at(-1)).toBe("remove");
  });

  it("removes a worker that arrives after it was given up on", async () => {
    let arrive: (worker: LaunchedWorker) => void = () => undefined;
    const slow = new Promise<LaunchedWorker>((resolve) => (arrive = resolve));
    const launcher = createBrowserLauncher({ workers: { start: () => slow }, startMs: 5 });
    await expect(launcher.launch(input)).rejects.toThrow("too long");
    const removed = new Promise<void>((resolve) => {
      arrive({ inspect: async () => spec, startChromium: () => Promise.reject(new Error("never")), remove: async () => resolve() });
    });
    await removed;
  });
});
