import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { digestOf } from "./digest";

/** A sandbox passes on 1 MB at most, and bytes that are not text take three times that once decoded. */
export const MAX_OUTPUT_BYTES = 3_000_000;

/** The digest and a line break come before the text. */
const HEADER_BYTES = 65;

const OutputRef = z.string().uuid().toLowerCase();

/**
 * One person's task results, one file per result. The `outputRef` of a task is the key in the
 * `task_output` data area. `dir` belongs to that person alone and never comes from a model.
 *
 * It decides nothing about permission. The digest shows damage and a file under another's name; it
 * has no key, so it does not show a change by somebody who can write here.
 */
export class OutputFiles {
  constructor(private readonly dir: string) {
    if (!isAbsolute(dir)) throw new Error("the output folder must be an absolute path");
  }

  /** The result is on the disk in full when this returns its `outputRef`. */
  async save(text: string): Promise<string> {
    if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) throw new Error("the output is too large to keep");
    const ref = randomUUID();
    await mkdir(this.dir, { recursive: true, mode: 0o700 });

    const path = this.pathOf(ref);
    const unfinished = `${path}.tmp`;
    try {
      const file = await open(unfinished, "wx", 0o600);
      try {
        await file.writeFile(`${digestFor(ref, text)}\n${text}`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(unfinished, path);
    } catch (err) {
      await rm(unfinished, { force: true });
      throw err;
    }
    await this.syncFolder();
    return ref;
  }

  /** Undefined when there is none. One that is there but cannot be trusted is an error, not a gap. */
  async read(outputRef: string): Promise<string | undefined> {
    const ref = OutputRef.parse(outputRef);
    // a link is refused, and without O_NONBLOCK opening a pipe would wait for ever
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const file = await open(this.pathOf(ref), flags).catch(ignoreMissing);
    if (!file) return undefined;
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("the output is not a regular file");
      if (stat.size > HEADER_BYTES + MAX_OUTPUT_BYTES) throw new Error("the output file is too large");
      const content = await file.readFile("utf8");
      const text = content.slice(HEADER_BYTES);
      if (content.slice(0, HEADER_BYTES) !== `${digestFor(ref, text)}\n`) throw new Error("the output is damaged");
      return text;
    } finally {
      await file.close();
    }
  }

  /** Removing one that is already gone is fine. The deletion ledger is written first, by the caller. */
  async remove(outputRef: string): Promise<void> {
    await rm(this.pathOf(OutputRef.parse(outputRef)), { force: true });
    await this.syncFolder();
  }

  private pathOf(ref: string): string {
    return join(this.dir, `${ref}.out`);
  }

  /** A new or removed name survives a power cut only once the folder itself is written out. */
  private async syncFolder(): Promise<void> {
    const folder = await open(this.dir, constants.O_RDONLY).catch(ignoreMissing);
    if (!folder) return;
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
}

function digestFor(ref: string, text: string): string {
  return digestOf("task-output", { ref, text });
}

function ignoreMissing(err: NodeJS.ErrnoException): undefined {
  if (err.code !== "ENOENT") throw err;
  return undefined;
}
