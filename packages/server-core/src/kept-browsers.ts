import type { BrowserHost, OpenBrowser } from "./browser-plugin";
import type { SessionStore } from "./ports";
import { SandboxUnavailable } from "./sandbox";

/** A sign-in is several tasks, and each may have to wait for its approval. */
export const DEFAULT_BROWSER_IDLE_MS = 10 * 60 * 1_000;
/** Each may take as much memory as its worker's limit says, so few are kept while nobody uses them. */
const DEFAULT_MAX_IDLE = 2;
const LOOK_MS = 5_000;

type Entry = {
  sessionId: string;
  /** as it was handed out last */
  browser: OpenBrowser;
  /** whoever has it now; missing while it waits for the next task */
  holder?: object;
  idleSince: number;
  /** it is being ended, or could not be, and is not used again */
  over: boolean;
  ending?: Promise<void>;
};

/**
 * Keeps a session's browser between its tasks, so that a name, a password and a press on a button,
 * which are three tasks, reach the same page. Without this only what the profile holds is left.
 *
 * Only the browser stays. Every task has an approval, a grant and a worker's identity of its own, and
 * the worker is looked at again before each. A browser whose task may have gone wrong is not kept. One
 * that waits is ended when it was idle for too long, when its session was stopped, and when there are
 * too many.
 *
 * Whoever calls `open` holds the session's `SurfaceLocks`. Those and the browsers in here are of one
 * process, so two servers must not share one state directory.
 */
export class KeptBrowsers implements BrowserHost {
  private readonly entries = new Map<string, Entry>();
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly deps: {
      /** what it opens can only be kept when it has `renew` */
      browsers: BrowserHost;
      sessions: Pick<SessionStore, "load">;
      idleMs?: number;
      maxIdle?: number;
      lookMs?: number;
    },
  ) {}

  async open(sessionId: string): Promise<OpenBrowser> {
    if (this.closed) throw new SandboxUnavailable("the server is stopping");
    const kept = this.entries.get(sessionId);
    if (kept?.holder) throw new SandboxUnavailable("the session's browser is in use");
    if (kept) {
      const again = await this.again(kept);
      if (again) return again;
      // rejects when it does not go: two Chromiums on one profile would damage it
      await this.end(kept);
    }

    const browser = await this.deps.browsers.open(sessionId);
    if (this.closed) {
      await browser.close();
      throw new SandboxUnavailable("the server is stopping");
    }
    const entry: Entry = { sessionId, browser, idleSince: Date.now(), over: false };
    this.entries.set(sessionId, entry);
    this.timer ??= setInterval(() => void this.look(), this.deps.lookMs ?? LOOK_MS);
    return this.handOut(entry);
  }

  /** The workers that are here on purpose although no task has a claim on them. */
  keptWorkers(): string[] {
    return [...this.entries.values()].filter((entry) => !entry.over).map((entry) => entry.browser.worker.identity.workerId);
  }

  async endSession(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (entry) await this.end(entry);
  }

  /** Ends all of them, the ones in use as well, and opens none after that. */
  async closeAll(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    const results = await Promise.allSettled([...this.entries.values()].map((entry) => this.end(entry)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  /** The browser that waited, if its worker is still there and still isolated. */
  private async again(entry: Entry): Promise<OpenBrowser | undefined> {
    if (entry.over || !entry.browser.renew) return undefined;
    entry.holder = {}; // before anything is awaited, so that it is not ended for being idle
    try {
      entry.browser = await entry.browser.renew();
    } catch {
      return undefined;
    }
    return entry.over ? undefined : this.handOut(entry);
  }

  private handOut(entry: Entry): OpenBrowser {
    const { plugin, worker } = entry.browser;
    const holder = {};
    entry.holder = holder;
    return {
      plugin,
      worker,
      // whoever had it before must not end it for whoever has it now
      close: async () => {
        if (entry.holder === undefined || entry.holder === holder) await this.end(entry);
      },
      release: async () => {
        if (entry.holder !== holder) return;
        if (this.closed || entry.over || !entry.browser.renew) return this.end(entry);
        entry.holder = undefined;
        entry.idleSince = Date.now();
        await this.makeRoom();
      },
    };
  }

  private end(entry: Entry): Promise<void> {
    entry.over = true;
    entry.ending ??= entry.browser.close().then(
      () => {
        if (this.entries.get(entry.sessionId) === entry) this.entries.delete(entry.sessionId);
        if (this.entries.size > 0) return;
        clearInterval(this.timer);
        this.timer = undefined;
      },
      (error: unknown) => {
        // it stays in the list, and `look` tries again
        entry.ending = undefined;
        entry.holder = undefined;
        throw error;
      },
    );
    return entry.ending;
  }

  private idle(): Entry[] {
    return [...this.entries.values()].filter((entry) => entry.holder === undefined);
  }

  private async makeRoom(): Promise<void> {
    const waiting = this.idle().sort((a, b) => a.idleSince - b.idleSince);
    const tooMany = waiting.slice(0, Math.max(0, waiting.length - (this.deps.maxIdle ?? DEFAULT_MAX_IDLE)));
    // that another session's browser does not go is no fault of the task that has just ended
    await Promise.all(tooMany.map((entry) => this.end(entry).catch(() => undefined)));
  }

  private async look(): Promise<void> {
    const { idleMs = DEFAULT_BROWSER_IDLE_MS } = this.deps;
    await Promise.all(
      this.idle().map(async (entry) => {
        const due = entry.over || Date.now() - entry.idleSince >= idleMs || (await this.isStopped(entry.sessionId));
        // a task may have taken it while the session was read
        if (due && entry.holder === undefined) await this.end(entry).catch(() => undefined);
      }),
    );
  }

  /** A session nobody can read counts as stopped. */
  private async isStopped(sessionId: string): Promise<boolean> {
    try {
      const status = (await this.deps.sessions.load(sessionId))?.session.status;
      return status === undefined || status === "stopped";
    } catch {
      return true;
    }
  }
}
