import { describe, expect, it } from "vitest";
import { DeviceKeys, ENROL_MS, deviceKey, presenceAddress, type Actor, type DeviceKeyRecord, type DeviceRecord } from "./index";
import { createAuthenticator } from "./integration/authenticator";

// a lock in software; no browser and no phone has been asked yet

const HERE = { origin: "https://liestro.example", rpId: "liestro.example" };
const QUESTION = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const phone: Actor = { kind: "user", id: "owner", deviceId: "phone" };

function setup() {
  let now = Date.parse("2026-12-25T00:00:00.000Z");
  const clock = () => new Date(now).toISOString();
  const held = new Map<string, DeviceKeyRecord>();
  const devices = new Map<string, DeviceRecord>();
  for (const [ownerId, deviceId] of [["owner", "phone"], ["owner", "tablet"], ["stranger", "phone"]] as const) {
    devices.set(deviceKey(ownerId, deviceId), { ownerId, deviceId, pairedAt: clock(), renewedAt: clock() });
  }
  const keys = new DeviceKeys({
    store: { put: async (key, record) => void held.set(key, record), get: async (key) => held.get(key), delete: async (key) => held.delete(key) },
    devices: { get: async (key) => devices.get(key) },
    address: HERE,
    clock,
  });
  return { keys, held, later: (ms: number) => void (now += ms) };
}

describe("a device's lock", () => {
  it("answers one question and no other", async () => {
    const { keys } = setup();
    const lock = createAuthenticator(HERE);
    expect(await keys.of(phone)).toEqual({ rpId: HERE.rpId, canRegister: true });
    expect(await keys.confirm(phone, lock.get(QUESTION), QUESTION)).toBe(false);
    expect(await keys.register(phone, lock.create(OTHER), OTHER)).toBe(true);
    expect(await keys.of(phone)).toEqual({ rpId: HERE.rpId, credentialId: lock.credentialId, canRegister: false });

    expect(await keys.confirm(phone, lock.get(QUESTION), QUESTION)).toBe(true);
    expect(await keys.confirm(phone, lock.get(OTHER), QUESTION)).toBe(false);
  });

  it("counts for the device it was registered on only", async () => {
    const { keys } = setup();
    const lock = createAuthenticator(HERE);
    await keys.register(phone, lock.create(OTHER), OTHER);
    for (const other of [{ ...phone, deviceId: "tablet" }, { ...phone, id: "stranger" }, { kind: "agent" as const, id: "owner" }]) {
      expect(await keys.confirm(other, lock.get(QUESTION), QUESTION)).toBe(false);
    }
    expect(await keys.confirm(phone, createAuthenticator(HERE).get(QUESTION), QUESTION)).toBe(false);
  });

  it("is no proof from another page, without the person, sent twice, or in another form", async () => {
    const { keys } = setup();
    const lock = createAuthenticator(HERE);
    await keys.register(phone, lock.create(OTHER), OTHER);
    // touched, but nobody checked by whom
    expect(await keys.confirm(phone, lock.get(QUESTION, 0x01), QUESTION)).toBe(false);
    const once = lock.get(QUESTION);
    expect(await keys.confirm(phone, once, QUESTION)).toBe(true);
    expect(await keys.confirm(phone, once, QUESTION)).toBe(false);
    for (const bad of [undefined, "yes", true, {}, { ...lock.get(QUESTION), signature: "AAAA" }, { ...lock.get(QUESTION), more: 1 }]) {
      expect(await keys.confirm(phone, bad, QUESTION)).toBe(false);
    }

    for (const at of [{ ...HERE, origin: "https://evil.example" }, { ...HERE, rpId: "evil.example" }]) {
      const fresh = setup().keys;
      expect(await fresh.register(phone, createAuthenticator(at).create(OTHER), OTHER)).toBe(false);
    }
  });

  it("can be registered once, and only right after the device was added", async () => {
    const { keys, held, later } = setup();
    expect(await keys.register(phone, createAuthenticator(HERE).create(OTHER), OTHER)).toBe(true);
    const before = [...held.values()];
    expect(await keys.register(phone, createAuthenticator(HERE).create(OTHER), OTHER)).toBe(false);
    expect([...held.values()]).toEqual(before);

    later(ENROL_MS);
    const tablet = { ...phone, deviceId: "tablet" };
    expect((await keys.of(tablet)).canRegister).toBe(false);
    expect(await keys.register(tablet, createAuthenticator(HERE).create(OTHER), OTHER)).toBe(false);
  });

  it("is there only on an address where browsers offer it", () => {
    expect(presenceAddress("https://liestro.example")).toEqual(HERE);
    expect(presenceAddress("http://localhost:8790")).toEqual({ origin: "http://localhost:8790", rpId: "localhost" });
    for (const url of ["http://127.0.0.1:8790", "https://10.0.0.1", "https://[::1]", "http://liestro.example"]) {
      expect(presenceAddress(url), url).toBeUndefined();
    }
  });
});
