import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bwrapArgs,
  cgroupLimits,
  seccompFilter,
  selectSandbox,
  workerFaults,
  workerSpec,
  type SandboxCandidate,
  type SandboxHost,
  type SystemPath,
  type WorkerObservation,
} from "./index";
import { createWorld } from "./integration/world";

// What can be checked without starting anything. Real workers are in `integration/bwrap.itest.ts`.

const IMAGE = `bwrap.local/system@sha256:${"a".repeat(64)}`;
const spec = workerSpec({ profile: "code", image: IMAGE, sessionId: "s" });
const system: SystemPath[] = [{ path: "/usr" }, { path: "/bin", linkTo: "usr/bin" }, { path: "/etc/alternatives" }];

describe("the arguments of a bubblewrap worker", () => {
  const args = bwrapArgs(spec, system, (volume) => `/state/${volume}`);
  const after = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args.slice(i + 1, i + 3)] : []));

  it("leave one directory of the host to write to, and no network", () => {
    const volume = spec.mounts[0]?.type === "volume" ? spec.mounts[0].volume : "";
    expect(after("--bind")).toEqual([[`/state/${volume}`, "/workspace"]]);
    expect(after("--ro-bind")).toEqual([["/usr", "/usr"], ["/etc/alternatives", "/etc/alternatives"]]);
    expect(after("--remount-ro").map(([path]) => path)).toEqual(["/dev", "/"]);
    for (const flag of ["--unshare-net", "--unshare-user", "--unshare-pid", "--clearenv", "--die-with-parent"]) {
      expect(args).toContain(flag);
    }
    expect(args.join(" ")).not.toMatch(/--share-net|--dev-bind|--cap-add|docker\.sock|postgres/);
  });

  it("do not exist for a worker that needs a network", () => {
    const browser = workerSpec({ profile: "browser", image: IMAGE, sessionId: "s" });
    expect(() => bwrapArgs(browser, system, (v) => v)).toThrow();
  });

  it("have no network for a browser either, when its proxy is a socket in its directory", () => {
    const browser = workerSpec({ profile: "browser", image: IMAGE, sessionId: "s" });
    const started = bwrapArgs(browser, system, (volume) => `/state/${volume}`, true);
    expect(started).toContain("--unshare-net");
    expect(started[started.indexOf("--chdir") + 1]).toBe("/home/worker");
    expect(() => bwrapArgs(workerSpec({ profile: "desktop", image: IMAGE, sessionId: "s" }), system, (v) => v, true)).toThrow();
  });
});

describe("the filter for system calls", () => {
  /** Runs the filter the way the kernel does. */
  function decide(filter: Buffer, call: { number: number; arch: number; argument?: number }): number {
    const data: Record<number, number> = { 0: call.number, 4: call.arch, 16: call.argument ?? 0 };
    let loaded = 0;
    for (let at = 0; at < filter.length / 8; at += 1) {
      const code = filter.readUInt16LE(at * 8);
      const value = filter.readUInt32LE(at * 8 + 4);
      const skip = (yes: boolean) => void (at += filter.readUInt8(at * 8 + (yes ? 2 : 3)));
      if (code === 0x20) loaded = data[value]!;
      else if (code === 0x15) skip(loaded === value);
      else if (code === 0x35) skip(loaded >= value);
      else if (code === 0x45) skip((loaded & value) !== 0);
      else if (code === 0x06) return value;
      else throw new Error(`unknown instruction ${code}`);
    }
    throw new Error("the filter ended without an answer");
  }
  const ALLOWED = 0x7fff0000;
  const EPERM = 0x50001;

  it.each([
    ["x64", 0xc000003e, { read: 0, execve: 59, clone: 56, mount: 165, unshare: 272, ptrace: 101, bpf: 321 }],
    ["arm64", 0xc00000b7, { read: 63, execve: 221, clone: 220, mount: 40, unshare: 97, ptrace: 117, bpf: 280 }],
  ])("lets programs run and keeps the kernel's doors shut on %s", (name, arch, n) => {
    const filter = seccompFilter(name)!;
    const answer = (number: number, argument?: number) => decide(filter, { number, arch, argument });
    for (const number of [n.read, n.execve]) expect(answer(number)).toBe(ALLOWED);
    for (const number of [n.mount, n.unshare, n.ptrace, n.bpf, 425]) expect(answer(number)).toBe(EPERM);
    // a thread and a fork, and then the same with a user namespace
    expect(answer(n.clone, 0x3d0f00)).toBe(ALLOWED);
    expect(answer(n.clone, 0x1200011)).toBe(ALLOWED);
    expect(answer(n.clone, 0x10000011)).toBe(EPERM);
    expect(answer(435)).toBe(0x50026); // ENOSYS, so that libc tries clone
    expect(decide(filter, { number: n.read, arch: 0x40000003 })).toBe(0x80000000);
  });

  it.each([
    ["x64", 0xc000003e, 41],
    ["arm64", 0xc00000b7, 198],
  ])("refuses the sockets that no network namespace holds back on %s", (name, arch, socket) => {
    for (const kind of ["default", "chromium"] as const) {
      const answer = (family: number) => decide(seccompFilter(name, kind)!, { number: socket, arch, argument: family });
      expect(answer(40)).toBe(EPERM); // AF_VSOCK, which leads to the machine that runs this one
      for (const family of [1, 2, 10, 16]) expect(answer(family)).toBe(ALLOWED);
    }
  });

  it.each([
    ["x64", 0xc000003e, { clone: 56, mount: 165, unshare: 272, chroot: 161, setns: 308, ptrace: 101 }],
    ["arm64", 0xc00000b7, { clone: 220, mount: 40, unshare: 97, chroot: 51, setns: 268, ptrace: 117 }],
  ])("opens for Chromium only what its own sandbox is made of on %s", (name, arch, n) => {
    const answer = (number: number, argument?: number) => decide(seccompFilter(name, "chromium")!, { number, arch, argument });
    expect(answer(n.chroot)).toBe(ALLOWED);
    for (const call of [n.clone, n.unshare]) {
      // a user, a pid and a network namespace, and then one for mounts with them
      expect(answer(call, 0x70000011)).toBe(ALLOWED);
      expect(answer(call, 0x70020011)).toBe(EPERM);
    }
    for (const number of [n.mount, n.setns, n.ptrace, 425]) expect(answer(number)).toBe(EPERM);
    expect(decide(seccompFilter(name)!, { number: n.chroot, arch })).toBe(EPERM);
  });

  it("does not let the x32 numbers around it, and is missing where nobody wrote one", () => {
    expect(decide(seccompFilter("x64")!, { number: 0x40000000 + 165, arch: 0xc000003e })).toBe(EPERM);
    expect(seccompFilter("mips")).toBeUndefined();
  });
});

describe("a waiting worker", () => {
  const HOST_UID = 10_001;
  const mount = (target: string, readOnly: boolean, type = "ext4", options = "rw") => ({ target, readOnly, type, options });
  const observed = (): WorkerObservation => ({
    status: {
      Name: "bash", State: "S (sleeping)", NSpid: "4242\t1", Uid: "10001\t10001\t10001\t10001",
      CapInh: "0000000000000000", CapPrm: "0000000000000000", CapEff: "0000000000000000", CapAmb: "0000000000000000",
      NoNewPrivs: "1", Seccomp: "2",
    },
    uidMap: "10001      10001          1",
    gidMap: "10001      10001          1",
    namespaces: Object.fromEntries(
      ["cgroup", "ipc", "mnt", "net", "pid", "user", "uts"].map((n) => [n, { worker: `${n}:[2]`, host: `${n}:[1]` }]),
    ),
    interfaces: ["lo"],
    routes: 0,
    mounts: [
      mount("/", true, "tmpfs"), mount("/usr", true), mount("/etc/alternatives", true), mount("/proc", false, "proc"),
      mount("/dev", true, "tmpfs"), mount("/dev/null", false, "devtmpfs"), mount("/dev/pts", false, "devpts"),
      mount("/dev/shm", false, "tmpfs", "rw,size=65536k,mode=755"), mount("/tmp", false, "tmpfs", "rw,size=524288k"),
      mount("/workspace", false),
    ],
    rootEntries: ["bin", "dev", "etc", "proc", "tmp", "usr", "workspace"],
    ownVolumes: ["/workspace"],
    cgroup: cgroupLimits(spec),
  });

  it("counts as isolated only when the kernel reports every part of the spec", () => {
    expect(workerFaults(observed(), spec, system, HOST_UID)).toEqual([]);
    const changes: [string, (o: WorkerObservation) => void][] = [
      ["running", (o) => (o.status.Name = "bwrap")],
      ["running", (o) => (o.status.NSpid = "4242")],
      ["user", (o) => (o.status.Uid = "0\t0\t0\t0")],
      ["user", (o) => (o.uidMap = "0 0 4294967295")],
      ["user", (o) => (o.gidMap = "10001 0 1")],
      ["capabilities", (o) => (o.status.CapEff = "0000000000200000")],
      ["no_new_privileges", (o) => (o.status.NoNewPrivs = "0")],
      ["seccomp", (o) => (o.status.Seccomp = "0")],
      ["namespaces", (o) => (o.namespaces.net!.worker = o.namespaces.net!.host)],
      ["network", (o) => o.interfaces.push("eth0")],
      ["network", (o) => (o.routes = 1)],
      ["mounts", (o) => (o.mounts[0]!.readOnly = false)],
      ["mounts", (o) => (o.mounts[1]!.readOnly = false)],
      ["mounts", (o) => o.mounts.push(mount("/run/postgresql", true))],
      ["mounts", (o) => (o.mounts[8]!.options = "rw")],
      ["mounts", (o) => o.rootEntries.push("home")],
      ["volumes", (o) => (o.ownVolumes = [])],
      ["limits", (o) => (o.cgroup["memory.max"] = "max")],
      ["limits", (o) => (o.cgroup = {})],
    ];
    for (const [fault, change] of changes) {
      const worker = observed();
      change(worker);
      expect(workerFaults(worker, spec, system, HOST_UID), String(change)).toEqual([fault]);
    }
  });

  it("is never isolated when it is root to the host", () => {
    const worker = observed();
    worker.status.Uid = "0\t0\t0\t0";
    worker.uidMap = "10001 0 1";
    expect(workerFaults(worker, spec, system, 0)).toEqual(["user"]);
  });
});

describe("the records of workers", () => {
  it("are listed without those that cannot be read, which are named and stay as they are", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "bwrap-records-"));
    try {
      const { sandboxes } = createWorld({ stateDir, installationId: "test" });
      expect([await sandboxes.list(), await sandboxes.unreadable()]).toEqual([[], []]);
      const folder = join(stateDir, "workers");
      await mkdir(folder);
      const id = () => `b-${randomUUID()}`;
      const [good, foreign, empty, cut] = [id(), id(), id(), id()];
      const record = (workerId: string, installationId: string) =>
        JSON.stringify({ workerId, installationId, createdAt: 1, bootId: "x", pidNamespace: "x", processes: [] });
      const files = { [good]: record(good, "test"), [foreign]: record(foreign, "other"), [empty]: "", [cut]: record(cut, "test").slice(0, 60) };
      for (const [name, text] of Object.entries(files)) await writeFile(join(folder, `${name}.json`), text);

      expect(await sandboxes.list()).toEqual([{ workerId: good, createdAt: 1 }]);
      expect((await sandboxes.unreadable()).sort()).toEqual([empty, cut].sort());
      // nobody can say that such a worker is gone, so whatever it holds stays held
      await expect(sandboxes.remove(empty)).rejects.toThrow(/cannot be read/);
      expect(await readFile(join(folder, `${empty}.json`), "utf8")).toBe("");
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});

describe("choosing a sandbox", () => {
  const candidate = (kind: "docker" | "bwrap", works: boolean): SandboxCandidate => ({
    kind,
    host: { name: kind } as unknown as SandboxHost,
    check: async () => {
      if (!works) throw new Error(`no ${kind}`);
    },
  });
  const both = (docker: boolean, bwrap: boolean) => [candidate("docker", docker), candidate("bwrap", bwrap)];

  it("takes the first that works and says why it passed over the others", async () => {
    expect(await selectSandbox("auto", both(true, true))).toMatchObject({ kind: "docker", passedOver: [] });
    expect(await selectSandbox("auto", both(false, true))).toMatchObject({
      kind: "bwrap",
      passedOver: [{ kind: "docker", reason: "no docker" }],
    });
  });

  it("takes no other than the one that was asked for", async () => {
    expect((await selectSandbox("bwrap", both(true, true))).kind).toBe("bwrap");
    await expect(selectSandbox("docker", both(false, true))).rejects.toThrow("no docker");
  });

  it("ends in an error, and not in something without a sandbox, when none works", async () => {
    await expect(selectSandbox("auto", both(false, false))).rejects.toThrow(/no docker.*no bwrap/);
    await expect(selectSandbox("auto", [])).rejects.toThrow("no such candidate");
  });
});
