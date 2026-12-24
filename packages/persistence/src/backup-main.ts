import { createSecretKey } from "node:crypto";
import { readdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  DeletionLedgers,
  FileSecretVault,
  SandboxPreference,
  WORKER_UID,
  backUp,
  restore,
  type BackupPlaces,
} from "@particle/server-core";
import { connect } from "./pg";
import { PgSessionStore, ensureServerSchema } from "./server-store";
import { stateFolders } from "./state-folders";

/**
 * One person's backup, with the server stopped:
 *   pnpm --filter @particle/persistence backup create <person> /absolute/path/of/the/file
 *   pnpm --filter @particle/persistence backup restore <person> /absolute/path/of/the/file
 * It reads the same settings as the server, and LIESTRO_KEY_BACKUP. See docs/INSTALL_SERVER.md.
 */

const KEY_ID = "backup-1";
const say = (line: string) => console.log(`[liestro] ${line}`);

function needed(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main([command, ownerId, file, ...more]: string[]): Promise<void> {
  if ((command !== "create" && command !== "restore") || !ownerId || !file || more.length > 0) {
    throw new Error("use: backup create|restore <person> </absolute/path>");
  }
  // pnpm runs this in the package's own folder, where nobody would look for the file
  if (!isAbsolute(file)) throw new Error("the path of the backup has to be absolute");
  const text = needed("LIESTRO_KEY_BACKUP");
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw new Error("LIESTRO_KEY_BACKUP has to be 32 bytes in hexadecimal");
  if (text.toLowerCase() === process.env.LIESTRO_KEY_VAULT?.trim().toLowerCase()) {
    throw new Error("LIESTRO_KEY_BACKUP has to be another key than LIESTRO_KEY_VAULT");
  }
  const key = { id: KEY_ID, key: createSecretKey(Buffer.from(text, "hex")) };

  const sandbox = SandboxPreference.parse(process.env.LIESTRO_SANDBOX?.trim() || "auto");
  if (sandbox === "docker" || (sandbox === "auto" && process.env.LIESTRO_WORKER_IMAGE?.trim())) {
    // a backup without the files would look like a whole one
    throw new Error("with Docker the files are in its volumes, and those cannot be backed up yet");
  }
  const folders = stateFolders(needed("LIESTRO_STATE_DIR"));
  const workers = await readdir(folders.workers).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  if (workers.length > 0) throw new Error("there are workers: stop the server, or start and stop it once if it crashed");

  const { sql } = connect(needed("DATABASE_URL"));
  try {
    await ensureServerSchema(sql);
    const places: BackupPlaces = {
      sessions: new PgSessionStore(sql),
      vault: new FileSecretVault(folders.secrets),
      ledgers: new DeletionLedgers(folders.deletions),
      filesOf: folders.filesOf,
      memoryOf: folders.memoryOf,
      outputsOf: folders.outputsOf,
      system: async () => ({ kind: "system", id: "backup" }),
      clock: () => new Date().toISOString(),
      ...(process.getuid?.() === 0 ? { workerUid: WORKER_UID } : {}),
    };
    if (command === "create") {
      const { manifest, skipped } = await backUp(places, ownerId, file, key);
      if (manifest.items.length === 0) say(`there is nothing of ${ownerId} here, check the name`);
      for (const path of skipped) say(`left out, because it is not a regular file: ${path}`);
      say(`${manifest.items.length} items are in ${file}. Copy ${folders.deletions} to another place as well`);
    } else {
      const { restored, kept, leftOut } = await restore(places, ownerId, file, (id) => (id === KEY_ID ? key.key : undefined));
      say(`${restored} items were restored, ${kept} were already here, ${leftOut} stay deleted`);
    }
  } finally {
    await sql.end({ timeout: 1 });
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  say(`failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
