import { z } from "zod";
import { Identifier, SessionId } from "@particle/contracts";
import { ServerAction, sameAction, type ServerActionKind } from "./actions";
import { findRunningTask } from "./approval";
import type { RefusalCode } from "./commands";
import { recordRefusal, runTask, type DispatchResult, type RunHost } from "./dispatch";
import { applyCommand } from "./engine";
import type { ExecutionAuthority, ExecutionGrant } from "./execution";
import type { WorkerIdentity } from "./identity";
import type { IsolationProof } from "./isolation-proof";
import type { RunningTask, SessionStore, TaskExecutor, TaskOutcome } from "./ports";
import type { SecretBroker, SecretRequest, SecretValue } from "./secrets";
import { SessionState } from "./state";
import { testDoublesAllowed } from "./test-doubles";

/**
 * The contract between the control area and whatever drives the server's browser. The planned
 * driver is Playwright with Chromium; nothing implements this yet.
 */
export const BROWSER_ACTIONS = [
  "browser.read",
  "browser.open",
  "browser.click",
  "browser.fill",
  "browser.fill_credential",
] as const satisfies readonly ServerActionKind[];
const BrowserActionKind = z.enum(BROWSER_ACTIONS);

export const BrowserPluginManifest = z
  .object({
    contract: z.literal(1),
    name: Identifier,
    version: Identifier,
    actions: z.array(BrowserActionKind).min(1),
  })
  .strict();
export type BrowserPluginManifest = z.infer<typeof BrowserPluginManifest>;

export const BrowserRequest = z
  .object({
    sessionId: SessionId,
    taskId: Identifier,
    action: ServerAction.refine((a) => BrowserActionKind.safeParse(a.kind).success, { message: "not a browser action" }),
  })
  .strict();
export type BrowserRequest = z.infer<typeof BrowserRequest>;

/** No free text: a page could write it, and it would be shown to the person as the server's own. */
export const BrowserPluginResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), outputRef: Identifier.optional() }).strict(),
  /** the element is no longer the one that was read, so nothing was pressed or typed */
  z.object({ status: z.literal("element_changed") }).strict(),
  z.object({ status: z.literal("failed"), reason: z.enum(["timeout", "blocked", "refused", "unreachable", "crashed", "unsupported"]) }).strict(),
]);
export type BrowserPluginResult = z.infer<typeof BrowserPluginResult>;

/**
 * A plugin decides nothing. It reads an element again right before acting on it and answers
 * `element_changed` when it differs. It is reached through `BrowserPluginExecutor` only.
 */
export interface BrowserPlugin {
  readonly manifest: BrowserPluginManifest;
  /** the origin of the page in front, as the browser itself reports it */
  currentOrigin(): Promise<string>;
  /** the answer is `unknown` because it comes out of the work area; the executor validates it */
  perform(request: BrowserRequest): Promise<unknown>;
  /** Type a secret, after checking that the page is still at `origin`. It must not be logged. */
  fillSecret(request: BrowserRequest, origin: string, secret: SecretValue): Promise<unknown>;
  cancel(taskId: string): Promise<void>;
}

/** Whether a request may reach a plugin: its task is running, properly approved, and says the same. */
export function authorizeBrowserRequest(
  state: unknown,
  request: unknown,
): { ok: true; request: BrowserRequest; task: RunningTask } | { ok: false; code: RefusalCode } {
  const asked = BrowserRequest.safeParse(request);
  if (!asked.success) return { ok: false, code: "invalid_command" };
  if (state === undefined) return { ok: false, code: "session_not_found" };
  const saved = SessionState.safeParse(state);
  // saved state that breaks its own rules is not something to act on
  if (!saved.success) return { ok: false, code: "approval_tampered" };
  if (saved.data.session.id !== asked.data.sessionId) return { ok: false, code: "session_not_found" };
  const running = findRunningTask(saved.data, asked.data.taskId);
  if (!running.ok) return running;
  if (!sameAction(running.task.action, asked.data.action)) return { ok: false, code: "approval_mismatch" };
  return { ok: true, request: asked.data, task: running.task };
}

/** The isolated worker the browser runs in, and where its grants are redeemed. */
export type BrowserWorker = { authority: ExecutionAuthority; identity: WorkerIdentity; isolation: IsolationProof };

/** Puts a plugin behind the checks, for one session. */
export class BrowserPluginExecutor implements TaskExecutor {
  readonly handles: readonly ServerActionKind[];
  /** tasks already handed to the plugin; one task is one request */
  private readonly sent = new Set<string>();

  constructor(
    private readonly sessionId: string,
    private readonly plugin: BrowserPlugin,
    private readonly store: SessionStore,
    private readonly secrets?: SecretBroker,
    /** without it every request is refused, except in this package's own tests */
    private readonly worker?: BrowserWorker,
  ) {
    this.handles = BrowserPluginManifest.parse(plugin.manifest).actions;
  }

  get isolation(): IsolationProof | undefined {
    return this.worker?.isolation;
  }

  execute(task: RunningTask, grant?: ExecutionGrant): Promise<TaskOutcome> {
    return this.request({ sessionId: this.sessionId, taskId: task.id, action: task.action }, grant);
  }

  /** The way in for every request. It looks the task up again instead of believing the caller. */
  async request(raw: unknown, grant?: ExecutionGrant): Promise<TaskOutcome> {
    const allowed = authorizeBrowserRequest(await this.store.load(this.sessionId), raw);
    if (!allowed.ok) return refused(allowed.code);
    const { request } = allowed;
    if (!this.handles.includes(request.action.kind)) return { ok: false, message: "the browser plugin cannot do this" };
    // checked and noted with nothing awaited in between, so two copies cannot both pass
    if (this.sent.has(request.taskId)) return refused("approval_used");
    this.sent.add(request.taskId);

    const fault = await this.redeem(request, grant);
    if (fault) return refused(fault);

    try {
      if (request.action.kind === "browser.fill_credential") return await this.fillCredential(request, grant);
      return outcomeOf(await this.plugin.perform(request));
    } catch {
      return { ok: false, message: "the browser plugin stopped with an error", unknown: true };
    }
  }

  cancel(taskId: string): Promise<void> {
    return this.plugin.cancel(taskId);
  }

  /** Spend the grant for exactly this request, or say why it cannot be. */
  private async redeem(request: BrowserRequest, grant: ExecutionGrant | undefined): Promise<RefusalCode | undefined> {
    if (!this.worker) return testDoublesAllowed() ? undefined : "executor_not_isolated";
    const redeemed = await this.worker.authority.redeem(grant, this.worker.identity);
    if (!redeemed.ok) return redeemed.code;
    const { claims, task } = redeemed;
    const fits =
      claims.sessionId === request.sessionId &&
      claims.taskId === request.taskId &&
      claims.tool === this.plugin.manifest.name &&
      sameAction(task.action, request.action);
    return fits ? undefined : "grant_invalid";
  }

  private async fillCredential(request: BrowserRequest, grant: ExecutionGrant | undefined): Promise<TaskOutcome> {
    if (!this.secrets) return { ok: false, message: "no secret broker is connected" };
    const origin = await this.plugin.currentOrigin();
    const { sessionId, taskId } = request;
    const lending: SecretRequest = { sessionId, taskId, origin, grant, worker: this.worker?.identity };
    const used = await this.secrets.use(lending, async (secret) => {
      return outcomeOf(await this.plugin.fillSecret(request, origin, secret)).ok;
    });
    if (used.ok) return { ok: true };
    const message = `the credential was not entered: ${used.code}`;
    // the one refusal that comes after the plugin had the secret in its hands
    return used.code === "entry_failed" ? { ok: false, message, unknown: true } : { ok: false, message };
  }
}

/** One browser in a worker of its own, started for one session. */
export type OpenBrowser = {
  plugin: BrowserPlugin;
  worker: BrowserWorker;
  /** Resolves only when nothing of the worker is running any more. May be called more than once. */
  close(): Promise<void>;
  /** Give it back for the session's next task instead of closing it. Only `KeptBrowsers` offers this. */
  release?(): Promise<void>;
  /**
   * Look at the same worker again and hand it out for another task, with a new proof and a new identity.
   * Rejects when it is gone or not isolated any more. A browser without this is closed after its task.
   */
  renew?(): Promise<OpenBrowser>;
};

/** What starts browser workers. `ChromiumHost` is one, and `KeptBrowsers` goes around it. */
export interface BrowserHost {
  /** Rejects when there is no isolated browser to be had, whatever the reason. */
  open(sessionId: string): Promise<OpenBrowser>;
  /** the workers that wait for their session's next task, for `reconcile` to leave alone */
  keptWorkers?(): readonly string[];
  /** Resolves when nothing of this session's browser is running any more. */
  endSession?(sessionId: string): Promise<void>;
  /** The same for every session. None is opened after that. */
  closeAll?(): Promise<void>;
}

/**
 * Run one task in its session's browser, the way `runInSandbox` does for the other tools. The browser
 * is closed afterwards, or given back when it can be kept and it is known what the task did. A task
 * that may not start, for want of an approval above all, is refused before any browser is opened.
 * `runTask` then checks that the browser's worker is isolated and belongs to this session.
 */
export async function runInBrowser(
  store: SessionStore,
  browsers: BrowserHost,
  sessionId: string,
  taskId: string,
  host: RunHost & { authority: ExecutionAuthority },
  secrets?: SecretBroker,
): Promise<DispatchResult> {
  const context = () => ({ now: host.clock(), actor: host.actor });
  const refuse = (code: RefusalCode) => recordRefusal(store, sessionId, code, { command: "task.start", taskId }, context());
  let browser: OpenBrowser | undefined;
  let released = false;
  try {
    const loaded = await store.load(sessionId);
    if (!loaded) return { ok: false, code: "session_not_found" };
    // only tried out: what starts the task, and saves that it did, is `runTask`
    const trial = applyCommand(SessionState.parse(loaded), { type: "task.start", taskId }, context());
    if (!trial.ok) return await refuse(trial.code);

    const opened = await browsers.open(sessionId).catch(() => undefined);
    if (!opened) return await refuse("sandbox_unavailable");
    browser = opened;
    const checked = new BrowserPluginExecutor(sessionId, opened.plugin, store, secrets, opened.worker);
    const executor: TaskExecutor = {
      handles: checked.handles,
      isolation: checked.isolation,
      execute: async (task, grant) => {
        let known = false;
        try {
          const outcome = await checked.execute(task, grant);
          known = outcome.ok || !outcome.unknown;
          return outcome;
        } finally {
          // when this fails the outcome does not count, because something may still be running in there
          if (known && opened.release) {
            await opened.release();
            released = true;
          } else {
            await opened.close();
          }
        }
      },
      cancel: () => opened.close(),
    };
    return await runTask(store, executor, sessionId, taskId, host);
  } catch {
    return { ok: false, code: "check_failed" };
  } finally {
    // for a task that never started
    if (!released) await browser?.close().catch(() => undefined);
  }
}

function refused(code: RefusalCode): TaskOutcome {
  return { ok: false, message: `browser request refused: ${code}` };
}

function outcomeOf(raw: unknown): TaskOutcome {
  const result = BrowserPluginResult.safeParse(raw);
  if (!result.success) return { ok: false, message: "the browser plugin gave an unreadable answer", unknown: true };
  switch (result.data.status) {
    case "done":
      return { ok: true, ...(result.data.outputRef ? { outputRef: result.data.outputRef } : {}) };
    case "element_changed":
      return { ok: false, message: "the element changed after it was read, so nothing was done" };
    case "failed": {
      const { reason } = result.data;
      const message =
        reason === "unreachable"
          ? "the page could not be reached: its host is not on the session's list, or does not answer"
          : reason === "refused"
            ? "nothing was opened: the page's host is not on the session's list, or has no public address"
            : `the browser could not finish: ${reason}`;
      // `blocked`, `refused` and `unsupported` stop before anything happens. A page that cannot be reached
      // may be where another one, which was, led on to.
      return reason === "blocked" || reason === "refused" || reason === "unsupported" ? { ok: false, message } : { ok: false, message, unknown: true };
    }
  }
}
