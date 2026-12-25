import { appendFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { IsoTimestamp, SessionId } from "@particle/contracts";
import { isPublicHost } from "./policy";
import type { SessionStore } from "./ports";
import { SessionState } from "./state";

/** Whether a host is on the list. `*.example.com` stands for everything below it and not for itself. */
export function hostAllowed(allowed: readonly string[], host: string): boolean {
  const name = host.toLowerCase().replace(/\.+$/, "");
  return allowed.some((entry) => (entry.startsWith("*.") ? name.endsWith(entry.slice(1)) : name === entry));
}

/**
 * Whether a session may reach a host, read from the saved session for every connection, so that a host
 * taken off the list is closed to the next one. No list, no session and a stopped session mean no.
 */
export function sessionAllows(sessions: Pick<SessionStore, "load">, sessionId: string): (host: string) => Promise<boolean> {
  return async (host) => {
    const loaded = await sessions.load(sessionId);
    if (!loaded) return false;
    const { session } = SessionState.parse(loaded);
    if (session.id !== sessionId || session.status === "stopped") return false;
    return isPublicHost(host) && hostAllowed(session.allowedHosts ?? [], host);
  };
}

export const EgressOutcome = z.enum(["allowed", "malformed", "port", "private", "not_allowed", "unresolved"]);
export type EgressOutcome = z.infer<typeof EgressOutcome>;

/** One attempt to connect. The host is missing when what was asked for was not one. */
export type EgressAttempt = { host?: string; outcome: EgressOutcome };

export const EgressRecord = z
  .object({
    at: IsoTimestamp,
    sessionId: SessionId,
    /** a connector has a way out to one host, which its approved request names, and no list */
    via: z.enum(["proxy", "connector"]),
    host: z.string().max(253).optional(),
    outcome: EgressOutcome,
  })
  .strict();
export type EgressRecord = z.infer<typeof EgressRecord>;

const MAX_LOG_BYTES = 1_000_000;
const SHOWN = 200;

/**
 * Where a session's workers connected to, one line per attempt. A page makes dozens of them, so they
 * are kept next to the audit trail and not in it, and unlike the trail they are not chained. The older
 * half goes when there are two files of a megabyte.
 */
export class EgressLog {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: { pathOf: (sessionId: string) => string; clock: () => string; maxBytes?: number },
  ) {}

  /** The line is written when this resolves. Whoever connects waits for it, and does not when it rejects. */
  add(sessionId: string, via: EgressRecord["via"], attempt: EgressAttempt): Promise<void> {
    const record = EgressRecord.parse({ at: this.deps.clock(), sessionId, via, ...attempt });
    // one after the other, so that no line is lost while the file is being moved away
    const written = this.last.then(() => this.write(this.deps.pathOf(sessionId), JSON.stringify(record)));
    this.last = written.catch(() => undefined);
    return written;
  }

  /** The newest first, as many as a screen shows. */
  list(sessionId: string): Promise<EgressRecord[]> {
    return this.newest(sessionId, SHOWN);
  }

  /** Everything that is still there, the newest first. */
  all(sessionId: string): Promise<EgressRecord[]> {
    return this.newest(sessionId, Infinity);
  }

  remove(sessionId: string): Promise<void> {
    const path = this.deps.pathOf(sessionId);
    const removed = this.last.then(async () => {
      await rm(older(path), { force: true });
      await rm(path, { force: true });
    });
    this.last = removed.catch(() => undefined);
    return removed;
  }

  private async newest(sessionId: string, limit: number): Promise<EgressRecord[]> {
    const path = this.deps.pathOf(sessionId);
    const lines = [await readText(older(path)), await readText(path)].join("\n").split("\n");
    const found: EgressRecord[] = [];
    for (let i = lines.length - 1; i >= 0 && found.length < limit; i -= 1) {
      const record = parseLine(lines[i] ?? "");
      if (record?.sessionId === sessionId) found.push(record);
    }
    return found;
  }

  private async write(path: string, line: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const size = await stat(path).then((s) => s.size, absent(0));
    if (size >= (this.deps.maxBytes ?? MAX_LOG_BYTES)) await rename(path, older(path));
    // a line break on both sides, so that one cut off by a crash does not spoil the next
    await appendFile(path, `\n${line}\n`, { mode: 0o600 });
  }
}

const older = (path: string) => `${path}.1`;
const readText = (path: string) => readFile(path, "utf8").catch(absent(""));

function absent<T>(instead: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code !== "ENOENT") throw error;
    return instead;
  };
}

function parseLine(line: string): EgressRecord | undefined {
  if (line === "") return undefined;
  try {
    return EgressRecord.parse(JSON.parse(line));
  } catch {
    return undefined; // cut off by a crash
  }
}
