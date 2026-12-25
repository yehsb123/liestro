import { isAbsolute, join } from "node:path";
import { digestOf, volumeOf } from "@particle/server-core";

/** Where the server keeps what is not in Postgres. The server and the backup have to agree on it. */
export function stateFolders(stateDir: string) {
  if (!isAbsolute(stateDir)) throw new Error("LIESTRO_STATE_DIR has to be an absolute path");
  const control = join(stateDir, "control");
  /** as `BwrapSandboxHost.directoryOf`; with Docker these are volumes and not here */
  const workspace = (volume: string) => join(stateDir, "workspaces", volume);
  return {
    secrets: join(control, "secrets"),
    schedules: join(control, "schedules"),
    push: join(control, "push"),
    devices: join(control, "devices"),
    passkeys: join(control, "passkeys"),
    /** a file, one per session */
    egressOf: (sessionId: string) => join(control, "egress", `${digestOf("liestro.egress.v1", { sessionId })}.jsonl`),
    deletions: join(control, "deletions"),
    /** one record for each bubblewrap worker that nobody has cleared away */
    workers: join(stateDir, "workers"),
    // a session has one owner, so a folder per session never mixes two people's results
    outputsOf: (sessionId: string) => join(stateDir, "outputs", digestOf("liestro.outputs.v1", { sessionId })),
    filesOf: (sessionId: string) => workspace(volumeOf({ profile: "code", sessionId })),
    /** the memory tool keeps its entries in a folder of its volume */
    memoryOf: (ownerId: string) => join(workspace(volumeOf({ profile: "memory", sessionId: "", ownerId })), "memory"),
  };
}
