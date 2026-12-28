import { randomBytes } from "node:crypto";
import type { Actor } from "./state";

/** How long a person has to unlock their device for something that has no digest of its own. */
export const PRESENCE_TTL_MS = 2 * 60 * 1_000;

/**
 * Whether this person has just unlocked this device for exactly `challenge`. A WebAuthn assertion is
 * what `assertion` is meant to be, and `challenge` is what it has to be signed over: the digest of the
 * approval, or a value from `createPresenceChallenges`. An assertion over anything else is a no.
 *
 * `DeviceKeys.confirm` is one. Where there is none the answer is no, never yes.
 */
export type ConfirmPresence = (actor: Actor, assertion: unknown, challenge: string) => Promise<boolean>;

export type PresenceChallenges = {
  /** A new one for this device. It replaces the one before. */
  issue(actor: Actor): string;
  /** Whether it is the one this device was given and still in time. It is gone afterwards either way. */
  take(actor: Actor, challenge: string): boolean;
};

/** In memory: a restart only means that the person is asked once more. */
export function createPresenceChallenges(clock: () => string): PresenceChallenges {
  const open = new Map<string, { challenge: string; until: number }>();
  const keyOf = ({ id, deviceId }: Actor) => JSON.stringify([id, deviceId ?? null]);
  return {
    issue: (actor) => {
      const now = Date.parse(clock());
      for (const [key, { until }] of open) if (now >= until) open.delete(key);
      const challenge = randomBytes(32).toString("hex");
      open.set(keyOf(actor), { challenge, until: now + PRESENCE_TTL_MS });
      return challenge;
    },
    take: (actor, challenge) => {
      const held = open.get(keyOf(actor));
      open.delete(keyOf(actor));
      return held !== undefined && held.challenge === challenge && Date.parse(clock()) < held.until;
    },
  };
}
