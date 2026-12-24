import { createSecretKey, randomBytes } from "node:crypto";
import {
  DockerCli,
  DockerSandboxHost,
  ExecutionAuthority,
  authenticate,
  dispatch,
  openSession,
  runInSandbox,
  signIdentity,
  workerSpec,
  type Actor,
  type IdentityClaims,
  type LeaseTerms,
  type RunningTask,
  type SandboxTool,
  type ServerAction,
} from "@particle/server-core";
import { connect } from "../pg";
import { PgGrantLedger, PgSessionStore } from "../server-store";

const KEY_NAMES = ["user", "agent", "system", "worker", "grant", "isolation"] as const;

/** Everything a server process has to agree on with the others. Plain JSON, to hand to a child. */
export type ServerConfig = {
  databaseUrl: string;
  image: string;
  installationId: string;
  /** made up for one run of the tests */
  keys: Record<(typeof KEY_NAMES)[number], string>;
  lease: LeaseTerms;
};

export const newKeys = (): ServerConfig["keys"] =>
  Object.fromEntries(KEY_NAMES.map((name) => [name, randomBytes(32).toString("hex")])) as ServerConfig["keys"];

/** One server process's view: its own connections, its own objects, and nothing remembered. */
export function startServer(config: ServerConfig, docker = new DockerCli()) {
  const { sql } = connect(config.databaseUrl);
  const sessions = new PgSessionStore(sql);
  const ledger = new PgGrantLedger(sql);
  const clock = () => new Date().toISOString();
  const key = (name: keyof ServerConfig["keys"]) => createSecretKey(Buffer.from(config.keys[name], "hex"));
  const keys = { user: key("user"), agent: key("agent"), system: key("system"), worker: key("worker") };

  const login = async (kind: IdentityClaims["kind"], id: string, more: Partial<IdentityClaims> = {}) => {
    const issuedAt = clock();
    const expiresAt = new Date(Date.parse(issuedAt) + 60 * 60 * 1_000).toISOString();
    const signed = signIdentity({ kind, id, credentialId: `${kind}-${id}`, issuedAt, expiresAt, ...more }, keys);
    const isRevoked = (_credentialId: string, subjects: readonly string[]) => ledger.isRevoked(subjects);
    return authenticate(signed, { keys, isRevoked }, clock());
  };
  const actor = async (kind: "user" | "agent" | "system", id: string, more?: Partial<IdentityClaims>): Promise<Actor> => {
    const result = await login(kind, id, more);
    if (!result.ok || result.kind !== "actor") throw new Error(`${kind} ${id} could not log in`);
    return result.actor;
  };
  const worker = async (workerId: string, sessionId: string) => {
    const result = await login("worker", workerId, { sessionId });
    if (!result.ok || result.kind !== "worker") throw new Error(`${workerId} could not log in`);
    return result.worker;
  };

  const authority = new ExecutionAuthority({
    grantKey: key("grant"),
    isolationKey: key("isolation"),
    ledger,
    sessions,
    clock,
    lease: config.lease,
  });
  const outputs = new Map<string, string>();
  const sandboxes = new DockerSandboxHost({
    docker,
    image: config.image,
    installationId: config.installationId,
    isolationKey: key("isolation"),
    authority,
    identityFor: worker,
    clock,
    saveOutput: async (task: RunningTask, text: string) => {
      outputs.set(task.id, text);
      return `output-${task.id}`;
    },
  });

  return {
    sql, sessions, ledger, authority, sandboxes, outputs, clock, actor, worker, docker,
    task: async (sessionId: string, taskId: string) =>
      (await sessions.load(sessionId))?.tasks.find((t) => t.id === taskId),
    run: async (sessionId: string, taskId: string, tool: SandboxTool): Promise<string> => {
      const system = await actor("system", "runner");
      const result = await runInSandbox(sessions, sandboxes, tool, sessionId, taskId, { clock, actor: system });
      return result.ok ? "ok" : result.code;
    },
    stop: () => sql.end({ timeout: 5 }),
  };
}
export type Server = ReturnType<typeof startServer>;

/** A session with its people. Every one has names of its own, so that a withdrawal stays in its test. */
export async function openFor(server: Server, sessionId: string) {
  const { sessions, clock, actor } = server;
  const ownerId = `owner-${sessionId}`;
  const owner = await actor("user", ownerId, { deviceId: "phone" });
  const agent = await actor("agent", "agent", { sessionId });
  const system = await actor("system", "runner");
  await openSession(sessions, { sessionId, autonomyLevel: 2 }, { now: clock(), actor: owner });
  const send = async (by: Actor, command: unknown): Promise<string> => {
    const result = await dispatch(sessions, sessionId, command, { now: clock(), actor: by });
    return result.ok ? "ok" : result.code;
  };
  await send(system, { type: "session.ready" });
  const submit = (taskId: string, action: ServerAction, by = agent) =>
    send(by, { type: "task.submit", taskId, action, reasonSummary: "integration test" });
  const approve = (taskId: string, by = owner) => send(by, { type: "approval.approve", taskId });
  return {
    ownerId, owner, agent, system, send, submit, approve,
    /** Submitted by the agent and approved by the owner on their phone. */
    ready: async (taskId: string, action: ServerAction) => {
      const answers = [await submit(taskId, action), await approve(taskId)];
      if (answers.some((a) => a !== "ok")) throw new Error(`${taskId} was not approved: ${answers.join(", ")}`);
    },
  };
}

export const writing = (path: string, text = "x"): ServerAction => ({ kind: "file.write", path, text });

/** Runs a script of the test's own in the sandbox. The action only decides how risky it is. */
export const script = (body: string): SandboxTool => ({
  name: "it-script",
  handles: ["file.read", "file.write", "file.delete"],
  argv: () => ["sh", "-c", body],
});

/** Leaves a mark that it began, and then does not end. */
export const NEVER_ENDS = script("echo begun >> /workspace/begun; sleep 600");

/** The volume a session's files are in. */
export function volumeOf(image: string, sessionId: string): string {
  const mount = workerSpec({ profile: "code", image, sessionId }).mounts[0];
  if (mount?.type !== "volume") throw new Error("no volume");
  return mount.volume;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(what: string, check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`gave up waiting until ${what}`);
    await sleep(200);
  }
}
