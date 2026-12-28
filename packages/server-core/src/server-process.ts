import { BROWSER_ACTIONS, runInBrowser, type BrowserHost } from "./browser-plugin";
import { runConnector, type ConnectorDeps, type ConnectorHost } from "./connectors";
import { recordRefusal, type DispatchResult } from "./dispatch";
import { runInSandbox, type SandboxTool } from "./docker-sandbox";
import type { GrantLedger } from "./grant-ledger";
import type { SessionStore } from "./ports";
import { reconcile } from "./reconcile";
import {
  SandboxUnavailable,
  selectSandbox,
  type SandboxCandidate,
  type SandboxHost,
  type SandboxKind,
  type SandboxPreference,
} from "./sandbox";
import type { SecretBroker } from "./secrets";
import type { Actor } from "./state";
import { SurfaceLocks, surfaceOf } from "./surface-locks";

const DEFAULT_RECONCILE_MS = 60_000;
/** Together less than the ten seconds a container has between SIGTERM and SIGKILL. */
const DEFAULT_DRAIN_MS = 4_000;
const DEFAULT_CLOSE_MS = 4_000;
/** Longer than a heartbeat, which is when a runner notices that its task was cancelled. */
const DEFAULT_SETTLE_MS = 45_000;

export type ServerDeps = {
  preference: SandboxPreference;
  candidates: readonly SandboxCandidate[];
  sessions: SessionStore;
  ledger: GrantLedger;
  tools: readonly SandboxTool[];
  /** without it every browser task is refused */
  browsers?: BrowserHost;
  /** The sandbox whose workers the browsers are, as for `connectors`. */
  browserSandbox?: SandboxKind;
  /** The desktops people watch. Whoever shows them ends them, so they are only left alone here. */
  desktops?: { keptWorkers(): readonly string[] };
  /** without it, or without `secrets`, every call to a service outside is refused */
  connectors?: {
    host: ConnectorHost;
    saveOutput: ConnectorDeps["saveOutput"];
    tokenFor?: ConnectorDeps["tokenFor"];
    /**
     * The sandbox whose workers these are. With another one chosen every call is refused, because
     * that one could not clear away what is left of them.
     */
    sandbox?: SandboxKind;
  };
  secrets?: SecretBroker;
  /** Give `DesktopSharing` the same one, or a person and an agent use one desktop at once. */
  locks?: SurfaceLocks;
  /** The server's own identity. Asked for each time, because identities run out. */
  system: () => Promise<Actor>;
  clock: () => string;
  /** for whoever runs the server; it is never given what a task read or wrote */
  say: (line: string) => void;
  reconcileEveryMs?: number;
  /** how long running tasks may still finish by themselves when the server stops */
  drainMs?: number;
  /** how long their workers may take to go after that */
  closeMs?: number;
};

export type RunningServer = {
  readonly sandbox: SandboxKind;
  /** Run one queued task in a worker of its own. */
  run(sessionId: string, taskId: string): Promise<DispatchResult>;
  /**
   * Resolves when no task of these sessions has a worker any more and no browser waits for their next
   * one. Rejects when that takes too long.
   */
  settled(sessionIds: readonly string[], timeoutMs?: number): Promise<void>;
  /**
   * Take on nothing new, let running tasks finish for a moment, then end their workers. Rejects
   * when some would not go; the next server to start clears those away.
   */
  stop(): Promise<void>;
};

type Worker = { close(): Promise<void> };
type Hold = <T extends Worker>(opening: Promise<T>) => Promise<T>;

/**
 * The same store, which is told once why a task cannot start and not again at every sweep. The pump
 * tries a queued task for as long as it is queued, because its worker may come back, and a read has no
 * approval that would lapse and end that. Another reason is written down, and so is the same one after
 * a restart.
 */
function withoutRepeats(store: SessionStore): SessionStore {
  const told = new Map<string, Set<unknown>>();
  return {
    load: (sessionId) => store.load(sessionId),
    listAudit: (sessionId) => store.listAudit(sessionId),
    listAuditChain: (sessionId) => store.listAuditChain(sessionId),
    list: (filter) => store.list(filter),
    commit: async (change) => {
      const [record, ...more] = change.audit;
      const { command, taskId, code } = record?.detail ?? {};
      const key = JSON.stringify([change.state.session.id, taskId]);
      const refusal = more.length === 0 && record?.kind === "command.refused" && command === "task.start";
      // nothing is lost by not saving it: a refusal changes no more than the number of the last record
      if (refusal && told.get(key)?.has(code)) return true;
      const saved = await store.commit(change);
      if (saved && refusal) told.set(key, (told.get(key) ?? new Set()).add(code));
      else if (saved && record?.kind === "task.status_changed") told.delete(key);
      return saved;
    },
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Start a server. It rejects, and nothing is run, when there is no sandbox or when what an earlier
 * server left behind could not be cleared away. The way in from outside is `createApiHandler`.
 */
export async function startServer(deps: ServerDeps): Promise<RunningServer> {
  const { sessions, ledger, tools, secrets, locks = new SurfaceLocks(), clock, say } = deps;
  const { reconcileEveryMs = DEFAULT_RECONCILE_MS, drainMs = DEFAULT_DRAIN_MS, closeMs = DEFAULT_CLOSE_MS } = deps;

  const { kind: sandbox, host, passedOver } = await selectSandbox(deps.preference, deps.candidates);
  for (const { kind, reason } of passedOver) say(`${kind} was passed over: ${reason}`);
  const outside = deps.connectors?.sandbox === undefined || deps.connectors.sandbox === sandbox ? deps.connectors : undefined;
  if (deps.connectors && !outside) say(`calls to services outside are refused: they need ${deps.connectors.sandbox}`);
  const browsers = deps.browserSandbox === undefined || deps.browserSandbox === sandbox ? deps.browsers : undefined;
  if (deps.browsers && !browsers) say(`browser tasks are refused: they need ${deps.browserSandbox}`);

  const named = new Set<string>();
  const cleanUp = async (): Promise<string[]> => {
    const kept = () => [...(browsers?.keptWorkers?.() ?? []), ...(deps.desktops?.keptWorkers() ?? [])];
    const { failures, unknown, orphans } = await reconcile({ sessions, ledger, clock, containers: host, system: await deps.system(), kept });
    if (unknown.length > 0) say(`tasks with an unknown outcome: ${unknown.join(", ")}`);
    if (orphans.length > 0) say(`forgotten workers removed: ${orphans.join(", ")}`);
    const unreadable = ((await host.unreadable?.()) ?? []).filter((workerId) => !named.has(workerId));
    if (unreadable.length > 0) say(`workers that cannot be cleared away, their records cannot be read: ${unreadable.join(", ")}`);
    for (const workerId of unreadable) named.add(workerId);
    return failures;
  };
  const failures = await cleanUp();
  if (failures.length > 0) throw new Error(`the server did not start, it could not clean up: ${failures.join("; ")}`);

  let stopped: Promise<void> | undefined;
  let closing = false;
  let cleaning: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  // one after the other, so that a slow one is not overtaken by the next
  const cleanUpLater = () => {
    timer = setTimeout(() => {
      cleaning = cleanUp()
        .catch((error: unknown) => [messageOf(error)])
        .then((left) => {
          for (const failure of left) say(`could not clean up, trying again: ${failure}`);
          if (!stopped) cleanUpLater();
        });
    }, reconcileEveryMs);
  };
  cleanUpLater();

  /** The tasks being run, each with the workers it has opened. */
  const jobs = new Map<Promise<DispatchResult>, Worker[]>();
  const quiet = withoutRepeats(sessions);
  const sessionOf = new WeakMap<Promise<DispatchResult>, string>();

  const carryOut = async (sessionId: string, taskId: string, hold: Hold): Promise<DispatchResult> => {
    let release: (() => void) | undefined;
    try {
      const run = { clock, actor: await deps.system() };
      const action = (await sessions.load(sessionId))?.tasks.find((t) => t.id === taskId)?.action;
      const surface = action && surfaceOf(action.kind);
      if (surface) {
        release = locks.tryHold(sessionId, surface);
        // before any worker is opened, so the task stays in the queue
        if (!release) {
          const context = { now: clock(), actor: run.actor };
          return await recordRefusal(quiet, sessionId, "resource_busy", { command: "task.start", taskId }, context);
        }
      }
      if (browsers && action && BROWSER_ACTIONS.some((kind) => kind === action.kind)) {
        const held: BrowserHost = { open: (id) => hold(browsers.open(id)) };
        return await runInBrowser(quiet, held, sessionId, taskId, { ...run, authority: host.deps.authority }, secrets);
      }
      if (outside && secrets && action?.kind === "connector.call") {
        const { host: from, saveOutput, tokenFor } = outside;
        const connectors: ConnectorHost = { open: (id) => hold(from.open(id)) };
        const calls: ConnectorDeps = { connectors, secrets, saveOutput, tokenFor };
        return await runConnector(quiet, calls, sessionId, taskId, { ...run, authority: host.deps.authority });
      }
      const tool = action && tools.find((t) => t.handles.includes(action.kind));
      if (!tool) {
        const code = action ? "sandbox_unavailable" : "task_not_found";
        return await recordRefusal(quiet, sessionId, code, { command: "task.start", taskId }, { now: clock(), actor: run.actor });
      }
      const held: SandboxHost = {
        deps: host.deps,
        list: () => host.list(),
        remove: (workerId) => host.remove(workerId),
        open: (id, wanted, ownerId) => hold(host.open(id, wanted, ownerId)),
      };
      return await runInSandbox(quiet, held, tool, sessionId, taskId, run);
    } catch {
      return { ok: false, code: "check_failed" };
    } finally {
      release?.(); // the worker has been closed by now
    }
  };

  const shutDown = async (): Promise<void> => {
    clearTimeout(timer);
    await inTime(drainMs, Promise.all([...jobs.keys(), cleaning]));
    closing = true;
    const ending = [...jobs].map(async ([job, workers]) => {
      await Promise.all(workers.map((worker) => worker.close()));
      await job; // its result is saved by then
    });
    const failed = (error: unknown) => say(`a worker could not be ended: ${messageOf(error)}`);
    let browsersGone = browsers?.closeAll === undefined;
    const kept = browsers?.closeAll?.().then(() => void (browsersGone = true), failed);
    await inTime(closeMs, Promise.all([...ending.map((end) => end.catch(failed)), cleaning, kept]));
    if (jobs.size > 0) throw new Error(`${jobs.size} task(s) had not ended when the server stopped`);
    if (!browsersGone) throw new Error("a browser had not ended when the server stopped");
  };

  return {
    sandbox,
    run: (sessionId, taskId) => {
      if (stopped) return Promise.resolve({ ok: false, code: "sandbox_unavailable" });
      const workers: Worker[] = [];
      const job = carryOut(sessionId, taskId, async (opening) => {
        const worker = await opening;
        if (closing) {
          await worker.close();
          throw new SandboxUnavailable("the server is stopping");
        }
        workers.push(worker);
        return worker;
      });
      jobs.set(job, workers);
      sessionOf.set(job, sessionId);
      void job.finally(() => jobs.delete(job));
      return job;
    },
    settled: async (sessionIds, timeoutMs = DEFAULT_SETTLE_MS) => {
      const theirs = [...jobs.keys()].filter((job) => sessionIds.includes(sessionOf.get(job) ?? ""));
      const ended = Promise.all(theirs).then(() => Promise.all(sessionIds.map((id) => browsers?.endSession?.(id))));
      if (!(await inTime(timeoutMs, ended))) throw new Error("a task of these sessions is still running");
    },
    stop: () => (stopped ??= shutDown()),
  };
}

/** Whether it was done in time. */
async function inTime(ms: number, work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Stop on SIGTERM or Ctrl+C, and exit with 1 when that did not go cleanly. A second one means now. */
export function stopOnSignals(
  server: { stop(): Promise<void> },
  host: { on(signal: "SIGTERM" | "SIGINT", handler: () => void): unknown; exit(code: number): unknown },
  say: (line: string) => void,
): void {
  let asked = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    host.on(signal, () => {
      if (asked) return void host.exit(1);
      asked = true;
      server.stop().then(
        () => host.exit(0),
        (error: unknown) => {
          say(`not stopped cleanly: ${messageOf(error)}`);
          host.exit(1);
        },
      );
    });
  }
}
