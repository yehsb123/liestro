import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { z } from "zod";
import { digestOf } from "./digest";
import { SealedSecret, type SecretVault } from "./secrets";

/**
 * A few small records of the control area, one file each. For what a person sets up now and then;
 * sessions and their trail belong in Postgres. A record that cannot be read is an error and not a
 * gap, because a schedule or a secret that is silently gone looks like one that was deleted.
 */
export class JsonFiles<T> {
  /** the changes to files that are there, one after the other */
  private changes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  ) {
    if (!isAbsolute(dir)) throw new Error("the folder must be an absolute path");
  }

  /**
   * The record is on the disk in full when this returns. With `onlyIfThere` a record that was deleted
   * is not made again. That holds against a `delete` of this same object, not of another process.
   */
  async put(key: string, value: T, { onlyIfThere = false }: { onlyIfThere?: boolean } = {}): Promise<void> {
    const text = JSON.stringify(this.schema.parse(value));
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const unfinished = join(this.dir, `${randomUUID()}.tmp`);
    try {
      const file = await open(unfinished, "wx", 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await this.inTurn(async () => {
        if (onlyIfThere && !(await this.isThere(key))) return rm(unfinished, { force: true });
        await rename(unfinished, this.pathOf(key));
      });
    } catch (error) {
      await rm(unfinished, { force: true });
      throw error;
    }
    await this.syncFolder();
  }

  async get(key: string): Promise<T | undefined> {
    return this.read(this.pathOf(key));
  }

  async list(): Promise<T[]> {
    const names = await readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const found: T[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const value = await this.read(join(this.dir, name));
      if (value !== undefined) found.push(value); // otherwise it was deleted since the folder was read
    }
    return found;
  }

  /** Whether there was one. */
  async delete(key: string): Promise<boolean> {
    try {
      await this.inTurn(() => rm(this.pathOf(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
    await this.syncFolder();
    return true;
  }

  private inTurn(change: () => Promise<void>): Promise<void> {
    const done = this.changes.then(change);
    this.changes = done.catch(() => undefined); // whoever asked for it is told
    return done;
  }

  private isThere(key: string): Promise<boolean> {
    return access(this.pathOf(key)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      },
    );
  }

  /** Delete every record that matches. One that cannot be read is an error, because it may be one of them. */
  deleteWhere(match: (record: T) => boolean): Promise<void> {
    return this.inTurn(() => this.deleteEach(match));
  }

  private async deleteEach(match: (record: T) => boolean): Promise<void> {
    const names = await readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!names) return;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const value = await this.read(join(this.dir, name));
      if (value !== undefined && match(value)) await rm(join(this.dir, name), { force: true });
    }
    await this.syncFolder();
  }

  /** A digest, so that no key can name a path. */
  private pathOf(key: string): string {
    return join(this.dir, `${digestOf("liestro.record.v1", { key })}.json`);
  }

  private async read(path: string): Promise<T | undefined> {
    const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    return text === undefined ? undefined : this.schema.parse(JSON.parse(text));
  }

  private async syncFolder(): Promise<void> {
    const folder = await open(this.dir, constants.O_RDONLY);
    await folder.sync().finally(() => folder.close());
  }
}

/** Sealed secrets on disk. The key that opens them is not here and must not be backed up with them. */
export class FileSecretVault implements SecretVault {
  private readonly files: JsonFiles<SealedSecret>;

  constructor(dir: string) {
    this.files = new JsonFiles<SealedSecret>(dir, SealedSecret);
  }

  private static key(ownerId: string, ref: string): string {
    return JSON.stringify([ownerId, ref]);
  }

  put(secret: SealedSecret): Promise<void> {
    return this.files.put(FileSecretVault.key(secret.ownerId, secret.ref), secret);
  }

  get(ownerId: string, ref: string): Promise<SealedSecret | undefined> {
    return this.files.get(FileSecretVault.key(ownerId, ref));
  }

  async list(ownerId: string): Promise<SealedSecret[]> {
    return (await this.files.list()).filter((s) => s.ownerId === ownerId);
  }

  delete(ownerId: string, ref: string): Promise<boolean> {
    return this.files.delete(FileSecretVault.key(ownerId, ref));
  }
}
