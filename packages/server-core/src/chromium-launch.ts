import type { BrowserLauncher, DriverPage } from "./chromium-browser";
import { canonicalJson } from "./digest";
import { SandboxUnavailable } from "./sandbox";
import { within } from "./within";
import type { WorkerSpec } from "./worker-isolation";

const START_MS = 30_000;
const CLOSE_MS = 5_000;

/**
 * What Playwright's `launchPersistentContext(userDataDir, options)` is to be called with inside the
 * worker, in Playwright's own words. The options are plain data, so they can cross into the worker.
 */
export type ChromiumLaunch = {
  userDataDir: string;
  options: {
    headless: true;
    /** Chromium's own sandbox, inside the worker's. It is why the profile has a seccomp filter of its own. */
    chromiumSandbox: true;
    acceptDownloads: false;
    ignoreHTTPSErrors: false;
    /** one would answer in place of the site, and go on after the page is gone */
    serviceWorkers: "block";
    proxy: { server: string };
    args: string[];
    timeout: number;
  };
};

/**
 * The launch for a worker's spec. The worker's network leads to the egress proxy and nowhere else,
 * so the arguments are a second lock: Chromium does not even try another way out. Throws for a spec
 * without a proxy, since that is not one for a browser.
 */
export function chromiumLaunch(spec: WorkerSpec): ChromiumLaunch {
  const server = spec.env.HTTPS_PROXY;
  const home = spec.mounts.find((m) => m.type === "volume" && m.target === "/home/worker");
  if (spec.profile !== "browser" || spec.network !== "proxy-only" || !server || !home) {
    throw new SandboxUnavailable("this is not the worker of a browser");
  }
  return {
    userDataDir: `${home.target}/profile`,
    options: {
      headless: true,
      chromiumSandbox: true,
      acceptDownloads: false,
      ignoreHTTPSErrors: false,
      serviceWorkers: "block",
      proxy: { server },
      args: [
        "--proxy-bypass-list=<-loopback>", // Chromium goes to loopback without the proxy otherwise
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-quic",
      ],
      timeout: START_MS,
    },
  };
}

export interface DriverTab extends DriverPage {
  close(): Promise<void>;
}

/** The parts of a Playwright `BrowserContext` that are used, named as Playwright names them. */
export interface DriverContext {
  pages(): DriverTab[];
  newPage(): Promise<DriverTab>;
  on(event: "page", listener: (page: DriverTab) => void): unknown;
  close(): Promise<void>;
}

/** A worker that is running, with no Chromium in it yet. */
export interface LaunchedWorker {
  /** What the worker is, read back from whatever runs it. Never the spec it was started from. */
  inspect(): Promise<unknown>;
  /**
   * Start Chromium in the worker as `launch` says and hand over its context. The way to it must not
   * be open to anybody else: whoever holds it holds every sign-in of the session.
   */
  startChromium(launch: ChromiumLaunch): Promise<DriverContext>;
  /** End the worker with everything in it. Resolves only when nothing is left. May be called again. */
  remove(): Promise<void>;
}

/**
 * What runs the worker: isolated, with Chromium in it, and with the session's egress proxy as its only
 * way out. `BwrapBrowserWorkers` is one. There is none for Docker.
 */
export interface BrowserWorkers {
  start(input: { sessionId: string; workerId: string; spec: WorkerSpec }): Promise<LaunchedWorker>;
}

/**
 * Everything about a launch that does not depend on what runs the worker. The worker is looked at
 * before Chromium starts, because the profile with its sign-ins is opened then, and once more after.
 * There is one tab, the one the plugin looks at. A page that opens another has it closed, so that
 * nothing goes on where nobody sees it. Whatever fails, the worker is removed.
 */
export function createBrowserLauncher(deps: { workers: BrowserWorkers; startMs?: number; closeMs?: number }): BrowserLauncher {
  const { workers, startMs = START_MS, closeMs = CLOSE_MS } = deps;
  return {
    launch: async ({ sessionId, workerId, spec }) => {
      const launch = chromiumLaunch(spec);
      const starting = workers.start({ sessionId, workerId, spec });
      let worker: LaunchedWorker;
      try {
        worker = await within(startMs, starting, "the browser's worker");
      } catch (error) {
        void starting.then((late) => late.remove()).catch(() => undefined);
        throw error;
      }

      let context: DriverContext | undefined;
      const close = async () => {
        // asked first, so that Chromium writes its cookies down; the worker goes either way
        const asked = context;
        context = undefined;
        if (asked) await within(closeMs, asked.close(), "closing the browser").catch(() => undefined);
        await worker.remove();
      };
      const inspect = async () => {
        const observed = await worker.inspect();
        if (canonicalJson(observed ?? null) !== canonicalJson(spec)) throw new SandboxUnavailable("the browser is not isolated");
        return observed;
      };

      try {
        await inspect();
        context = await within(startMs, worker.startChromium(launch), "Chromium");
        const [first, ...restored] = context.pages();
        const page = first ?? (await context.newPage());
        const drop = (tab: DriverTab) => void tab.close().catch(() => undefined);
        for (const tab of restored) drop(tab);
        context.on("page", drop);
        return { page, observed: await inspect(), inspect, close };
      } catch (error) {
        await close().catch(() => undefined);
        throw error;
      }
    },
  };
}
