import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateFolders } from "./state-folders";

/** What has to be put right before the server runs in a container. `container-main.ts` calls these. */

type Env = Record<string, string | undefined>;

/** Compose hands over an empty value for a setting nobody made. Taken out, the settings file counts. */
export function dropEmpty(env: Env): void {
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("LIESTRO_") && value?.trim() === "") delete env[name];
  }
}

/** The two names Caddy gets certificates for are also the server's addresses, unless those are set. */
export function addressesFromHosts(env: Env): void {
  const [body, spaces] = [env.LIESTRO_PUBLIC_HOST?.trim(), env.LIESTRO_SPACE_HOST?.trim()];
  if (!body && !spaces) return;
  if (!body || !spaces) throw new Error("LIESTRO_PUBLIC_HOST and LIESTRO_SPACE_HOST go together");
  env.LIESTRO_PUBLIC_URL ??= `https://${body}`;
  env.LIESTRO_SPACE_URL ??= `https://${spaces}`;
}

/**
 * Web push needs a contact from a person and a key from nobody. The key is kept with the others.
 *
 * It also stays in the file when the contact is taken out again, because a new one would end every
 * subscription. The server does not start on a key without a contact, so it is not told of it then.
 */
export function ensurePushKey(env: Env, settingsFile: string): void {
  if (!env.LIESTRO_PUSH_CONTACT?.trim()) {
    delete env.LIESTRO_KEY_PUSH;
    return;
  }
  if (env.LIESTRO_KEY_PUSH?.trim()) return;
  const key = randomBytes(32).toString("hex");
  appendFileSync(settingsFile, `\nLIESTRO_KEY_PUSH=${key}\n`);
  env.LIESTRO_KEY_PUSH = key;
}

/**
 * Move every process of the container into a cgroup below the top one. The kernel lets a cgroup hand
 * its limits down only when no process is in it, and `CgroupLimits` makes the workers' next to this.
 */
export function leaveTopCgroup(root = "/sys/fs/cgroup"): void {
  if (!existsSync(join(root, "cgroup.controllers"))) return; // not cgroup v2: the server says so itself
  const own = join(root, "server");
  mkdirSync(own, { recursive: true });
  for (const pid of readFileSync(join(root, "cgroup.procs"), "utf8").split("\n").filter(Boolean)) {
    try {
      writeFileSync(join(own, "cgroup.procs"), pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; // it has ended since
    }
  }
}

/**
 * Forget the workers of an earlier container. They ended with it, because the kernel ends a pid
 * namespace as a whole, but their records name a namespace that is gone and would stop the server
 * from starting. Only right when no other container uses the same state folder.
 */
export function forgetWorkers(stateDir: string): void {
  rmSync(stateFolders(stateDir).workers, { recursive: true, force: true });
}
