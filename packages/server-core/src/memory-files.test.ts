import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_ACTION_TEXT, MemoryFiles } from "./index";

const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
const PLANTED = "00000000-0000-4000-8000-000000000000";

let root: string;
let dir: string;
let memory: MemoryFiles;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memory-files-"));
  dir = join(root, "owner");
  memory = new MemoryFiles(dir);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const texts = async (query: string, limit?: number) => (await memory.search(query, limit)).entries.map((e) => e.text);

describe("memory files", () => {
  it("is empty before anything was saved", async () => {
    expect(await memory.search("x")).toEqual({ entries: [], unreadable: 0 });
  });

  it("keeps an entry for the next process, readable by its owner only", async () => {
    const saved = await memory.save("회의는 화요일", day(1));
    expect(await new MemoryFiles(dir).search("회의")).toEqual({ entries: [saved], unreadable: 0 });
    expect(await readdir(dir)).toEqual([`${saved.id}.json`]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, `${saved.id}.json`))).mode & 0o777).toBe(0o600);
  });

  it("puts more matching words first, then newer ones", async () => {
    await memory.save("Team 회의를 옮김", day(1));
    await memory.save("회의 자료", day(2));
    await memory.save("회의실", day(3));
    await memory.save("점심", day(4));
    expect(await texts("team 회의")).toEqual(["Team 회의를 옮김", "회의실", "회의 자료"]);
    expect(await texts("회의".normalize("NFD"), 1)).toEqual(["회의실"]);
    expect(await texts(" ", 2)).toEqual(["점심", "회의실"]);
  });

  it("holds the longest text an action may carry, even fully escaped", async () => {
    const text = "\u0001".repeat(MAX_ACTION_TEXT);
    await memory.save(text, day(1));
    expect(await texts("")).toEqual([text]);
  });

  it("refuses blank or too long text and a time that is none, and writes nothing", async () => {
    await expect(memory.save(" \n", day(1))).rejects.toThrow();
    await expect(memory.save("x".repeat(MAX_ACTION_TEXT + 1), day(1))).rejects.toThrow();
    await expect(memory.save("x", "yesterday")).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it("removes one entry, twice without complaint, and nothing outside its folder", async () => {
    const gone = await memory.save("a", day(1));
    await memory.save("b", day(2));
    await memory.remove(gone.id);
    await memory.remove(gone.id);
    expect(await texts("")).toEqual(["b"]);
    await expect(memory.remove("../owner")).rejects.toThrow();
  });

  it("skips and counts links, pipes and files that are damaged or misnamed", async () => {
    const real = await memory.save("진짜", day(1));
    const outside = join(root, "outside.json");
    await writeFile(outside, JSON.stringify({ ...real, id: PLANTED, text: "바깥" }));
    await symlink(outside, join(dir, `${PLANTED}.json`));
    execFileSync("mkfifo", [join(dir, `${PLANTED.replace(/0$/, "1")}.json`)]);
    await writeFile(join(dir, `${PLANTED.replace(/0$/, "2")}.json`), "{");
    await writeFile(join(dir, `${PLANTED.replace(/0$/, "3")}.json`), JSON.stringify(real));
    await writeFile(join(dir, `${PLANTED.replace(/0$/, "4")}.json`), " ".repeat(200_000));
    // a write that was cut off is not an entry at all
    await writeFile(join(dir, `${PLANTED}.json.tmp`), "{");
    expect(await memory.search("")).toEqual({ entries: [real], unreadable: 5 });
  });

  it("takes an absolute folder only", () => {
    expect(() => new MemoryFiles("memory")).toThrow();
  });
});
