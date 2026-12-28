import { isUtf8 } from "node:buffer";
import { rm } from "node:fs/promises";
import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import { DATA_AREAS, type DataArea } from "./data-areas";
import { recordDeletion } from "./data-lifecycle";
import { filesBelow, type DeletionLedgers } from "./backup";
import type { CodingRun } from "./coding-runs";
import type { DeviceRecord } from "./devices";
import type { EgressRecord } from "./egress-policy";
import type { SessionStore } from "./ports";
import type { RevocationResult } from "./revocation";
import type { Schedule } from "./schedules";
import type { ScreenRun } from "./screen-runs";
import type { SecretVault } from "./secrets";
import { SessionState } from "./state";
import type { RevocationSubject } from "./subjects";

/** Takes a session with its trail out of the store for good. `false` when this person has none of that name. */
export interface SessionEraser {
  erase(sessionId: string, ownerId: string): Promise<boolean>;
}

/** An erasure that has begun. It is kept until nothing is left, so that a crash in between is made up for. */
export const PendingErasure = z
  .object({
    ownerId: Identifier,
    requestedAt: IsoTimestamp,
    /** when the last device was cut off. What is newer belongs to somebody who has started again. */
    closedAt: IsoTimestamp.optional(),
    /** what belongs to the person and to no session is gone */
    ownDone: z.boolean(),
  })
  .strict();
export type PendingErasure = z.infer<typeof PendingErasure>;

/** The parts of `JsonFiles` that are used. */
type Records<T> = { list(): Promise<T[]>; deleteWhere(match: (record: T) => boolean): Promise<void> };

/** Everywhere one installation keeps something about a person. */
export type OwnerPlaces = {
  sessions: SessionStore;
  eraser: SessionEraser;
  vault: SecretVault;
  ledgers: DeletionLedgers;
  erasures: Records<PendingErasure> & { put(key: string, record: PendingErasure): Promise<void> };
  devices: Records<DeviceRecord>;
  schedules: Records<Schedule>;
  /** what a person had agents write, on a server that offers it */
  coding?: Records<CodingRun>;
  /** what a person had done in the browser towards a goal, on a server that offers it */
  screenRuns?: Records<ScreenRun>;
  /** the rest of what is kept for each device: push addresses and keys */
  deviceRecords: Records<{ ownerId: string; createdAt: string }>[];
  egress: { all(sessionId: string): Promise<EgressRecord[]>; remove(sessionId: string): Promise<void> };
  filesOf(sessionId: string): string;
  outputsOf(sessionId: string): string;
  memoryOf(ownerId: string): string;
  /** every folder of a session that a worker or the server writes to, the browser's profile included */
  foldersOf(sessionId: string): string[];
  /** the whole folder of the memory worker, and not only the entries in it */
  memoryFolderOf(ownerId: string): string;
  /** withdraws access as the server itself; `revokeAccess` */
  revoke(subject: RevocationSubject): Promise<RevocationResult>;
  /** resolves when nothing of these sessions is running any more */
  settled(sessionIds: readonly string[]): Promise<void>;
  clock: () => string;
};

/** One line of an export. `content` is text, or base64 for a file that is not text, or JSON. */
export type ExportLine =
  | { format: "liestro-export-1"; ownerId: string; createdAt: string }
  | { area: DataArea; key: string; updatedAt?: string; encoding: "json" | "utf8" | "base64"; content: unknown }
  /** the last line. An export without it was cut off. */
  | { end: true; items: number; skipped: string[] };

/**
 * Everything of one person, one JSON value per line, following the `export` column of `DATA_AREAS`.
 * It is written straight to whoever asked, so nothing of it stays on the server. Tasks may be running:
 * each file is as it was when it was read, and one that could not be read is named in the last line.
 */
export async function* exportOwner(places: OwnerPlaces, ownerId: string): AsyncGenerator<ExportLine> {
  yield { format: "liestro-export-1", ownerId, createdAt: places.clock() };
  let items = 0;
  const skipped: string[] = [];
  const item = (area: DataArea, key: string, content: unknown, updatedAt?: string): ExportLine => {
    if (DATA_AREAS[area].export === "none") throw new Error(`${area} is never exported`);
    items += 1;
    return { area, key, ...(updatedAt ? { updatedAt } : {}), encoding: "json", content };
  };
  async function* folder(area: DataArea, top: string, prefix: string): AsyncGenerator<ExportLine> {
    const left: string[] = [];
    for await (const { path, updatedAt, content } of filesBelow(top, left, true)) {
      items += 1;
      const encoding = isUtf8(content) ? "utf8" : "base64";
      yield { area, key: prefix + path, updatedAt, encoding, content: content.toString(encoding) };
    }
    skipped.push(...left.map((path) => `${area}: ${prefix}${path}`));
  }

  for (const { ref, origins, scope, createdAt } of await places.vault.list(ownerId)) {
    yield item("secrets", ref, { ref, origins, scope }, createdAt);
  }
  yield* folder("memory", places.memoryOf(ownerId), "");
  for (const sessionId of await places.sessions.list({ ownerId })) {
    const loaded = await places.sessions.load(sessionId);
    if (!loaded) continue;
    const state = SessionState.parse(loaded);
    if (state.session.ownerId !== ownerId) throw new Error("a session of somebody else was listed");
    yield item("sessions", sessionId, state, state.session.updatedAt);
    // with the hashes, so that whoever receives it can check the chain
    yield item("audit", sessionId, await places.sessions.listAuditChain(sessionId));
    yield item("egress_log", sessionId, await places.egress.all(sessionId));
    yield* folder("files", places.filesOf(sessionId), `${sessionId}/`);
    yield* folder("task_output", places.outputsOf(sessionId), `${sessionId}/`);
  }
  yield item("schedules", ownerId, (await places.schedules.list()).filter((s) => s.ownerId === ownerId));
  if (places.coding) yield item("coding_runs", ownerId, (await places.coding.list()).filter((r) => r.ownerId === ownerId));
  if (places.screenRuns) yield item("screen_runs", ownerId, (await places.screenRuns.list()).filter((r) => r.ownerId === ownerId));
  yield item("devices", ownerId, (await places.devices.list()).filter((d) => d.ownerId === ownerId));
  yield item("deletion_ledger", ownerId, await places.ledgers.get(ownerId));
  yield { end: true, items, skipped };
}

/**
 * Erases everything of a person. What stays is the ledger, which keeps a backup from bringing it back,
 * and the rows of the grant ledger, which hold names of sessions, tasks and devices and no content.
 *
 * The order is what makes it safe to be cut off: first the ledger, then the note that it has begun,
 * then every device is shut out, then the tasks end, and only then is anything removed. `resume` picks
 * up where it stopped. One runs at a time.
 */
export class OwnerErasure {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly places: OwnerPlaces) {}

  /** `byDeviceId` is cut off too, whether it is on the list or not. False when something is left to `resume`. */
  start(ownerId: string, byDeviceId: string | undefined): Promise<boolean> {
    return this.oneByOne(async () => {
      const { ledgers, erasures, clock } = this.places;
      const requestedAt = clock();
      const ledger = recordDeletion(await ledgers.get(ownerId), { ownerId, target: { scope: "owner" }, deletedAt: requestedAt });
      await ledgers.put(ownerId, ledger);
      const pending: PendingErasure = { ownerId, requestedAt, ownDone: false };
      await erasures.put(ownerId, pending);
      return this.finish(pending, byDeviceId).then(
        () => true,
        () => false,
      );
    });
  }

  /** Go on with what an earlier try did not get through. Answers how many are still not done. */
  resume(): Promise<number> {
    return this.oneByOne(async () => {
      let left = 0;
      for (const pending of await this.places.erasures.list()) await this.finish(pending).catch(() => (left += 1));
      return left;
    });
  }

  private async finish(begun: PendingErasure, byDeviceId?: string): Promise<void> {
    const { sessions, eraser, vault, erasures, devices, schedules, deviceRecords, egress, clock } = this.places;
    const { ownerId } = begun;
    let pending = begun;
    const note = async (change: Partial<PendingErasure>) => {
      pending = { ...pending, ...change };
      await erasures.put(ownerId, pending);
    };

    if (pending.closedAt === undefined) {
      const listed = (await devices.list()).flatMap((d) => (d.ownerId === ownerId ? [d.deviceId] : []));
      for (const deviceId of new Set(byDeviceId === undefined ? listed : [...listed, byDeviceId])) {
        await this.withdraw({ kind: "device", userId: ownerId, deviceId });
      }
      await note({ closedAt: clock() });
    }
    const closedAt = Date.parse(pending.closedAt ?? "");
    const isOld = (time: string) => Date.parse(time) <= closedAt;

    const theirs: string[] = [];
    for (const sessionId of await sessions.list({ ownerId })) {
      const loaded = await sessions.load(sessionId);
      if (loaded && isOld(SessionState.parse(loaded).session.createdAt)) theirs.push(sessionId);
    }
    for (const sessionId of theirs) await this.withdraw({ kind: "session", sessionId });
    await this.places.settled(theirs);

    if (!pending.ownDone) {
      await schedules.deleteWhere((s) => s.ownerId === ownerId && isOld(s.createdAt));
      await this.places.coding?.deleteWhere((r) => r.ownerId === ownerId && isOld(r.createdAt));
      await this.places.screenRuns?.deleteWhere((r) => r.ownerId === ownerId && isOld(r.createdAt));
      for (const records of deviceRecords) await records.deleteWhere((r) => r.ownerId === ownerId && isOld(r.createdAt));
      await devices.deleteWhere((d) => d.ownerId === ownerId && isOld(d.pairedAt));
      for (const { ref, createdAt } of await vault.list(ownerId)) if (isOld(createdAt)) await vault.delete(ownerId, ref);
      await rm(this.places.memoryFolderOf(ownerId), { recursive: true, force: true });
      await note({ ownDone: true });
    }
    for (const sessionId of theirs) {
      for (const folder of this.places.foldersOf(sessionId)) await rm(folder, { recursive: true, force: true });
      await egress.remove(sessionId);
      // last, because it is what leads to the folders
      await eraser.erase(sessionId, ownerId);
    }
    await erasures.deleteWhere((p) => p.ownerId === ownerId);
  }

  private async withdraw(subject: RevocationSubject): Promise<void> {
    const result = await this.places.revoke(subject);
    if (!result.ok || result.pending.length > 0) throw new Error(`the access of a ${subject.kind} could not be withdrawn`);
  }

  private oneByOne<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }
}
