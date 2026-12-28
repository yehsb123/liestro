import { z } from "zod";

/**
 * Every place the server keeps something, whose it is and what may happen to it. A new kind of
 * data gets a row here first. `docs/DATA_SECURITY_V2.md` explains the reasons.
 */
export const DataArea = z.enum([
  "sessions",
  "audit",
  "secrets",
  "files",
  "memory",
  "browser_profile",
  "spaces",
  "task_output",
  "deletion_ledger",
  "devices",
  "push",
  "schedules",
  "coding_runs",
  "screen_runs",
  "egress_log",
]);
export type DataArea = z.infer<typeof DataArea>;

export type AreaRule = {
  /** whose data it is: the person's, or the server's own record about what it did for them */
  owner: "user" | "server";
  /** the one part that may write it. The work area never writes to a control area. */
  writer: "engine" | "broker" | "executor" | "lifecycle" | "api" | "proxy";
  zone: "control" | "work";
  backup: boolean;
  /** `names` lists what exists without the values */
  export: "content" | "names" | "none";
};

export const DATA_AREAS: Record<DataArea, AreaRule> = {
  sessions: { owner: "user", writer: "engine", zone: "control", backup: true, export: "content" },
  audit: { owner: "server", writer: "engine", zone: "control", backup: true, export: "content" },
  secrets: { owner: "user", writer: "broker", zone: "control", backup: true, export: "names" },
  files: { owner: "user", writer: "executor", zone: "work", backup: true, export: "content" },
  memory: { owner: "user", writer: "executor", zone: "work", backup: true, export: "content" },
  // cookies in here are as good as a password, so the person signs in again instead
  browser_profile: { owner: "user", writer: "executor", zone: "work", backup: false, export: "none" },
  spaces: { owner: "user", writer: "executor", zone: "work", backup: true, export: "content" },
  task_output: { owner: "user", writer: "executor", zone: "work", backup: true, export: "content" },
  // kept apart from backups: restoring an old copy of it would bring deleted data back
  deletion_ledger: { owner: "server", writer: "lifecycle", zone: "control", backup: false, export: "content" },
  // names and times, and next to them the public key each device registered. On a new machine every device
  // is added again, so an old list would be wrong
  devices: { owner: "user", writer: "api", zone: "control", backup: false, export: "content" },
  // whoever knows the address can push to the device
  push: { owner: "user", writer: "api", zone: "control", backup: false, export: "none" },
  // a restored session is stopped, and nothing can run in one
  schedules: { owner: "user", writer: "api", zone: "control", backup: false, export: "content" },
  // the same, and the files a run wrote are in `files`
  coding_runs: { owner: "user", writer: "api", zone: "control", backup: false, export: "content" },
  // the same, and the pages a run read are in `task_output`
  screen_runs: { owner: "user", writer: "api", zone: "control", backup: false, export: "content" },
  egress_log: { owner: "server", writer: "proxy", zone: "control", backup: false, export: "content" },
};
