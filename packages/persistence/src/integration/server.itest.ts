import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DockerCli,
  dispatch,
  reconcile,
  revokeAccess,
  verifyAuditChain,
  type ExecutionClaim,
  type RevocationSubject,
} from "@particle/server-core";
import { ensureServerSchema } from "../server-store";
import {
  NEVER_ENDS,
  newKeys,
  openFor,
  script,
  sleep,
  startServer,
  until,
  volumeOf,
  writing,
  type Server,
  type ServerConfig,
} from "./harness";

/**
 * LS-012 against a real Docker and a real Postgres. Both are started here: the database is a
 * throwaway container, so nobody's own data is anywhere near these tests. Without Docker the setup
 * fails and every test with it.
 */

const docker = new DockerCli();
const IMAGE = "alpine:3.20";
const LEASE = { ttlMs: 6_000, heartbeatMs: 500 };
const PULL = { timeoutMs: 300_000 };

let config: ServerConfig;
let server: Server;
let databaseId = "";
let databaseIp = "";
let gateway = "";
const others: Server[] = [];
const sessionIds: string[] = [];

/** What was seen, for whoever reads the run afterwards. */
const evidence = (what: string, seen: unknown) => console.log(`[evidence] ${what}: ${JSON.stringify(seen)}`);

function newSession(): string {
  const id = `it-${randomUUID()}`;
  sessionIds.push(id);
  return id;
}

/** Another server process, as far as anything shared can tell. */
function anotherServer(cli?: DockerCli): Server {
  const other = startServer(config, cli);
  others.push(other);
  return other;
}

/** The worker of a session, once its tool has left its mark in the session's files. */
async function begunWorker(sessionId: string): Promise<string> {
  let workerId = "";
  await until("the tool is running in its container", async () => {
    const [claim] = await server.sql<{ worker_id: string }[]>`
      SELECT worker_id FROM server_executions WHERE session_id = ${sessionId} AND redeemed_at IS NOT NULL`;
    if (!claim) return false;
    workerId = claim.worker_id;
    return (await docker.run(["exec", `liestro-${workerId}`, "cat", "/workspace/begun"])).code === 0;
  });
  return workerId;
}

const containerExists = async (workerId: string) =>
  (await docker.run(["container", "inspect", `liestro-${workerId}`])).code === 0;

/** A file of a session, read from outside with a container that has nothing else to do. */
async function readFile(sessionId: string, path: string): Promise<string | undefined> {
  const mount = `type=volume,source=${volumeOf(config.image, sessionId)},target=/v,readonly`;
  const { code, stdout } = await docker.run(["run", "--rm", "--network", "none", "--mount", mount, config.image, "cat", `/v/${path}`]);
  return code === 0 ? stdout : undefined;
}

const claimsOf = (sessionId: string) => server.sql`SELECT * FROM server_executions WHERE session_id = ${sessionId}`;

const kindsOf = async (sessionId: string) => (await server.sessions.listAudit(sessionId)).map((r) => r.kind);

async function expectIntactTrail(sessionId: string): Promise<void> {
  const chain = await server.sessions.listAuditChain(sessionId);
  expect(verifyAuditChain(sessionId, chain)).toMatchObject({ ok: true });
  expect(chain).toHaveLength((await server.sessions.load(sessionId))!.auditSeq);
}

beforeAll(async () => {
  evidence("docker", await docker.must(["version", "--format", "client {{.Client.Version}}, server {{.Server.Version}}"]));
  if ((await docker.run(["image", "inspect", IMAGE])).code !== 0) await docker.run(["pull", IMAGE], PULL);
  const image = await docker.must(["image", "inspect", "--format", "{{index .RepoDigests 0}}", IMAGE]);

  const started = await docker.run(
    ["run", "--detach", "--rm", "--env", "POSTGRES_PASSWORD=throwaway", "--publish", "127.0.0.1::5432", "postgres:16-alpine"],
    PULL,
  );
  if (started.code !== 0) throw new Error(`no database: ${started.stderr}`);
  databaseId = started.stdout.trim();
  const address = (await docker.must(["port", databaseId, "5432/tcp"])).split("\n")[0];
  const network = "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{.Gateway}}{{end}}";
  [databaseIp = "", gateway = ""] = (await docker.must(["inspect", "--format", network, databaseId])).split(" ");

  config = {
    databaseUrl: `postgres://postgres:throwaway@${address}/postgres`,
    image,
    installationId: `it-${randomUUID()}`,
    keys: newKeys(),
    lease: LEASE,
  };
  server = startServer(config);
  await until("the database answers", () => server.sql`SELECT 1`.then(() => true, () => false));
  // two at once, as when two servers start together
  await Promise.all([ensureServerSchema(server.sql), ensureServerSchema(anotherServer().sql)]);
  evidence("sandbox image", image);
});

// the database takes a hundred connections and no more
afterEach(async () => {
  for (const other of others.splice(0)) await other.stop().catch(() => undefined);
});

afterAll(async () => {
  for (const { workerId } of (await server?.sandboxes.list().catch(() => [])) ?? []) {
    await server.sandboxes.remove(workerId).catch(() => undefined);
  }
  await server?.stop().catch(() => undefined);
  // only the volumes of the sessions made above
  if (config) for (const id of sessionIds) await docker.run(["volume", "rm", volumeOf(config.image, id)]);
  if (databaseId) await docker.run(["rm", "--force", "--volumes", databaseId]);
});

describe("a real container", () => {
  it("cannot reach the host, the Docker socket, the database or any network", async () => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    const folder = await mkdtemp(join(tmpdir(), "liestro-host-"));
    const hostFile = join(folder, "host-secret");
    await writeFile(hostFile, "only on the host");
    let hostConnections = 0;
    const listener = createServer((socket) => {
      hostConnections += 1;
      socket.end();
    });

    try {
      // the address containers know the host by
      await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, gateway, resolve));
      const address = listener.address();
      const hostPort = typeof address === "object" && address ? address.port : 0;
      await new Promise<void>((resolve, reject) => {
        const socket = tcpConnect(hostPort, gateway);
        socket.once("error", reject);
        socket.once("connect", () => {
          socket.end();
          resolve();
        });
      });
      await until("the listener has seen the test itself", async () => hostConnections === 1);

      // the same probe from an ordinary container does get through, so a "blocked" below means something
      const control = await docker.run(["run", "--rm", config.image, "nc", "-z", "-w", "3", databaseIp, "5432"]);
      expect(control.code).toBe(0);

      const reach = (name: string, host: string, port: number) =>
        `nc -z -w 3 ${host} ${port} 2>/dev/null && echo ${name}=open || echo ${name}=blocked`;
      const present = (name: string, path: string) => `[ -e ${path} ] && echo ${name}=present || echo ${name}=absent`;
      const probe = script(
        [
          "echo uid=$(id -u)",
          "echo gid=$(id -g)",
          ...["CapEff", "CapPrm", "CapBnd", "NoNewPrivs", "Seccomp"].map(
            (field) => `echo ${field}=$(grep "^${field}:" /proc/self/status | tr -s '\\t ' ' ' | cut -d ' ' -f 2)`,
          ),
          "echo routes=$(tail -n +2 /proc/net/route | wc -l)",
          "echo processes=$(ls -d /proc/[0-9]* | wc -l)",
          "echo memory=$(cat /sys/fs/cgroup/memory.max)",
          "echo pids=$(cat /sys/fs/cgroup/pids.max)",
          "echo secrets=$(env | grep -ciE 'postgres|password|token|secret')",
          "touch /probe 2>/dev/null && echo root=writable || echo root=read-only",
          "touch /workspace/probe && echo workspace=writable || echo workspace=read-only",
          "mount -t tmpfs none /mnt 2>/dev/null && echo mount=allowed || echo mount=refused",
          present("socket", "/var/run/docker.sock"),
          present("hostfile", hostFile),
          reach("database", databaseIp, 5432),
          reach("host", gateway, hostPort),
          reach("metadata", "169.254.169.254", 80),
          reach("internet", "1.1.1.1", 443),
          "nslookup example.com >/dev/null 2>&1 && echo dns=open || echo dns=blocked",
        ].join("\n"),
      );
      await people.ready("probe", writing("probe"));
      expect(await server.run(sessionId, "probe", probe)).toBe("ok");

      const lines = (server.outputs.get("probe") ?? "").trim().split("\n");
      const seen = Object.fromEntries(lines.map((line) => line.split("=")));
      evidence("inside the sandbox", seen);
      expect(seen).toMatchObject({
        uid: "10001",
        gid: "10001",
        CapEff: "0000000000000000",
        CapPrm: "0000000000000000",
        CapBnd: "0000000000000000",
        NoNewPrivs: "1",
        Seccomp: "2",
        routes: "0",
        memory: String(2_048 * 1_024 * 1_024),
        pids: "256",
        secrets: "0",
        root: "read-only",
        workspace: "writable",
        mount: "refused",
        socket: "absent",
        hostfile: "absent",
        database: "blocked",
        host: "blocked",
        metadata: "blocked",
        internet: "blocked",
        dns: "blocked",
      });
      expect(Number(seen.processes)).toBeLessThan(20);
      expect(hostConnections).toBe(1);
      expect(await server.sandboxes.list()).toEqual([]);
    } finally {
      listener.close();
      await rm(folder, { recursive: true });
    }
  });

  it("keeps a session's files for its next task and from every other session", async () => {
    const [mine, other] = [newSession(), newSession()];
    const [me, them] = [await openFor(server, mine), await openFor(server, other)];
    await me.ready("write", writing("note"));
    await me.submit("read", { kind: "file.read", path: "note" });
    await them.submit("peek", { kind: "file.read", path: "note" });
    expect(await server.run(mine, "write", script("echo hello > /workspace/note"))).toBe("ok");
    expect(await server.run(mine, "read", script("cat /workspace/note"))).toBe("ok");
    await server.run(other, "peek", script("cat /workspace/note"));
    expect(server.outputs.get("read")).toBe("hello\n");
    expect(server.outputs.has("peek")).toBe(false);
    expect((await server.task(other, "peek"))?.status).toBe("failed");
  });
});

describe("several workers", () => {
  it("run one task once when they all pick it up together", async () => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    await people.ready("t", writing("count"));
    const servers = [1, 2, 3, 4].map(() => anotherServer());
    const answers = await Promise.all(servers.map((s) => s.run(sessionId, "t", script("echo run >> /workspace/count"))));
    evidence("answers of four workers", answers);
    expect(answers.filter((a) => a === "ok")).toHaveLength(1);
    expect(await readFile(sessionId, "count")).toBe("run\n");
    expect(await claimsOf(sessionId)).toHaveLength(1);
    await expectIntactTrail(sessionId);
  });

  it("are given one claim by the database, whatever they were told before", async () => {
    const ledgers = [1, 2, 3, 4].map(() => anotherServer().ledger);
    const base = { sessionId: newSession(), taskId: "t", workerId: "w", subjects: [] };
    const race = (claim: (i: number) => ExecutionClaim) =>
      Promise.all(Array.from({ length: 20 }, (_, i) => ledgers[i % 4]!.open(claim(i), 60_000)));
    const reasons = (results: Awaited<ReturnType<typeof race>>) => results.flatMap((r) => (r.ok ? [] : [r.reason]));

    // one idempotency key
    const actionId = randomUUID();
    const sameKey = await race(() => ({ ...base, actionId, grantId: randomUUID() }));
    expect(sameKey.filter((r) => r.ok)).toHaveLength(1);
    expect(new Set(reasons(sameKey))).toEqual(new Set(["used"]));

    // twenty different actions on one resource
    const grants = Array.from({ length: 20 }, () => randomUUID());
    const resource = randomUUID();
    const sameThing = await race((i) => ({ ...base, resource, actionId: randomUUID(), grantId: grants[i]! }));
    expect(sameThing.filter((r) => r.ok)).toHaveLength(1);
    expect(new Set(reasons(sameThing))).toEqual(new Set(["busy"]));

    // spending what was won, all at once
    const won = sameThing.findIndex((r) => r.ok);
    const spent = await Promise.all(Array.from({ length: 20 }, (_, i) => ledgers[i % 4]!.redeem(grants[won]!)));
    expect(spent.filter((a) => a === "ok")).toHaveLength(1);

    // the resource is free again once the first holder is settled, and the token only goes up
    await ledgers[0]!.end(grants[won]!);
    const next = { ...base, resource, actionId: randomUUID(), grantId: randomUUID() };
    expect(await ledgers[1]!.open(next, 60_000)).toEqual({ ok: false, reason: "busy" });
    await ledgers[0]!.settle(grants[won]!);
    const second = await ledgers[1]!.open(next, 60_000);
    const first = sameThing[won]!;
    if (!first.ok || !second.ok) throw new Error("no claim");
    expect(second.fence).toBeGreaterThan(first.fence);
  });
});

describe("after a restart", () => {
  it("an action that was carried out stays carried out", async () => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    await people.ready("t", writing("count"));
    const append = script("echo run >> /workspace/count");
    const before = startServer(config);
    expect(await before.run(sessionId, "t", append)).toBe("ok");
    await before.stop();

    const after = anotherServer();
    expect(await after.run(sessionId, "t", append)).toBe("wrong_task_status");
    const [claim] = await claimsOf(sessionId);
    const again = {
      actionId: String(claim?.action_id), grantId: randomUUID(), sessionId, taskId: "t", workerId: "w", subjects: [],
    };
    expect(await after.ledger.open(again, 60_000)).toEqual({ ok: false, reason: "used" });
    expect(await after.ledger.redeem(String(claim?.grant_id))).toBe("used");
    expect(await readFile(sessionId, "count")).toBe("run\n");
    await expectIntactTrail(sessionId);
  });
});

describe("withdrawn access", () => {
  const subjects: [string, (sessionId: string, ownerId: string) => RevocationSubject][] = [
    ["the person", (_s, userId) => ({ kind: "user", userId })],
    ["the device that approved it", (_s, userId) => ({ kind: "device", userId, deviceId: "phone" })],
    ["the session", (sessionId) => ({ kind: "session", sessionId })],
    ["the agent that asked for it", (sessionId) => ({ kind: "agent", sessionId, agentId: "agent" })],
  ];

  it.each(subjects)("stops a task that was approved and has not run: %s", async (_name, subjectOf) => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    await people.ready("waiting", writing("a"));
    await people.ready("started", writing("b"));

    // one more step for the second one: started, and holding a grant nobody has used
    const sandbox = await server.sandboxes.open(sessionId, NEVER_ENDS);
    await people.send(people.system, { type: "task.start", taskId: "started" });
    const issued = await server.authority.issue({ sessionId, taskId: "started", isolation: sandbox.isolation });
    if (!issued.ok) throw new Error(issued.code);

    const subject = subjectOf(sessionId, people.ownerId);
    const { ledger, sessions, clock } = server;
    const revoked = await revokeAccess({ ledger, sessions, clock, system: people.system }, subject, people.owner);
    expect(revoked).toEqual({ ok: true, sessions: [sessionId], pending: [] });

    // another process, which was told nothing
    const other = anotherServer();
    expect(await other.ledger.redeem(issued.grant.claims.grantId)).toBe("revoked");
    const outcome = await sandbox.execute((await sandboxTask(sessionId, "started"))!, issued.grant);
    expect(outcome.ok).toBe(false);
    expect(await other.run(sessionId, "waiting", script("echo ran > /workspace/ran"))).not.toBe("ok");
    expect((await server.task(sessionId, "waiting"))?.status).toBe("cancelled");
    expect(await readFile(sessionId, "ran")).toBeUndefined();
    expect(await readFile(sessionId, "begun")).toBeUndefined();

    expect(await kindsOf(sessionId)).toContain("access.revoked");
    await expectIntactTrail(sessionId);
    // an identity handed out before the withdrawal is as good as none
    const withdrawn = subject.kind === "agent" ? people.agent : subject.kind === "session" ? undefined : people.owner;
    if (withdrawn) {
      const answer = await dispatch(sessions, sessionId, { type: "session.pause" }, { now: clock(), actor: withdrawn });
      expect(answer).toEqual({ ok: false, code: "identity_revoked" });
    }
  });

  /** The executor takes a running task; what it was before the withdrawal is what a stale caller has. */
  async function sandboxTask(sessionId: string, taskId: string) {
    const task = await server.task(sessionId, taskId);
    return task && { ...task, status: "running" as const };
  }

  it("stops a task that is running, and its container with it", async () => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    await people.ready("t", writing("begun"));
    const runner = anotherServer();
    const running = runner.run(sessionId, "t", NEVER_ENDS);
    const workerId = await begunWorker(sessionId);
    const [claim] = await claimsOf(sessionId);
    const grantId = String(claim?.grant_id);
    expect(await server.ledger.access(grantId)).toBe("ok");

    const asked = Date.now();
    const { ledger, sessions, clock } = server;
    const subject: RevocationSubject = { kind: "agent", sessionId, agentId: "agent" };
    await revokeAccess({ ledger, sessions, clock, system: people.system }, subject, people.owner);
    // what it may touch is out of reach at once, before it was stopped
    expect(await server.ledger.access(grantId)).toBe("revoked");
    expect(await server.ledger.lend(grantId)).toBe(false);

    expect(await running).not.toBe("ok");
    const tookMs = Date.now() - asked;
    evidence("a running task was stopped after (ms)", tookMs);
    expect(tookMs).toBeLessThan(20_000);
    expect(await containerExists(workerId)).toBe(false);
    expect(await server.task(sessionId, "t")).toMatchObject({ status: "cancelled", outcomeUnknown: true });
    expect(runner.outputs.size).toBe(0);
    expect(await kindsOf(sessionId)).toContain("access.revoked");
    await expectIntactTrail(sessionId);
  });
});

describe("a runner that is killed", () => {
  it("leaves a task that ends as unknown, is cleaned up after and is not repeated", async () => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    const action = writing("begun");
    await people.ready("t", action);
    const auditBefore = (await server.sessions.listAudit(sessionId)).length;

    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./worker-process.ts", import.meta.url))], {
      env: { ...process.env, LIESTRO_IT_JOB: JSON.stringify({ config, sessionId, taskId: "t" }) },
      stdio: "inherit",
    });
    const exited = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    let workerId = "";
    try {
      workerId = await begunWorker(sessionId);
    } finally {
      child.kill("SIGKILL");
    }
    expect(await exited).toBe("SIGKILL");

    // nobody is looking after it any more, and it is still there
    expect(await containerExists(workerId)).toBe(true);
    expect((await server.task(sessionId, "t"))?.status).toBe("running");

    await sleep(LEASE.ttlMs + 1_000);
    const { ledger, sessions, sandboxes, clock } = server;
    const clean = () => reconcile({ sessions, ledger, clock, containers: sandboxes, system: people.system, graceMs: 1_000 });
    // two servers clean up at the same time
    const reports = await Promise.all([clean(), clean()]);
    evidence("two reconcilers", reports);
    expect(reports.flatMap((r) => r.failures)).toEqual([]);
    expect(reports.flatMap((r) => r.unknown)).toEqual([`${sessionId}/t`]);

    expect(await containerExists(workerId)).toBe(false);
    expect(await server.task(sessionId, "t")).toMatchObject({ status: "unknown", outcomeUnknown: true });
    expect((await clean()).unknown).toEqual([]);

    // not again: not the same task, not the same action from the agent, not the same claim
    expect(await server.run(sessionId, "t", NEVER_ENDS)).toBe("wrong_task_status");
    expect(await people.submit("again", action)).toBe("outcome_unknown");
    expect(await readFile(sessionId, "begun")).toBe("begun\n");
    expect(await claimsOf(sessionId)).toHaveLength(1);

    // the files are still there (read above), and so is every record
    expect((await sessions.listAudit(sessionId)).length).toBeGreaterThan(auditBefore);
    await expectIntactTrail(sessionId);
  });

  it("leaves a container without a task, which is removed, and one in use is not", async () => {
    const [idle, busy] = [newSession(), newSession()];
    await openFor(server, idle);
    const people = await openFor(server, busy);
    const orphan = await server.sandboxes.open(idle, NEVER_ENDS);
    await people.ready("t", writing("begun"));
    const running = anotherServer().run(busy, "t", NEVER_ENDS);
    const workerId = await begunWorker(busy);
    await sleep(1_500);

    const { ledger, sessions, sandboxes, clock } = server;
    const report = await reconcile({ sessions, ledger, clock, containers: sandboxes, system: people.system, graceMs: 1_000 });
    expect(report.failures).toEqual([]);
    expect(report.orphans).toContain(orphan.workerId);
    expect(await containerExists(orphan.workerId)).toBe(false);
    expect(await containerExists(workerId)).toBe(true);

    await sandboxes.remove(workerId);
    expect(await running).toBe("ok"); // the ending was saved, and says that nobody knows
    expect(await server.task(busy, "t")).toMatchObject({ status: "failed", outcomeUnknown: true });
  });
});

describe("an outcome nobody knows", () => {
  it("is not repeated by the agent after a tool broke off half way", async () => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    const action = writing("count");
    await people.ready("t", action);
    await server.run(sessionId, "t", script("echo run >> /workspace/count; exit 3"));
    expect(await server.task(sessionId, "t")).toMatchObject({ status: "failed", outcomeUnknown: true });
    expect(await people.submit("again", action)).toBe("outcome_unknown");
    expect(await readFile(sessionId, "count")).toBe("run\n");
  });
});

describe("without Docker", () => {
  it.each([
    ["a daemon that does not answer", new DockerCli({ host: "unix:///nonexistent/docker.sock" })],
    ["no docker command", new DockerCli({ bin: "/nonexistent/docker" })],
  ])("nothing runs and nothing takes its place: %s", async (_name, broken) => {
    const sessionId = newSession();
    const people = await openFor(server, sessionId);
    await people.ready("t", writing("a"));
    const cut = anotherServer(broken);
    expect(await cut.run(sessionId, "t", script("echo ran"))).toBe("sandbox_unavailable");

    expect((await server.task(sessionId, "t"))?.status).toBe("queued");
    expect(await claimsOf(sessionId)).toHaveLength(0);
    expect(cut.outputs.size).toBe(0);
    expect((await server.sessions.listAudit(sessionId)).at(-1)).toMatchObject({
      kind: "command.refused",
      detail: { code: "sandbox_unavailable", taskId: "t" },
    });
  });

  it("nothing is called cleaned up", async () => {
    const people = await openFor(server, newSession());
    const { ledger, sessions, clock } = server;
    const containers = anotherServer(new DockerCli({ host: "unix:///nonexistent/docker.sock" })).sandboxes;
    const report = await reconcile({ sessions, ledger, clock, containers, system: people.system });
    expect(report.failures.some((f) => f.startsWith("containers:"))).toBe(true);
  });
});
