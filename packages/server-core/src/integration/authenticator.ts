import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { PresenceAddress } from "../index";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
export const UNLOCKED = 0x05;

/** A device's lock in software, answering in the form the page sends. `at` is the page it believes to be on. */
export function createAuthenticator(at: PresenceAddress) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credentialId = randomBytes(16);
  let count = 0;

  const clientData = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge: Buffer.from(challenge, "hex").toString("base64url"), origin: at.origin, crossOrigin: false }));
  const deviceData = (flags: number, signCount: number) => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount);
    return Buffer.concat([sha256(at.rpId), Buffer.from([flags]), counter]);
  };

  return {
    credentialId: credentialId.toString("base64url"),
    create: (challenge: string, flags = UNLOCKED) => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialId.length);
      const data = Buffer.concat([deviceData(flags | 0x40, count), Buffer.alloc(16), length, credentialId, randomBytes(77)]);
      return {
        clientDataJSON: clientData("webauthn.create", challenge).toString("base64url"),
        authenticatorData: data.toString("base64url"),
        publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      };
    },
    get: (challenge: string, flags = UNLOCKED) => {
      count += 1;
      const client = clientData("webauthn.get", challenge);
      const data = deviceData(flags, count);
      return {
        clientDataJSON: client.toString("base64url"),
        authenticatorData: data.toString("base64url"),
        signature: sign("sha256", Buffer.concat([data, sha256(client)]), privateKey).toString("base64url"),
      };
    },
  };
}
