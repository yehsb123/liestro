import { randomUUID, type KeyObject } from "node:crypto";
import { sameAction, type ServerAction, type ServerActionKind } from "./actions";
import type { RefusalCode } from "./commands";
import { digestOf } from "./digest";
import { DockerUnavailable, type DockerCli } from "./docker-cli";
import { containerFaults, createArgs } from "./docker-container";
import { recordRefusal, runTask, type DispatchResult, type RunHost } from "./dispatch";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";
import type { WorkerIdentity } from "./identity";
import { MAX_ISOLATION_PROOF_TTL_MS, sandboxProfileOf, signIsolation, type IsolationProof } from "./isolation-proof";
import type { RunningTask, SessionStore, TaskExecutor, TaskOutcome } from "./ports";
import type { SandboxExecutor, SandboxHost } from "./sandbox";
import { workerSpec, type WorkerSpec } from "./worker-isolation";

const INSTALLATION = "liestro.installation";
const WORKER = "liestro.worker";
const SESSION = "liestro.session";
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1_000;
const REMOVE_ATTEMPTS = 20;

/**
 * The one program a worker runs. The server's own code supplies it. What a model wrote reaches the
 * program as an argument or as its input and is never put into a command line for a shell.
 */
export type SandboxTool = {
  name: string;
  handles: readonly ServerActionKind[];
  argv(action: ServerAction): readonly string[];
  input?(action: ServerAction): string;
};

export type SandboxDeps = {
  docker: DockerCli;
  /** pinned by digest and already pulled; it needs `sleep` and `chown` */
  image: string;
  /** tells the containers of this server from those of another one on the same Docker */
  installationId: string;
  isolationKey: KeyObject;
  authority: ExecutionAuthority;
  /** signs and authenticates an identity for a new worker */
  identityFor: (workerId: string, sessionId: string) => Promise<WorkerIdentity>;
  clock: () => string;
  /**
   * Keeps what a task printed and answers the name it was saved under. It is asked only while the
   * worker still has access. The text comes out of the sandbox and is not to be trusted.
   */
  saveOutput?: (task: RunningTask, text: string, sessionId: string) => Promise<string | undefined>;
  taskTimeoutMs?: number;
};

export type WorkerContainer = { workerId: string; createdAt: number };

/**
 * Starts and removes worker containers. Every one is made from `workerSpec`, looked at while it
 * runs, and handed out only when Docker reports it to be what the spec says. When any of that
 * fails nothing is handed out, and there is nothing to fall back to.
 */
export class DockerSandboxHost {
  constructor(readonly deps: SandboxDeps) {}

  /** Rejects when there is no isolated container to be had, whatever the reason. */
  async open(sessionId: string, tool: SandboxTool, ownerId?: string): Promise<DockerSandboxExecutor> {
    const { docker, image, installationId, isolationKey, identityFor, clock } = this.deps;
    const spec = workerSpec({ profile: sandboxProfileOf(tool.handles), image, sessionId, ownerId });
    const workerId = `w-${randomUUID()}`;
    const labels = {
      [INSTALLATION]: installationId,
      [WORKER]: workerId,
      [SESSION]: digestOf("liestro.session.v1", { sessionId }),
    };
    await this.assertFiltersCalls();
    try {
      await this.prepareVolumes(spec, labels);
      await docker.must(createArgs(spec, `liestro-${workerId}`, labels));
      await docker.must(["start", `liestro-${workerId}`]);
      const faults = await this.faults(workerId, spec);
      if (faults.length > 0) throw new DockerUnavailable(`the container is not isolated: ${faults.join(", ")}`);

      const observedAt = clock();
      const expiresAt = new Date(Date.parse(observedAt) + MAX_ISOLATION_PROOF_TTL_MS).toISOString();
      const report = { workerId, sessionId, tool: tool.name, spec, observedAt, expiresAt };
      const identity = await identityFor(workerId, sessionId);
      return new DockerSandboxExecutor(this, tool, spec, identity, signIsolation(report, isolationKey));
    } catch (error) {
      await this.remove(workerId).catch(() => undefined);
      throw error;
    }
  }

  /** What Docker says right now about how this worker's container differs from its spec. */
  async faults(workerId: string, spec: WorkerSpec): Promise<string[]> {
    const found: unknown = JSON.parse(await this.deps.docker.must(["container", "inspect", `liestro-${workerId}`]));
    return Array.isArray(found) && found.length === 1 ? containerFaults(found[0], spec) : ["unreadable"];
  }

  /** The containers this installation started, running or not. */
  async list(): Promise<WorkerContainer[]> {
    const ids = await this.idsWith(`${INSTALLATION}=${this.deps.installationId}`);
    const found: WorkerContainer[] = [];
    for (const id of ids) {
      const format = `{{.Created}} {{index .Config.Labels "${WORKER}"}}`;
      const { code, stdout } = await this.deps.docker.run(["container", "inspect", "--format", format, id]);
      if (code !== 0) continue; // it went away since it was listed
      const [created = "", workerId = ""] = stdout.trim().split(" ");
      if (workerId) found.push({ workerId, createdAt: Date.parse(created) });
    }
    return found;
  }

  /**
   * Stop a worker and remove its container with what was in memory. Resolves only when Docker no
   * longer has it. Its named volume holds the person's files and is never touched.
   */
  async remove(workerId: string): Promise<void> {
    for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt += 1) {
      // somebody else may be removing it too, and Docker lists it until they are done
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      const ids = await this.idsWith(`${WORKER}=${workerId}`);
      if (ids.length === 0) return;
      await this.deps.docker.run(["rm", "--force", "--volumes", ...ids]); // anonymous volumes only
    }
    throw new DockerUnavailable(`the container of ${workerId} could not be removed`);
  }

  private async idsWith(label: string): Promise<string[]> {
    const { docker, installationId } = this.deps;
    const own = `label=${INSTALLATION}=${installationId}`;
    const listed = await docker.must(["ps", "--all", "--quiet", "--no-trunc", "--filter", own, "--filter", `label=${label}`]);
    return listed.split("\n").filter(Boolean);
  }

  /** The spec counts on Docker's own seccomp filter, and `inspect` does not say if there is none. */
  private async assertFiltersCalls(): Promise<void> {
    const options: unknown = JSON.parse(await this.deps.docker.must(["info", "--format", "{{json .SecurityOptions}}"]));
    const seccomp = Array.isArray(options) ? options.map(String).find((o) => o.startsWith("name=seccomp")) : undefined;
    if (!seccomp || seccomp.includes("unconfined")) throw new DockerUnavailable("this Docker does not filter system calls");
  }

  /**
   * A new volume belongs to root, and the worker does not run as root. This hands the volume's top
   * folder to the worker from a container that has that one capability and no network.
   */
  private async prepareVolumes(spec: WorkerSpec, labels: Record<string, string>): Promise<void> {
    const { docker } = this.deps;
    for (const mount of spec.mounts) {
      if (mount.type !== "volume") continue;
      // memories outlive the session, so whoever clears a session's volumes by its label must not find them
      const label = spec.profile === "memory" ? `${INSTALLATION}=${labels[INSTALLATION]}` : `${SESSION}=${labels[SESSION]}`;
      await docker.must(["volume", "create", "--label", label, mount.volume]);
      await docker.must([
        "run", "--rm", "--pull", "never",
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        "--network", "none", "--read-only", "--user", "0:0",
        "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges",
        "--memory", "64m", "--pids-limit", "16", "--no-healthcheck", "--log-driver", "none",
        "--mount", `type=volume,source=${mount.volume},target=/volume,volume-nocopy`,
        "--entrypoint", "chown", spec.image, `${spec.uid}:${spec.uid}`, "/volume",
      ]);
    }
  }
}

/** One container for one task. It is removed when the task is over, however that went. */
export class DockerSandboxExecutor implements TaskExecutor {
  readonly cancelEndsWorker = true;
  private used = false;

  constructor(
    private readonly host: DockerSandboxHost,
    private readonly tool: SandboxTool,
    private readonly spec: WorkerSpec,
    private readonly identity: WorkerIdentity,
    readonly isolation: IsolationProof,
  ) {}

  get workerId(): string {
    return this.identity.workerId;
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

  private async carryOut(task: RunningTask, grant: ExecutionGrant | undefined): Promise<TaskOutcome> {
    const { docker, authority, saveOutput, taskTimeoutMs = DEFAULT_TASK_TIMEOUT_MS } = this.host.deps;
    // the proof may be minutes old by now
    if ((await this.host.faults(this.workerId, this.spec)).length > 0) return refused("executor_not_isolated");

    const redeemed = await authority.redeem(grant, this.identity);
    if (!redeemed.ok) return refused(redeemed.code);
    if (redeemed.claims.tool !== this.tool.name || !sameAction(redeemed.task.action, task.action)) return refused("grant_invalid");
    const { action } = redeemed.task;

    const argv = this.tool.argv(action);
    if (argv.length === 0) return { ok: false, message: "nothing was done, the command cannot be handed to the sandbox" };
    const user = `${this.spec.uid}:${this.spec.uid}`;
    const { code, stdout } = await docker.run(
      ["exec", "--interactive", "--user", user, "--workdir", "/workspace", `liestro-${this.workerId}`, ...argv],
      { input: this.tool.input?.(action), timeoutMs: taskTimeoutMs },
    );
    if (code !== 0) {
      // what it printed is not repeated here: this message is shown to the person as the server's own
      const how = code === null ? "was stopped for taking too long or printing too much" : `ended with code ${code}`;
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

/**
 * Run one task in a sandbox of its own. When the host has none to give, the task is refused, on the
 * record, and stays in the queue. No other host is tried.
 */
export async function runInSandbox(
  store: SessionStore,
  sandboxes: SandboxHost,
  tool: SandboxTool,
  sessionId: string,
  taskId: string,
  host: Omit<RunHost, "authority">,
): Promise<DispatchResult> {
  let executor: SandboxExecutor;
  try {
    executor = await sandboxes.open(sessionId, tool, (await store.load(sessionId))?.session.ownerId);
  } catch {
    const context = { now: host.clock(), actor: host.actor };
    return recordRefusal(store, sessionId, "sandbox_unavailable", { command: "task.start", taskId }, context).catch(
      (): DispatchResult => ({ ok: false, code: "check_failed" }),
    );
  }
  try {
    return await runTask(store, executor, sessionId, taskId, { ...host, authority: sandboxes.deps.authority });
  } finally {
    // for a task that never started; what cannot be removed now is an orphan for the reconciler
    await executor.close().catch(() => undefined);
  }
}
