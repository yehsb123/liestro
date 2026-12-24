import { randomBytes, randomUUID } from "node:crypto";
import { digestOf } from "./digest";
import { MAX_IDENTITY_TTL_MS, signIdentity, type IdentityKeys, type SignedIdentity } from "./identity";

export const PAIRING_TTL_MS = 10 * 60 * 1_000;
const MAX_OFFERS = 20;
const CODE = /^[A-Za-z0-9_-]{43}$/;

export type Pairings = {
  /** A code for one new device of this person, to be shown as a QR code. Good once, for ten minutes. */
  offer(ownerId: string): string;
  /** Trade a code for the credential of a new device, or nothing when the code is not good. */
  redeem(code: unknown): SignedIdentity | undefined;
  /** A fresh credential for a device whose present one was just checked. */
  renew(ownerId: string, deviceId: string): SignedIdentity;
};

/**
 * How a phone becomes a device of its owner. Offers are in memory and as digests only: a restart ends
 * them. A credential lasts a day and is renewed while it is good; a device that is withdrawn cannot
 * renew, because the caller has to `authenticate` it first.
 */
export function createPairings({ keys, clock }: { keys: IdentityKeys; clock: () => string }): Pairings {
  const offers = new Map<string, { ownerId: string; until: number }>();
  const nameOf = (code: string) => digestOf("liestro.pairing.v1", { code });

  const renew = (ownerId: string, deviceId: string): SignedIdentity => {
    const issuedAt = clock();
    const expiresAt = new Date(Date.parse(issuedAt) + MAX_IDENTITY_TTL_MS).toISOString();
    return signIdentity({ kind: "user", id: ownerId, deviceId, credentialId: randomUUID(), issuedAt, expiresAt }, keys);
  };

  return {
    renew,
    offer: (ownerId) => {
      const now = Date.parse(clock());
      for (const [name, { until }] of offers) if (now >= until) offers.delete(name);
      // the oldest goes, so that forgotten ones cannot keep a new device out
      const [oldest] = offers.keys();
      if (offers.size >= MAX_OFFERS && oldest) offers.delete(oldest);
      const code = randomBytes(32).toString("base64url");
      offers.set(nameOf(code), { ownerId, until: now + PAIRING_TTL_MS });
      return code;
    },
    redeem: (code) => {
      if (typeof code !== "string" || !CODE.test(code)) return undefined;
      const name = nameOf(code);
      const offer = offers.get(name);
      offers.delete(name);
      return offer && Date.parse(clock()) < offer.until ? renew(offer.ownerId, randomUUID()) : undefined;
    },
  };
}
