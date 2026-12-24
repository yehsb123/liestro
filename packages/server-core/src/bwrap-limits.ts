import { mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cgroupLimits } from "./bwrap-worker";
import { SandboxUnavailable } from "./sandbox";
import type { WorkerSpec } from "./worker-isolation";

const CONTROLLERS = ["cpu", "memory", "pids"];
const REMOVE_ATTEMPTS = 40;

/**
 * Puts a worker into a cgroup of its own. Bubblewrap limits nothing by itself. A limit per process
 * is no replacement, because a worker may start many, so without cgroup v2 there is no worker.
 */
export interface WorkerLimits {
  /** The command that starts `command` under the limits, if that has to happen from the start. */
  wrap(workerId: string, spec: WorkerSpec, command: readonly string[]): string[];
  /** Put processes under the limits that are running and have not begun to work. */
  adopt(workerId: string, spec: WorkerSpec, pids: readonly number[]): Promise<void>;
  /** Resolves only when no process is left under them. */
  release(workerId: string): Promise<void>;
}

/** For a server that runs as root: it writes the cgroups itself, and the worker cannot. */
export class CgroupLimits implements WorkerLimits {
  constructor(private readonly root = "/sys/fs/cgroup") {}

  wrap(_workerId: string, _spec: WorkerSpec, command: readonly string[]): string[] {
    return [...command];
  }

  async adopt(workerId: string, spec: WorkerSpec, pids: readonly number[]): Promise<void> {
    try {
      const parent = join(this.root, "liestro");
      await mkdir(parent, { recursive: true });
      await this.handDown(this.root);
      await this.handDown(parent);
      const own = join(parent, workerId);
      await mkdir(own);
      for (const [file, value] of Object.entries(cgroupLimits(spec))) await writeFile(join(own, file), value);
      for (const pid of pids) await writeFile(join(own, "cgroup.procs"), String(pid));
    } catch (error) {
      throw new SandboxUnavailable(`resources cannot be limited with cgroup v2: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async release(workerId: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // refused by the kernel for as long as a process is in it
        return await rmdir(join(this.root, "liestro", workerId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        if (attempt >= REMOVE_ATTEMPTS) throw new SandboxUnavailable(`the cgroup of ${workerId} could not be removed`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  /** Let the cgroups below this one set limits, where they cannot yet. */
  private async handDown(path: string): Promise<void> {
    const enabled = (await readFile(join(path, "cgroup.subtree_control"), "utf8")).trim().split(" ");
    const missing = CONTROLLERS.filter((name) => !enabled.includes(name));
    if (missing.length > 0) await writeFile(join(path, "cgroup.subtree_control"), missing.map((name) => `+${name}`).join(" "));
  }
}

/** For a server that runs as an ordinary user: the user's own systemd makes the cgroup. */
export class SystemdLimits implements WorkerLimits {
  wrap(workerId: string, { limits }: WorkerSpec, command: readonly string[]): string[] {
    return [
      "systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=liestro-${workerId}`,
      "-p", `MemoryMax=${limits.memoryMb}M`,
      "-p", "MemorySwapMax=0",
      "-p", `CPUQuota=${Math.round(limits.cpus * 100)}%`,
      "-p", `TasksMax=${limits.pids}`,
      "--", ...command,
    ];
  }

  async adopt(): Promise<void> {}

  /** The scope goes away with its last process. */
  async release(): Promise<void> {}
}
