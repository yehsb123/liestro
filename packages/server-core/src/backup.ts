import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lchown, lstat, mkdir, open, readdir, readlink, realpath, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { WorkspacePath } from "./actions";
import { ChainedAuditRecord, verifyAuditChain } from "./audit-chain";
import { MAX_BACKUP_ITEM_BYTES, contentDigest, openBackupFile, writeBackupFile, type BackupKey } from "./backup-file";
import {
  DeletionLedger,
  createManifest,
  itemTarget,
  planRestore,
  recordDeletion,
  type BackupItem,
  type BackupManifest,
} from "./data-lifecycle";
import type { DataArea } from "./data-areas";
import { digestOf } from "./digest";
import { applyCommand } from "./engine";
import { JsonFiles } from "./json-files";
import type { SessionStore } from "./ports";
import { SealedSecret, type SecretVault } from "./secrets";
import { SessionState, type Actor } from "./state";

/** Where one installation keeps what belongs in a backup. */
export type BackupPlaces = {
  sessions: SessionStore;
  vault: SecretVault;
  ledgers: DeletionLedgers;
  /** folders on this machine; one that does not exist is an empty one */
  filesOf(sessionId: string): string;
  memoryOf(ownerId: string): string;
  outputsOf(sessionId: string): string;
  system: () => Promise<Actor>;
  clock: () => string;
  /** Who owns the files a worker writes, when that is not whoever runs this. */
  workerUid?: number;
};

/**
 * What each person had deleted, outside of every backup. This is the one part of the state that has
 * to be copied somewhere else as well: without it a backup that knows of deletions is not restored.
 */
export class DeletionLedgers {
  private readonly files: JsonFiles<DeletionLedger>;

  constructor(dir: string) {
    this.files = new JsonFiles<DeletionLedger>(dir, DeletionLedger);
  }

  async get(ownerId: string): Promise<DeletionLedger> {
    return (await this.files.get(ownerId)) ?? [];
  }

  put(ownerId: string, ledger: DeletionLedger): Promise<void> {
    return this.files.put(ownerId, ledger);
  }
}

/** A digest, because the name of a session may have a slash in it and then nobody could take the key apart. */
const folderKey = (sessionId: string) => digestOf("liestro.backup.session.v1", { sessionId });
const fileKey = (sessionId: string, path: string) => `${folderKey(sessionId)}/${path}`;

/**
 * Enter the files that tasks deleted and that are not in the person's ledger yet. The sessions are
 * where a deletion is on record first, so this can be run at any time and any number of times. A
 * deletion nobody saw the end of counts as one, because bringing a deleted file back is worse than
 * leaving one out. Not to be run by two processes at once.
 */
export async function enterDeletions(
  { sessions, ledgers }: Pick<BackupPlaces, "sessions" | "ledgers">,
  ownerId: string,
): Promise<DeletionLedger> {
  const before = await ledgers.get(ownerId);
  const known = new Set(before.map((d) => JSON.stringify([d.target, d.deletedAt])));
  let ledger = before;
  for (const sessionId of await sessions.list({ ownerId })) {
    const state = SessionState.parse(await sessions.load(sessionId));
    for (const { action, status, outcomeUnknown, updatedAt } of state.tasks) {
      if (action.kind !== "file.delete" || !(status === "succeeded" || outcomeUnknown)) continue;
      const target = itemTarget(ownerId, "files", fileKey(sessionId, action.path));
      if (known.has(JSON.stringify([target, updatedAt]))) continue;
      ledger = recordDeletion(ledger, { ownerId, target, deletedAt: updatedAt });
    }
  }
  if (ledger !== before) await ledgers.put(ownerId, ledger);
  return ledger;
}

/** A session with its trail. They are one item, because neither may come back without the other. */
const SavedSession = z.object({ state: SessionState, chain: z.array(ChainedAuditRecord) }).strict();

type Found = { path: string; updatedAt: string; content: Buffer };

/**
 * The regular files below a folder. Links, pipes and names no task could have written are `skipped`.
 * With `live` a worker may be changing the folder meanwhile: what cannot be read is skipped as well.
 */
export async function* filesBelow(top: string, skipped: string[], live = false): AsyncGenerator<Found> {
  const real = await realpath(top).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (real === undefined) return;
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    const entries = await readdir(join(real, folder), { withFileTypes: true }).catch((error: unknown) => {
      if (!live) throw error;
      skipped.push(folder);
      return [];
    });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        folders.push(path);
        continue;
      }
      const usable = entry.isFile() && WorkspacePath.safeParse(path).success;
      const read = usable
        ? await readRegular(join(real, path)).catch((error: unknown) => {
            if (!live) throw error;
            return undefined;
          })
        : undefined;
      if (read) yield { path, ...read };
      else skipped.push(path);
    }
  }
}

async function readRegular(path: string): Promise<{ updatedAt: string; content: Buffer }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // that flag is about the last part only: a worker could have put a link in place of a folder on the way
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${file.fd}`)) !== path) {
      throw new Error("a file is not where it was found");
    }
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_BACKUP_ITEM_BYTES) throw new Error("a file cannot be backed up, it is too large");
    return { updatedAt: stat.mtime.toISOString(), content: await file.readFile() };
  } finally {
    await file.close();
  }
}

export type BackupReport = { manifest: BackupManifest; /** what was left out, as area and path */ skipped: string[] };

/**
 * Write one person's sessions with their trail, sealed secrets, files, memories and results to one
 * encrypted file. Browser profiles are left out, and so are schedules: a restored session is stopped,
 * and nothing is scheduled in one. No task may be running, or a file could change while it is read.
 */
export async function backUp(places: BackupPlaces, ownerId: string, path: string, key: BackupKey): Promise<BackupReport> {
  const { sessions, vault, clock } = places;
  const ledger = await enterDeletions(places, ownerId);
  const id = randomUUID();
  const skipped: string[] = [];
  const items: BackupItem[] = [];

  const manifest = await writeBackupFile(path, key, id, async (write) => {
    const add = async (area: DataArea, itemKey: string, updatedAt: string, content: Buffer) => {
      items.push({ area, key: itemKey, updatedAt, contentDigest: contentDigest(content) });
      await write(content);
    };
    const addFolder = async (area: DataArea, top: string, keyOf: (path: string) => string) => {
      const left: string[] = [];
      for await (const { path: name, updatedAt, content } of filesBelow(top, left)) await add(area, keyOf(name), updatedAt, content);
      skipped.push(...left.map((name) => `${area}: ${join(top, name)}`));
    };

    for (const secret of await vault.list(ownerId)) await add("secrets", secret.ref, secret.createdAt, asJson(secret));
    await addFolder("memory", places.memoryOf(ownerId), (name) => name);
    for (const sessionId of await sessions.list({ ownerId })) {
      const saved = SavedSession.parse({ state: await sessions.load(sessionId), chain: await sessions.listAuditChain(sessionId) });
      if (saved.state.tasks.some((t) => t.status === "running")) throw new Error("a task is running, stop the server first");
      await add("sessions", sessionId, saved.state.session.updatedAt, asJson(saved));
      await addFolder("files", places.filesOf(sessionId), (name) => fileKey(sessionId, name));
      await addFolder("task_output", places.outputsOf(sessionId), (name) => fileKey(sessionId, name));
    }
    return createManifest({ id, ownerId, createdAt: clock(), keyId: key.id, items }, ledger);
  });
  return { manifest, skipped };
}

const asJson = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");

export type RestoreReport = {
  restored: number;
  /** already here, and left as they are */
  kept: number;
  /** deleted since, according to the ledger */
  leftOut: number;
};

/**
 * Bring back what is missing. Nothing that is here is overwritten, so a restore that was interrupted
 * can be run again. What the ledger says was deleted stays deleted. Sessions come back stopped.
 */
export async function restore(
  places: BackupPlaces,
  ownerId: string,
  path: string,
  keyOf: Parameters<typeof openBackupFile>[1],
): Promise<RestoreReport> {
  const backup = await openBackupFile(path, keyOf);
  try {
    const { manifest, read } = backup;
    const plan = planRestore(manifest, await enterDeletions(places, ownerId), ownerId);
    if (!plan.ok) throw new Error(`the backup was not restored: ${plan.code}`);

    const wanted = new Set(plan.restore.map((item) => JSON.stringify([item.area, item.key])));
    // a file is only believed to be a session's when the backup has that session
    const sessionIds = new Map(manifest.items.flatMap((i) => (i.area === "sessions" ? [[folderKey(i.key), i.key] as const] : [])));
    const report: RestoreReport = { restored: 0, kept: 0, leftOut: plan.leftOut.length };
    for (const [index, item] of manifest.items.entries()) {
      if (!wanted.has(JSON.stringify([item.area, item.key]))) continue;
      const done = await bringBack(places, ownerId, item, await read(index), sessionIds);
      report[done ? "restored" : "kept"] += 1;
    }
    return report;
  } finally {
    await backup.close();
  }
}

/** False when there already is one. */
async function bringBack(
  places: BackupPlaces,
  ownerId: string,
  item: BackupItem,
  content: Buffer,
  sessionIds: ReadonlyMap<string, string>,
): Promise<boolean> {
  const inSession = () => {
    const at = item.key.indexOf("/");
    const sessionId = sessionIds.get(item.key.slice(0, Math.max(at, 0)));
    if (sessionId === undefined) throw new Error(`the backup has a ${item.area} item without its session`);
    return { sessionId, name: WorkspacePath.parse(item.key.slice(at + 1)) };
  };
  switch (item.area) {
    case "secrets": {
      const secret = SealedSecret.parse(JSON.parse(content.toString("utf8")));
      if (secret.ownerId !== ownerId || secret.ref !== item.key) throw new Error("the backup has somebody else's secret");
      if (await places.vault.get(ownerId, secret.ref)) return false;
      await places.vault.put(secret);
      return true;
    }
    case "sessions":
      return bringBackSession(places, ownerId, item.key, content);
    case "memory":
      return writeMissing(places.memoryOf(ownerId), WorkspacePath.parse(item.key), content, item.updatedAt, places.workerUid);
    case "files": {
      const { sessionId, name } = inSession();
      return writeMissing(places.filesOf(sessionId), name, content, item.updatedAt, places.workerUid);
    }
    case "task_output": {
      // the server writes these itself, so they do not belong to a worker
      const { sessionId, name } = inSession();
      return writeMissing(places.outputsOf(sessionId), name, content, item.updatedAt);
    }
    default:
      throw new Error(`nothing restores ${item.area}`);
  }
}

/** Saved in one step together with its end, so there is no moment at which an old task could start. */
async function bringBackSession(places: BackupPlaces, ownerId: string, sessionId: string, content: Buffer): Promise<boolean> {
  const { sessions, system, clock } = places;
  const { state, chain } = SavedSession.parse(JSON.parse(content.toString("utf8")));
  if (state.session.id !== sessionId || state.session.ownerId !== ownerId) throw new Error("the backup has somebody else's session");
  if (!verifyAuditChain(sessionId, chain).ok) throw new Error(`the trail of ${sessionId} was changed`);
  if (await sessions.load(sessionId)) return false;

  const records = chain.map((entry) => entry.record);
  if (state.session.status === "stopped") return sessions.commit({ expectedSeq: 0, state, audit: records });
  const step = applyCommand(state, { type: "session.stop" }, { now: clock(), actor: await system() });
  if (!step.ok) throw new Error(`${sessionId} could not be stopped: ${step.code}`);
  return sessions.commit({ expectedSeq: 0, state: step.state, audit: [...records, ...step.audit] });
}

/**
 * Write a file that is not there. The folders were a worker's to change, so each one on the way has
 * to be a real folder: a link in one could lead anywhere on this machine.
 */
async function writeMissing(top: string, path: string, content: Buffer, updatedAt: string, uid?: number): Promise<boolean> {
  const own = async (target: string) => {
    if (uid !== undefined) await lchown(target, uid, uid);
  };
  const parts = path.split("/");
  const name = parts.pop()!;
  await mkdir(top, { recursive: true, mode: 0o700 });
  let folder = top;
  for (const part of ["", ...parts]) {
    folder = join(folder, part);
    const made = await mkdir(folder, { mode: 0o700 }).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        return false;
      },
    );
    if (!(await lstat(folder)).isDirectory()) throw new Error("a folder to restore into is not a folder");
    if (made || part === "") await own(folder);
  }

  const target = join(folder, name);
  let file: FileHandle;
  try {
    file = await open(target, "wx", 0o600); // does not follow a link either
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    await file.writeFile(content);
    // the time it was last changed decides whether a later deletion covers it
    await file.utimes(new Date(updatedAt), new Date(updatedAt));
    if (uid !== undefined) await file.chown(uid, uid);
    await file.sync();
  } catch (error) {
    await rm(target, { force: true }); // or the next try would take it for a file that is here
    throw error;
  } finally {
    await file.close();
  }
  return true;
}
