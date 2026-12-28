import { z } from "zod";
import { WorkspacePath, type ServerAction } from "./actions";
import type { SandboxTool } from "./docker-sandbox";

/**
 * What a worker with a session's files in it can do: read, write and delete one, check and run code,
 * and pack a Space. They share one volume, so they are all `code` workers, without a network.
 *
 * Each is a node program of this package's own. Paths arrive as arguments and text on the input, and
 * neither is ever part of the program. Only `RUN_PROGRAM` starts code that a model wrote.
 */
const ROOT = "/workspace";

/** Below the 1 MB at which a sandbox ends a worker for printing too much. */
const MAX_PRINTED = 900_000;
export const MAX_SPACE_FILES = 100;
/** Before base64, which makes a third more of it. */
const MAX_SPACE_BYTES = 600_000;
const MAX_CHECKED_FILES = 500;

/** A folder on the way that is a link could lead out of the workspace, so the real path is compared. */
const LOCATE = String.raw`
  const { constants } = require("node:fs");
  const { lstat, mkdir, open, readdir, realpath, rename, rm } = require("node:fs/promises");
  const { basename, dirname, join } = require("node:path");
  const [, mode, given, root] = process.argv;
  const inside = async (path) => {
    const real = await realpath(path);
    const base = await realpath(root);
    if (real !== base && !real.startsWith(base + "/")) throw new Error("outside the workspace");
    return real;
  };
  const readWhole = async (path, limit) => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > limit) throw new Error("not a regular file, or too large");
      return await file.readFile();
    } finally {
      await file.close();
    }
  };
  /** Every regular file below a folder, as paths relative to it. Links and hidden names are left out. */
  const walk = async (top, most) => {
    const found = [];
    const folders = [""];
    while (folders.length > 0) {
      const folder = folders.pop();
      for (const entry of await readdir(join(top, folder), { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const path = folder ? folder + "/" + entry.name : entry.name;
        if (entry.isDirectory()) folders.push(path);
        else if (entry.isFile()) found.push(path);
        if (found.length > most) throw new Error("too many files");
      }
    }
    return found.sort();
  };
`;

const program = (body: string) => `(async () => {${LOCATE}${body}})().catch((error) => {
  console.error(String(error));
  process.exitCode = 1;
});`;

const FILE_PROGRAM = program(String.raw`
  const path = join(root, given);
  if (mode === "read") {
    const folder = await inside(dirname(path));
    process.stdout.write(await readWhole(join(folder, basename(path)), ${MAX_PRINTED}));
    return;
  }
  if (mode === "delete") {
    const folder = await inside(dirname(path));
    const target = join(folder, basename(path));
    if ((await lstat(target)).isDirectory()) throw new Error("a folder is not deleted as a file");
    await rm(target);
    return;
  }
  if (mode !== "write") throw new Error("neither read, write nor delete");
  // made one by one, because making them all at once would follow a link on the way
  let folder = await inside(root);
  for (const part of given.split("/").slice(0, -1)) {
    await mkdir(join(folder, part)).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    folder = await inside(join(folder, part));
  }
  const target = join(folder, basename(path));
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const unfinished = join(folder, "." + require("node:crypto").randomUUID() + ".tmp");
  try {
    const file = await open(unfinished, "wx", 0o600);
    try {
      await file.writeFile(Buffer.concat(chunks));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(unfinished, target);
  } catch (error) {
    await rm(unfinished, { force: true });
    throw error;
  }
`);

const FILE_MODES = { "file.read": "read", "file.write": "write", "file.delete": "delete" } as const;

/** Reads, writes and deletes one file. A file that is read ends up in `task_output`. */
export const fileTool: SandboxTool = {
  name: "file",
  handles: ["file.read", "file.write", "file.delete"],
  argv: (action) => {
    if (action.kind !== "file.read" && action.kind !== "file.write" && action.kind !== "file.delete") return [];
    return ["node", "-e", FILE_PROGRAM, FILE_MODES[action.kind], action.path, ROOT];
  },
  input: (action) => (action.kind === "file.write" ? action.text : ""),
};

/** Has `code.run` read the syntax of a folder, and run none of it. */
export const CHECK_INSTRUCTION = "check";

/** What a check found. `executed` says that none of the code was run to find it. */
export const CodeCheck = z
  .object({ executed: z.literal(false), checked: z.number().int().nonnegative(), broken: z.array(WorkspacePath).max(MAX_CHECKED_FILES) })
  .strict();
export type CodeCheck = z.infer<typeof CodeCheck>;

const CHECK_PROGRAM = program(String.raw`
  const { spawnSync } = require("node:child_process");
  const top = await inside(join(root, given));
  let checked = 0;
  const broken = [];
  for (const path of await walk(top, ${MAX_CHECKED_FILES})) {
    if (path.endsWith(".json")) {
      checked += 1;
      try {
        JSON.parse((await readWhole(join(top, path), ${MAX_PRINTED})).toString("utf8"));
      } catch {
        broken.push(given + "/" + path);
      }
    } else if (/\.[cm]?js$/.test(path)) {
      checked += 1;
      // reads the file and runs none of it
      const { status } = spawnSync(process.execPath, ["--check", join(top, path)], { stdio: "ignore", timeout: 20000 });
      if (status !== 0) broken.push(given + "/" + path);
    }
  }
  console.log(JSON.stringify({ executed: false, checked, broken }));
`);

/** The files of a folder that can be started. */
export const ENTRY_FILES = ["main.mjs", "main.js", "main.cjs"] as const;
export type EntryFile = (typeof ENTRY_FILES)[number];
/** The other instruction of `code.run`. It names the file, so an approval shows what is started. */
export const runInstruction = (entry: EntryFile) => `run ${entry}`;

const RUN_TIMEOUT_MS = 60_000;
/** The end of each output is kept, because that is where an error is. */
export const MAX_RUN_OUTPUT = 4_000;

/**
 * What came of running code. The code shares a worker with the program that writes this and could
 * forge it, so it is only what the code says about itself. Nothing may be allowed because of it.
 */
export const CodeRun = z
  .object({
    executed: z.literal(true),
    /** null when it was ended, for taking too long, for printing too much or by a signal */
    exitCode: z.number().int().nullable(),
    stdout: z.string().max(MAX_RUN_OUTPUT),
    stderr: z.string().max(MAX_RUN_OUTPUT),
  })
  .strict();
export type CodeRun = z.infer<typeof CodeRun>;

const RUN_PROGRAM = program(String.raw`
  const { spawnSync } = require("node:child_process");
  const top = await inside(join(root, given));
  const entry = join(top, mode);
  if (!(await lstat(entry)).isFile()) throw new Error("there is no such file to run");
  const { status, error, stdout, stderr } = spawnSync(process.execPath, [entry], {
    cwd: top,
    // the worker holds no credentials; this leaves out whatever else its image may have set
    env: { PATH: process.env.PATH, HOME: "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: ${RUN_TIMEOUT_MS},
    killSignal: "SIGKILL",
    maxBuffer: ${MAX_PRINTED},
  });
  const end = (text) => (text || "").slice(-${MAX_RUN_OUTPUT});
  console.log(JSON.stringify({ executed: true, exitCode: error ? null : status, stdout: end(stdout), stderr: end(stderr) }));
`);

/**
 * Checks the code in a folder, or runs one file of it. Rule 1 of `CLAUDE.md` allows running what a
 * model wrote only in a worker without a network and credentials. `code.run` belongs to the `code`
 * profile, which is that worker, and a sandbox hands out none that it did not find isolated.
 * Any other instruction is turned away and nothing happens.
 */
export const codeTool: SandboxTool = {
  name: "code",
  handles: ["code.run"],
  argv: (action) => {
    if (action.kind !== "code.run") return [];
    const instruction = action.instruction.trim();
    if (instruction === CHECK_INSTRUCTION) return ["node", "-e", CHECK_PROGRAM, "check", action.workspace, ROOT];
    const entry = ENTRY_FILES.find((name) => instruction === runInstruction(name));
    return entry ? ["node", "-e", RUN_PROGRAM, entry, action.workspace, ROOT] : [];
  },
};

/** What a Space may be made of. No scripts: see `space-server.ts`. */
export const SPACE_TYPES = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  txt: "text/plain; charset=utf-8",
} as const;

/** A packed Space. It comes out of a sandbox, so it is parsed before anything in it is served. */
export const SpaceBundle = z
  .object({
    version: z.literal(1),
    files: z
      .array(z.object({ path: WorkspacePath, base64: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict())
      .min(1)
      .max(MAX_SPACE_FILES)
      .refine((files) => files.some((f) => f.path === "index.html"), { message: "must have an index.html" }),
  })
  .strict();
export type SpaceBundle = z.infer<typeof SpaceBundle>;

const PACK_PROGRAM = program(String.raw`
  const top = await inside(join(root, given));
  const files = [];
  let left = ${MAX_SPACE_BYTES};
  for (const path of await walk(top, ${MAX_SPACE_FILES})) {
    if (!/\.(${Object.keys(SPACE_TYPES).join("|")})$/.test(path)) continue;
    const content = await readWhole(join(top, path), left);
    left -= content.length;
    files.push({ path, base64: content.toString("base64") });
  }
  if (!files.some((file) => file.path === "index.html")) throw new Error("there is no index.html");
  console.log(JSON.stringify({ version: 1, files }));
`);

/**
 * Packs a Space. Publishing and deleting change no file, so their program does nothing: that the task
 * was approved and succeeded is the change, and `spacesOf` reads it from there.
 */
export const spaceTool: SandboxTool = {
  name: "space",
  handles: ["space.create", "space.publish", "space.delete"],
  argv: (action: ServerAction) => {
    if (action.kind === "space.create") return ["node", "-e", PACK_PROGRAM, "pack", action.source, ROOT];
    return action.kind === "space.publish" || action.kind === "space.delete" ? ["true"] : [];
  },
};
