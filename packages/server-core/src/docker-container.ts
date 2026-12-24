import { z } from "zod";
import type { WorkerSpec } from "./worker-isolation";

/** A worker ends by itself after this, whatever became of the server that started it. */
export const MAX_WORKER_LIFETIME_S = 3_600;

type VolumeMount = Extract<WorkerSpec["mounts"][number], { type: "volume" }>;
type MemoryMount = Extract<WorkerSpec["mounts"][number], { type: "tmpfs" }>;

const volumesOf = (spec: WorkerSpec) => spec.mounts.filter((m): m is VolumeMount => m.type === "volume");
const memoryOf = (spec: WorkerSpec) => spec.mounts.filter((m): m is MemoryMount => m.type === "tmpfs");

/**
 * The arguments that start a container the way the spec says. It idles until it is told what to
 * run. Only a spec without a network can be started: `proxy-only` needs an egress proxy, and there
 * is none.
 */
export function createArgs(spec: WorkerSpec, name: string, labels: Readonly<Record<string, string>>): string[] {
  if (spec.network !== "none" || spec.seccomp !== "default") {
    throw new Error(`a ${spec.profile} worker cannot be started yet`);
  }
  const { limits, uid } = spec;
  return [
    "create", "--name", name,
    ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--pull", "never",
    "--init",
    "--restart", "no",
    "--no-healthcheck",
    "--log-driver", "none",
    "--user", `${uid}:${uid}`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--network", "none",
    "--ipc", "private",
    "--cgroupns", "private",
    "--memory", `${limits.memoryMb}m`,
    // the same figure as the memory, so none of it can be swap on top
    "--memory-swap", `${limits.memoryMb}m`,
    "--cpus", String(limits.cpus),
    "--pids-limit", String(limits.pids),
    "--shm-size", `${limits.shmMb}m`,
    ...volumesOf(spec).flatMap((m) => [
      "--mount",
      `type=volume,source=${m.volume},target=${m.target},volume-nocopy${m.readOnly ? ",readonly" : ""}`,
    ]),
    ...memoryOf(spec).flatMap((m) => ["--tmpfs", `${m.target}:rw,noexec,nosuid,nodev,mode=1777,size=${m.sizeMb}m`]),
    ...Object.entries(spec.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    "--entrypoint", "sleep",
    spec.image,
    String(MAX_WORKER_LIFETIME_S),
  ];
}

const Items = z.array(z.unknown()).nullish().transform((items) => items ?? []);
const Fields = z.record(z.unknown()).nullish().transform((fields) => fields ?? {});
const Mode = z.string().nullish().transform((mode) => mode ?? "");

/** The part of `docker inspect` that isolation depends on. A field that is missing here fails. */
const Inspected = z.object({
  State: z.object({ Running: z.boolean() }),
  Config: z.object({ User: z.string(), Image: z.string() }),
  HostConfig: z.object({
    Privileged: z.boolean(),
    CapAdd: Items,
    CapDrop: Items,
    SecurityOpt: Items,
    MaskedPaths: Items,
    ReadonlyPaths: Items,
    ReadonlyRootfs: z.boolean(),
    NetworkMode: z.string(),
    PidMode: Mode,
    IpcMode: z.string(),
    UTSMode: Mode,
    UsernsMode: Mode,
    CgroupnsMode: z.string(),
    Binds: Items,
    VolumesFrom: Items,
    Devices: Items,
    DeviceRequests: Items,
    DeviceCgroupRules: Items,
    ExtraHosts: Items,
    GroupAdd: Items,
    PortBindings: Fields,
    Tmpfs: z.record(z.string()).nullish().transform((tmpfs) => tmpfs ?? {}),
    Memory: z.number(),
    MemorySwap: z.number(),
    NanoCpus: z.number(),
    PidsLimit: z.number().nullable(),
    ShmSize: z.number(),
  }),
  Mounts: z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string(), RW: z.boolean() })),
  NetworkSettings: z.object({ Networks: Fields }),
});

const MB = 1024 * 1024;

const same = (a: readonly unknown[], b: readonly unknown[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/**
 * What is different between a container that is running and the spec it should follow. It reads
 * what Docker reports about the container and not what Docker was asked for. Empty means isolated.
 */
export function containerFaults(inspected: unknown, spec: WorkerSpec): string[] {
  const parsed = Inspected.safeParse(inspected);
  if (!parsed.success) return ["unreadable"];
  const { State, Config, HostConfig: host, Mounts, NetworkSettings } = parsed.data;
  const { limits, uid } = spec;

  const memory = memoryOf(spec).map((m) => m.target);
  // a tmpfs may be listed as a mount too; everything else has to be a volume of the spec
  const mounts = Mounts.filter((m) => !(m.Type === "tmpfs" && memory.includes(m.Destination))).map((m) =>
    JSON.stringify([m.Type, m.Name, m.Destination, m.RW]),
  );
  const wanted = volumesOf(spec).map((m) => JSON.stringify(["volume", m.volume, m.target, !m.readOnly]));

  const checks: Record<string, boolean> = {
    running: State.Running,
    image: Config.Image === spec.image,
    user: Config.User === `${uid}:${uid}` && host.GroupAdd.length === 0,
    privileged: !host.Privileged,
    capabilities: same(host.CapDrop, ["ALL"]) && host.CapAdd.length === 0,
    // one option and no other, so neither seccomp nor AppArmor was turned off
    security_options: host.SecurityOpt.length === 1 && /^no-new-privileges([:=]true)?$/.test(String(host.SecurityOpt[0])),
    masked_paths: host.MaskedPaths.length > 0 && host.ReadonlyPaths.length > 0,
    read_only_root: host.ReadonlyRootfs,
    network:
      spec.network === "none" &&
      host.NetworkMode === "none" &&
      same(Object.keys(NetworkSettings.Networks), ["none"]) &&
      Object.keys(host.PortBindings).length === 0 &&
      host.ExtraHosts.length === 0,
    namespaces:
      ["", "private"].includes(host.PidMode) &&
      host.IpcMode === "private" &&
      host.UTSMode === "" &&
      host.UsernsMode === "" &&
      host.CgroupnsMode === "private",
    devices: host.Devices.length === 0 && host.DeviceRequests.length === 0 && host.DeviceCgroupRules.length === 0,
    mounts:
      same(mounts, wanted) &&
      same(Object.keys(host.Tmpfs), memory) &&
      host.Binds.length === 0 &&
      host.VolumesFrom.length === 0,
    limits:
      host.Memory === limits.memoryMb * MB &&
      host.MemorySwap === limits.memoryMb * MB &&
      host.NanoCpus === Math.round(limits.cpus * 1e9) &&
      host.PidsLimit === limits.pids &&
      host.ShmSize === limits.shmMb * MB,
  };
  return Object.keys(checks).filter((name) => !checks[name]);
}
