import { isAbsolute, join } from "node:path";
import { WorkerProfile, digestOf, volumeOf } from "@particle/server-core";

/** Where the server keeps what is not in Postgres. The server and the backup have to agree on it. */
export function stateFolders(stateDir: string) {
  if (!isAbsolute(stateDir)) throw new Error("LIESTRO_STATE_DIR has to be an absolute path");
  const control = join(stateDir, "control");
  /** as `BwrapSandboxHost.directoryOf`; with Docker these are volumes and not here */
  const workspace = (volume: string) => join(stateDir, "workspaces", volume);
  const outputsOf = (sessionId: string) => join(stateDir, "outputs", digestOf("liestro.outputs.v1", { sessionId }));
  const memoryFolderOf = (ownerId: string) => workspace(volumeOf({ profile: "memory", sessionId: "", ownerId }));
  return {
    secrets: join(control, "secrets"),
    schedules: join(control, "schedules"),
    coding: join(control, "coding"),
    screenRuns: join(control, "screen-runs"),
    push: join(control, "push"),
    devices: join(control, "devices"),
    /** the public key of each device */
    deviceKeys: join(control, "device-keys"),
    /** what a person asked to have erased and is not gone yet */
    erasures: join(control, "erasures"),
    /** a file, one per session */
    egressOf: (sessionId: string) => join(control, "egress", `${digestOf("liestro.egress.v1", { sessionId })}.jsonl`),
    deletions: join(control, "deletions"),
    /** one record for each bubblewrap worker that nobody has cleared away */
    workers: join(stateDir, "workers"),
    // a session has one owner, so a folder per session never mixes two people's results
    outputsOf,
    filesOf: (sessionId: string) => workspace(volumeOf({ profile: "code", sessionId })),
    memoryFolderOf,
    /** the memory tool keeps its entries in a folder of its volume */
    memoryOf: (ownerId: string) => join(memoryFolderOf(ownerId), "memory"),
    /** everything of a session, whatever kind of worker wrote it */
    foldersOf: (sessionId: string) => [
      ...WorkerProfile.options.filter((profile) => profile !== "memory").map((profile) => workspace(volumeOf({ profile, sessionId }))),
      outputsOf(sessionId),
    ],
  };
}
