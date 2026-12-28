import { createSecretKey, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodingRun,
  DeletionLedgers,
  DeviceKeyRecord,
  DeviceRecord,
  EgressLog,
  EncryptedSecretBroker,
  InMemorySecretVault,
  JsonFiles,
  OwnerErasure,
  PendingErasure,
  Schedule,
  ScreenRun,
  SecretValue,
  deviceKey,
  exportOwner,
  revokeAccess,
  verifyAuditChain,
  type ExportLine,
  type OwnerPlaces,
} from "./index";
import { createWorld } from "./integration/world";

// real files and real access, with sessions in memory

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const exists = (path: string) => access(path).then(() => true, () => false);

async function setup(change: Partial<OwnerPlaces> = {}) {
  const root = await mkdtemp(join(tmpdir(), "liestro-owner-"));
  roots.push(root);
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const { store, ledger, clock } = world;
  const vault = new InMemorySecretVault();
  const key = createSecretKey(randomBytes(32));
  const secrets = new EncryptedSecretBroker({ vault, keys: { currentId: "k", get: () => key }, sessions: store, clock, authority: world.authority });
  const devices = new JsonFiles<DeviceRecord>(join(root, "devices"), DeviceRecord);
  const keys = new JsonFiles<DeviceKeyRecord>(join(root, "keys"), DeviceKeyRecord);
  const erasures = new JsonFiles<PendingErasure>(join(root, "erasures"), PendingErasure);
  const egress = new EgressLog({ pathOf: (id) => join(root, "egress", id), clock });
  const folder = (kind: string) => (id: string) => join(root, kind, id);
  const places: OwnerPlaces = {
    sessions: store, eraser: store, vault, ledgers: new DeletionLedgers(join(root, "deletions")), erasures, devices,
    schedules: new JsonFiles<Schedule>(join(root, "schedules"), Schedule),
    deviceRecords: [keys], egress,
    filesOf: folder("files"), outputsOf: folder("outputs"), memoryFolderOf: folder("memory"),
    memoryOf: (id) => join(root, "memory", id, "memory"),
    foldersOf: (id) => ["files", "outputs", "profile"].map((kind) => join(root, kind, id)),
    revoke: async (subject) => {
      const system = await world.actor("system", "server");
      return revokeAccess({ ledger, sessions: store, system, clock }, subject, system);
    },
    settled: async () => undefined,
    clock,
    ...change,
  };

  const write = async (path: string, content: string | Buffer) => {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  };
  const person = async (ownerId: string) => {
    const sessionId = `of-${ownerId}`;
    const { owner } = await world.openFor(sessionId, ownerId);
    await write(join(places.filesOf(sessionId), "a.txt"), `file of ${ownerId}`);
    await write(join(places.filesOf(sessionId), "b.bin"), Buffer.from([0xff, 0x00]));
    await write(join(root, "profile", sessionId, "Cookies"), `cookie of ${ownerId}`);
    await write(join(places.memoryOf(ownerId), "m.json"), `memory of ${ownerId}`);
    await devices.put(deviceKey(ownerId, "phone"), { ownerId, deviceId: "phone", pairedAt: clock(), renewedAt: clock() });
    await keys.put(ownerId, { ownerId, deviceId: "phone", credentialId: "AAAA", publicKey: "AAAA", signCount: 0, createdAt: clock() });
    await egress.add(sessionId, "proxy", { host: "example.com", outcome: "allowed" });
    await secrets.store({ ownerId, ref: "github", origins: ["https://api.github.com"], value: new SecretValue(`password of ${ownerId}`) }, owner);
    return sessionId;
  };
  return { world, places, person, vault, erasures, devices, keys, root };
}

async function lines(places: OwnerPlaces, ownerId: string): Promise<ExportLine[]> {
  const found: ExportLine[] = [];
  for await (const line of exportOwner(places, ownerId)) found.push(line);
  return found;
}

describe("everything of one person", () => {
  it("is exported with what can be checked, and without secrets, cookies or anybody else's", async () => {
    const { places, person } = await setup();
    const sessionId = await person("ann");
    await person("ben");
    const found = await lines(places, "ann");
    const text = JSON.stringify(found);
    for (const there of ["file of ann", "memory of ann", "example.com", "github"]) expect(text).toContain(there);
    expect(text).not.toMatch(/password of|cookie of|ciphertext|\bben\b/);

    expect(found.at(-1)).toMatchObject({ end: true, items: found.length - 2, skipped: [] });
    const item = (area: string, key: string) => found.find((l) => "area" in l && l.area === area && l.key === key) as { encoding: string; content: any };
    expect(item("files", `${sessionId}/b.bin`)).toMatchObject({ encoding: "base64", content: "/wA=" });
    expect(verifyAuditChain(sessionId, item("audit", sessionId).content).ok).toBe(true);
  });

  it("is erased, and the next person's is not", async () => {
    const { places, person, world, vault, erasures, devices, keys, root } = await setup();
    const [hers, his] = [await person("ann"), await person("ben")];
    expect(await new OwnerErasure(places).start("ann", "phone")).toBe(true);

    expect(await world.store.load(hers)).toBeUndefined();
    expect(await vault.list("ann")).toEqual([]);
    for (const kind of ["files", "profile", "egress"]) expect(await exists(join(root, kind, hers)), kind).toBe(false);
    expect(await exists(places.memoryFolderOf("ann"))).toBe(false);
    expect((await devices.list()).map((d) => d.ownerId)).toEqual(["ben"]);
    expect((await keys.list()).map((k) => k.ownerId)).toEqual(["ben"]);
    expect(await erasures.list()).toEqual([]);
    // what keeps a backup from bringing it back
    expect(await places.ledgers.get("ann")).toMatchObject([{ target: { scope: "owner" } }]);
    await expect(world.actor("user", "ann", { deviceId: "phone" })).rejects.toThrow();

    expect(await world.store.load(his)).toBeDefined();
    expect(JSON.stringify(await lines(places, "ben"))).toContain("file of ben");
  });

  it("holds the coding runs too, which are exported and erased with the rest", async () => {
    const folder = await mkdtemp(join(tmpdir(), "liestro-owner-"));
    roots.push(folder);
    const coding = new JsonFiles<CodingRun>(folder, CodingRun);
    const { places, person, world } = await setup({ coding });
    const at = world.clock();
    for (const ownerId of ["ann", "ben"]) {
      await coding.put(ownerId, {
        id: randomUUID(), sessionId: await person(ownerId), ownerId, goal: `goal of ${ownerId}`, folder: "app",
        status: "done", round: 1, files: [], writes: [], broken: [], createdAt: at, updatedAt: at,
      });
    }
    const text = JSON.stringify(await lines(places, "ann"));
    expect(text).toContain("goal of ann");
    expect(text).not.toContain("goal of ben");
    expect(await new OwnerErasure(places).start("ann", "phone")).toBe(true);
    expect((await coding.list()).map((r) => r.ownerId)).toEqual(["ben"]);
  });

  it("holds the screen runs too, which are exported and erased with the rest", async () => {
    const folder = await mkdtemp(join(tmpdir(), "liestro-owner-"));
    roots.push(folder);
    const screenRuns = new JsonFiles<ScreenRun>(folder, ScreenRun);
    const { places, person, world } = await setup({ screenRuns });
    const at = world.clock();
    for (const ownerId of ["ann", "ben"]) {
      await screenRuns.put(ownerId, {
        id: randomUUID(), sessionId: await person(ownerId), ownerId, goal: `goal of ${ownerId}`,
        status: "done", step: 1, moves: [], createdAt: at, updatedAt: at,
      });
    }
    const text = JSON.stringify(await lines(places, "ann"));
    expect(text).toContain("goal of ann");
    expect(text).not.toContain("goal of ben");
    expect(await new OwnerErasure(places).start("ann", "phone")).toBe(true);
    expect((await screenRuns.list()).map((r) => r.ownerId)).toEqual(["ben"]);
  });

  it("removes nothing while a task is still running, and goes on later", async () => {
    let running = true;
    const { places, person, world, erasures } = await setup({
      settled: async () => {
        if (running) throw new Error("still running");
      },
    });
    const sessionId = await person("ann");
    const erasure = new OwnerErasure(places);
    expect(await erasure.start("ann", "phone")).toBe(false);
    expect(await world.store.load(sessionId)).toBeDefined();
    expect(await exists(places.filesOf(sessionId))).toBe(true);
    // shut out all the same
    await expect(world.actor("user", "ann", { deviceId: "phone" })).rejects.toThrow();
    expect(await erasure.resume()).toBe(1);

    running = false;
    // as another process would, after a restart
    expect(await new OwnerErasure(places).resume()).toBe(0);
    expect(await world.store.load(sessionId)).toBeUndefined();
    expect(await erasures.list()).toEqual([]);
  });
});
