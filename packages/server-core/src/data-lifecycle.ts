import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import { DATA_AREAS, DataArea } from "./data-areas";
import { Sha256, digestOf } from "./digest";

/** Long enough for a digest and a path in a workspace. */
const ItemKey = z.string().min(1).max(500);

/** What was deleted: one item, a whole area, or everything the person had. */
export const DeletionTarget = z.discriminatedUnion("scope", [
  /** the item's name is kept as a digest, so the ledger is not a list of deleted file names */
  z.object({ scope: z.literal("item"), area: DataArea, keyDigest: Sha256 }).strict(),
  z.object({ scope: z.literal("area"), area: DataArea }).strict(),
  z.object({ scope: z.literal("owner") }).strict(),
]);
export type DeletionTarget = z.infer<typeof DeletionTarget>;

export const DeletionRecord = z
  .object({
    seq: z.number().int().positive(),
    ownerId: Identifier,
    target: DeletionTarget,
    deletedAt: IsoTimestamp,
  })
  .strict();
export type DeletionRecord = z.infer<typeof DeletionRecord>;

/** One person's deletions, oldest first. It is only ever added to. */
export const DeletionLedger = z.array(DeletionRecord).superRefine((ledger, ctx) => {
  ledger.forEach((record, i) => {
    if (record.seq !== i + 1 || record.ownerId !== ledger[0]?.ownerId) {
      ctx.addIssue({ code: "custom", message: `deletion ${i + 1} is missing or out of place` });
    }
  });
});
export type DeletionLedger = z.infer<typeof DeletionLedger>;

export function itemTarget(ownerId: string, area: DataArea, key: string): DeletionTarget {
  return { scope: "item", area, keyDigest: keyDigest(ownerId, area, key) };
}

function keyDigest(ownerId: string, area: DataArea, key: string): string {
  return digestOf("doom.item.v1", { ownerId, area, key });
}

export function recordDeletion(
  ledger: DeletionLedger,
  deletion: { ownerId: string; target: DeletionTarget; deletedAt: string },
): DeletionLedger {
  return DeletionLedger.parse([...ledger, { seq: ledger.length + 1, ...deletion }]);
}

export const BackupItem = z
  .object({ area: DataArea, key: ItemKey, updatedAt: IsoTimestamp, contentDigest: Sha256 })
  .strict();
export type BackupItem = z.infer<typeof BackupItem>;

/** What a backup holds. It is stored inside the encrypted backup, not next to it. */
export const BackupManifest = z
  .object({
    version: z.literal(1),
    id: Identifier,
    ownerId: Identifier,
    createdAt: IsoTimestamp,
    /** which key opens it; the key itself is never in a backup */
    keyId: Identifier,
    items: z.array(BackupItem),
    /** the ledger as it stood, so that restoring next to an older or different one is noticed */
    ledgerSeq: z.number().int().nonnegative(),
    ledgerDigest: Sha256,
  })
  .strict()
  .superRefine((manifest, ctx) => {
    for (const { area } of manifest.items) {
      if (!DATA_AREAS[area].backup) ctx.addIssue({ code: "custom", message: `${area} does not belong in a backup` });
    }
  });
export type BackupManifest = z.infer<typeof BackupManifest>;

function ledgerDigest(ledger: DeletionLedger): string {
  return digestOf("doom.ledger.v1", ledger);
}

export function createManifest(
  input: { id: string; ownerId: string; createdAt: string; keyId: string; items: BackupItem[] },
  ledger: DeletionLedger,
): BackupManifest {
  return BackupManifest.parse({
    version: 1,
    ...input,
    ledgerSeq: ledger.length,
    ledgerDigest: ledgerDigest(ledger),
  });
}

export type RestorePlan =
  | { ok: true; restore: BackupItem[]; leftOut: BackupItem[] }
  | { ok: false; code: "invalid_backup" | "invalid_ledger" | "wrong_owner" | "ledger_behind_backup" };

function covers(record: DeletionRecord, item: BackupItem): boolean {
  // an item written again after the deletion is a new one; a tie goes to the deletion
  if (Date.parse(item.updatedAt) > Date.parse(record.deletedAt)) return false;
  const { target } = record;
  if (target.scope === "owner") return true;
  if (target.area !== item.area) return false;
  return target.scope === "area" || target.keyDigest === keyDigest(record.ownerId, item.area, item.key);
}

/**
 * What to bring back from a backup. `ledger` is the live one, held outside every backup, and what
 * it says was deleted stays deleted. Without a ledger that reaches at least as far as the backup
 * nothing is restored, because nobody could say what the person had removed.
 */
export function planRestore(manifest: unknown, ledger: unknown, ownerId: string): RestorePlan {
  const backup = BackupManifest.safeParse(manifest);
  if (!backup.success) return { ok: false, code: "invalid_backup" };
  const deletions = DeletionLedger.safeParse(ledger);
  if (!deletions.success) return { ok: false, code: "invalid_ledger" };
  if (backup.data.ownerId !== ownerId || deletions.data.some((d) => d.ownerId !== ownerId)) {
    return { ok: false, code: "wrong_owner" };
  }
  const { items, ledgerSeq } = backup.data;
  if (
    deletions.data.length < ledgerSeq ||
    ledgerDigest(deletions.data.slice(0, ledgerSeq)) !== backup.data.ledgerDigest
  ) {
    return { ok: false, code: "ledger_behind_backup" };
  }
  const gone = (item: BackupItem) => deletions.data.some((d) => covers(d, item));
  return { ok: true, restore: items.filter((i) => !gone(i)), leftOut: items.filter(gone) };
}

/**
 * Backing up, restoring, deleting and exporting one person's data. `backup.ts` does the first two and
 * `owner-data.ts` the others, as functions. Erasing works for everything of a person; an item or an area
 * by itself cannot be erased yet. An export is sent straight to the person and saved nowhere.
 */
export interface DataLifecycle {
  /** Encrypts everything it writes, the manifest included. */
  backup(ownerId: string): Promise<BackupManifest>;
  /**
   * Follows `planRestore`, checks each item against its `contentDigest`, and leaves restored
   * sessions stopped so that no old approval or half-finished task comes back to life.
   */
  restore(ownerId: string, backupId: string): Promise<RestorePlan>;
  /** Writes the ledger first and removes the data second, so a crash in between can be finished. */
  erase(ownerId: string, target: DeletionTarget): Promise<DeletionRecord>;
  /** Follows the `export` column of `DATA_AREAS`. Answers where the archive was saved. */
  export(ownerId: string): Promise<{ outputRef: string }>;
}
