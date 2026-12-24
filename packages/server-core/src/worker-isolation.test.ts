import { describe, it, expect } from "vitest";
import { WorkerProfile, WorkerSpec, workerSpec } from "./index";

const image = `ghcr.io/example/worker@sha256:${"a".repeat(64)}`;
const base = workerSpec({ profile: "browser", image, sessionId: "s" });
const accepts = (change: Record<string, unknown>) => WorkerSpec.safeParse({ ...base, ...change }).success;
const volume = (target: string, name = "data") => ({ type: "volume", volume: name, target, readOnly: true });

describe("a worker", () => {
  it("has a spec that passes for every profile", () => {
    for (const profile of WorkerProfile.options) {
      expect(WorkerSpec.safeParse(workerSpec({ profile, image, sessionId: "s" })).success, profile).toBe(true);
    }
  });

  it("cannot be given the Docker socket or a path on the host", () => {
    expect(accepts({ mounts: [volume("/workspace")] })).toBe(true);
    const mounts: unknown[] = [
      { type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" },
      volume("/workspace", "/var/run/docker.sock"),
      volume("/workspace", "../../etc"),
      volume("/var/run/docker.sock"),
      volume("/proc"),
      volume("/etc"),
      volume("/workspace/../etc"),
      { ...volume("/workspace"), source: "/" },
    ];
    for (const mount of mounts) expect(accepts({ mounts: [mount] }), JSON.stringify(mount)).toBe(false);
  });

  it.each([
    ["privileged", { privileged: true }],
    ["root", { uid: 0 }],
    ["the host's network", { network: "host" }],
    ["an open network", { network: "bridge" }],
    ["the host's processes", { pid: "host" }],
    ["the host's shared memory", { ipc: "host" }],
    ["new privileges", { noNewPrivileges: false }],
    ["kept capabilities", { capDrop: [] }],
    ["added capabilities", { capAdd: ["SYS_ADMIN"] }],
    ["devices", { devices: ["/dev/kvm"] }],
    ["a way to the host by name", { extraHosts: ["host.docker.internal:host-gateway"] }],
    ["no seccomp filter", { seccomp: "unconfined" }],
    ["a writable system", { readOnlyRoot: false }],
    ["an image named by tag", { image: "ghcr.io/example/worker:latest" }],
    ["a credential in a variable", { env: { ANTHROPIC_API_KEY: "x" } }],
    ["a proxy with a password in it", { env: { HTTP_PROXY: "http://user:pw@egress-proxy:3128" } }],
  ])("cannot have %s", (_name, change) => {
    expect(accepts(change)).toBe(false);
  });

  it("gets no network when it runs code a model wrote", () => {
    for (const profile of ["code", "space"] as const) {
      const spec = workerSpec({ profile, image, sessionId: "s" });
      expect(spec.network).toBe("none");
      expect(WorkerSpec.safeParse({ ...spec, network: "proxy-only" }).success).toBe(false);
    }
  });

  it("shares its volume with no other session or profile", () => {
    const names = (["browser", "code"] as const).flatMap((profile) =>
      ["a", "b"].map((sessionId) => JSON.stringify(workerSpec({ profile, image, sessionId }).mounts[0])),
    );
    expect(new Set(names).size).toBe(4);
  });

  it("shares a volume between one person's sessions for memory, and for nothing else", () => {
    const mount = (profile: WorkerProfile, sessionId: string, ownerId: string) =>
      JSON.stringify(workerSpec({ profile, image, sessionId, ownerId }).mounts[0]);
    expect(mount("memory", "a", "kim")).toBe(mount("memory", "b", "kim"));
    expect(mount("memory", "a", "kim")).not.toBe(mount("memory", "a", "lee"));
    for (const profile of WorkerProfile.options.filter((p) => p !== "memory")) {
      expect(mount(profile, "a", "kim"), profile).not.toBe(mount(profile, "b", "kim"));
    }
  });
});
