import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import { deviceKey } from "./devices";
import { Sha256 } from "./digest";
import { createPresenceChallenges, type ConfirmPresence } from "./presence";
import type { Actor } from "./state";
import { CredentialId, checkAssertion, readRegistration, type PasskeySite } from "./webauthn";

/**
 * The key behind one device's lock. It is not part of `DeviceRecord`, because that one is read and
 * written back on every renewal, and a counter or a key could be lost in between.
 */
export const PasskeyRecord = z
  .object({
    ownerId: Identifier,
    deviceId: Identifier,
    credentialId: CredentialId,
    /** SPKI. The private half never leaves the device. */
    publicKey: z.string().min(1).max(1_000),
    signCount: z.number().int().nonnegative(),
    enrolledAt: IsoTimestamp,
  })
  .strict();
export type PasskeyRecord = z.infer<typeof PasskeyRecord>;

export interface PasskeyStore {
  put(key: string, record: PasskeyRecord): Promise<void>;
  get(key: string): Promise<PasskeyRecord | undefined>;
  delete(key: string): Promise<boolean>;
}

type Device = { ownerId: string; deviceId: string };

export type Passkeys = {
  rpId: string;
  /** What a device that was paired this moment may enrol its lock with, once. Only the answer to the pairing may hold it. */
  invite(device: Device): string;
  /** Whether the lock was enrolled. A device has one, and it is never replaced. */
  enrol(device: Device, registration: unknown): Promise<boolean>;
  forget(device: Device): Promise<void>;
  confirm: ConfirmPresence;
};

/**
 * Each device's lock, checked with WebAuthn. A device's credential does not get anybody an invitation,
 * so whoever steals one cannot enrol a lock of their own. `docs/adr/0017` has the reasons.
 *
 * Invitations and the order of the writes are in this process, so one process serves one installation.
 */
export function createPasskeys({ site, store, clock }: { site: PasskeySite; store: PasskeyStore; clock: () => string }): Passkeys {
  const invitations = createPresenceChallenges(clock);
  const actorOf = ({ ownerId, deviceId }: Device): Actor => ({ kind: "user", id: ownerId, deviceId });
  const last = new Map<string, Promise<unknown>>();
  /** One at a time for each device, so that two answers with the same counter cannot both pass. */
  const inTurn = <T>(key: string, step: () => Promise<T>): Promise<T> => {
    const mine = (last.get(key) ?? Promise.resolve()).then(step, step);
    last.set(key, mine);
    const leave = () => void (last.get(key) === mine && last.delete(key));
    mine.then(leave, leave);
    return mine;
  };

  return {
    rpId: site.rpId,
    invite: (device) => invitations.issue(actorOf(device)),
    enrol: async (device, registration) => {
      const made = readRegistration(registration, site);
      if (!made || !invitations.take(actorOf(device), made.challenge)) return false;
      const { ownerId, deviceId } = device;
      const { credentialId, publicKey, signCount } = made;
      const key = deviceKey(ownerId, deviceId);
      return inTurn(key, async () => {
        if (await store.get(key)) return false;
        await store.put(key, { ownerId, deviceId, credentialId, publicKey, signCount, enrolledAt: clock() });
        return true;
      });
    },
    forget: ({ ownerId, deviceId }) => {
      const key = deviceKey(ownerId, deviceId);
      return inTurn(key, async () => void (await store.delete(key)));
    },
    confirm: async ({ kind, id, deviceId }, assertion, challenge) => {
      if (kind !== "user" || deviceId === undefined || !Sha256.safeParse(challenge).success) return false;
      const key = deviceKey(id, deviceId);
      return inTurn(key, async () => {
        const held = await store.get(key);
        if (!held || held.ownerId !== id || held.deviceId !== deviceId) return false;
        const signCount = checkAssertion(assertion, held, challenge, site);
        if (signCount === undefined) return false;
        // before the yes: a counter that could not be saved would let the same answer through again
        if (signCount !== held.signCount) await store.put(key, { ...held, signCount });
        return true;
      });
    },
  };
}
