import { createSecretKey, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DeletionLedgers,
  FileSecretVault,
  InMemorySessionStore,
  backUp,
  digestOf,
  enterDeletions,
  restore,
  verifyAuditChain,
  type BackupPlaces,
  type SealedSecret,
  type SessionState,
} from "./index";
import { createWorld } from "./integration/world";

const KEY = { id: "backup-1", key: createSecretKey(randomBytes(32)) };
const keyOf = (id: string) => (id === KEY.id ? KEY.key : undefined);
const SECRET: SealedSecret = {
  ownerId: "kim", ref: "github", origins: ["https://api.github.com"], createdAt: "2026-12-01T00:00:00.000Z",
  keyId: "vault-1", iv: "AAAA", tag: "AAAA", ciphertext: "AAAA",
};

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "backup-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** One installation in a folder of its own. */
function installation(name: string, world = createWorld({ stateDir: "/nonexistent", installationId: name })) {
  const at = (kind: string, id: string) => join(root, name, kind, digestOf("test", { id }));
  const places: BackupPlaces = {
    sessions: world.store,
    vault: new FileSecretVault(join(root, name, "secrets")),
    ledgers: new DeletionLedgers(join(root, name, "deletions")),
    filesOf: (id) => at("files", id),
    memoryOf: (id) => at("memory", id),
    outputsOf: (id) => at("outputs", id),
    system: () => world.actor("system", "backup"),
    clock: world.clock,
  };
  const put = async (folder: string, path: string, text: string) => {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), text);
  };
  return { world, places, put };
}

/** Kim's session with a file, a memory, a result and a secret, and one of somebody else's. */
async function filled() {
  const made = installation("old");
  const { world, places, put } = made;
  const people = await world.openFor("a/b", "kim");
  await world.openFor("other", "lee");
  await put(places.filesOf("a/b"), "notes/one.md", "하나");
  await put(places.filesOf("a/b"), "two.md", "two");
  await put(places.filesOf("other"), "lee.md", "lee's");
  await put(places.memoryOf("kim"), "m.json", "{}");
  await put(places.outputsOf("a/b"), "r.out", "result");
  await places.vault.put(SECRET);
  return { ...made, people, file: join(root, "kim.backup") };
}
const text = (folder: string, path: string) => readFile(join(folder, path), "utf8").catch(() => undefined);

/** A task that deleted a file, as the engine leaves it. */
async function deleted(store: InMemorySessionStore, sessionId: string, path: string, at: string) {
  const real = store.load.bind(store);
  store.load = async (id) => {
    const state = await real(id);
    if (!state || id !== sessionId) return state;
    const task: SessionState["tasks"][number] = {
      id: "gone", action: { kind: "file.delete", path }, status: "succeeded", reasonSummary: "because",
      submittedBy: { kind: "agent", id: "agent" }, createdAt: at, updatedAt: at,
    };
    return { ...state, tasks: [...state.tasks, task] };
  };
}

describe("a backup", () => {
  it("brings one person's things to an empty machine, with the session stopped", async () => {
    const { places, people, file } = await filled();
    await people.send(people.agent, { type: "task.submit", taskId: "t", action: { kind: "file.write", path: "x", text: "x" }, reasonSummary: "because" });
    const changed = (await stat(join(places.filesOf("a/b"), "two.md"))).mtimeMs;
    const { manifest, skipped } = await backUp(places, "kim", file, KEY);
    expect(manifest.items.map((i) => i.area).sort()).toEqual(["files", "files", "memory", "secrets", "sessions", "task_output"]);
    expect(skipped).toEqual([]);

    const { places: next } = installation("new");
    expect(await restore(next, "kim", file, keyOf)).toEqual({ restored: 6, kept: 0, leftOut: 0 });
    expect(await text(next.filesOf("a/b"), "notes/one.md")).toBe("하나");
    expect(Math.abs((await stat(join(next.filesOf("a/b"), "two.md"))).mtimeMs - changed)).toBeLessThan(2);
    expect(await text(next.memoryOf("kim"), "m.json")).toBe("{}");
    expect(await text(next.outputsOf("a/b"), "r.out")).toBe("result");
    expect(await next.vault.get("kim", "github")).toEqual(SECRET);

    const state = await next.sessions.load("a/b");
    expect(state?.session.status).toBe("stopped");
    expect(state?.tasks.map((t) => t.status)).toEqual(["cancelled"]);
    expect(verifyAuditChain("a/b", await next.sessions.listAuditChain("a/b"))).toMatchObject({ ok: true });
    expect(await next.sessions.load("other")).toBeUndefined();
  });

  it("overwrites nothing, and can be restored twice", async () => {
    const { places, put, file } = await filled();
    await backUp(places, "kim", file, KEY);
    await put(places.filesOf("a/b"), "two.md", "newer");
    await rm(join(places.filesOf("a/b"), "notes"), { recursive: true });
    expect(await restore(places, "kim", file, keyOf)).toEqual({ restored: 1, kept: 5, leftOut: 0 });
    expect(await text(places.filesOf("a/b"), "two.md")).toBe("newer");
    expect(await text(places.filesOf("a/b"), "notes/one.md")).toBe("하나");
    expect((await places.sessions.load("a/b"))?.session.status).toBe("ready");
    expect(await restore(places, "kim", file, keyOf)).toEqual({ restored: 0, kept: 6, leftOut: 0 });
  });

  it("does not bring back a file that a task deleted after it", async () => {
    const { world, places, file } = await filled();
    await backUp(places, "kim", file, KEY);
    await rm(join(places.filesOf("a/b"), "two.md"));
    await deleted(world.store, "a/b", "two.md", new Date(Date.now() + 1_000).toISOString());
    expect(await restore(places, "kim", file, keyOf)).toEqual({ restored: 0, kept: 5, leftOut: 1 });
    expect(await text(places.filesOf("a/b"), "two.md")).toBeUndefined();
  });

  it("enters a deletion once, and needs the ledger that knows of it", async () => {
    const { world, places, file } = await filled();
    await deleted(world.store, "a/b", "gone.md", "2026-12-02T00:00:00.000Z");
    expect(await enterDeletions(places, "kim")).toHaveLength(1);
    expect(await enterDeletions(places, "kim")).toHaveLength(1);
    await backUp(places, "kim", file, KEY);
    await expect(restore(installation("new").places, "kim", file, keyOf)).rejects.toThrow("ledger_behind_backup");
  });

  it("is worth nothing without its key, to somebody else, or when a part of it is missing", async () => {
    const { places, file } = await filled();
    await backUp(places, "kim", file, KEY);
    const { places: next } = installation("new");
    const whole = await readFile(file);
    expect(whole.includes("two.md")).toBe(false);
    await expect(restore(next, "kim", file, () => undefined)).rejects.toThrow("backup-1");
    await expect(restore(next, "kim", file, () => createSecretKey(randomBytes(32)))).rejects.toThrow("another key");
    await expect(restore(next, "lee", file, keyOf)).rejects.toThrow("wrong_owner");

    const flipped = Buffer.from(whole);
    const middle = Math.floor(whole.length / 2);
    flipped[middle] = flipped[middle]! ^ 1;
    for (const broken of [flipped, whole.subarray(0, -40), Buffer.from("something else\n")]) {
      await writeFile(file, broken);
      await expect(restore(next, "kim", file, keyOf)).rejects.toThrow(/backup/);
    }
    expect(await next.sessions.load("a/b")).toBeUndefined();
  });

  it("does not replace a file, and leaves none behind when it fails", async () => {
    const { places, file } = await filled();
    await writeFile(file, "mine");
    await expect(backUp(places, "kim", file, KEY)).rejects.toThrow("EEXIST");
    expect(await readFile(file, "utf8")).toBe("mine");
    await rm(file);
    places.sessions.listAuditChain = () => Promise.reject(new Error("the database is gone"));
    await expect(backUp(places, "kim", file, KEY)).rejects.toThrow("the database is gone");
    expect((await readdir(root)).sort()).toEqual(["old"]);
  });

  it("follows no link, neither out of a workspace nor into the rest of the machine", async () => {
    const { places, file } = await filled();
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "private"), "private");
    await symlink(join(elsewhere, "private"), join(places.filesOf("a/b"), "link"));
    const { manifest, skipped } = await backUp(places, "kim", file, KEY);
    expect(manifest.items).toHaveLength(6);
    expect(skipped).toEqual([`files: ${join(places.filesOf("a/b"), "link")}`]);

    await rm(join(places.filesOf("a/b"), "notes"), { recursive: true });
    await symlink(elsewhere, join(places.filesOf("a/b"), "notes"));
    await expect(restore(places, "kim", file, keyOf)).rejects.toThrow("not a folder");
    expect(await readdir(elsewhere)).toEqual(["private"]);
  });

  it("restores a file that was written again after it was deleted", async () => {
    const { world, places, file } = await filled();
    await deleted(world.store, "a/b", "two.md", "2026-12-02T00:00:00.000Z");
    const later = new Date("2026-12-03T00:00:00.000Z");
    await utimes(join(places.filesOf("a/b"), "two.md"), later, later);
    await backUp(places, "kim", file, KEY);
    await rm(join(places.filesOf("a/b"), "two.md"));
    expect(await restore(places, "kim", file, keyOf)).toMatchObject({ restored: 1, leftOut: 0 });
  });
});
