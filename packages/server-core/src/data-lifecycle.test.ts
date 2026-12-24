import { describe, it, expect } from "vitest";
import {
  DATA_AREAS,
  createManifest,
  itemTarget,
  planRestore,
  recordDeletion,
  type BackupItem,
  type DataArea,
  type DeletionLedger,
  type DeletionTarget,
} from "./index";

const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
const item = (key: string, updated = 1, area: DataArea = "files"): BackupItem => ({
  area,
  key,
  updatedAt: day(updated),
  contentDigest: "0".repeat(64),
});
const backup = (items: BackupItem[], ledger: DeletionLedger = []) =>
  createManifest({ id: "b", ownerId: "owner", createdAt: day(10), keyId: "k", items }, ledger);
const deleted = (target: DeletionTarget, on: number, ledger: DeletionLedger = []) =>
  recordDeletion(ledger, { ownerId: "owner", target, deletedAt: day(on) });
const file = (key: string) => itemTarget("owner", "files", key);

function restored(manifest: unknown, ledger: unknown): string[] {
  const plan = planRestore(manifest, ledger, "owner");
  if (!plan.ok) throw new Error(plan.code);
  return plan.restore.map((i) => i.key);
}

describe("restoring a backup", () => {
  it("leaves out what was deleted after the backup was made", () => {
    const manifest = backup([item("a.md"), item("b.md")]);
    const plan = planRestore(manifest, deleted(file("a.md"), 11), "owner");
    expect(plan).toEqual({ ok: true, restore: [item("b.md")], leftOut: [item("a.md")] });
  });

  it("leaves out a whole area, and everything", () => {
    const manifest = backup([item("a.md"), item("note", 1, "memory")]);
    expect(restored(manifest, deleted({ scope: "area", area: "files" }, 11))).toEqual(["note"]);
    expect(restored(manifest, deleted({ scope: "owner" }, 11))).toEqual([]);
  });

  it("tells the same name in two areas apart", () => {
    const manifest = backup([item("a"), item("a", 1, "memory")]);
    expect(planRestore(manifest, deleted(file("a"), 11), "owner")).toMatchObject({ restore: [{ area: "memory" }] });
  });

  it("keeps an item written again after its deletion, and sides with the deletion on a tie", () => {
    const ledger = deleted(file("a.md"), 5);
    expect(restored(backup([item("a.md", 6)], ledger), ledger)).toEqual(["a.md"]);
    expect(restored(backup([item("a.md", 5)], ledger), ledger)).toEqual([]);
  });

  it("stops when the ledger is older than the backup, or is not the same one", () => {
    const ledger = deleted(file("b.md"), 6, deleted(file("a.md"), 5));
    const manifest = backup([item("c.md")], ledger);
    const behind = { ok: false, code: "ledger_behind_backup" };
    expect(planRestore(manifest, ledger.slice(0, 1), "owner")).toEqual(behind);
    expect(planRestore(manifest, [], "owner")).toEqual(behind);
    expect(planRestore(manifest, deleted(file("x.md"), 6, deleted(file("a.md"), 5)), "owner")).toEqual(behind);
  });

  it("stops when a deletion is missing from the middle of the ledger", () => {
    const ledger = deleted(file("b.md"), 12, deleted(file("a.md"), 11));
    expect(planRestore(backup([item("a.md")]), ledger.slice(1), "owner")).toEqual({ ok: false, code: "invalid_ledger" });
  });

  it("stops for somebody else, and for a manifest it cannot read", () => {
    expect(planRestore(backup([item("a.md")]), [], "stranger")).toEqual({ ok: false, code: "wrong_owner" });
    expect(planRestore({ ...backup([]), version: 2 }, [], "owner")).toEqual({ ok: false, code: "invalid_backup" });
  });
});

describe("the ledger", () => {
  it("does not hold the names of deleted files", () => {
    expect(JSON.stringify(deleted(file("이혼 서류.pdf"), 5))).not.toContain("이혼");
  });
});

describe("the data areas", () => {
  it("never put cookies or the ledger in a backup, and never export a secret's value", () => {
    expect(() => backup([item("Cookies", 1, "browser_profile")])).toThrow();
    expect(() => backup([item("1", 1, "deletion_ledger")])).toThrow();
    expect(DATA_AREAS.secrets.export).toBe("names");
    expect(DATA_AREAS.browser_profile.export).toBe("none");
  });

  it("let the work area write to its own areas only", () => {
    for (const [name, rule] of Object.entries(DATA_AREAS)) {
      expect(rule.writer === "executor", name).toBe(rule.zone === "work");
    }
  });
});
