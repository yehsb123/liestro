import { z } from "zod";
import type { DockerSandboxHost, SandboxTool } from "./docker-sandbox";
import type { BwrapSandboxHost } from "./bwrap-sandbox";
import type { ExecutionAuthority } from "./execution";
import type { TaskExecutor } from "./ports";
import type { WorkerContainers } from "./reconcile";

/** One isolated worker for one task. */
export interface SandboxExecutor extends TaskExecutor {
  readonly workerId: string;
  /** Resolves only when nothing of the worker is running any more. */
  close(): Promise<void>;
}

/** What starts isolated workers. `DockerSandboxHost` and `BwrapSandboxHost` are the two there are. */
export interface SandboxHost extends WorkerContainers {
  readonly deps: { readonly authority: ExecutionAuthority };
  /**
   * Rejects when there is no isolated worker to be had, whatever the reason. `ownerId` is the owner
   * in the saved session; a memory tool is of no use without it, see `workerSpec`.
   */
  open(sessionId: string, tool: SandboxTool, ownerId?: string): Promise<SandboxExecutor>;
}

/** There is no sandbox to run anything in. Nothing is run instead. */
export class SandboxUnavailable extends Error {
  override readonly name = "SandboxUnavailable";
}

export const SandboxKind = z.enum(["docker", "bwrap"]);
export type SandboxKind = z.infer<typeof SandboxKind>;

/** `auto` takes the first that works. Naming one means that one or none. */
export const SandboxPreference = z.enum(["auto", "docker", "bwrap"]);
export type SandboxPreference = z.infer<typeof SandboxPreference>;

export type SandboxCandidate = {
  kind: SandboxKind;
  host: SandboxHost;
  /** Rejects with the reason why this one cannot be used here. */
  check(): Promise<void>;
};

export type SelectedSandbox = {
  kind: SandboxKind;
  host: SandboxHost;
  /** the ones that were tried first, and why they were passed over */
  passedOver: { kind: SandboxKind; reason: string }[];
};

export const dockerCandidate = (host: DockerSandboxHost): SandboxCandidate => ({
  kind: "docker",
  host,
  check: async () => {
    const { docker, image } = host.deps;
    await docker.must(["version", "--format", "{{.Server.Version}}"]);
    await docker.must(["image", "inspect", "--format", "{{.Id}}", image]);
  },
});

export const bwrapCandidate = (host: BwrapSandboxHost): SandboxCandidate => ({
  kind: "bwrap",
  host,
  check: () => host.check(),
});

/**
 * Choose what this server runs its workers in, in the order the candidates are given. To be called
 * once, when the server starts: the files of a session live with the one that was chosen, so a
 * task is refused when it stops working and is not handed to the other.
 */
export async function selectSandbox(
  preference: SandboxPreference,
  candidates: readonly SandboxCandidate[],
): Promise<SelectedSandbox> {
  const passedOver: SelectedSandbox["passedOver"] = [];
  for (const { kind, host, check } of candidates) {
    if (preference !== "auto" && preference !== kind) continue;
    try {
      await check();
      return { kind, host, passedOver };
    } catch (error) {
      passedOver.push({ kind, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const reasons = passedOver.map(({ kind, reason }) => `${kind}: ${reason}`).join("; ");
  throw new SandboxUnavailable(`no sandbox can be used here (${preference}): ${reasons || "there is no such candidate"}`);
}
