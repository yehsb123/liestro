import { lstat, readFile, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import type { WorkerSpec } from "./worker-isolation";

/** The numbers of the pipes a worker is started with, next to its input and output. */
export const COMMAND_FD = 3;
export const INFO_FD = 4;
export const SECCOMP_FD = 5;

const MB = 1024 * 1024;
const CPU_PERIOD_US = 100_000;
const CGROUPS = "/sys/fs/cgroup";
const SHELL = "/usr/bin/bash";

/** A part of the host's own system that a worker sees, read-only. */
export type SystemPath = { path: string; linkTo?: string };

/** The certificates this machine trusts, where Debian and Ubuntu keep them. They are public. */
export const CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/** How text is drawn on this machine. Chromium wants to know, and it is public. */
export const FONT_SETTINGS = "/etc/fonts";

/**
 * Whether a worker for this spec has nothing but a loopback. A connector does too, although its spec
 * says `proxy-only`: its way out is one socket in its own directory, see `BwrapConnectorHost`.
 */
const isCutOff = ({ network, profile }: WorkerSpec) => network === "none" || profile === "connector";

/** Programs, their libraries and what the loader needs. Not the rest of /etc, and no /var, /run or /home. */
export async function systemPaths(): Promise<SystemPath[]> {
  const found: SystemPath[] = [{ path: "/usr" }];
  for (const path of ["/bin", "/sbin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/alternatives", CA_BUNDLE]) {
    const entry = await lstat(path).catch(() => undefined);
    if (entry) found.push(entry.isSymbolicLink() ? { path, linkTo: await readlink(path) } : { path });
  }
  return found;
}

/**
 * What a worker does until it is told what to run: it waits for the words of one command, each
 * ended by a zero byte, and becomes that command. The words are never read as shell code. When the
 * server goes away the pipe ends without a word, and so does the worker.
 */
const WAIT_FOR_COMMAND =
  `mapfile -d '' -t words <&${COMMAND_FD}; exec ${COMMAND_FD}<&-; ` +
  `[ "\${#words[@]}" -gt 0 ] || exit 125; exec -- "\${words[@]}"`;

/**
 * The arguments that start a worker the way the spec says. Its root is empty except for what is
 * listed here, so the host's files, sockets and databases are not hidden in it: they are not there.
 *
 * `bySocket` is for whoever gives a browser its proxy as a socket in its directory; see
 * `BwrapBrowserWorkers`. Without it a browser is refused, because it would have no way out at all.
 * `noWayOut` is for whoever starts a desktop and knows that it gets none; see `BwrapDesktopWorkers`.
 */
export function bwrapArgs(
  spec: WorkerSpec,
  system: readonly SystemPath[],
  directoryOf: (volume: string) => string,
  bySocket = false,
  noWayOut = false,
): string[] {
  const asked = (bySocket && spec.profile === "browser") || (noWayOut && spec.profile === "desktop");
  if (!asked && (!isCutOff(spec) || spec.seccomp !== "default")) {
    throw new Error(`a ${spec.profile} worker cannot be started yet`);
  }
  const home = spec.mounts.find((m) => m.type === "volume")?.target ?? "/tmp";
  return [
    "--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
    "--uid", String(spec.uid), "--gid", String(spec.uid),
    "--hostname", "worker",
    "--cap-drop", "ALL",
    // the process that is looked at is then the one that becomes the tool
    "--as-pid-1",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
    "--setenv", "HOME", home,
    ...Object.entries(spec.env).flatMap(([key, value]) => ["--setenv", key, value]),
    ...system.flatMap(({ path, linkTo }) => (linkTo === undefined ? ["--ro-bind", path, path] : ["--symlink", linkTo, path])),
    "--proc", "/proc",
    "--dev", "/dev",
    "--size", String(spec.limits.shmMb * MB), "--tmpfs", "/dev/shm",
    "--remount-ro", "/dev",
    ...spec.mounts.flatMap((m) =>
      m.type === "tmpfs"
        ? ["--perms", "1777", "--size", String(m.sizeMb * MB), "--tmpfs", m.target]
        : [m.readOnly ? "--ro-bind" : "--bind", directoryOf(m.volume), m.target],
    ),
    "--remount-ro", "/",
    "--chdir", home,
    "--info-fd", String(INFO_FD),
    "--seccomp", String(SECCOMP_FD),
    "--", SHELL, "--noprofile", "--norc", "-c", WAIT_FOR_COMMAND,
  ];
}

/** What the cgroup of a worker has to say, by the name of the file. */
export function cgroupLimits({ limits }: WorkerSpec): Record<string, string> {
  return {
    "memory.max": String(limits.memoryMb * MB),
    "memory.swap.max": "0",
    "cpu.max": `${Math.round(limits.cpus * CPU_PERIOD_US)} ${CPU_PERIOD_US}`,
    "pids.max": String(limits.pids),
  };
}

type Mount = { target: string; readOnly: boolean; type: string; options: string };

/** A worker as the kernel describes it to the host. Nothing in here was said by the worker. */
export type WorkerObservation = {
  status: Record<string, string>;
  uidMap: string;
  gidMap: string;
  namespaces: Record<string, { worker: string; host: string }>;
  interfaces: string[];
  routes: number;
  mounts: Mount[];
  rootEntries: string[];
  /** the targets of the volumes that are the very directories they should be */
  ownVolumes: string[];
  cgroup: Record<string, string>;
};

const NAMESPACES = ["cgroup", "ipc", "mnt", "net", "pid", "user", "uts"];

export async function observeWorker(
  pid: number,
  spec: WorkerSpec,
  directoryOf: (volume: string) => string,
): Promise<WorkerObservation> {
  const proc = `/proc/${pid}`;
  const text = async (path: string) => (await readFile(path, "utf8")).trim();
  const lines = async (path: string) => (await text(path)).split("\n");

  const status = (await lines(`${proc}/status`)).map((line): [string, string] => {
    const at = line.indexOf(":");
    return [line.slice(0, at), line.slice(at + 1).trim()];
  });
  const namespaces: WorkerObservation["namespaces"] = {};
  for (const name of NAMESPACES) {
    namespaces[name] = { worker: await readlink(`${proc}/ns/${name}`), host: await readlink(`/proc/self/ns/${name}`) };
  }

  const ownVolumes: string[] = [];
  for (const mount of spec.mounts) {
    if (mount.type !== "volume") continue;
    const [inside, outside] = [await stat(`${proc}/root${mount.target}`), await stat(directoryOf(mount.volume))];
    if (inside.dev === outside.dev && inside.ino === outside.ino) ownVolumes.push(mount.target);
  }

  const membership = (await lines(`${proc}/cgroup`)).find((line) => line.startsWith("0::"));
  const cgroup: Record<string, string> = {};
  for (const file of membership ? Object.keys(cgroupLimits(spec)) : []) {
    cgroup[file] = await text(join(CGROUPS, membership!.slice(3), file)).catch(() => "");
  }

  return {
    status: Object.fromEntries(status),
    uidMap: await text(`${proc}/uid_map`),
    gidMap: await text(`${proc}/gid_map`),
    namespaces,
    interfaces: (await lines(`${proc}/net/dev`)).slice(2).map((line) => line.split(":")[0]!.trim()),
    routes: (await lines(`${proc}/net/route`)).slice(1).filter(Boolean).length,
    mounts: (await lines(`${proc}/mountinfo`)).map(parseMount),
    rootEntries: await readdir(`${proc}/root`),
    ownVolumes,
    cgroup,
  };
}

/** One line of `mountinfo`: fixed fields, some optional ones, a dash, and what the file system says. */
function parseMount(line: string): Mount {
  const [mount = "", filesystem = ""] = line.split(" - ");
  const [type = "", , options = ""] = filesystem.split(" ");
  const fields = mount.split(" ");
  return { target: fields[4] ?? "", readOnly: (fields[5] ?? "").split(",").includes("ro"), type, options };
}

const DEVICES = /^\/dev\/(null|zero|full|random|urandom|tty|console|ptmx|pts)$/;
/** The loopback, and what tunnel modules put into every new network: they are down and lead nowhere. */
const NO_WAY_OUT = /^(lo|tunl0|sit0|ip6tnl0|gre0|gretap0|erspan0|ip_vti0|ip6_vti0|ip6gre0)$/;
const NO_CAPABILITY = /^0+$/;

/**
 * What is different between a worker that is waiting for its command and the spec it should follow.
 * `hostUid` is who it is to the host. Empty means isolated.
 */
export function workerFaults(
  seen: WorkerObservation,
  spec: WorkerSpec,
  system: readonly SystemPath[],
  hostUid: number,
): string[] {
  const { status, mounts } = seen;
  const words = (value = "") => value.split(/\s+/).join(" ");
  const everywhere = Array(4).fill(hostUid).join(" ");
  const oneUser = `${spec.uid} ${hostUid} 1`;

  const memory = spec.mounts.flatMap((m) => (m.type === "tmpfs" ? [{ target: m.target, sizeMb: m.sizeMb }] : []));
  memory.push({ target: "/dev/shm", sizeMb: spec.limits.shmMb });
  const volumes = spec.mounts.flatMap((m) => (m.type === "volume" ? [m] : []));
  const shown = system.filter((s) => s.linkTo === undefined).map((s) => s.path);

  const expected = (m: Mount): boolean => {
    if (m.target === "/proc" || m.target.startsWith("/proc/")) return true;
    if (DEVICES.test(m.target)) return true;
    const inMemory = memory.find((t) => t.target === m.target);
    if (inMemory) return m.type === "tmpfs" && m.options.split(",").includes(`size=${inMemory.sizeMb * 1024}k`);
    const volume = volumes.find((v) => v.target === m.target);
    if (volume) return m.readOnly === volume.readOnly;
    const isSystem = shown.some((path) => m.target === path || m.target.startsWith(`${path}/`));
    return m.readOnly && (m.target === "/" || m.target === "/dev" || isSystem);
  };
  const needed = ["/", "/dev", "/proc", ...shown, ...memory.map((m) => m.target), ...volumes.map((m) => m.target)];
  const topLevel = new Set(needed.concat(system.map((s) => s.path)).map((path) => path.split("/")[1]));

  const checks: Record<string, boolean> = {
    running: status.Name === "bash" && /^[RSD]/.test(status.State ?? "") && /\s1$/.test(status.NSpid ?? ""),
    user:
      hostUid !== 0 &&
      words(status.Uid) === everywhere &&
      words(seen.uidMap) === oneUser &&
      words(seen.gidMap).startsWith(`${spec.uid} `) &&
      !/^\S+ 0 /.test(words(seen.gidMap)),
    capabilities: ["CapInh", "CapPrm", "CapEff", "CapAmb"].every((set) => NO_CAPABILITY.test(status[set] ?? "")),
    no_new_privileges: status.NoNewPrivs === "1",
    seccomp: status.Seccomp === "2",
    namespaces: NAMESPACES.every((name) => {
      const ns = seen.namespaces[name];
      return ns !== undefined && ns.worker !== "" && ns.worker !== ns.host;
    }),
    // a browser is started with a socket too, and a desktop with nothing, so they have to look the same from here
    network: (isCutOff(spec) || spec.profile === "browser" || spec.profile === "desktop") && seen.interfaces.every((name) => NO_WAY_OUT.test(name)) && seen.routes === 0,
    mounts:
      mounts.every(expected) &&
      needed.every((target) => mounts.some((m) => m.target === target)) &&
      seen.rootEntries.every((entry) => topLevel.has(entry)),
    volumes: volumes.every((v) => seen.ownVolumes.includes(v.target)),
    limits: Object.entries(cgroupLimits(spec)).every(([file, value]) => seen.cgroup[file] === value),
  };
  return Object.keys(checks).filter((name) => !checks[name]);
}
