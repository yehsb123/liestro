import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { addressesFromHosts, dropEmpty, ensurePushKey, forgetWorkers, leaveTopCgroup } from "./container";

/**
 * The server in a container, see docs/DOCKER.md. The first start makes the keys, and they stay in a
 * volume of their own. With `backup` as the first word it runs the backup command instead.
 */

const SETTINGS = "/etc/liestro/server.env";
const STATE_DIR = "/var/lib/liestro";

process.umask(0o077);
dropEmpty(process.env);
if (!existsSync(SETTINGS)) {
  const init = fileURLToPath(new URL("../../../scripts/liestro-init.mjs", import.meta.url));
  execFileSync(process.execPath, [init, SETTINGS, STATE_DIR], { stdio: ["ignore", "ignore", "inherit"] });
  console.log(`[liestro] new keys were written to ${SETTINGS}. Keep a copy outside this machine, see docs/DOCKER.md`);
}
// what the container was started with goes before what is in the file
process.loadEnvFile(SETTINGS);
dropEmpty(process.env);

if (process.argv[2] === "backup") {
  process.argv.splice(2, 1);
  await import("./backup-main");
} else {
  addressesFromHosts(process.env);
  ensurePushKey(process.env, SETTINGS);
  leaveTopCgroup();
  forgetWorkers(process.env.LIESTRO_STATE_DIR ?? STATE_DIR);
  await import("./server-main");
}
