import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID, type KeyObject } from "node:crypto";
import { chmod, chown, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { z } from "zod";
import { sameAction, type ServerActionKind } from "./actions";
import { CgroupLimits, SystemdLimits, type WorkerLimits } from "./bwrap-limits";
import { seccompFilter } from "./bwrap-seccomp";
import {
  COMMAND_FD,
  FONT_SETTINGS,
  INFO_FD,
  SECCOMP_FD,
  bwrapArgs,
  observeWorker,
  systemPaths,
  workerFaults,
  type SystemPath,
  type WorkerObservation,
} from "./bwrap-worker";
import type { RefusalCode } from "./commands";
import { digestOf } from "./digest";
import type { SandboxTool, WorkerContainer } from "./docker-sandbox";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";
import type { WorkerIdentity } from "./identity";
import { MAX_ISOLATION_PROOF_TTL_MS, sandboxProfileOf, signIsolation, type IsolationProof } from "./isolation-proof";
import type { RunningTask, TaskOutcome } from "./ports";
import { SandboxUnavailable, type SandboxExecutor, type SandboxHost } from "./sandbox";
import { workerSpec, type WorkerSpec } from "./worker-isolation";

const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_OUTPUT = 1_000_000;
const START_TIMEOUT_MS = 15_000;
const REMOVE_TIMEOUT_MS = 10_000;
/** The prefix tells these workers from Docker's, whose names start with `w-`. */
const WORKER_ID = /^b-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What `systemd-run --user` needs to find its manager. None of it reaches the worker. */
const PASSED_ON = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export type BwrapDeps = {
  /**
   * An absolute path to a directory of this server's own. The files of every session are kept in
   * it, and which workers are running. A worker is given its session's directory and nothing else.
   */
  stateDir: string;
  /** tells the workers of this server from those of another one with the same directory */
  installationId: string;
  isolationKey: KeyObject;
  authority: ExecutionAuthority;
  /** signs and authenticates an identity for a new worker */
  identityFor: (workerId: string, sessionId: string) => Promise<WorkerIdentity>;
  clock: () => string;
  /** The same as for Docker: asked only while the worker has access, and the text is not to be trusted. */
  saveOutput?: (task: RunningTask, text: string, sessionId: string) => Promise<string | undefined>;
  taskTimeoutMs?: number;
  bin?: string;
  limits?: WorkerLimits;
};

/** What is written down about a worker, so that any process of this server can find and end it. */
const WorkerRecord = z
  .object({
    workerId: z.string().regex(WORKER_ID),
    installationId: z.string(),
    createdAt: z.number(),
    bootId: z.string(),
    pidNamespace: z.string(),
    /** bubblewrap and the worker's first process; a pid alone may belong to somebody else by now */
    processes: z.array(z.object({ pid: z.number().int().min(2), startedAt: z.string() }).strict()),
  })
  .strict();
type WorkerRecord = z.infer<typeof WorkerRecord>;

/** A record that is there and says nothing. A disk that cannot be read is another matter. */
class UnreadableRecord extends Error {}

type Ended = { code: number | null; stdout: string; stderr: string };
export type StartedWorker = {
  pid: number;
  /** Hand over the one command it was waiting for. */
  run(argv: readonly string[], options: { input?: string; timeoutMs: number }): Promise<Ended>;
  /**
   * The same for a command that is talked to while it runs. Listen to `output` right away: what it
   * prints is not collected, and nothing limits how much that is or how long it takes but `remove`.
   */
  talk(argv: readonly string[]): { input: Writable; output: Readable };
};
/** What `openWorker` starts. `BwrapBrowserWorkers` starts browsers, and `BwrapDesktopWorkers` screens. */
type BwrapProfile = "code" | "memory" | "connector";
export type OpenWorker = { spec: WorkerSpec; identity: WorkerIdentity; worker: StartedWorker; isolation: IsolationProof };

type TheSystem = {
  paths: SystemPath[];
  image: string;
  filter: Buffer;
  /** for a browser or a desktop, which see one path more and have a filter of their own */
  browser: { paths: SystemPath[]; filter: Buffer };
};

/** What bubblewrap says when the machine lets it make namespaces and then do nothing in them. */
const NAMESPACES_REFUSED = /RTM_NEWADDR|setting up uid map|No permissions to creat/;
const NAMESPACES_HINT = " (this machine restricts user namespaces; docs/INSTALL_SERVER.md says how to allow bubblewrap)";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts workers with bubblewrap, for a machine without Docker. A worker sees the host's own
 * programs, read-only, and one directory it may write to. It is looked at from outside while it
 * waits for its command, and handed out only when the kernel reports it to be what the spec says.
 *
 * A worker is never root, to the host either: a server that runs as root starts it as the uid in
 * the spec. It ends together with the server that started it.
 */
export class BwrapSandboxHost implements SandboxHost {
  private readonly limits: WorkerLimits;
  private readonly asRoot = process.getuid?.() === 0;
  private system?: Promise<TheSystem>;

  constructor(readonly deps: BwrapDeps) {
    this.limits = deps.limits ?? (this.asRoot ? new CgroupLimits() : new SystemdLimits());
  }

  /** Rejects with the reason when no worker can be started here. It finds out by starting one. */
  async check(): Promise<void> {
    const workerId = `b-${randomUUID()}`;
    const spec = await this.specFor(`check-${workerId}`);
    try {
      await this.startIsolated(workerId, spec);
    } finally {
      await this.remove(workerId);
      for (const m of spec.mounts) if (m.type === "volume") await rm(this.directoryOf(m.volume), { recursive: true, force: true });
    }
  }

  /** Rejects when there is no isolated worker to be had, whatever the reason. */
  async open(sessionId: string, tool: SandboxTool, ownerId?: string): Promise<BwrapSandboxExecutor> {
    const { spec, identity, worker, isolation } = await this.openWorker(sessionId, tool.name, sandboxProfileOf(tool.handles), ownerId);
    return new BwrapSandboxExecutor(this, tool, spec, identity, worker, isolation);
  }

  /** A waiting worker that was looked at, with its identity and the signed report about it. */
  async openWorker(sessionId: string, tool: string, profile: BwrapProfile, ownerId?: string): Promise<OpenWorker> {
    const { isolationKey, identityFor, clock } = this.deps;
    const spec = await this.specFor(sessionId, profile, ownerId);
    const workerId = `b-${randomUUID()}`;
    try {
      const worker = await this.startIsolated(workerId, spec);
      const observedAt = clock();
      const expiresAt = new Date(Date.parse(observedAt) + MAX_ISOLATION_PROOF_TTL_MS).toISOString();
      const report = { workerId, sessionId, tool, spec, observedAt, expiresAt };
      const identity = await identityFor(workerId, sessionId);
      return { spec, identity, worker, isolation: signIsolation(report, isolationKey) };
    } catch (error) {
      await this.remove(workerId).catch(() => undefined);
      throw error;
    }
  }

  /** What the kernel says right now about how a waiting worker differs from its spec. */
  async faults(pid: number, spec: WorkerSpec): Promise<string[]> {
    const { paths } = await this.shownTo(spec);
    try {
      return workerFaults(await this.observe(pid, spec), spec, paths, this.hostUid(spec));
    } catch (error) {
      return [`unreadable (${messageOf(error)})`];
    }
  }

  observe(pid: number, spec: WorkerSpec): Promise<WorkerObservation> {
    return observeWorker(pid, spec, (volume) => this.directoryOf(volume));
  }

  /**
   * The workers this installation started and nobody has removed, running or not. One whose record
   * cannot be read is left out, or it would keep all others from being cleared away. See `unreadable`.
   */
  async list(): Promise<WorkerContainer[]> {
    return (await this.records()).found;
  }

  /**
   * The workers `list` leaves out. `remove` still refuses them, so the reconciler does not settle a
   * claim of one, and what it held is not handed to another worker.
   */
  async unreadable(): Promise<string[]> {
    return (await this.records()).unreadable;
  }

  private async records(): Promise<{ found: WorkerContainer[]; unreadable: string[] }> {
    const found: WorkerContainer[] = [];
    const unreadable: string[] = [];
    for (const name of await readdir(this.recordsDir).catch(noneIfMissing)) {
      const workerId = name.replace(/\.json$/, "");
      if (!WORKER_ID.test(workerId) || name === workerId) continue; // one that is being written
      const record = await this.recordOf(workerId).catch((error: unknown) => {
        if (!(error instanceof UnreadableRecord)) throw error;
        unreadable.push(workerId);
        return undefined;
      });
      if (record?.installationId === this.deps.installationId) found.push({ workerId, createdAt: record.createdAt });
    }
    return { found, unreadable };
  }

  /**
   * End a worker with everything it started. Resolves only when its processes are gone. Its
   * directory holds the person's files and is never touched.
   */
  async remove(workerId: string): Promise<void> {
    if (workerId.startsWith("none-")) return; // the reconciler's own claims, which have no worker
    if (!WORKER_ID.test(workerId)) throw new SandboxUnavailable(`${workerId} was not started with bubblewrap`);
    const record = await this.recordOf(workerId);
    if (record) await this.end(record);
    await this.limits.release(workerId);
    await rm(this.recordPath(workerId), { force: true });
  }

  private get recordsDir(): string {
    return join(this.deps.stateDir, "workers");
  }

  private recordPath(workerId: string): string {
    return join(this.recordsDir, `${workerId}.json`);
  }

  /** A volume of the spec is a directory here. `WorkerSpec` lets no slash or dot into its name. */
  directoryOf(volume: string): string {
    return join(this.deps.stateDir, "workspaces", volume);
  }

  /** Who a worker is to the host. */
  hostUid(spec: WorkerSpec): number {
    return this.asRoot ? spec.uid : (process.getuid?.() ?? 0);
  }

  /**
   * What stands in for an image. The digest names the bubblewrap version, the filter, the release
   * of the host's system and the paths that are shown. It does not cover the files in those paths.
   */
  private theSystem(): Promise<TheSystem> {
    this.system ??= (async () => {
      const filter = seccompFilter();
      const chromiumFilter = seccompFilter(process.arch, "chromium");
      if (process.platform !== "linux" || !filter || !chromiumFilter) throw new SandboxUnavailable(`no worker for ${process.platform} ${process.arch}`);
      const { stdout } = await promisify(execFile)(this.deps.bin ?? "bwrap", ["--version"]).catch((error: unknown) => {
        throw new SandboxUnavailable(`bubblewrap could not be started: ${messageOf(error)}`);
      });
      const paths = await systemPaths();
      const release = await readFile("/etc/os-release", "utf8").catch(() => "");
      const fonts = await lstat(FONT_SETTINGS).then((entry) => entry.isDirectory(), () => false);
      const browser = { paths: fonts ? [...paths, { path: FONT_SETTINGS }] : paths, filter: chromiumFilter };
      const filters = [filter, chromiumFilter].map((bytes) => bytes.toString("hex"));
      const digest = digestOf("liestro.bwrap.system.v1", { version: stdout.trim(), release, paths, fonts, filters });
      return { paths, filter, browser, image: `bwrap.local/system@sha256:${digest}` };
    })();
    return this.system;
  }

  private async shownTo(spec: WorkerSpec): Promise<{ paths: SystemPath[]; filter: Buffer }> {
    const system = await this.theSystem();
    return spec.seccomp === "chromium" ? system.browser : system;
  }

  /** What to put into a spec as its image, for whoever makes one without `openWorker`. */
  async image(): Promise<string> {
    return (await this.theSystem()).image;
  }

  private async specFor(sessionId: string, profile: BwrapProfile = "code", ownerId?: string): Promise<WorkerSpec> {
    const { image } = await this.theSystem();
    return workerSpec({ profile, image, sessionId, ownerId });
  }

  /** Start a worker that waits, and look at it. When this rejects, `remove` has to be called all the same. */
  async startIsolated(workerId: string, spec: WorkerSpec): Promise<StartedWorker> {
    const worker = await this.start(workerId, spec);
    const faults = await this.faults(worker.pid, spec);
    if (faults.length > 0) throw new SandboxUnavailable(`the worker is not isolated: ${faults.join(", ")}`);
    return worker;
  }

  /** Make the directories. Only their owner may read them, and only the parent may be passed through. */
  private async prepareDirectories(spec: WorkerSpec, paths: readonly SystemPath[]): Promise<void> {
    const { stateDir } = this.deps;
    if (!isAbsolute(stateDir)) throw new SandboxUnavailable("the state directory has to be an absolute path");
    const workspaces = join(stateDir, "workspaces");
    await mkdir(this.recordsDir, { recursive: true });
    await mkdir(workspaces, { recursive: true });
    await chmod(this.recordsDir, 0o700);
    await chmod(workspaces, 0o711);
    const real = await realpath(stateDir);
    if (paths.some(({ path }) => real === path || real.startsWith(`${path}/`))) {
      throw new SandboxUnavailable("the state directory is in a part of the system that every worker can read");
    }
    for (const mount of spec.mounts) {
      if (mount.type !== "volume") continue;
      const directory = this.directoryOf(mount.volume);
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const entry = await lstat(directory);
      if (!entry.isDirectory()) throw new SandboxUnavailable(`${mount.volume} is not a directory`);
      if (this.asRoot && entry.uid !== spec.uid) await chown(directory, spec.uid, spec.uid);
    }
  }

  private async start(workerId: string, spec: WorkerSpec): Promise<StartedWorker> {
    const { paths, filter } = await this.shownTo(spec);
    if (this.hostUid(spec) === 0) throw new SandboxUnavailable("a worker would be root to the host");
    await this.prepareDirectories(spec, paths);

    const { profile } = spec;
    const args = bwrapArgs(spec, paths, (volume) => this.directoryOf(volume), profile === "browser", profile === "desktop");
    const [command = "", ...rest] = this.limits.wrap(workerId, spec, [this.deps.bin ?? "bwrap", ...args]);
    const passed = PASSED_ON.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []));
    const child = spawn(command, rest, {
      cwd: "/",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...Object.fromEntries(passed) },
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
      // this also drops the groups root is in
      ...(this.asRoot ? { uid: spec.uid, gid: spec.uid } : {}),
    });
    const { ended, info, stop, letGo } = follow(child);
    pipesOf(child)[SECCOMP_FD]?.end(filter);

    try {
      const pid = await this.waitingWorker(info, ended);
      const processes = [child.pid!, pid];
      await this.limits.adopt(workerId, spec, processes);
      await this.writeRecord(workerId, processes);
      const command = (argv: readonly string[]) => pipesOf(child)[COMMAND_FD]?.end(argv.map((word) => `${word}\0`).join(""));
      return {
        pid,
        talk: (argv) => {
          const { stdin, stdout } = child;
          if (!stdin || !stdout) throw new SandboxUnavailable("the worker has no input or no output");
          letGo();
          command(argv);
          return { input: stdin, output: stdout };
        },
        run: async (argv, { input = "", timeoutMs }) => {
          const timer = setTimeout(stop, timeoutMs);
          command(argv);
          child.stdin?.end(input);
          return ended.finally(() => clearTimeout(timer));
        },
      };
    } catch (error) {
      stop();
      await ended.catch(() => undefined);
      throw error;
    }
  }

  /** The pid of the worker's first process, once it is done setting up and waits for its command. */
  private async waitingWorker(info: () => string, ended: Promise<Ended>): Promise<number> {
    let gone: string | undefined;
    ended.then(
      ({ code, stderr }) => {
        const said = stderr.trim().slice(0, 500);
        gone = `it ended with ${code}: ${said}${NAMESPACES_REFUSED.test(said) ? NAMESPACES_HINT : ""}`;
      },
      (error: unknown) => (gone = messageOf(error)),
    );
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (gone === undefined && Date.now() < deadline) {
      const pid = Number(/"child-pid":\s*(\d+)[\s,}]/.exec(info())?.[1]);
      if (pid > 1 && (await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "")).trim() === "bash") return pid;
      await pause(20);
    }
    throw new SandboxUnavailable(`bubblewrap did not start a worker: ${gone ?? "it took too long"}`);
  }

  private async writeRecord(workerId: string, pids: readonly number[]): Promise<void> {
    const processes: WorkerRecord["processes"] = [];
    for (const pid of pids) {
      const startedAt = await startOf(pid);
      if (startedAt === undefined) throw new SandboxUnavailable("the worker ended while it was being started");
      processes.push({ pid, startedAt });
    }
    const { installationId } = this.deps;
    const record: WorkerRecord = { workerId, installationId, createdAt: Date.now(), ...(await thisMachine()), processes };
    const path = this.recordPath(workerId);
    const file = await open(`${path}.new`, "w", 0o600);
    try {
      await file.writeFile(JSON.stringify(record));
      await file.sync(); // or a power cut may leave the new name on an empty file
    } finally {
      await file.close();
    }
    await rename(`${path}.new`, path);
  }

  private async recordOf(workerId: string): Promise<WorkerRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.recordPath(workerId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return WorkerRecord.parse(JSON.parse(text));
    } catch {
      throw new UnreadableRecord(
        `the record ${this.recordPath(workerId)} cannot be read, so nobody can say whether its worker is gone. ` +
          "Delete it once the machine has been restarted, because no worker outlives that",
      );
    }
  }

  private async end(record: WorkerRecord): Promise<void> {
    const { workerId, installationId, bootId, pidNamespace, processes } = record;
    if (installationId !== this.deps.installationId) throw new SandboxUnavailable(`${workerId} belongs to another installation`);
    const here = await thisMachine();
    if (bootId !== here.bootId) return; // nothing outlives a restart of the machine
    if (pidNamespace !== here.pidNamespace) throw new SandboxUnavailable(`${workerId} cannot be seen from this process`);

    const deadline = Date.now() + REMOVE_TIMEOUT_MS;
    // the worker first: when the first process of a pid namespace ends, the kernel ends all others
    for (const { pid, startedAt } of [...processes].reverse()) {
      while ((await startOf(pid)) === startedAt) {
        if (Date.now() > deadline) throw new SandboxUnavailable(`${workerId} could not be ended`);
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
        await pause(20);
      }
    }
  }
}

function noneIfMissing(error: NodeJS.ErrnoException): string[] {
  if (error.code === "ENOENT") return [];
  throw error;
}

async function thisMachine(): Promise<{ bootId: string; pidNamespace: string }> {
  const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  return { bootId, pidNamespace: await readlink("/proc/self/ns/pid") };
}

/** When a process started, or undefined if it is not running. With its pid that names it for good. */
async function startOf(pid: number): Promise<string | undefined> {
  const text = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  // the name before the last bracket may hold anything; the state and the numbers come after it
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return text === "" || fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
}

/** Node's types know five pipes and give them no direction; these are open both ways. */
const pipesOf = (child: ChildProcess) => child.stdio as unknown as readonly (Duplex | null | undefined)[];

/** Collect what a worker prints, and end it when that gets too much. */
function follow(child: ChildProcess): {
  ended: Promise<Ended>;
  info: () => string;
  stop: () => void;
  /** leave what it prints to somebody else from now on */
  letGo: () => void;
} {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let info = "";
  let size = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    child.kill("SIGKILL"); // the worker goes with it: --die-with-parent
  };
  const collect = (into: Buffer[]) => (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_OUTPUT) stop();
    else into.push(chunk);
  };
  const ended = new Promise<Ended>((resolve, reject) => {
    child.on("error", (error) => reject(new SandboxUnavailable(`bubblewrap could not be started: ${error.message}`)));
    child.on("close", (code) => {
      const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
      resolve({ code: stopped ? null : code, stdout: text(out), stderr: text(err) });
    });
  });
  ended.catch(() => undefined); // whoever waits for it is told as well
  const collectOutput = collect(out);
  child.stdout?.on("data", collectOutput);
  child.stderr?.on("data", collect(err));
  // a process that ends early closes its pipes; its exit code says the rest
  const pipes = pipesOf(child);
  for (const pipe of pipes) pipe?.on("error", () => undefined);
  pipes[INFO_FD]?.on("data", (chunk: Buffer) => void (info += chunk.toString("utf8")));
  // nothing comes back on these two, and "close" waits until they were read to their end
  for (const fd of [COMMAND_FD, SECCOMP_FD]) pipes[fd]?.resume();
  return { ended, info: () => info, stop, letGo: () => void child.stdout?.off("data", collectOutput) };
}

/** One worker for one task. It is ended when the task is over, however that went. */
export class BwrapSandboxExecutor implements SandboxExecutor {
  readonly cancelEndsWorker = true;
  private used = false;

  constructor(
    private readonly host: BwrapSandboxHost,
    private readonly tool: SandboxTool,
    readonly spec: WorkerSpec,
    private readonly identity: WorkerIdentity,
    private readonly worker: StartedWorker,
    readonly isolation: IsolationProof,
  ) {}

  get workerId(): string {
    return this.identity.workerId;
  }

  /** The worker's first process, as the host numbers it. */
  get pid(): number {
    return this.worker.pid;
  }

  get handles(): readonly ServerActionKind[] {
    return this.tool.handles;
  }

  async execute(task: RunningTask, grant?: ExecutionGrant): Promise<TaskOutcome> {
    if (this.used) return refused("grant_used");
    this.used = true;
    try {
      return await this.carryOut(task, grant);
    } finally {
      // when this fails the outcome does not count, because something may still be running in there
      await this.close();
    }
  }

  cancel(): Promise<void> {
    return this.close();
  }

  close(): Promise<void> {
    return this.host.remove(this.workerId);
  }

  /** The same steps in the same order as in `DockerSandboxExecutor`. */
  private async carryOut(task: RunningTask, grant: ExecutionGrant | undefined): Promise<TaskOutcome> {
    const { authority, saveOutput, taskTimeoutMs = DEFAULT_TASK_TIMEOUT_MS } = this.host.deps;
    // the proof may be minutes old by now
    if ((await this.host.faults(this.worker.pid, this.spec)).length > 0) return refused("executor_not_isolated");

    const redeemed = await authority.redeem(grant, this.identity);
    if (!redeemed.ok) return refused(redeemed.code);
    if (redeemed.claims.tool !== this.tool.name || !sameAction(redeemed.task.action, task.action)) return refused("grant_invalid");
    const { action } = redeemed.task;

    const argv = this.tool.argv(action);
    if (argv.length === 0 || argv.some((word) => word.includes("\0"))) {
      return { ok: false, message: "nothing was done, the command cannot be handed to the sandbox" };
    }
    const { code, stdout } = await this.worker.run(argv, { input: this.tool.input?.(action), timeoutMs: taskTimeoutMs });
    if (code !== 0) {
      // what it printed is not repeated here: this message is shown to the person as the server's own
      const how = code === null ? "was stopped before it was done" : `ended with code ${code}`;
      return { ok: false, message: `the tool ${how}`, unknown: true };
    }

    // keeping the result is a use of something protected, and access may have been withdrawn since
    const allowed = await authority.access(grant, this.identity);
    if (!allowed.ok) return { ok: false, message: `the result was not kept: ${allowed.code}`, unknown: true };
    const outputRef = await saveOutput?.(task, stdout, redeemed.claims.sessionId);
    return { ok: true, ...(outputRef !== undefined ? { outputRef } : {}) };
  }
}

function refused(code: RefusalCode): TaskOutcome {
  return { ok: false, message: `nothing was done, the sandbox refused: ${code}` };
}
