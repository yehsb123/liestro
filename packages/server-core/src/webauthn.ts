import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import { deviceKey, type DeviceStore } from "./devices";
import { Sha256 } from "./digest";
import type { ConfirmPresence } from "./presence";
import type { Actor } from "./state";

/**
 * How long after it was paired a device may register its key. Later, whoever stole the credential of a
 * device without a key could register one of their own, and the lock would prove nothing.
 */
export const ENROL_MS = 10 * 60 * 1_000;

const Base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** The public half of the key a device keeps behind its lock. There is one for each device. */
export const DeviceKeyRecord = z
  .object({
    ownerId: Identifier,
    deviceId: Identifier,
    credentialId: Base64Url.max(1_400),
    /** SubjectPublicKeyInfo, as the browser hands it over */
    publicKey: Base64Url.max(2_000),
    signCount: z.number().int().nonnegative(),
    createdAt: IsoTimestamp,
  })
  .strict();
export type DeviceKeyRecord = z.infer<typeof DeviceKeyRecord>;

/** `JsonFiles` is one. */
export interface DeviceKeyStore {
  put(key: string, record: DeviceKeyRecord): Promise<void>;
  get(key: string): Promise<DeviceKeyRecord | undefined>;
  delete(key: string): Promise<boolean>;
}

/** The page the keys belong to. A browser offers a key to no other. */
export type PresenceAddress = { origin: string; rpId: string };

/** The address as WebAuthn needs it, or nothing where browsers do not offer it: without TLS, and for an IP address. */
export function presenceAddress(publicUrl: string): PresenceAddress | undefined {
  const { protocol, origin, hostname } = new URL(publicUrl);
  const local = hostname === "localhost" || hostname.endsWith(".localhost");
  if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return undefined;
  return protocol === "https:" || local ? { origin, rpId: hostname } : undefined;
}

/** What the page sends after `navigator.credentials.create`, each part as base64url. */
const Registration = z
  .object({ clientDataJSON: Base64Url.max(4_000), authenticatorData: Base64Url.max(8_000), publicKey: Base64Url.max(2_000) })
  .strict();
/** What the page sends after `navigator.credentials.get`. */
const Assertion = z
  .object({ clientDataJSON: Base64Url.max(4_000), authenticatorData: Base64Url.max(8_000), signature: Base64Url.max(2_000) })
  .strict();

const ClientData = z.object({
  type: z.string(),
  challenge: z.string(),
  origin: z.string(),
  crossOrigin: z.boolean().optional(),
});

const bytes = (text: string) => Buffer.from(text, "base64url");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();

/** A person touched it, and it checked that it was them: a fingerprint, a face or the code of the lock. */
const PRESENT_AND_VERIFIED = 0x01 | 0x04;
const HAS_CREDENTIAL = 0x40;

/** Whether the browser asked for this, on this page, for this challenge. */
function askedHere(raw: Buffer, type: "webauthn.create" | "webauthn.get", challenge: string, { origin }: PresenceAddress): boolean {
  if (!Sha256.safeParse(challenge).success) return false;
  const data = ClientData.parse(JSON.parse(raw.toString("utf8")));
  return (
    data.type === type &&
    data.challenge === Buffer.from(challenge, "hex").toString("base64url") &&
    data.origin === origin &&
    data.crossOrigin !== true
  );
}

/** What the device says about itself: 32 bytes for the page, one of flags, four of a counter. */
function unlockedFor(data: Buffer, { rpId }: PresenceAddress): { flags: number; signCount: number } | undefined {
  if (data.length < 37 || !data.subarray(0, 32).equals(sha256(rpId))) return undefined;
  const flags = data.readUInt8(32);
  return (flags & PRESENT_AND_VERIFIED) === PRESENT_AND_VERIFIED ? { flags, signCount: data.readUInt32BE(33) } : undefined;
}

/** ES256 or RS256, the two the page asks for. */
function usableKey(spki: Buffer): KeyObject | undefined {
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  const { namedCurve, modulusLength = 0 } = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType === "ec" && namedCurve === "prime256v1") return key;
  return key.asymmetricKeyType === "rsa" && modulusLength >= 2_048 ? key : undefined;
}

/** A form that cannot be read is a no. What fails in a store is not caught here. */
function readable<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export type PresenceView = {
  rpId: string;
  /** the key of the device that asks, if it has one */
  credentialId?: string;
  /** whether it may register one now */
  canRegister: boolean;
};

/**
 * Checks that a person has just unlocked their device, with WebAuthn. The device signs the challenge
 * itself, which for an approval is the digest of the question, so a yes to one question is a yes to no
 * other. The key never leaves the device.
 *
 * It cannot say what was on the screen: whoever controls the page can show one question and ask the
 * device about another. Which device it is comes from the credential of the request. No statement of the
 * maker is asked for, so the server knows the key and not what kind of device holds it.
 */
export class DeviceKeys {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: {
      store: DeviceKeyStore;
      devices: Pick<DeviceStore, "get">;
      address: PresenceAddress;
      clock: () => string;
    },
  ) {}

  async of({ id, deviceId }: Actor): Promise<PresenceView> {
    const { rpId } = this.deps.address;
    if (deviceId === undefined) return { rpId, canRegister: false };
    const held = await this.deps.store.get(deviceKey(id, deviceId));
    return held ? { rpId, credentialId: held.credentialId, canRegister: false } : { rpId, canRegister: await this.isNew(id, deviceId) };
  }

  /** Keep the key of a device that was just paired. One that has a key keeps it: a new one takes a new pairing. */
  register(actor: Actor, response: unknown, challenge: string): Promise<boolean> {
    return this.oneByOne(async () => {
      const { store, address, clock } = this.deps;
      const { id: ownerId, deviceId } = actor;
      if (deviceId === undefined) return false;
      const key = deviceKey(ownerId, deviceId);
      if ((await store.get(key)) || !(await this.isNew(ownerId, deviceId))) return false;

      const read = readable(() => {
        const { clientDataJSON, authenticatorData, publicKey } = Registration.parse(response);
        const data = bytes(authenticatorData);
        const unlocked = unlockedFor(data, address);
        if (!unlocked || (unlocked.flags & HAS_CREDENTIAL) === 0) return undefined;
        if (!askedHere(bytes(clientDataJSON), "webauthn.create", challenge, address) || !usableKey(bytes(publicKey))) return undefined;
        // 16 bytes name the model, then come the length of the credential's id and the id
        const length = data.readUInt16BE(53);
        const credentialId = data.subarray(55, 55 + length);
        if (length === 0 || credentialId.length !== length) return undefined;
        return { credentialId: credentialId.toString("base64url"), publicKey, signCount: unlocked.signCount };
      });
      if (!read) return false;
      await store.put(key, DeviceKeyRecord.parse({ ownerId, deviceId, ...read, createdAt: clock() }));
      return true;
    });
  }

  /** `ConfirmPresence` for the API. */
  readonly confirm: ConfirmPresence = (actor, assertion, challenge) =>
    this.oneByOne(async () => {
      const { store, address } = this.deps;
      if (actor.kind !== "user" || actor.deviceId === undefined) return false;
      const key = deviceKey(actor.id, actor.deviceId);
      const held = await store.get(key);
      if (!held || held.ownerId !== actor.id || held.deviceId !== actor.deviceId) return false;

      const signCount = readable(() => {
        const { clientDataJSON, authenticatorData, signature } = Assertion.parse(assertion);
        const [client, data] = [bytes(clientDataJSON), bytes(authenticatorData)];
        const unlocked = unlockedFor(data, address);
        const publicKey = usableKey(bytes(held.publicKey));
        if (!unlocked || !publicKey || !askedHere(client, "webauthn.get", challenge, address)) return undefined;
        const signed = Buffer.concat([data, sha256(client)]);
        return verify("sha256", signed, publicKey, bytes(signature)) ? unlocked.signCount : undefined;
      });
      if (signCount === undefined) return false;
      // one that counts and did not move on is a copy; many do not count and always say zero
      if ((signCount > 0 || held.signCount > 0) && signCount <= held.signCount) return false;
      if (signCount !== held.signCount) await store.put(key, { ...held, signCount });
      return true;
    });

  async remove(ownerId: string, deviceId: string): Promise<void> {
    await this.oneByOne(() => this.deps.store.delete(deviceKey(ownerId, deviceId)));
  }

  private async isNew(ownerId: string, deviceId: string): Promise<boolean> {
    const device = await this.deps.devices.get(deviceKey(ownerId, deviceId));
    const age = device ? Date.parse(this.deps.clock()) - Date.parse(device.pairedAt) : NaN;
    return age >= 0 && age < ENROL_MS;
  }

  /** So that two requests cannot both find no key, or both read the same counter. */
  private oneByOne<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }
}
