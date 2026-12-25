import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * A phone's authenticator with a real key, for the tests. Every part of what it hands over can be
 * replaced, and is replaced before it is signed, so a refusal is about that part and not the signature.
 */
export type Told = {
  type?: string;
  origin?: string;
  rpId?: string;
  crossOrigin?: boolean;
  flags?: number;
  signCount?: number;
  id?: string;
};

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const ascii = (data: Buffer) => data.toString("base64url");

/** In the order CTAP2 asks for. */
function coseKey(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: "jwk" });
  const part = (name: "x" | "y" | "n") => Buffer.from(String(jwk[name]), "base64url");
  return jwk.kty === "EC"
    ? Buffer.concat([Buffer.from("a5010203262001215820", "hex"), part("x"), Buffer.from("225820", "hex"), part("y")])
    : Buffer.concat([Buffer.from("a401030339010020590100", "hex"), part("n"), Buffer.from("2143010001", "hex")]);
}

export function createTestAuthenticator({ rpId, origin, alg = "ES256" }: { rpId: string; origin: string; alg?: "ES256" | "RS256" }) {
  const { publicKey, privateKey } =
    alg === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
  const id = randomBytes(16);
  const clientData = (type: string, challenge: string, told: Told) =>
    Buffer.from(
      JSON.stringify({
        type: told.type ?? type,
        challenge: Buffer.from(challenge, "hex").toString("base64url"),
        origin: told.origin ?? origin,
        crossOrigin: told.crossOrigin ?? false,
      }),
    );
  const head = (told: Told, flags: number) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(told.signCount ?? 0);
    return Buffer.concat([sha256(told.rpId ?? rpId), Buffer.from([told.flags ?? flags]), count]);
  };

  return {
    id: ascii(id),
    privateKey,
    register: (challenge: string, told: Told = {}, key: Buffer = coseKey(publicKey)) => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      return {
        clientDataJSON: ascii(clientData("webauthn.create", challenge, told)),
        authenticatorData: ascii(Buffer.concat([head(told, UP | UV | AT), Buffer.alloc(16), length, id, key])),
      };
    },
    assert: (challenge: string, told: Told = {}, key: KeyObject = privateKey) => {
      const client = clientData("webauthn.get", challenge, told);
      const data = head(told, UP | UV);
      return {
        id: told.id ?? ascii(id),
        clientDataJSON: ascii(client),
        authenticatorData: ascii(data),
        signature: ascii(sign("sha256", Buffer.concat([data, sha256(client)]), key)),
      };
    },
  };
}
