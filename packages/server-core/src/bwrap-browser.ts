import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lchown, open, realpath, rm } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BwrapSandboxHost } from "./bwrap-sandbox";
import { CdpBrowser, CdpConnection, NO_CHROMIUM_SANDBOX } from "./cdp-browser";
import { createBrowserLauncher, type BrowserWorkers, type ChromiumLaunch, type LaunchedWorker } from "./chromium-launch";
import { sessionAllows, type EgressLog } from "./egress-policy";
import { createEgressProxy, type EgressOptions, type EgressProxy } from "./egress-proxy";
import type { SessionStore } from "./ports";
import { SandboxUnavailable } from "./sandbox";
import { workerSpec } from "./worker-isolation";

/** The kernel's limit for the name of a socket, without the zero byte at its end. */
const MAX_SOCKET_PATH = 107;
const PROBE_MS = 5_000;
/** One address of this machine, and one name that is on nobody's list. */
const NEVER = ["127.0.0.1:443", "liestro-check.invalid:443"];

/**
 * What Chromium is started with, from the launch that Playwright would have been given. The proxy is
 * the program below, on the loopback of the worker, and no name is looked up here: there is nobody to
 * ask. `--no-sandbox` is never among these; without its own sandbox Chromium does not start.
 */
export function chromiumArgs({ userDataDir, options }: ChromiumLaunch): string[] {
  const { port } = new URL(options.proxy.server);
  return [
    "--headless=new",
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-pipe",
    `--proxy-server=http://127.0.0.1:${port}`,
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    ...options.args,
    // a page that is loaded ahead or kept in the background goes on where nobody sees it
    "--disable-features=Prerender2,BackForwardCache,OptimizationHints,MediaRouter,Translate",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-breakpad",
    "--disable-gpu",
    "--deny-permission-prompts",
    "--no-first-run",
    "--no-default-browser-check",
    // there is no keyring in a worker; the profile is in a directory only its session's workers see
    "--password-store=basic",
    "--mute-audio",
    "--window-size=1280,900",
    "about:blank",
  ];
}

/**
 * What runs in the worker. It carries bytes from a port of the worker's own loopback to the socket of
 * the proxy, starts Chromium, and ties the two pipes Chromium is steered with to its own input and
 * output. When either end goes, all of it goes. Its settings come as one argument, and are data.
 */
export const BROWSER_PROGRAM = `
const { spawn } = require("node:child_process");
const { mkdirSync, rmSync } = require("node:fs");
const net = require("node:net");
const { bin, args, profile, port, socket } = JSON.parse(process.argv[1]);
mkdirSync(profile, { recursive: true, mode: 0o700 });
// left behind by a worker that was ended; the host's name in them would keep Chromium from starting
for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(profile + "/" + name, { force: true });
const proxy = net.createServer({ allowHalfOpen: true }, (client) => {
  const upstream = net.connect({ path: socket, allowHalfOpen: true });
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
  client.pipe(upstream).pipe(client);
});
proxy.on("error", () => process.exit(1));
proxy.listen(port, "127.0.0.1", () => {
  const chromium = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  const [, , said, input, output] = chromium.stdio;
  let tail = "";
  said.on("data", (chunk) => { tail = (tail + chunk).slice(-4000); });
  for (const stream of [said, input, output, process.stdin, process.stdout]) stream.on("error", () => {});
  process.stdin.pipe(input);
  output.pipe(process.stdout, { end: false });
  chromium.on("error", () => process.exit(1));
  chromium.on("close", () => {
    const last = /No usable sandbox|Failed to move to new namespace/.test(tail) ? JSON.stringify({ method: "${NO_CHROMIUM_SANDBOX}" }) + "\\0" : "";
    process.stdout.write(last, () => process.exit(0));
  });
});
`;

export type BwrapBrowserDeps = {
  host: BwrapSandboxHost;
  /** where Chromium is on this machine; workers see its /usr and nothing else of it */
  chromium: string;
  sessions: Pick<SessionStore, "load">;
  /** each connection is written down here before it is made */
  log: Pick<EgressLog, "add">;
  egress?: Omit<EgressOptions, "record">;
};

/**
 * Runs Chromium in bubblewrap workers. A worker has no network, so there is no other way around the
 * proxy than there is out of the worker: the proxy is a socket in the worker's directory, made for
 * this worker and closed with it. Both locks are there at once, the worker's and Chromium's own.
 */
export class BwrapBrowserWorkers implements BrowserWorkers {
  constructor(private readonly deps: BwrapBrowserDeps) {}

  /** Rejects with the reason when this machine cannot run a browser. It finds out by starting one. */
  async check(): Promise<void> {
    const { host, chromium } = this.deps;
    const bin = await realpath(chromium).catch(() => {
      throw new SandboxUnavailable(`there is no Chromium at ${chromium}`);
    });
    if (!bin.startsWith("/usr/")) throw new SandboxUnavailable(`${bin} is not in /usr, which is all a worker sees`);
    // Debian's /usr/bin/chromium runs here and not in a worker, where the settings it reads are not there
    if (await isScript(bin)) {
      throw new SandboxUnavailable(`${bin} is a script; give the program it starts, on Debian /usr/lib/chromium/chromium`);
    }
    const { stdout } = await promisify(execFile)(chromium, ["--version"], { timeout: 15_000 }).catch(() => {
      throw new SandboxUnavailable(`${chromium} could not be started`);
    });
    if (!/^(Chromium|Google Chrome)\b.* \d+\./.test(stdout)) throw new SandboxUnavailable(`${chromium} is not Chromium`);

    const workerId = `b-${randomUUID()}`;
    const sessionId = `check-${workerId}`;
    const spec = workerSpec({ profile: "browser", image: await host.image(), sessionId });
    try {
      const { close } = await createBrowserLauncher({ workers: this }).launch({ sessionId, workerId, spec });
      await close();
    } finally {
      await host.remove(workerId);
      for (const m of spec.mounts) if (m.type === "volume") await rm(host.directoryOf(m.volume), { recursive: true, force: true });
    }
  }

  async start({ sessionId, workerId, spec }: Parameters<BrowserWorkers["start"]>[0]): Promise<LaunchedWorker> {
    const { host, chromium, sessions, log, egress = {} } = this.deps;
    const mount = spec.mounts.find((m) => m.type === "volume");
    if (mount?.type !== "volume") throw new SandboxUnavailable("the worker has no directory");
    const name = workerId.slice(2, 10);
    const outside = join(host.directoryOf(mount.volume), name);
    if (Buffer.byteLength(outside) > MAX_SOCKET_PATH) {
      throw new SandboxUnavailable("the path of the state directory is too long for a socket in it");
    }

    let checked = false;
    /** Noted before anything is dialled, and for as long as this browser runs: a connection may still be open. */
    const letThrough = new Set<string>();
    let times = 0;
    const proxy = createEgressProxy({
      ...egress,
      allows: sessionAllows(sessions, sessionId),
      // the server's own two questions are not something the session did
      record: async (attempt) => {
        if (attempt.outcome === "allowed" && attempt.host) {
          letThrough.add(attempt.host);
          times += 1;
        }
        if (checked) await log.add(sessionId, "proxy", attempt);
      },
    });
    const remove = async () => {
      try {
        await host.remove(workerId);
      } finally {
        await closeProxy(proxy);
      }
    };

    try {
      const worker = await host.startIsolated(workerId, spec);
      await new Promise<void>((done, reject) => {
        proxy.server.once("error", reject);
        proxy.server.listen(outside, done);
      });
      // only its owner may connect. `lchown`, because an earlier worker could have put a link in its place
      if (process.getuid?.() === 0) await lchown(outside, host.hostUid(spec), host.hostUid(spec));
      for (const target of NEVER) {
        if ((await answerOf(outside, target)) !== 403) throw new SandboxUnavailable("the browser's proxy lets through what it should not");
      }
      checked = true;

      let started = false;
      return {
        // "running" says that it still waits for its command, and by the second look it does not
        inspect: async () => {
          const faults = await host.faults(worker.pid, spec);
          return faults.every((fault) => started && fault === "running") ? spec : { faults };
        },
        startChromium: async (launch) => {
          started = true;
          const settings = {
            bin: chromium,
            args: chromiumArgs(launch),
            profile: launch.userDataDir,
            port: Number(new URL(launch.options.proxy.server).port),
            socket: `${mount.target}/${name}`,
          };
          const connection = new CdpConnection(worker.talk(["node", "-e", BROWSER_PROGRAM, JSON.stringify(settings)]));
          return CdpBrowser.connect(connection, { has: (host) => letThrough.has(host), times: () => times });
        },
        remove,
      };
    } catch (error) {
      await remove().catch(() => undefined);
      throw error;
    }
  }
}

async function isScript(path: string): Promise<boolean> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(2), 0, 2, 0);
    return buffer.toString("latin1", 0, bytesRead) === "#!";
  } finally {
    await file.close();
  }
}

/** May be called again, and before it ever listened. */
async function closeProxy(proxy: EgressProxy): Promise<void> {
  if (proxy.server.listening) await proxy.close();
}

/** What the proxy says when somebody wants to go there. */
function answerOf(socketPath: string, target: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const asked = request({ socketPath, method: "CONNECT", path: target, timeout: PROBE_MS });
    asked.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    asked.on("response", (res) => {
      res.destroy();
      resolve(undefined);
    });
    asked.on("timeout", () => asked.destroy(new Error("the browser's proxy does not answer")));
    asked.on("error", reject);
    asked.end();
  });
}
