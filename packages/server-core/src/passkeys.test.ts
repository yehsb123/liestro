import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PRESENCE_TTL_MS, createPasskeys, passkeySite, type Actor, type PasskeyRecord } from "./index";
import { createTestAuthenticator, type Told } from "./test-authenticator";

const SITE = { rpId: "liestro.example", origin: "https://liestro.example" };
const PHONE = { ownerId: "owner", deviceId: "phone" };
const actorOf = ({ ownerId, deviceId }: typeof PHONE): Actor => ({ kind: "user", id: ownerId, deviceId });
const newDigest = () => randomBytes(32).toString("hex");

function setup() {
  const kept = new Map<string, PasskeyRecord>();
  let now = Date.parse("2026-12-25T00:00:00.000Z");
  const passkeys = createPasskeys({
    site: SITE,
    clock: () => new Date(now).toISOString(),
    store: { put: async (key, record) => void kept.set(key, record), get: async (key) => kept.get(key), delete: async (key) => kept.delete(key) },
  });
  /** A device that was just paired and has its lock enrolled. */
  const enrolled = async (device = PHONE, options: { alg?: "ES256" | "RS256"; signCount?: number } = {}) => {
    const phone = createTestAuthenticator({ ...SITE, alg: options.alg });
    const done = await passkeys.enrol(device, phone.register(passkeys.invite(device), { signCount: options.signCount ?? 0 }));
    expect(done).toBe(true);
    return phone;
  };
  return { passkeys, kept, enrolled, wait: (ms: number) => void (now += ms) };
}

describe("a yes with the device's lock", () => {
  it.each(["ES256", "RS256"] as const)("counts when the enrolled %s key signed exactly what was asked", async (alg) => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled(PHONE, { alg });
    const digest = newDigest();
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(digest), digest)).toBe(true);
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(digest), newDigest())).toBe(false);
  });

  const refused: [string, Told][] = [
    ["is a registration and not an assertion", { type: "webauthn.create" }],
    ["was made on another origin", { origin: "https://evil.example" }],
    ["was made on another port of this host", { origin: "https://liestro.example:8443" }],
    ["was made inside a frame of somebody else", { crossOrigin: true }],
    ["is for another relying party", { rpId: "evil.example" }],
    ["was made without anybody there", { flags: 0x04 }],
    ["was made without unlocking", { flags: 0x01 }],
    ["names another key", { id: randomBytes(16).toString("base64url") }],
  ];
  it.each(refused)("does not count when it %s", async (_what, told) => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled();
    const digest = newDigest();
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(digest, told), digest)).toBe(false);
    // the same key, with nothing wrong
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(digest), digest)).toBe(true);
  });

  it("does not count when another key signed it, or it was changed afterwards", async () => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled();
    const other = createTestAuthenticator(SITE);
    const digest = newDigest();
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(digest, {}, other.privateKey), digest)).toBe(false);
    const { authenticatorData } = phone.assert(digest, { signCount: 9 });
    expect(await passkeys.confirm(actorOf(PHONE), { ...phone.assert(digest), authenticatorData }, digest)).toBe(false);
  });

  it("does not count for another device or another person", async () => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled();
    await enrolled({ ownerId: "owner", deviceId: "tablet" });
    await enrolled({ ownerId: "stranger", deviceId: "phone" });
    const digest = newDigest();
    for (const actor of [
      actorOf({ ownerId: "owner", deviceId: "tablet" }),
      actorOf({ ownerId: "stranger", deviceId: "phone" }),
      actorOf({ ownerId: "owner", deviceId: "never-enrolled" }),
      { kind: "user", id: "owner" } as Actor,
    ]) {
      expect(await passkeys.confirm(actor, phone.assert(digest), digest), JSON.stringify(actor)).toBe(false);
    }
  });

  it("does not count when the counter does not go up, as with a copied key", async () => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled(PHONE, { signCount: 5 });
    const yes = (signCount: number, digest = newDigest()) => passkeys.confirm(actorOf(PHONE), phone.assert(digest, { signCount }), digest);
    expect(await yes(5)).toBe(false);
    expect(await yes(0)).toBe(false);
    expect(await yes(6)).toBe(true);
    expect(await yes(6)).toBe(false);
    expect(await yes(7)).toBe(true);
  });

  it("lets only one of two answers with the same counter through", async () => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled(PHONE, { signCount: 5 });
    const digest = newDigest();
    const twice = [phone.assert(digest, { signCount: 6 }), phone.assert(digest, { signCount: 6 })];
    const answers = await Promise.all(twice.map((assertion) => passkeys.confirm(actorOf(PHONE), assertion, digest)));
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it("does not count when it cannot be read", async () => {
    const { passkeys, enrolled } = setup();
    const phone = await enrolled();
    const digest = newDigest();
    const good = phone.assert(digest);
    const bad: unknown[] = [
      undefined, null, "yes", true, {}, [good],
      { ...good, signature: "" }, { ...good, signature: undefined }, { ...good, authenticatorData: "AAAA" },
      { ...good, clientDataJSON: Buffer.from("{").toString("base64url") }, { ...good, clientDataJSON: Buffer.from("null").toString("base64url") },
    ];
    for (const assertion of bad) expect(await passkeys.confirm(actorOf(PHONE), assertion, digest), JSON.stringify(assertion)).toBe(false);
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(""), "")).toBe(false);
  });

  it("is gone with the device", async () => {
    const { passkeys, kept, enrolled } = setup();
    const phone = await enrolled();
    await passkeys.forget(PHONE);
    const digest = newDigest();
    expect(await passkeys.confirm(actorOf(PHONE), phone.assert(digest), digest)).toBe(false);
    expect(kept.size).toBe(0);
  });
});

describe("enrolling a device's lock", () => {
  it("works once, with what the pairing handed out", async () => {
    const { passkeys, kept, wait } = setup();
    const phone = createTestAuthenticator(SITE);
    const thief = createTestAuthenticator(SITE);
    // a stolen credential alone: it never saw the answer to the pairing
    expect(await passkeys.enrol(PHONE, thief.register(newDigest()))).toBe(false);

    const challenge = passkeys.invite(PHONE);
    expect(await passkeys.enrol(PHONE, phone.register(challenge))).toBe(true);
    expect(await passkeys.enrol(PHONE, thief.register(challenge))).toBe(false);
    // not even an invitation puts another key over the first one
    expect(await passkeys.enrol(PHONE, thief.register(passkeys.invite(PHONE)))).toBe(false);
    expect([...kept.values()].map((k) => k.credentialId)).toEqual([phone.id]);

    const tablet = { ownerId: "owner", deviceId: "tablet" };
    const late = passkeys.invite(tablet);
    wait(PRESENCE_TTL_MS);
    expect(await passkeys.enrol(tablet, thief.register(late))).toBe(false);
    expect(await passkeys.enrol({ ownerId: "owner", deviceId: "laptop" }, thief.register(passkeys.invite(tablet)))).toBe(false);
    expect(kept.size).toBe(1);
  });

  const refused: [string, Told][] = [
    ["an assertion", { type: "webauthn.get" }],
    ["another origin", { origin: "https://evil.example" }],
    ["another relying party", { rpId: "evil.example" }],
    ["nobody there", { flags: 0x44 }],
    ["a device that was not unlocked", { flags: 0x41 }],
    ["no key", { flags: 0x05 }],
  ];
  it.each(refused)("takes nothing from %s", async (_what, told) => {
    const { passkeys, kept } = setup();
    expect(await passkeys.enrol(PHONE, createTestAuthenticator(SITE).register(passkeys.invite(PHONE), told))).toBe(false);
    expect(kept.size).toBe(0);
  });

  it("takes no key of a kind it does not check, and nothing it cannot read", async () => {
    const { passkeys, kept } = setup();
    const phone = createTestAuthenticator(SITE);
    const offCurve = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.alloc(32, 1), Buffer.from("225820", "hex"), Buffer.alloc(32, 1)]);
    const ed25519 = Buffer.concat([Buffer.from("a4010103272006215820", "hex"), Buffer.alloc(32, 1)]);
    for (const key of [offCurve, ed25519, Buffer.alloc(0), Buffer.alloc(77)]) {
      expect(await passkeys.enrol(PHONE, phone.register(passkeys.invite(PHONE), {}, key)), key.toString("hex")).toBe(false);
    }
    for (const bad of [undefined, "x", {}, { ...phone.register(passkeys.invite(PHONE)), authenticatorData: "AAAA" }]) {
      expect(await passkeys.enrol(PHONE, bad)).toBe(false);
    }
    expect(kept.size).toBe(0);
  });
});

describe("where a lock can be checked", () => {
  it("is an address browsers allow it on, and nowhere else", () => {
    expect(passkeySite("https://liestro.example")).toEqual(SITE);
    expect(passkeySite("https://box.tail1.ts.net:8443")).toEqual({ rpId: "box.tail1.ts.net", origin: "https://box.tail1.ts.net:8443" });
    expect(passkeySite("http://localhost:8790")).toEqual({ rpId: "localhost", origin: "http://localhost:8790" });
    for (const url of ["http://liestro.example", "http://127.0.0.1:8790", "https://192.168.0.5", "https://[::1]:8790"]) {
      expect(passkeySite(url), url).toBeUndefined();
    }
  });
});
