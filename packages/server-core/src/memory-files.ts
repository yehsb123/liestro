import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { IsoTimestamp } from "@particle/contracts";
import { MAX_ACTION_TEXT, MemorySubject } from "./actions";

/** Every search reads all of them, so there is an end to how many one person can have. */
export const MAX_MEMORIES = 5_000;
export const MAX_MEMORY_RESULTS = 20;

/** The longest text with every character escaped, and room for the other fields. */
const MAX_FILE_BYTES = MAX_ACTION_TEXT * 6 + 2_000;
const FILE_NAME = /^([0-9a-f-]{36})\.json$/;

const MemoryId = z.string().uuid();

/** One thing the agent was asked to remember. `id` is its key in the `memory` data area. */
export const MemoryEntry = z
  .object({
    version: z.literal(1),
    id: MemoryId,
    savedAt: IsoTimestamp,
    text: z.string().max(MAX_ACTION_TEXT).refine((t) => t.trim() !== "", { message: "must not be blank" }),
    about: MemorySubject.optional(),
  })
  .strict();
export type MemoryEntry = z.infer<typeof MemoryEntry>;

/** `unreadable` counts the files that were skipped, so that a damaged memory is not a silent one. */
export type MemorySearch = { entries: MemoryEntry[]; unreadable: number };

/**
 * One person's long-term memory, one file per entry. `dir` belongs to that person alone; whoever
 * makes the store picks it, and it never comes from a model.
 *
 * It decides nothing about permission. What is in the work area is not trusted either: a link, a
 * pipe, an oversized file or one that says something other than its name is skipped, not followed.
 */
export class MemoryFiles {
  constructor(private readonly dir: string) {
    if (!isAbsolute(dir)) throw new Error("the memory folder must be an absolute path");
  }

  /** The entry is on the disk in full when this returns. A crash before that leaves none of it. */
  async save(text: string, savedAt: string, about?: MemorySubject): Promise<MemoryEntry> {
    const entry = MemoryEntry.parse({ version: 1, id: randomUUID(), savedAt, text, ...(about ? { about } : {}) });
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if ((await this.ids()).length >= MAX_MEMORIES) throw new Error("the memory is full");

    const path = this.pathOf(entry.id);
    const unfinished = `${path}.tmp`;
    try {
      const file = await open(unfinished, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(entry));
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
    return entry;
  }

  /**
   * The entries that hold any word of the query, most words first and then newest first. Words
   * match inside longer ones, because Korean attaches particles to them. No words: the newest.
   * With `about`, only what was saved about that one person or group.
   */
  async search(query: string, limit = MAX_MEMORY_RESULTS, about?: MemorySubject): Promise<MemorySearch> {
    const words = [...new Set(comparable(query).split(/\s+/).filter(Boolean))];
    const found: { entry: MemoryEntry; hits: number }[] = [];
    let unreadable = 0;
    for (const id of await this.ids()) {
      const entry = await this.read(id);
      if (!entry) {
        unreadable += 1;
        continue;
      }
      if (about && !isAbout(entry, about)) continue;
      const text = comparable(entry.text);
      const hits = words.filter((word) => text.includes(word)).length;
      if (hits > 0 || words.length === 0) found.push({ entry, hits });
    }
    found.sort((a, b) => b.hits - a.hits || Date.parse(b.entry.savedAt) - Date.parse(a.entry.savedAt));
    const count = Math.min(Math.max(Math.trunc(limit), 0), MAX_MEMORY_RESULTS);
    return { entries: found.slice(0, count).map((f) => f.entry), unreadable };
  }

  /** Removing one that is already gone is fine. The deletion ledger is written first, by the caller. */
  async remove(id: string): Promise<void> {
    await rm(this.pathOf(MemoryId.parse(id)), { force: true });
    await this.syncFolder();
  }

  private pathOf(id: string): string {
    return join(this.dir, `${id.toLowerCase()}.json`);
  }

  private async ids(): Promise<string[]> {
    const names = await readdir(this.dir).catch(ignoreMissing);
    return (names ?? []).flatMap((name) => FILE_NAME.exec(name)?.[1] ?? []);
  }

  private async read(id: string): Promise<MemoryEntry | undefined> {
    try {
      // without O_NONBLOCK, opening a pipe somebody left here would wait for ever
      const file = await open(this.pathOf(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
        const entry = MemoryEntry.parse(JSON.parse(await file.readFile("utf8")));
        return entry.id === id ? entry : undefined;
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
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

function ignoreMissing(err: NodeJS.ErrnoException): undefined {
  if (err.code !== "ENOENT") throw err;
  return undefined;
}

function isAbout(entry: MemoryEntry, { kind, name }: MemorySubject): boolean {
  return entry.about?.kind === kind && comparable(entry.about.name) === comparable(name);
}

/** macOS spells Korean in separate letters, so both sides are put together before comparing. */
function comparable(text: string): string {
  return text.normalize("NFC").toLowerCase();
}
