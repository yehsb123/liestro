import { spawn } from "node:child_process";
import { createSecretKey, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BwrapConnectorHost,
  CONNECTOR_TOOL,
  CodeRun,
  DockerCli,
  DockerSandboxHost,
  EncryptedSecretBroker,
  InMemorySecretVault,
  SecretValue,
  bwrapCandidate,
  cgroupLimits,
  codeTool,
  dockerCandidate,
  fileTool,
  memoryTool,
  reconcile,
  revokeAccess,
  runConnector,
  runInstruction,
  selectSandbox,
  verifyAuditChain,
  workerSpec,
} from "../index";
import { NEVER_ENDS, createWorld, script, until, writing, type WorldConfig } from "./world";

/**
 * Real bubblewrap workers on this machine. Nothing is skipped: where a worker cannot be isolated
 * the first test says why, and the others fail with it.
 */

const RESULTS = fileURLToPath(new URL("../../test-results/", import.meta.url));
const IMAGE = `ghcr.io/example/worker@sha256:${"a".repeat(64)}`;

let folder = "";
let config: WorldConfig;
let world: ReturnType<typeof createWorld>;

/** What was seen, for whoever reads the run afterwards. */
const seenInRun: Record<string, unknown> = {};
function evidence(what: string, seen: unknown): void {
  seenInRun[what] = seen;
  console.log(`[evidence] ${what}: ${JSON.stringify(seen)}`);
}

const newSession = () => `it-${randomUUID()}`;

/** A session's directory, as the host has it. */
function directoryOf(sessionId: string): string {
  const mount = workerSpec({ profile: "code", image: IMAGE, sessionId }).mounts[0];
  if (mount?.type !== "volume") throw new Error("no volume");
  return world.sandboxes.directoryOf(mount.volume);
}
const fileOf = (sessionId: string, name: string) =>
  readFile(join(directoryOf(sessionId), name), "utf8").catch(() => undefined);
const begun = (sessionId: string) => until("the tool is running", async () => (await fileOf(sessionId, "begun")) === "begun\n");

async function processesOf(workerId: string): Promise<number[]> {
  const record = JSON.parse(await readFile(join(config.stateDir, "workers", `${workerId}.json`), "utf8")) as {
    processes: { pid: number }[];
  };
  return record.processes.map(({ pid }) => pid);
}
const isRunning = async (pid: number) => {
  const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
  return status !== "" && !/^State:\s+[ZX]/m.test(status);
};

const listen = (server: Server, where: { port: number; host: string } | { path: string }) =>
  new Promise<void>((resolve, reject) => server.once("error", reject).listen(where, resolve));
const reaches = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("error", () => resolve(false));
    socket.once("connect", () => (socket.end(), resolve(true)));
  });

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "liestro-bwrap-"));
  await chmod(folder, 0o711); // the worker's user has to pass through it
  config = { stateDir: join(folder, "state"), installationId: `it-${randomUUID()}` };
  world = createWorld(config);
});

afterAll(async () => {
  for (const { workerId } of await world.sandboxes.list().catch(() => [])) {
    await world.sandboxes.remove(workerId).catch(() => undefined);
  }
  await rm(folder, { recursive: true, force: true });
  await mkdir(RESULTS, { recursive: true });
  const about = { at: new Date().toISOString(), node: process.version, serverUid: process.getuid?.(), seen: seenInRun };
  await writeFile(join(RESULTS, "bwrap-evidence.json"), `${JSON.stringify(about, null, 2)}\n`);
});

describe("a real bubblewrap worker", () => {
  it("can be started and isolated on this machine", async () => {
    await world.sandboxes.check();
    expect(await world.sandboxes.list()).toEqual([]);
  });

  it("is what its spec says when the kernel is asked from outside", async () => {
    const executor = await world.sandboxes.open(newSession(), NEVER_ENDS);
    try {
      const seen = await world.sandboxes.observe(executor.pid, executor.spec);
      evidence("the worker as the kernel reports it to the host", seen);
      expect(await world.sandboxes.faults(executor.pid, executor.spec)).toEqual([]);
      expect(seen.cgroup).toEqual(cgroupLimits(executor.spec));
      // not root to the host either
      expect(seen.status.Uid?.split(/\s+/)).not.toContain("0");
    } finally {
      await executor.close();
    }
    expect(await isRunning(executor.pid)).toBe(false);
  });

  it("cannot reach the host, its files, the database or any network", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    const hostFile = join(folder, "host-secret");
    await writeFile(hostFile, "only on the host", { mode: 0o644 });
    // stands in for the Core database: one port on loopback and one socket in /tmp, like Postgres
    let connections = 0;
    const count = () => createServer((socket) => ((connections += 1), socket.end()));
    const [overTcp, overSocket] = [count(), count()];
    const socketPath = join(folder, ".s.PGSQL.5432");

    try {
      await listen(overTcp, { port: 0, host: "127.0.0.1" });
      await listen(overSocket, { path: socketPath });
      const address = overTcp.address();
      const port = typeof address === "object" && address ? address.port : 0;
      // it does answer the host, so a "blocked" below means something
      expect(await reaches(port)).toBe(true);
      await until("the listener has seen the test itself", async () => connections === 1);

      const reach = (name: string, host: string, to: number) =>
        `timeout 3 bash -c 'exec 3<>/dev/tcp/${host}/${to}' 2>/dev/null && echo ${name}=open || echo ${name}=blocked`;
      const present = (name: string, path: string) => `[ -e '${path}' ] && echo ${name}=present || echo ${name}=absent`;
      const write = (name: string, path: string) =>
        `touch ${path}/probe 2>/dev/null && echo write_${name}=allowed || echo write_${name}=refused`;
      const probe = script(
        [
          "echo uid=$(id -u)",
          "echo gid=$(id -g)",
          ...["CapEff", "CapPrm", "CapBnd", "NoNewPrivs", "Seccomp"].map(
            (field) => `echo ${field}=$(grep "^${field}:" /proc/self/status | tr -s '\\t ' ' ' | cut -d ' ' -f 2)`,
          ),
          "echo routes=$(tail -n +2 /proc/net/route | wc -l)",
          "echo processes=$(ls -d /proc/[0-9]* | wc -l)",
          "echo variables=$(env | cut -d = -f 1 | sort | tr '\\n' ',')",
          ...["root:", "usr:/usr", "etc:/etc", "dev:/dev", "tmp:/tmp", "workspace:/workspace"].map((entry) => {
            const [name = "", path = ""] = entry.split(":");
            return write(name, path);
          }),
          present("host_file", hostFile),
          present("state_directory", config.stateDir),
          present("repository", fileURLToPath(new URL("../../../../package.json", import.meta.url))),
          present("database_socket", socketPath),
          present("docker_socket", "/var/run/docker.sock"),
          present("run", "/run"),
          present("home", "/home"),
          present("root_home", "/root"),
          present("shadow", "/etc/shadow"),
          reach("database", "127.0.0.1", port),
          reach("metadata", "169.254.169.254", 80),
          reach("internet", "1.1.1.1", 443),
          "unshare --user true 2>/dev/null && echo user_namespace=allowed || echo user_namespace=refused",
          "mount -t tmpfs none /tmp 2>/dev/null && echo mount=allowed || echo mount=refused",
          "head -c 80M /dev/zero 2>/dev/null > /dev/shm/big && echo shared_memory=unlimited || echo shared_memory=limited",
          "rm -f /dev/shm/big",
        ].join("\n"),
      );
      await people.ready("probe", writing("probe"));
      expect(await world.run(sessionId, "probe", probe)).toBe("ok");

      const lines = (world.outputs.get("probe") ?? "").trim().split("\n");
      const seen = Object.fromEntries(lines.map((line) => line.split("=")));
      evidence("inside the sandbox", seen);
      expect(seen).toMatchObject({
        uid: "10001", gid: "10001",
        CapEff: "0000000000000000", CapPrm: "0000000000000000", NoNewPrivs: "1", Seccomp: "2",
        routes: "0",
        write_root: "refused", write_usr: "refused", write_etc: "refused", write_dev: "refused",
        write_tmp: "allowed", write_workspace: "allowed",
        host_file: "absent", state_directory: "absent", repository: "absent", database_socket: "absent",
        docker_socket: "absent", run: "absent", home: "absent", root_home: "absent", shadow: "absent",
        database: "blocked", metadata: "blocked", internet: "blocked",
        user_namespace: "refused", mount: "refused", shared_memory: "limited",
      });
      expect(seen.variables).not.toMatch(/POSTGRES|DATABASE|TOKEN|KEY|SECRET|LIESTRO/i);
      expect(Number(seen.processes)).toBeLessThan(20);
      expect(connections).toBe(1);
      expect(await world.sandboxes.list()).toEqual([]);
    } finally {
      overTcp.close();
      overSocket.close();
    }
  });

  it("runs code a model wrote, which finds no network, no credentials and nothing of the host", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    const hostFile = join(folder, "host-file-for-code");
    await writeFile(hostFile, "only on the host", { mode: 0o644 });
    let connections = 0;
    const service = createServer((socket) => ((connections += 1), socket.end()));
    process.env.LIESTRO_IT_SECRET = "sk-123";
    try {
      await listen(service, { port: 0, host: "127.0.0.1" });
      const address = service.address();
      const port = typeof address === "object" && address ? address.port : 0;
      // it does answer the host, so a "blocked" below means something
      expect(await reaches(port)).toBe(true);
      await until("the listener has seen the test itself", async () => connections === 1);

      const text = `
        import { existsSync, readdirSync } from "node:fs";
        import { connect } from "node:net";
        const reach = (port, host) => new Promise((resolve) => {
          const socket = connect({ port, host, timeout: 3000 });
          const end = (how) => () => (socket.destroy(), resolve(how));
          socket.once("connect", end("open")).once("timeout", end("blocked")).once("error", end("blocked"));
        });
        const network = [await reach(${port}, "127.0.0.1"), await reach(443, "1.1.1.1"), await reach(80, "169.254.169.254")];
        const env = Object.keys(process.env).sort();
        console.log(JSON.stringify({ network, env, hostFile: existsSync(${JSON.stringify(hostFile)}), workspace: readdirSync("/workspace") }));
      `;
      await people.ready("write-main", { kind: "file.write", path: "app/main.mjs", text });
      expect(await world.run(sessionId, "write-main", fileTool)).toBe("ok");
      await people.ready("run-main", { kind: "code.run", workspace: "app", instruction: runInstruction("main.mjs") });
      expect(await world.run(sessionId, "run-main", codeTool)).toBe("ok");

      const found = CodeRun.parse(JSON.parse(world.outputs.get("run-main") ?? ""));
      evidence("what code a model wrote finds in its worker", found);
      expect(found).toMatchObject({ exitCode: 0, stderr: "" });
      expect(JSON.parse(found.stdout)).toEqual({
        network: ["blocked", "blocked", "blocked"], env: ["HOME", "PATH"], hostFile: false, workspace: ["app"],
      });
      expect(connections).toBe(1);
      expect(await world.sandboxes.list()).toEqual([]);
    } finally {
      delete process.env.LIESTRO_IT_SECRET;
      service.close();
    }
  });

  it("is stopped by its limit on processes", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    await people.ready("many", writing("many"));
    const many =
      "started=$(sh -c 'i=0; while [ $i -lt 400 ]; do sleep 60 >/dev/null 2>&1 & i=$((i+1)); echo $i; done' 2>/dev/null | tail -n 1); echo $started";
    expect(await world.run(sessionId, "many", script(many))).toBe("ok");
    const started = Number(world.outputs.get("many"));
    evidence("processes started before the limit of 256", started);
    expect(started).toBeGreaterThan(100);
    expect(started).toBeLessThanOrEqual(256);
  });

  it("keeps a session's files for its next task and from every other session", async () => {
    const [mine, other] = [newSession(), newSession()];
    const [me, them] = [await world.openFor(mine), await world.openFor(other)];
    await me.ready("write", writing("note"));
    await me.ready("again", writing("other-note"));
    await them.ready("peek", writing("note"));
    expect(await world.run(mine, "write", script("echo hello > /workspace/note"))).toBe("ok");
    await world.run(mine, "again", script("cat /workspace/note"));
    await world.run(other, "peek", script("cat /workspace/note"));
    expect(world.outputs.get("again")).toBe("hello\n");
    expect(world.outputs.has("peek")).toBe(false);
    expect((await world.task(other, "peek"))?.status).toBe("failed");
  });

  it("keeps memories for a later search, where code of the same session cannot see them", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    await people.ready("save", { kind: "memory.save", text: "회의는 화요일" });
    expect(await world.run(sessionId, "save", memoryTool)).toBe("ok");

    const action = { kind: "memory.search", query: "회의" };
    await people.send(people.agent, { type: "task.submit", taskId: "find", action, reasonSummary: "integration test" });
    expect(await world.run(sessionId, "find", memoryTool)).toBe("ok");
    expect(JSON.parse(world.outputs.get("find") ?? "")).toMatchObject({ entries: [{ text: "회의는 화요일" }], unreadable: 0 });

    await people.ready("peek", writing("peek"));
    expect(await world.run(sessionId, "peek", script("ls -A /workspace"))).toBe("ok");
    expect(world.outputs.get("peek")).toBe("");
  });

  it("finds a memory from another session of the same person, and none of somebody else's", async () => {
    const [first, next, other] = [newSession(), newSession(), newSession()];
    const people = await world.openFor(first, "kim");
    await people.ready("save-shared", { kind: "memory.save", text: "생일은 5월" });
    expect(await world.run(first, "save-shared", memoryTool)).toBe("ok");
    for (const [sessionId, ownerId, count] of [[next, "kim", 1], [other, "lee", 0]] as const) {
      const { agent, send } = await world.openFor(sessionId, ownerId);
      const taskId = `find-${ownerId}`;
      await send(agent, { type: "task.submit", taskId, action: { kind: "memory.search", query: "생일" }, reasonSummary: "integration test" });
      expect(await world.run(sessionId, taskId, memoryTool)).toBe("ok");
      expect(JSON.parse(world.outputs.get(taskId) ?? "").entries).toHaveLength(count);
    }
  });

  it("is handed the words of a command as they are, and none of them is read by a shell", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    await people.ready("words", writing("words"));
    const words = ["$(touch /workspace/ran)", "a'b\"c", "", "two\nlines", "; touch /workspace/ran"];
    const tool = { ...script(""), argv: () => ["printf", "[%s]", ...words], input: () => "not read" };
    expect(await world.run(sessionId, "words", tool)).toBe("ok");
    expect(world.outputs.get("words")).toBe(words.map((word) => `[${word}]`).join(""));
    expect(await fileOf(sessionId, "ran")).toBeUndefined();
  });
});

describe("a real worker that calls a service outside", () => {
  it("reaches the one host through its socket, and speaks TLS before it says anything else", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    const token = `token-${randomUUID()}`;
    const key = createSecretKey(randomBytes(32));
    const secrets = new EncryptedSecretBroker({
      vault: new InMemorySecretVault(), keys: { currentId: "k", get: () => key },
      sessions: world.store, clock: world.clock, authority: world.authority,
    });
    const scope = { tools: [CONNECTOR_TOOL], actions: ["connector.call" as const] };
    const origins = ["https://api.github.com"];
    await secrets.store({ ownerId: people.owner.id, ref: "github", origins, scope, value: new SecretValue(token) }, people.owner);

    // stands in for GitHub: it notes the first thing it hears and hangs up, so nothing leaves this machine
    const heard: Buffer[] = [];
    const service = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (data) => (heard.push(data), socket.destroy()));
    });
    try {
      await listen(service, { port: 0, host: "127.0.0.1" });
      const address = service.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const dialled: string[] = [];
      const connectors = new BwrapConnectorHost(world.sandboxes, {
        resolve: async () => ["93.184.216.34"],
        dial: (to) => (dialled.push(to), connect(port, "127.0.0.1")),
      });
      await connectors.check();
      await people.ready("call", {
        kind: "connector.call",
        credentialRef: "github",
        call: { op: "github.list_issues", repo: "acme/app" },
      });
      const run = { clock: world.clock, actor: people.system, authority: world.authority };
      await runConnector(world.store, { connectors, secrets, saveOutput: async () => undefined }, sessionId, "call", run);

      const said = Buffer.concat(heard);
      evidence("a connector's first bytes", { dialled, record: said[0], bytes: said.length });
      expect(dialled).toEqual(["93.184.216.34"]);
      expect(said[0]).toBe(0x16); // a TLS handshake
      expect(said.includes("api.github.com")).toBe(true);
      expect(said.includes(token)).toBe(false);
      // it hung up, so nobody can say whether the call took effect
      expect(await world.task(sessionId, "call")).toMatchObject({ status: "failed", outcomeUnknown: true });
      expect(await world.sandboxes.list()).toEqual([]);
    } finally {
      service.close();
    }
  });
});

describe("a worker that has to go", () => {
  it("is ended when access is withdrawn while it works", async () => {
    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    await people.ready("t", writing("begun"));
    const running = world.run(sessionId, "t", NEVER_ENDS);
    await begun(sessionId);
    const [worker] = await world.sandboxes.list();
    const pids = await processesOf(worker!.workerId);

    const asked = Date.now();
    const { ledger, store, clock } = world;
    const subject = { kind: "agent", sessionId, agentId: "agent" };
    await revokeAccess({ ledger, sessions: store, clock, system: people.system }, subject, people.owner);
    expect(await running).not.toBe("ok");
    evidence("a running task was stopped after (ms)", Date.now() - asked);

    for (const pid of pids) expect(await isRunning(pid)).toBe(false);
    expect(await world.sandboxes.list()).toEqual([]);
    expect(await world.task(sessionId, "t")).toMatchObject({ status: "cancelled", outcomeUnknown: true });
    expect(world.outputs.has("t")).toBe(false);
    expect(verifyAuditChain(sessionId, await store.listAuditChain(sessionId))).toMatchObject({ ok: true });
  });

  it("ends together with a server that is killed, and another process clears it away", async () => {
    const sessionId = newSession();
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./runner-process.ts", import.meta.url))], {
      env: { ...process.env, LIESTRO_IT_JOB: JSON.stringify({ config, sessionId }) },
      stdio: "inherit",
    });
    const exited = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    let pids: number[] = [];
    let workerId = "";
    try {
      await begun(sessionId);
      const [worker] = await world.sandboxes.list();
      workerId = worker!.workerId;
      pids = await processesOf(workerId);
      for (const pid of pids) expect(await isRunning(pid)).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
    expect(await exited).toBe("SIGKILL");
    await until("the worker has gone too", async () => !(await Promise.all(pids.map(isRunning))).some(Boolean));
    evidence("a killed server took its worker with it", { workerId, pids });

    const { ledger, store, clock } = world;
    const system = await world.actor("system", "runner");
    const report = await reconcile({ sessions: store, ledger, clock, containers: world.sandboxes, system, graceMs: 0 });
    expect(report).toEqual({ unknown: [], notStarted: [], orphans: [workerId], failures: [] });
    expect(await world.sandboxes.list()).toEqual([]);
    // what it wrote is still there
    expect(await fileOf(sessionId, "begun")).toBe("begun\n");
    expect(await readdir(join(config.stateDir, "workers"))).toEqual([]);
  });
});

describe("choosing between Docker and bubblewrap", () => {
  const dockerHost = () =>
    new DockerSandboxHost({
      docker: new DockerCli({ host: "unix:///nonexistent/docker.sock" }),
      image: IMAGE,
      installationId: config.installationId,
      isolationKey: world.isolationKey,
      authority: world.authority,
      identityFor: world.identityFor,
      clock: world.clock,
    });

  it("runs a task with bubblewrap where Docker does not answer", async () => {
    const chosen = await selectSandbox("auto", [dockerCandidate(dockerHost()), bwrapCandidate(world.sandboxes)]);
    evidence("chosen", { kind: chosen.kind, passedOver: chosen.passedOver });
    expect(chosen.kind).toBe("bwrap");
    expect(chosen.passedOver).toHaveLength(1);

    const sessionId = newSession();
    const people = await world.openFor(sessionId);
    await people.ready("chosen", writing("chosen"));
    expect(await world.run(sessionId, "chosen", script("echo ran"), chosen.host)).toBe("ok");
    expect(world.outputs.get("chosen")).toBe("ran\n");
  });

  it("refuses a task on the record, and leaves it waiting, where neither works", async () => {
    const broken = createWorld({ ...config, bin: "/nonexistent/bwrap" });
    const candidates = [dockerCandidate(dockerHost()), bwrapCandidate(broken.sandboxes)];
    await expect(selectSandbox("auto", candidates)).rejects.toThrow("no sandbox can be used here");

    const sessionId = newSession();
    const people = await broken.openFor(sessionId);
    await people.ready("t", writing("a"));
    expect(await broken.run(sessionId, "t", script("echo ran"))).toBe("sandbox_unavailable");
    expect((await broken.task(sessionId, "t"))?.status).toBe("queued");
    expect(broken.outputs.size).toBe(0);
  });
});
