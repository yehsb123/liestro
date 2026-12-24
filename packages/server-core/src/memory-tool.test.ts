import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_ACTION_TEXT,
  MemoryFiles,
  MemorySearchOutput,
  memoryTool,
  sandboxProfileOf,
  workerSpec,
  type ServerAction,
} from "./index";

// The program a worker runs, started here without one. A real worker is in `integration/bwrap.itest.ts`.

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memory-tool-"));
  dir = join(root, "memory");
});
afterEach(() => rm(root, { recursive: true, force: true }));

function run(action: ServerAction) {
  const [, ...args] = memoryTool.argv(action);
  const { status, stdout } = spawnSync(process.execPath, [...args.slice(0, -1), dir], {
    input: memoryTool.input?.(action),
    encoding: "utf8",
    maxBuffer: 10_000_000,
  });
  return { status, stdout };
}
const save = (text: string) => run({ kind: "memory.save", text });
const search = (query: string) => MemorySearchOutput.parse(JSON.parse(run({ kind: "memory.search", query }).stdout));

describe("the memory tool", () => {
  it("writes and finds the same files as MemoryFiles does", async () => {
    const files = new MemoryFiles(dir);
    expect(search("회의")).toEqual({ entries: [], unreadable: 0, omitted: 0 });

    const saved = save("회의는 화요일 $(id) `id`");
    expect(saved.status).toBe(0);
    await files.save("Team 회의", "2026-12-01T00:00:00.000Z");
    await files.save("점심", "2026-12-02T00:00:00.000Z");

    for (const query of ["team 회의", "회의", "", "없는 말", "회의".normalize("NFD")]) {
      expect(search(query), query).toEqual({ ...(await files.search(query)), omitted: 0 });
    }
    expect(search("화요일").entries).toMatchObject([{ ...JSON.parse(saved.stdout), text: "회의는 화요일 $(id) `id`" }]);
  });

  it("skips and counts what is not an entry", async () => {
    save("진짜");
    const planted = (n: number) => join(dir, `00000000-0000-4000-8000-00000000000${n}.json`);
    await writeFile(planted(1), "{");
    await writeFile(join(root, "outside"), "{}");
    await symlink(join(root, "outside"), planted(2));
    // a name that MemoryFiles would not take for an id either
    const odd = "0".repeat(36);
    await writeFile(join(dir, `${odd}.json`), JSON.stringify({ version: 1, id: odd, savedAt: "2026-12-01T00:00:00.000Z", text: "x" }));
    const { entries, unreadable } = search("");
    expect(entries.map((e) => e.text)).toEqual(["진짜"]);
    expect(unreadable).toBe(3);
  });

  it("counts the matches past the most it answers with", async () => {
    const files = new MemoryFiles(dir);
    for (let i = 0; i < 23; i += 1) await files.save("같은 말", "2026-12-01T00:00:00.000Z");
    const { entries, omitted } = search("말");
    expect([entries.length, omitted]).toEqual([20, 3]);
  });

  it("prints no more than a sandbox passes on, and says how much it left out", async () => {
    const files = new MemoryFiles(dir);
    for (let i = 0; i < 20; i += 1) await files.save("가".repeat(MAX_ACTION_TEXT), "2026-12-01T00:00:00.000Z");
    const { status, stdout } = run({ kind: "memory.search", query: "" });
    expect(status).toBe(0);
    expect(Buffer.byteLength(stdout)).toBeLessThan(1_000_000);
    const { entries, omitted } = MemorySearchOutput.parse(JSON.parse(stdout));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.length + omitted).toBe(20);
  });

  it("has nothing to run for blank text or an action of another tool", () => {
    expect(memoryTool.argv({ kind: "memory.save", text: " \n" })).toEqual([]);
    expect(memoryTool.argv({ kind: "file.read", path: "a" })).toEqual([]);
  });

  it("works in a worker that shares nothing with the one for code", () => {
    expect(sandboxProfileOf(memoryTool.handles)).toBe("memory");
    expect(() => sandboxProfileOf(["memory.save", "file.read"])).toThrow();
    expect(() => sandboxProfileOf(["browser.read"])).toThrow();
    expect(() => sandboxProfileOf([])).toThrow();
    const image = `ghcr.io/example/worker@sha256:${"a".repeat(64)}`;
    const [memory, code] = (["memory", "code"] as const).map((profile) => workerSpec({ profile, image, sessionId: "s" }));
    expect(memory!.network).toBe("none");
    expect(memory!.mounts[0]).not.toEqual(code!.mounts[0]);
  });
});
