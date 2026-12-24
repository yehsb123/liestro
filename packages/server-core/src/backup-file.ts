import { createCipheriv, createDecipheriv, createHash, randomBytes, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import { z } from "zod";
import { Identifier } from "@particle/contracts";
import { BackupManifest } from "./data-lifecycle";
import { canonicalJson } from "./digest";

const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** One item is in memory as a whole while it is sealed or opened. */
export const MAX_BACKUP_ITEM_BYTES = 256 * 1024 * 1024;

/** The only part of a backup that can be read without its key. */
const Header = z.object({ format: z.literal("liestro-backup-1"), id: Identifier, keyId: Identifier }).strict();
type Header = z.infer<typeof Header>;

export type BackupKey = { id: string; key: KeyObject };

export const contentDigest = (content: Buffer) => createHash("sha256").update(content).digest("hex");

/** Every part is sealed together with its place, so none can be left out, moved or repeated. */
const boundTo = (header: Header, index: number, kind: "item" | "manifest") =>
  Buffer.from(canonicalJson({ purpose: "liestro.backup.v1", ...header, index, kind }), "utf8");

/**
 * Write one encrypted backup: a line that names the key, then each item, then the manifest. `write`
 * hands over the items one by one and answers with the manifest that lists them in the same order.
 * It never replaces another file. Until it is complete and on the disk, the file at `path` is empty.
 */
export async function writeBackupFile(
  path: string,
  backupKey: BackupKey,
  id: string,
  write: (add: (content: Buffer) => Promise<void>) => Promise<BackupManifest>,
): Promise<BackupManifest> {
  const header = Header.parse({ format: "liestro-backup-1", id, keyId: backupKey.id });
  // made first and empty, so that a file of that name is noticed before any work is done
  await (await open(path, "wx", 0o600)).close();
  const unfinished = `${path}.part`;
  try {
    const file = await open(unfinished, "wx", 0o600);
    let manifest: BackupManifest;
    try {
      let index = 0;
      const seal = async (content: Buffer, kind: "item" | "manifest") => {
        if (content.length > MAX_BACKUP_ITEM_BYTES) throw new Error("an item is too large for a backup");
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv(CIPHER, backupKey.key, iv);
        cipher.setAAD(boundTo(header, index, kind));
        const sealed = Buffer.concat([cipher.update(content), cipher.final()]);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(sealed.length);
        await file.appendFile(Buffer.concat([length, iv, cipher.getAuthTag(), sealed]));
        index += 1;
      };
      await file.appendFile(`${JSON.stringify(header)}\n`);
      manifest = await write((content) => seal(content, "item"));
      if (manifest.items.length !== index) throw new Error("the manifest does not list what is in the backup");
      await seal(Buffer.from(JSON.stringify(manifest), "utf8"), "manifest");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(unfinished, path);
    return manifest;
  } catch (error) {
    await rm(unfinished, { force: true });
    await rm(path, { force: true });
    throw error;
  }
}

export type OpenBackup = {
  manifest: BackupManifest;
  /** The content of the item at this place in the manifest, checked against its digest. */
  read(index: number): Promise<Buffer>;
  close(): Promise<void>;
};

/** Open a backup and check all of it before anything is used. Throws for one that is not whole. */
export async function openBackupFile(path: string, keyOf: (keyId: string) => KeyObject | undefined): Promise<OpenBackup> {
  const file = await open(path, constants.O_RDONLY);
  try {
    const { header, start } = await readHeader(file);
    const key = keyOf(header.keyId);
    if (!key) throw new Error(`the key ${header.keyId} is needed to open this backup`);
    const { size } = await file.stat();

    /** Where each part begins, and how long its content is. */
    const parts: { at: number; length: number }[] = [];
    for (let at = start; at < size; ) {
      const length = (await readExactly(file, at, 4)).readUInt32BE();
      if (length > MAX_BACKUP_ITEM_BYTES) throw new Error("the backup is damaged");
      parts.push({ at: at + 4, length });
      at += 4 + IV_BYTES + TAG_BYTES + length;
    }

    const openPart = async (index: number, kind: "item" | "manifest"): Promise<Buffer> => {
      const part = parts[index];
      if (!part) throw new Error("the backup is not complete");
      const bytes = await readExactly(file, part.at, IV_BYTES + TAG_BYTES + part.length);
      try {
        const decipher = createDecipheriv(CIPHER, key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
        decipher.setAAD(boundTo(header, index, kind));
        decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
        return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
      } catch {
        throw new Error("the backup is damaged, not complete, or was made with another key");
      }
    };

    const last = parts.length - 1;
    const manifest = BackupManifest.parse(JSON.parse((await openPart(last, "manifest")).toString("utf8")));
    if (manifest.id !== header.id || manifest.items.length !== last) throw new Error("the backup is damaged");
    const read = async (index: number): Promise<Buffer> => {
      const content = await openPart(index, "item");
      if (contentDigest(content) !== manifest.items[index]?.contentDigest) throw new Error("the backup is damaged");
      return content;
    };
    for (const index of manifest.items.keys()) await read(index);
    return { manifest, read, close: () => file.close() };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readHeader(file: FileHandle): Promise<{ header: Header; start: number }> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(2_000), 0, 2_000, 0);
  const end = buffer.subarray(0, bytesRead).indexOf("\n");
  if (end < 0) throw new Error("this is not a backup");
  try {
    return { header: Header.parse(JSON.parse(buffer.toString("utf8", 0, end))), start: end + 1 };
  } catch {
    throw new Error("this is not a backup");
  }
}

async function readExactly(file: FileHandle, at: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(bytes, done, length - done, at + done);
    if (bytesRead === 0) throw new Error("the backup is not complete");
    done += bytesRead;
  }
  return bytes;
}
