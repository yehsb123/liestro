import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { Identifier, IsoTimestamp, SessionId } from "@particle/contracts";
import type { ServerActionKind } from "./actions";
import { Sha256, canonicalJson, macMatches, macOf } from "./digest";
import { WorkerSpec, workerSpec, type WorkerProfile } from "./worker-isolation";

/** How long a look at a running container is believed. */
export const MAX_ISOLATION_PROOF_TTL_MS = 5 * 60 * 1_000;

/**
 * What the `ServerHost` read back from the container it started. It has to come from inspecting
 * the running container, not from the spec it meant to start. `DockerSandboxHost` does that.
 */
export const IsolationReport = z
  .object({
    workerId: Identifier,
    sessionId: SessionId,
    /** the one tool installed in this worker */
    tool: Identifier,
    spec: WorkerSpec,
    observedAt: IsoTimestamp,
    expiresAt: IsoTimestamp,
  })
  .strict();
export type IsolationReport = z.infer<typeof IsolationReport>;

export const IsolationProof = z.object({ report: IsolationReport, mac: Sha256 }).strict();
export type IsolationProof = z.infer<typeof IsolationProof>;

const PURPOSE = "doom.isolation.v1";

export function signIsolation(report: IsolationReport, key: KeyObject): IsolationProof {
  return { report, mac: macOf(PURPOSE, report, key) };
}

/** Where each action has to run. Memory has a worker of its own, so code a model wrote cannot read it. */
const PROFILE_OF: Record<ServerActionKind, WorkerProfile> = {
  "file.read": "code",
  "file.write": "code",
  "file.delete": "code",
  "memory.search": "memory",
  "memory.save": "memory",
  "browser.read": "browser",
  "browser.open": "browser",
  "browser.click": "browser",
  "browser.fill": "browser",
  "browser.fill_credential": "browser",
  "desktop.read": "desktop",
  "desktop.click": "desktop",
  "desktop.click_at": "desktop",
  "desktop.type": "desktop",
  "code.run": "code",
  // packing a Space reads the files in the code worker's volume; nothing of the Space is run
  "space.create": "code",
  "space.publish": "code",
  "space.delete": "code",
  "connector.call": "connector",
};

export function profileOf(kind: ServerActionKind): WorkerProfile {
  return PROFILE_OF[kind];
}

/**
 * The one profile a tool's worker is started with. Throws for one that is not for tools: a connector
 * has a way out and is started by `BwrapConnectorHost`, and nothing starts a browser or a desktop yet.
 */
export function sandboxProfileOf(handles: readonly ServerActionKind[]): "code" | "memory" {
  const [profile, ...others] = new Set(handles.map(profileOf));
  if (others.length > 0) throw new Error("a tool works in one kind of worker only");
  if (profile !== "code" && profile !== "memory") {
    throw new Error("a tool only gets a worker without a network");
  }
  return profile;
}

/**
 * The report, if the host signed it and the worker is isolated the way this session and this
 * action need. `WorkerSpec` alone would let through a volume that belongs to the database or
 * another session, so the spec has to equal the one this package works out. `ownerId` is the
 * session's owner as it was saved, and decides whose memories a memory worker may hold.
 */
export function openIsolationProof(
  proof: unknown,
  need: { key: KeyObject; sessionId: string; ownerId: string; action: ServerActionKind; now: string },
): IsolationReport | undefined {
  const parsed = IsolationProof.safeParse(proof);
  if (!parsed.success) return undefined;
  const { report, mac } = parsed.data;
  if (!macMatches(mac, PURPOSE, report, need.key)) return undefined;
  const profile = PROFILE_OF[need.action];
  if (report.sessionId !== need.sessionId || report.spec.profile !== profile) return undefined;

  const from = Date.parse(report.observedAt);
  const until = Date.parse(report.expiresAt);
  const at = Date.parse(need.now);
  if (!(from <= at && at < until) || until - from > MAX_ISOLATION_PROOF_TTL_MS) return undefined;

  const wanted = workerSpec({ profile, image: report.spec.image, sessionId: need.sessionId, ownerId: need.ownerId });
  return canonicalJson(report.spec) === canonicalJson(wanted) ? report : undefined;
}
