import { z } from "zod";
import { WebUrl } from "./actions";
import { digestOf } from "./digest";

/**
 * How a container in the work area has to be started. This is the specification a `ServerHost`
 * must check before it starts anything; no host exists yet.
 *
 * It lists what is allowed. Every object is strict, so an option nobody thought about, such as
 * `capAdd`, `devices` or `extraHosts`, is refused rather than passed on.
 */
export const WorkerProfile = z.enum(["browser", "desktop", "code", "space", "memory", "connector"]);
export type WorkerProfile = z.infer<typeof WorkerProfile>;

/** None of these runs code a model wrote. */
const NETWORKED: ReadonlySet<WorkerProfile> = new Set<WorkerProfile>(["browser", "desktop", "connector"]);

/** A named volume or memory. A name cannot hold a slash, so it cannot be a path on the host. */
const VolumeName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/);
/** The only places anything is mounted. The Docker socket, /proc, /sys, /dev and /etc are not in it. */
const MountTarget = z.string().regex(/^\/(workspace|home\/worker|tmp)(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/);

const WorkerMount = z.discriminatedUnion("type", [
  z.object({ type: z.literal("volume"), volume: VolumeName, target: MountTarget, readOnly: z.boolean() }).strict(),
  z.object({ type: z.literal("tmpfs"), target: MountTarget, sizeMb: z.number().int().positive().max(4_096) }).strict(),
]);

export const WorkerSpec = z
  .object({
    profile: WorkerProfile,
    /** pinned by digest, because a tag can be moved to a different image */
    image: z.string().regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}$/),
    uid: z.number().int().min(1_000).max(65_533),
    privileged: z.literal(false),
    noNewPrivileges: z.literal(true),
    capDrop: z.tuple([z.literal("ALL")]),
    readOnlyRoot: z.literal(true),
    /** `chromium` is Docker's default plus the calls Chromium's own sandbox needs; never unconfined */
    seccomp: z.enum(["default", "chromium"]),
    pid: z.literal("private"),
    ipc: z.literal("private"),
    /**
     * `proxy-only` is an internal network whose one other member is the egress proxy. A bubblewrap
     * worker gets less than that: a socket file that leads to one host, see `BwrapConnectorHost`.
     */
    network: z.enum(["none", "proxy-only"]),
    mounts: z.array(WorkerMount).max(8),
    /** a fixed list, so a credential cannot be handed over in a variable */
    env: z
      .object({
        HTTP_PROXY: WebUrl.optional(),
        HTTPS_PROXY: WebUrl.optional(),
        DISPLAY: z.string().regex(/^:\d{1,3}$/).optional(),
        LANG: z.string().max(40).optional(),
        TZ: z.string().max(60).optional(),
      })
      .strict(),
    limits: z
      .object({
        memoryMb: z.number().int().min(128).max(32_768),
        cpus: z.number().positive().max(16),
        pids: z.number().int().min(16).max(4_096),
        shmMb: z.number().int().min(16).max(2_048),
      })
      .strict(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (!NETWORKED.has(spec.profile) && spec.network !== "none") {
      ctx.addIssue({ code: "custom", message: "only a browser, a desktop or a connector gets a network", path: ["network"] });
    }
    if (spec.seccomp === "chromium" && spec.profile !== "browser" && spec.profile !== "desktop") {
      ctx.addIssue({ code: "custom", message: "only a profile with Chromium in it needs this", path: ["seccomp"] });
    }
  });
export type WorkerSpec = z.infer<typeof WorkerSpec>;

/** Planning figures, not measurements. */
const LIMITS: Record<WorkerProfile, WorkerSpec["limits"]> = {
  browser: { memoryMb: 2_048, cpus: 2, pids: 512, shmMb: 1_024 },
  desktop: { memoryMb: 3_072, cpus: 2, pids: 1_024, shmMb: 1_024 },
  code: { memoryMb: 2_048, cpus: 2, pids: 256, shmMb: 64 },
  space: { memoryMb: 512, cpus: 1, pids: 128, shmMb: 64 },
  memory: { memoryMb: 256, cpus: 0.5, pids: 64, shmMb: 16 },
  connector: { memoryMb: 256, cpus: 0.5, pids: 64, shmMb: 16 },
};

/** Who a worker is, and who owns what it writes when the server runs as root. */
export const WORKER_UID = 10_001;

/** The name of the volume that `workerSpec` gives a worker. */
export function volumeOf({ profile, sessionId, ownerId }: { profile: WorkerProfile; sessionId: string; ownerId?: string }): string {
  const whose =
    profile === "memory" && ownerId !== undefined
      ? digestOf("liestro.owner.volume.v1", { ownerId, profile })
      : digestOf("doom.volume.v1", { sessionId, profile });
  return `doom-${profile}-${whose.slice(0, 32)}`;
}

/**
 * The spec for one session's worker. Its volume belongs to that session and that profile alone, with
 * one exception: a memory worker gets the volume of the session's owner, so that what a person had
 * remembered in one session is found in their next. `ownerId` has to come from the saved session.
 * Without it a memory worker gets a volume that `openIsolationProof` does not accept.
 */
export function workerSpec(input: { profile: WorkerProfile; image: string; sessionId: string; ownerId?: string }): WorkerSpec {
  const { profile, image } = input;
  const web = profile === "browser" || profile === "desktop";
  const networked = NETWORKED.has(profile);
  const volume = volumeOf(input);
  return WorkerSpec.parse({
    profile,
    image,
    uid: WORKER_UID,
    privileged: false,
    noNewPrivileges: true,
    capDrop: ["ALL"],
    readOnlyRoot: true,
    seccomp: web ? "chromium" : "default",
    pid: "private",
    ipc: "private",
    network: networked ? "proxy-only" : "none",
    mounts: [
      { type: "volume", volume, target: web ? "/home/worker" : "/workspace", readOnly: false },
      { type: "tmpfs", target: "/tmp", sizeMb: 512 },
    ],
    env: {
      ...(networked ? { HTTP_PROXY: "http://egress-proxy:3128", HTTPS_PROXY: "http://egress-proxy:3128" } : {}),
      ...(profile === "desktop" ? { DISPLAY: ":99" } : {}),
    },
    limits: LIMITS[profile],
  });
}
