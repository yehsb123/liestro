import { z } from "zod";
import { MAX_IDENTIFIER } from "@particle/contracts";
import { MAX_ACTION_TEXT, type MemorySubject } from "./actions";
import type { SandboxTool } from "./docker-sandbox";
import { MAX_MEMORIES, MAX_MEMORY_RESULTS, MemoryEntry } from "./memory-files";

/** Where a memory worker keeps its entries. The volume belongs to one person's memory alone. */
const MEMORY_DIR = "/workspace/memory";

/** Below the 1 MB at which a sandbox ends a worker for printing too much. */
const MAX_PRINTED = 900_000;

/**
 * What a `memory.search` leaves in `task_output`. It comes out of a sandbox, so it is parsed
 * before use. `omitted` counts the entries that matched and are not in it.
 */
export const MemorySearchOutput = z
  .object({
    entries: z.array(MemoryEntry).max(MAX_MEMORY_RESULTS),
    unreadable: z.number().int().nonnegative(),
    omitted: z.number().int().nonnegative(),
  })
  .strict();
export type MemorySearchOutput = z.infer<typeof MemorySearchOutput>;

/**
 * `MemoryFiles` for the inside of a worker, which has node and none of this repository. The files
 * are the same, so either can read what the other wrote; `memory-tool.test.ts` holds them to it.
 * The text and the query arrive on its input, and whom they are about as an argument. None of it is
 * ever part of the program.
 */
const PROGRAM = String.raw`
(async () => {
  const { mkdir, open, readdir, rename, rm } = require("node:fs/promises");
  const { constants } = require("node:fs");
  const { randomUUID } = require("node:crypto");
  const [, mode, dir, subject] = process.argv;
  const about = subject === undefined ? undefined : JSON.parse(subject);

  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;

  const ids = async () => {
    const names = await readdir(dir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    return names.map((name) => /^([0-9a-f-]{36})\.json$/.exec(name)).filter(Boolean).map((match) => match[1]);
  };
  const isText = (text) => typeof text === "string" && text.length <= ${MAX_ACTION_TEXT} && text.trim() !== "";

  if (mode === "save") {
    if (!isText(input)) throw new Error("not a text to remember");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await ids()).length >= ${MAX_MEMORIES}) throw new Error("the memory is full");
    const entry = { version: 1, id: randomUUID(), savedAt: new Date().toISOString(), text: input, about };
    const path = dir + "/" + entry.id + ".json";
    try {
      const file = await open(path + ".tmp", "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(entry));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path + ".tmp", path);
    } catch (error) {
      await rm(path + ".tmp", { force: true });
      throw error;
    }
    const folder = await open(dir, constants.O_RDONLY);
    await folder.sync().finally(() => folder.close());
    console.log(JSON.stringify({ id: entry.id }));
    return;
  }

  if (mode !== "search") throw new Error("neither save nor search");
  const isSubject = (it) =>
    it !== null && typeof it === "object" && Object.keys(it).sort().join() === "kind,name" &&
    (it.kind === "person" || it.kind === "group") && typeof it.name === "string" &&
    it.name.length > 0 && it.name.length <= ${MAX_IDENTIFIER} && !/[\u0000-\u001f\u007f-\u009f]/.test(it.name);
  const read = async (id) => {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return undefined;
    try {
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const file = await open(dir + "/" + id + ".json", flags);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > ${MAX_ACTION_TEXT * 6 + 2_000}) return undefined;
        const entry = JSON.parse(await file.readFile("utf8"));
        const sound =
          Object.keys(entry).filter((key) => key !== "about").sort().join() === "id,savedAt,text,version" &&
          (entry.about === undefined || isSubject(entry.about)) &&
          entry.version === 1 && entry.id === id && isText(entry.text) &&
          typeof entry.savedAt === "string" && !Number.isNaN(Date.parse(entry.savedAt));
        return sound ? entry : undefined;
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
  };
  const comparable = (text) => text.normalize("NFC").toLowerCase();
  const words = [...new Set(comparable(input).split(/\s+/).filter(Boolean))];

  // only the best are held on to, because all of them together may not fit into this worker
  const best = [];
  let matched = 0;
  let unreadable = 0;
  for (const id of await ids()) {
    const entry = await read(id);
    if (!entry) {
      unreadable += 1;
      continue;
    }
    if (about && (entry.about?.kind !== about.kind || comparable(entry.about.name) !== comparable(about.name))) continue;
    const text = comparable(entry.text);
    const hits = words.filter((word) => text.includes(word)).length;
    if (hits === 0 && words.length > 0) continue;
    matched += 1;
    best.push({ entry, hits });
    best.sort((a, b) => b.hits - a.hits || Date.parse(b.entry.savedAt) - Date.parse(a.entry.savedAt));
    best.length = Math.min(best.length, ${MAX_MEMORY_RESULTS});
  }

  const entries = [];
  let size = 0;
  for (const { entry } of best) {
    size += Buffer.byteLength(JSON.stringify(entry));
    if (size > ${MAX_PRINTED}) break;
    entries.push(entry);
  }
  console.log(JSON.stringify({ entries, unreadable, omitted: matched - entries.length }));
})().catch((error) => {
  console.error(String(error));
  process.exitCode = 1;
});
`;

const subject = (about: MemorySubject | undefined) => (about ? [JSON.stringify(about)] : []);

/**
 * Saves and searches one person's long-term memory in a worker of its own. All sessions of that person
 * share it, and two of them may write at once: every entry is a file with a name of its own. What it
 * prints is kept by the host's `saveOutput`, so the task ends with an `outputRef` and not with the memories.
 */
export const memoryTool: SandboxTool = {
  name: "memory",
  handles: ["memory.save", "memory.search"],
  argv: (action) => {
    // no command at all for blank text: nothing is run then
    if (action.kind === "memory.save" && action.text.trim() !== "") {
      return ["node", "-e", PROGRAM, "save", MEMORY_DIR, ...subject(action.about)];
    }
    if (action.kind === "memory.search") return ["node", "-e", PROGRAM, "search", MEMORY_DIR, ...subject(action.about)];
    return [];
  },
  input: (action) => {
    if (action.kind === "memory.save") return action.text;
    return action.kind === "memory.search" ? action.query : "";
  },
};
