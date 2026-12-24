import { describe, it, expect } from "vitest";
import type { AutonomyLevel } from "@particle/contracts";
import { ServerAction, auditTarget, gateAction, riskOf, sameAction, type ServerActionKind } from "./index";

/** One readable example of every action; the type makes a new kind fail to compile here. */
const EXAMPLES: { [K in ServerActionKind]: Extract<ServerAction, { kind: K }> } = {
  "file.read": { kind: "file.read", path: "notes/a.md" },
  "file.write": { kind: "file.write", path: "notes/a.md", text: "private words" },
  "file.delete": { kind: "file.delete", path: "notes/a.md" },
  "memory.search": { kind: "memory.search", query: "private words" },
  "memory.save": { kind: "memory.save", text: "private words" },
  "browser.read": { kind: "browser.read" },
  "browser.open": { kind: "browser.open", url: "https://example.com/a?q=private+words" },
  "browser.click": { kind: "browser.click", element: "e1" },
  "browser.fill": { kind: "browser.fill", element: "e1", text: "private words" },
  "browser.fill_credential": { kind: "browser.fill_credential", element: "e1", credentialRef: "private words" },
  "desktop.read": { kind: "desktop.read" },
  "desktop.click": { kind: "desktop.click", element: "e1" },
  "desktop.click_at": { kind: "desktop.click_at", x: -171, y: 30 },
  "desktop.type": { kind: "desktop.type", text: "private words" },
  "code.run": { kind: "code.run", workspace: "app", instruction: "private words" },
  "space.create": { kind: "space.create", name: "todo", source: "spaces/todo" },
  "space.publish": { kind: "space.publish", name: "todo" },
  "space.delete": { kind: "space.delete", name: "todo" },
  "connector.call": {
    kind: "connector.call",
    credentialRef: "private words",
    call: { op: "gmail.send", to: "a@example.com", subject: "private words", body: "private words" },
  },
};
const all = Object.values(EXAMPLES);
const LEVELS: AutonomyLevel[] = [0, 1, 2, 3, 4];

describe("what an action may say", () => {
  it("accepts one of every kind", () => {
    for (const action of all) expect(ServerAction.safeParse(action).success, action.kind).toBe(true);
  });

  it("refuses a kind nobody defined, and a risk the asker picked", () => {
    expect(ServerAction.safeParse({ kind: "shell.exec", command: "ls" }).success).toBe(false);
    expect(ServerAction.safeParse({ kind: "file.delete", path: "a", risk: "read" }).success).toBe(false);
  });

  it("keeps a path inside the workspace", () => {
    for (const path of ["", "/etc/passwd", "../a", "a/../../b", "a//b", "./a", "a\\b", "C:/a", "a\u0000b", "a/"]) {
      expect(ServerAction.safeParse({ kind: "file.read", path }).success, JSON.stringify(path)).toBe(false);
    }
    expect(ServerAction.safeParse({ kind: "file.read", path: "문서/..메모.md" }).success).toBe(true);
  });

  it("opens web addresses only, and none carrying credentials", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "https://user:pw@example.com", "example.com", ""]) {
      expect(ServerAction.safeParse({ kind: "browser.open", url }).success, url).toBe(false);
    }
  });
});

describe("the gate", () => {
  it("never lets an external effect or a deletion run on its own, at any level, for anybody", () => {
    for (const action of all) {
      const risk = riskOf(action);
      if (risk !== "external_effect" && risk !== "destructive") continue;
      for (const level of LEVELS) {
        for (const by of ["user", "agent"] as const) {
          expect(gateAction(action, level, by), `${action.kind}@${level} ${by}`).not.toBe("authorized");
        }
      }
    }
  });

  it("lets reads run from level 2 and safe writes from level 3", () => {
    expect(gateAction(EXAMPLES["file.read"], 2, "agent")).toBe("authorized");
    expect(gateAction(EXAMPLES["file.write"], 2, "agent")).toBe("needs_approval");
    expect(gateAction(EXAMPLES["file.write"], 3, "agent")).toBe("authorized");
  });

  it("does not let the agent ask below level 2, and still lets the owner", () => {
    for (const level of [0, 1] as const) {
      expect(gateAction(EXAMPLES["file.read"], level, "agent")).toBe("denied");
      expect(gateAction(EXAMPLES["file.read"], level, "user")).toBe("needs_approval");
    }
  });
});

describe("what reaches the audit trail", () => {
  it("names a target and none of the content", () => {
    for (const action of all) expect(auditTarget(action) ?? "", action.kind).not.toContain("private");
    expect(auditTarget(EXAMPLES["browser.open"])).toBe("example.com");
    expect(auditTarget(EXAMPLES["file.write"])).toBe("notes/a.md");
  });
});

describe("telling two actions apart", () => {
  it("ignores field order and nothing else", () => {
    expect(sameAction({ kind: "file.read", path: "a" }, { path: "a", kind: "file.read" })).toBe(true);
    expect(sameAction({ kind: "file.read", path: "a" }, { kind: "file.read", path: "b" })).toBe(false);
  });
});
