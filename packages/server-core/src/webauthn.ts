import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { Sha256 } from "./digest";

/** What a key is tied to: the page it is used on, and the host name the browser scopes it by. */
export type PasskeySite = { origin: string; rpId: string };

/** The site of a public address, or nothing where browsers offer no WebAuthn: without TLS, or on a bare IP address. */
export function passkeySite(publicUrl: string): PasskeySite | undefined {
  const { protocol, hostname, origin } = new URL(publicUrl);
  const secure = protocol === "https:" || hostname === "localhost";
  return secure && isIP(hostname.replace(/^\[|\]$/g, "")) === 0 ? { origin, rpId: hostname } : undefined;
}

const Bytes = z.string().max(8_000).regex(/^[A-Za-z0-9_-]+$/).transform((text) => Buffer.from(text, "base64url"));
export const CredentialId = z.string().min(1).max(1_400).regex(/^[A-Za-z0-9_-]+$/);
const Registration = z.object({ clientDataJSON: Bytes, authenticatorData: Bytes }).strict();
const Assertion = Registration.extend({ id: CredentialId, signature: Bytes }).strict();
/** Browsers may add fields to it at any time, so others are let through. */
const ClientData = z.object({
  type: z.string(),
  challenge: z.string().transform((text) => Buffer.from(text, "base64url").toString("hex")).pipe(Sha256),
  origin: z.string(),
  crossOrigin: z.literal(false).optional(),
});

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const HAS_KEY = 0x40;
/** the hash of the host name, the flags and the counter */
const HEAD = 37;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();

/** The challenge that was signed, in the hexadecimal it was given out in, if it was signed on this site. */
function challengeIn(clientData: Buffer, type: string, site: PasskeySite): string | undefined {
  let told: unknown;
  try {
    told = JSON.parse(clientData.toString("utf8"));
  } catch {
    return undefined;
  }
  const parsed = ClientData.safeParse(told);
  return parsed.success && parsed.data.type === type && parsed.data.origin === site.origin ? parsed.data.challenge : undefined;
}

/** The flags and the counter, if this site's authenticator had a person there who unlocked it. */
function headOf(data: Buffer, site: PasskeySite): { flags: number; signCount: number } | undefined {
  if (data.length < HEAD || !data.subarray(0, 32).equals(sha256(site.rpId))) return undefined;
  const flags = data.readUInt8(32);
  return flags & USER_PRESENT && flags & USER_VERIFIED ? { flags, signCount: data.readUInt32BE(33) } : undefined;
}

/**
 * CTAP2 has one spelling for each kind of key, so the bytes around the numbers are compared and there is
 * no CBOR reader. ES256 on P-256 is what phones make. RS256 with 2048 bits is what older Windows Hello makes.
 */
function readKey(cose: Buffer): KeyObject | undefined {
  const at = (offset: number, hex: string) => cose.subarray(offset, offset + hex.length / 2).toString("hex") === hex;
  const part = (from: number, length: number) => cose.subarray(from, from + length).toString("base64url");
  try {
    if (cose.length >= 77 && at(0, "a5010203262001215820") && at(42, "225820")) {
      // throws for a point that is not on the curve
      return createPublicKey({ key: { kty: "EC", crv: "P-256", x: part(10, 32), y: part(45, 32) }, format: "jwk" });
    }
    if (cose.length >= 272 && at(0, "a401030339010020590100") && at(267, "2143010001")) {
      return createPublicKey({ key: { kty: "RSA", n: part(11, 256), e: "AQAB" }, format: "jwk" });
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export type NewPasskey = { challenge: string; credentialId: string; publicKey: string; signCount: number };

/**
 * What a new key says about itself. No attestation is asked for, so nothing here proves which device made
 * it: that rests on `challenge`, which the caller has to have handed to that device and to nobody else.
 */
export function readRegistration(registration: unknown, site: PasskeySite): NewPasskey | undefined {
  const parsed = Registration.safeParse(registration);
  if (!parsed.success) return undefined;
  const { clientDataJSON, authenticatorData: data } = parsed.data;
  const challenge = challengeIn(clientDataJSON, "webauthn.create", site);
  const head = headOf(data, site);
  // behind the head: 16 bytes for the model, 2 for the length of the id, the id, the key
  if (challenge === undefined || !head || !(head.flags & HAS_KEY) || data.length < HEAD + 18) return undefined;
  const start = HEAD + 18;
  const end = start + data.readUInt16BE(HEAD + 16);
  const credentialId = CredentialId.safeParse(data.subarray(start, end).toString("base64url"));
  const key = readKey(data.subarray(end));
  if (!credentialId.success || !key) return undefined;
  const publicKey = key.export({ type: "spki", format: "der" }).toString("base64url");
  return { challenge, credentialId: credentialId.data, publicKey, signCount: head.signCount };
}

/** The counter to keep, if this key signed exactly `challenge` on this site for a person who unlocked it. */
export function checkAssertion(
  assertion: unknown,
  { credentialId, publicKey, signCount }: Omit<NewPasskey, "challenge">,
  challenge: string,
  site: PasskeySite,
): number | undefined {
  const parsed = Assertion.safeParse(assertion);
  if (!parsed.success || parsed.data.id !== credentialId) return undefined;
  const { clientDataJSON, authenticatorData, signature } = parsed.data;
  if (challengeIn(clientDataJSON, "webauthn.get", site) !== challenge) return undefined;
  const head = headOf(authenticatorData, site);
  if (!head) return undefined;
  // keys that are synced between devices do not count and always say zero
  if ((head.signCount !== 0 || signCount !== 0) && head.signCount <= signCount) return undefined;
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), type: "spki", format: "der" });
  const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
  return verify("sha256", signed, key, signature) ? head.signCount : undefined;
}
