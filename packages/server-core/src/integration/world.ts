import { createSecretKey, randomBytes } from "node:crypto";
import {
  BwrapSandboxHost,
  ExecutionAuthority,
  InMemoryGrantLedger,
  InMemorySessionStore,
  authenticate,
  dispatch,
  openSession,
  runInSandbox,
  signIdentity,
  type Actor,
  type IdentityClaims,
  type SandboxHost,
  type SandboxTool,
  type ServerAction,
} from "../index";

export const LEASE = { ttlMs: 6_000, heartbeatMs: 500 };

/** Plain JSON, to hand to a process of its own. */
export type WorldConfig = { stateDir: string; installationId: string; bin?: string };

/**
 * A server with real identities, approvals and grants and real bubblewrap workers. Its sessions
 * and claims are in memory: what Postgres adds is tried in `@particle/persistence`.
 */
export function createWorld(config: WorldConfig) {
  const newKey = () => createSecretKey(randomBytes(32));
  const keys = { user: newKey(), agent: newKey(), system: newKey(), worker: newKey() };
  const isolationKey = newKey();
  const clock = () => new Date().toISOString();
  const store = new InMemorySessionStore();
  const ledger = new InMemoryGrantLedger();
  const authority = new ExecutionAuthority({ grantKey: newKey(), isolationKey, ledger, sessions: store, clock, lease: LEASE });

  const login = (kind: IdentityClaims["kind"], id: string, more: Partial<IdentityClaims> = {}) => {
    const issuedAt = clock();
    const expiresAt = new Date(Date.parse(issuedAt) + 60 * 60 * 1_000).toISOString();
    const signed = signIdentity({ kind, id, credentialId: `${kind}-${id}`, issuedAt, expiresAt, ...more }, keys);
    return authenticate(signed, { keys, isRevoked: (_id, subjects) => ledger.isRevoked(subjects) }, clock());
  };
  const actor = async (kind: "user" | "agent" | "system", id: string, more?: Partial<IdentityClaims>): Promise<Actor> => {
    const result = await login(kind, id, more);
    if (!result.ok || result.kind !== "actor") throw new Error(`${kind} ${id} could not log in`);
    return result.actor;
  };
  const identityFor = async (workerId: string, sessionId: string) => {
    const result = await login("worker", workerId, { sessionId });
    if (!result.ok || result.kind !== "worker") throw new Error(`${workerId} could not log in`);
    return result.worker;
  };

  const outputs = new Map<string, string>();
  const sandboxes = new BwrapSandboxHost({
    ...config,
    isolationKey,
    authority,
    identityFor,
    clock,
    saveOutput: async (task, text) => {
      outputs.set(task.id, text);
      return `output-${task.id}`;
    },
  });

  return {
    store, ledger, authority, sandboxes, outputs, clock, actor, isolationKey, identityFor,
    task: async (sessionId: string, taskId: string) => (await store.load(sessionId))?.tasks.find((t) => t.id === taskId),
    run: async (sessionId: string, taskId: string, tool: SandboxTool, host: SandboxHost = sandboxes): Promise<string> => {
      const system = await actor("system", "runner");
      const result = await runInSandbox(store, host, tool, sessionId, taskId, { clock, actor: system });
      return result.ok ? "ok" : result.code;
    },
    /** A session with its people, and a way to submit a task that its owner approved. */
    openFor: async (sessionId: string, ownerId = `owner-${sessionId}`) => {
      const owner = await actor("user", ownerId, { deviceId: "phone" });
      const agent = await actor("agent", "agent", { sessionId });
      const system = await actor("system", "runner");
      await openSession(store, { sessionId, autonomyLevel: 2 }, { now: clock(), actor: owner });
      const send = async (by: Actor, command: unknown): Promise<string> => {
        const result = await dispatch(store, sessionId, command, { now: clock(), actor: by });
        return result.ok ? "ok" : result.code;
      };
      await send(system, { type: "session.ready" });
      const ready = async (taskId: string, action: ServerAction) => {
        const submitted = await send(agent, { type: "task.submit", taskId, action, reasonSummary: "integration test" });
        const approved = await send(owner, { type: "approval.approve", taskId });
        if (submitted !== "ok" || approved !== "ok") throw new Error(`${taskId} is not ready: ${submitted}, ${approved}`);
      };
      return { owner, agent, system, send, ready };
    },
  };
}

export const writing = (path: string): ServerAction => ({ kind: "file.write", path, text: "x" });

/** Runs a script of the test's own. The action only decides how risky it is. */
export const script = (body: string): SandboxTool => ({
  name: "it-script",
  handles: ["file.read", "file.write"],
  argv: () => ["bash", "-c", body],
});

/** Leaves a mark that it began, and then does not end. */
export const NEVER_ENDS = script("echo begun > /workspace/begun; sleep 600");

export async function until(what: string, check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`gave up waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
