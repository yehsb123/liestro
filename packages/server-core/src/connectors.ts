import { z } from "zod";
import { sameAction } from "./actions";
import type { RefusalCode } from "./commands";
import { requestFor, type ConnectorRequest } from "./connector-calls";
import { recordRefusal, runTask, type DispatchResult, type RunHost } from "./dispatch";
import { applyCommand } from "./engine";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";
import type { WorkerIdentity } from "./identity";
import type { IsolationProof } from "./isolation-proof";
import type { RunningTask, SessionStore, TaskExecutor, TaskOutcome } from "./ports";
import type { SecretBroker, SecretValue } from "./secrets";
import { SessionState } from "./state";

/** The name a secret's scope has to give under `tools` to be lent to a connector. */
export const CONNECTOR_TOOL = "connector";

export const ConnectorAnswer = z.object({ status: z.number().int().min(100).max(599), body: z.string().max(900_000) }).strict();
export type ConnectorAnswer = z.infer<typeof ConnectorAnswer>;

/**
 * What sends the request from inside an isolated worker, through the egress proxy. It adds the
 * token as a bearer token, follows no redirect and logs neither. `BwrapConnectorHost` has one.
 */
export interface ConnectorTransport {
  send(request: ConnectorRequest, token: SecretValue): Promise<unknown>;
}

/** One worker for one call. `isolation` has to name `CONNECTOR_TOOL` as its tool. */
export type OpenConnector = {
  transport: ConnectorTransport;
  worker: { authority: ExecutionAuthority; identity: WorkerIdentity; isolation: IsolationProof };
  /** Resolves only when nothing of the worker is running any more. May be called more than once. */
  close(): Promise<void>;
};

export interface ConnectorHost {
  /** Rejects when there is no isolated worker with a proxy to be had. */
  open(sessionId: string): Promise<OpenConnector>;
}

export type ConnectorDeps = {
  connectors: ConnectorHost;
  secrets: SecretBroker;
  /** keeps what the service answered; the text is from outside and not to be trusted */
  saveOutput: (task: RunningTask, text: string, sessionId: string) => Promise<string | undefined>;
  /**
   * Turns a saved secret into the token for a service, for sign-ins that keep something else than the
   * token; see `GoogleSignIn`. Undefined means that there is none and that nothing is to be sent.
   */
  tokenFor?: (origin: string, saved: SecretValue) => Promise<SecretValue | undefined>;
};

/**
 * Carry out one approved `connector.call`. A task that may not start is refused before any worker is
 * opened, as in `runInBrowser`. The token goes from the broker to the transport and nowhere else.
 */
export async function runConnector(
  store: SessionStore,
  deps: ConnectorDeps,
  sessionId: string,
  taskId: string,
  host: RunHost & { authority: ExecutionAuthority },
): Promise<DispatchResult> {
  const context = () => ({ now: host.clock(), actor: host.actor });
  const refuse = (code: RefusalCode) => recordRefusal(store, sessionId, code, { command: "task.start", taskId }, context());
  let opened: OpenConnector | undefined;
  try {
    const loaded = await store.load(sessionId);
    if (!loaded) return { ok: false, code: "session_not_found" };
    // only tried out: what starts the task, and saves that it did, is `runTask`
    const trial = applyCommand(SessionState.parse(loaded), { type: "task.start", taskId }, context());
    if (!trial.ok) return await refuse(trial.code);

    const connector = await deps.connectors.open(sessionId).catch(() => undefined);
    if (!connector) return await refuse("sandbox_unavailable");
    opened = connector;
    const executor: TaskExecutor = {
      handles: ["connector.call"],
      isolation: connector.worker.isolation,
      execute: async (task, grant) => {
        try {
          return await call(deps, connector, sessionId, task, grant);
        } finally {
          // when this fails the outcome does not count, because something may still be running in there
          await connector.close();
        }
      },
      cancel: () => connector.close(),
    };
    return await runTask(store, executor, sessionId, taskId, host);
  } catch {
    return { ok: false, code: "check_failed" };
  } finally {
    // for a task that never started
    await opened?.close().catch(() => undefined);
  }
}

async function call(
  { secrets, saveOutput, tokenFor = async (_origin, saved) => saved }: ConnectorDeps,
  { transport, worker }: OpenConnector,
  sessionId: string,
  task: RunningTask,
  grant: ExecutionGrant | undefined,
): Promise<TaskOutcome> {
  const redeemed = await worker.authority.redeem(grant, worker.identity);
  if (!redeemed.ok) return { ok: false, message: `nothing was sent, the call was refused: ${redeemed.code}` };
  const { action } = redeemed.task;
  if (action.kind !== "connector.call" || redeemed.claims.tool !== CONNECTOR_TOOL || !sameAction(action, task.action)) {
    return { ok: false, message: "nothing was sent, the call was refused: grant_invalid" };
  }

  const request = requestFor(action.call);
  let raw: unknown;
  const lending = { sessionId, taskId: task.id, origin: request.origin, grant, worker: worker.identity };
  let signedOut = false;
  const used = await secrets.use(lending, async (saved) => {
    const token = await tokenFor(request.origin, saved);
    if (!token) {
      signedOut = true;
      return false;
    }
    try {
      raw = await transport.send(request, token);
    } finally {
      token.clear();
    }
    return true;
  });
  if (signedOut) return { ok: false, message: "nothing was sent: signing in to the service failed, sign in again" };
  if (!used.ok) {
    const message = `the service was not reached: ${used.code}`;
    // the one refusal that comes after the transport had the request in its hands
    return used.code === "entry_failed" ? { ok: false, message, unknown: true } : { ok: false, message };
  }

  const answer = ConnectorAnswer.safeParse(raw);
  if (!answer.success) return { ok: false, message: "the service gave an unreadable answer", unknown: true };
  const { status, body } = answer.data;
  // a 4xx turned the request down; after anything else nobody knows whether it took effect
  if (status >= 400 && status < 500) return { ok: false, message: `the service refused with ${status}` };
  if (status < 200 || status > 299) return { ok: false, message: `the service failed with ${status}`, unknown: true };

  const allowed = await worker.authority.access(grant, worker.identity);
  if (!allowed.ok) return { ok: false, message: `the answer was not kept: ${allowed.code}`, unknown: true };
  const outputRef = await saveOutput(task, body, sessionId);
  return { ok: true, ...(outputRef !== undefined ? { outputRef } : {}) };
}
