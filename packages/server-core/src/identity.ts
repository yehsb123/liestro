import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { Identifier, IsoTimestamp, SessionId } from "@particle/contracts";
import type { RefusalCode } from "./commands";
import { Sha256, macMatches, macOf } from "./digest";
import type { Actor } from "./state";
import { subjectKey, type RevocationSubject } from "./subjects";
import { testDoublesAllowed } from "./test-doubles";

/** Longest a credential may live. A longer one is refused even when it is signed. */
export const MAX_IDENTITY_TTL_MS = 24 * 60 * 60 * 1_000;

/** A machine's clock may be set back a little between issuing a credential and checking it. */
const CLOCK_SET_BACK_MS = 5_000;

/**
 * A worker is a kind of its own and never becomes an `Actor`, so it cannot send a command. All it
 * can do with its identity is redeem an execution grant made out to it.
 */
export const PrincipalKind = z.enum(["user", "agent", "system", "worker"]);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

export const IdentityClaims = z
  .object({
    kind: PrincipalKind,
    id: Identifier,
    credentialId: Identifier,
    /** the one session this identity is good for */
    sessionId: SessionId.optional(),
    deviceId: Identifier.optional(),
    issuedAt: IsoTimestamp,
    expiresAt: IsoTimestamp,
  })
  .strict()
  .superRefine((claims, ctx) => {
    if ((claims.kind === "agent" || claims.kind === "worker") && claims.sessionId === undefined) {
      ctx.addIssue({ code: "custom", message: `a ${claims.kind} belongs to one session`, path: ["sessionId"] });
    }
  });
export type IdentityClaims = z.infer<typeof IdentityClaims>;

export const SignedIdentity = z.object({ claims: IdentityClaims, mac: Sha256 }).strict();
export type SignedIdentity = z.infer<typeof SignedIdentity>;

/** One key per kind, so that whoever holds a worker's key cannot sign for a person. */
export type IdentityKeys = Readonly<Record<PrincipalKind, KeyObject>>;

const purposeOf = (kind: PrincipalKind) => `doom.identity.${kind}.v1`;

/** For the part of the control area that has just checked a login, a device or a process. */
export function signIdentity(claims: IdentityClaims, keys: IdentityKeys): SignedIdentity {
  const checked = IdentityClaims.parse(claims);
  return { claims: checked, mac: macOf(purposeOf(checked.kind), checked, keys[checked.kind]) };
}

export type WorkerIdentity = { readonly workerId: string; readonly sessionId: string };

export type Authenticated =
  | { ok: true; kind: "actor"; actor: Actor }
  | { ok: true; kind: "worker"; worker: WorkerIdentity }
  | { ok: false; code: "unauthenticated" | "identity_expired" };

/**
 * What `authenticate` vouched for, by the object it handed out. A copy or a look-alike with the
 * same fields is not in here, so an identity cannot be written by hand.
 */
const verified = new WeakMap<object, { claims: IdentityClaims; isRevoked: () => Promise<boolean> }>();

const claimsOf = (who: object): IdentityClaims | undefined => verified.get(who)?.claims;

/** Whose withdrawal ends this identity, besides that of the credential itself. */
function subjectsOfClaims({ kind, id, sessionId, deviceId }: IdentityClaims): string[] {
  const subjects: RevocationSubject[] = [];
  if (kind === "user") subjects.push({ kind: "user", userId: id });
  if (kind === "user" && deviceId !== undefined) subjects.push({ kind: "device", userId: id, deviceId });
  if (sessionId !== undefined) subjects.push({ kind: "session", sessionId });
  if (kind === "agent" && sessionId !== undefined) subjects.push({ kind: "agent", sessionId, agentId: id });
  return subjects.map(subjectKey);
}

/**
 * Answers whether a credential, or anybody in `subjects`, was withdrawn. `subjects` are keys for
 * `GrantLedger.isRevoked`. It is asked again on every use, not only at the login.
 */
export type IsRevoked = (credentialId: string, subjects: readonly string[]) => Promise<boolean>;

/**
 * Turn a signed credential into the caller's identity. Nothing else about the request is looked
 * at: a user id or a role sent next to the credential has no way in.
 */
export async function authenticate(
  credential: unknown,
  deps: { keys: IdentityKeys; isRevoked: IsRevoked },
  now: string,
): Promise<Authenticated> {
  const parsed = SignedIdentity.safeParse(credential);
  if (!parsed.success) return { ok: false, code: "unauthenticated" };
  const { claims, mac } = parsed.data;
  if (!macMatches(mac, purposeOf(claims.kind), claims, deps.keys[claims.kind])) return { ok: false, code: "unauthenticated" };

  const at = Date.parse(IsoTimestamp.parse(now));
  const from = Date.parse(claims.issuedAt);
  const until = Date.parse(claims.expiresAt);
  if (from > at + CLOCK_SET_BACK_MS || until - from > MAX_IDENTITY_TTL_MS) return { ok: false, code: "unauthenticated" };
  if (at >= until) return { ok: false, code: "identity_expired" };
  const subjects = subjectsOfClaims(claims);
  const isRevoked = () => deps.isRevoked(claims.credentialId, subjects);
  if (await isRevoked()) return { ok: false, code: "unauthenticated" };

  if (claims.kind === "worker") {
    const worker: WorkerIdentity = Object.freeze({ workerId: claims.id, sessionId: claims.sessionId ?? "" });
    verified.set(worker, { claims, isRevoked });
    return { ok: true, kind: "worker", worker };
  }
  const actor: Actor = Object.freeze({
    kind: claims.kind,
    id: claims.id,
    ...(claims.deviceId !== undefined ? { deviceId: claims.deviceId } : {}),
  });
  verified.set(actor, { claims, isRevoked });
  return { ok: true, kind: "actor", actor };
}

/**
 * Whether an identity handed out earlier was withdrawn since. It rejects when nobody can say, and
 * the caller has to stop then. For an object nobody vouched for, `identityFault` has the answer.
 */
export async function isIdentityRevoked(who: object): Promise<boolean> {
  return (await verified.get(who)?.isRevoked()) ?? false;
}

function isPast(time: string, now: string): boolean {
  // written so that an unreadable clock counts as past
  return !(Date.parse(now) < Date.parse(time));
}

/** Why this actor may not act on this session, as far as who they are goes. Ownership comes after. */
export function identityFault(actor: Actor, sessionId: string, now: string): RefusalCode | undefined {
  const claims = claimsOf(actor);
  if (!claims) return testDoublesAllowed() ? undefined : "unauthenticated";
  if (claims.kind === "worker") return "unauthenticated";
  if (isPast(claims.expiresAt, now)) return "identity_expired";
  return claims.sessionId !== undefined && claims.sessionId !== sessionId ? "wrong_session" : undefined;
}

/** Whether this is the person themselves, for things that belong to a person and to no session. */
export function isVerifiedOwner(actor: Actor | undefined, ownerId: string, now: string): boolean {
  if (!actor) return testDoublesAllowed();
  const claims = claimsOf(actor);
  if (!claims) return testDoublesAllowed() && actor.kind === "user" && actor.id === ownerId;
  // an identity made out to one session reaches nothing outside that session
  return (
    claims.kind === "user" && claims.sessionId === undefined && claims.id === ownerId && !isPast(claims.expiresAt, now)
  );
}

/** Whether this is the server's own machinery, and not a part of it that serves one session. */
export function isVerifiedSystem(actor: Actor, now: string): boolean {
  const claims = claimsOf(actor);
  return claims?.kind === "system" && claims.sessionId === undefined && !isPast(claims.expiresAt, now);
}

/** There is no exception for tests here: a worker is verified or it is nobody. */
export function workerFault(worker: WorkerIdentity | undefined, now: string): RefusalCode | undefined {
  const claims = worker && claimsOf(worker);
  if (claims?.kind !== "worker") return "unauthenticated";
  return isPast(claims.expiresAt, now) ? "identity_expired" : undefined;
}
