import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_OUTPUT_BYTES, OutputFiles } from "./index";

const PLANTED = "00000000-0000-4000-8000-000000000000";

let root: string;
let dir: string;
let outputs: OutputFiles;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "output-files-"));
  dir = join(root, "owner");
  outputs = new OutputFiles(dir);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const fileOf = (ref: string) => join(dir, `${ref}.out`);

describe("output files", () => {
  it("hands a result back to the next process, readable by its owner only", async () => {
    const text = "첫 줄\r\n\u0000둘째 줄 🙂\n";
    const ref = await outputs.save(text);
    expect(await new OutputFiles(dir).read(ref)).toBe(text);
    expect(await outputs.read(await outputs.save(""))).toBe("");
    expect(await readdir(dir)).toHaveLength(2);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(fileOf(ref))).mode & 0o777).toBe(0o600);
  });

  it("keeps a result of the largest size and refuses one byte more, writing nothing", async () => {
    // three bytes a letter, so counting letters instead of bytes would let too much through
    const largest = "가".repeat(MAX_OUTPUT_BYTES / 3);
    await expect(outputs.save(`${largest}x`)).rejects.toThrow("too large");
    expect(await readdir(root)).toEqual([]);
    const ref = await outputs.save(largest);
    expect((await outputs.read(ref)) === largest).toBe(true);
  });

  it("removes one result, twice without complaint", async () => {
    const gone = await outputs.save("a");
    const kept = await outputs.save("b");
    await outputs.remove(gone);
    await outputs.remove(gone);
    expect(await outputs.read(gone)).toBeUndefined();
    expect(await outputs.read(kept)).toBe("b");
  });

  it("has nothing to read or remove before anything was saved", async () => {
    expect(await outputs.read(PLANTED)).toBeUndefined();
    await outputs.remove(PLANTED);
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses a changed, a cut off and a misnamed file", async () => {
    const ref = await outputs.save("결과 하나");
    const whole = await readFile(fileOf(ref), "utf8");
    await copyFile(fileOf(ref), fileOf(PLANTED));
    await expect(outputs.read(PLANTED)).rejects.toThrow("damaged");
    await writeFile(fileOf(ref), whole.replace("하나", "둘"));
    await expect(outputs.read(ref)).rejects.toThrow("damaged");
    await writeFile(fileOf(ref), whole);
    await truncate(fileOf(ref), 70);
    await expect(outputs.read(ref)).rejects.toThrow("damaged");
    await truncate(fileOf(ref), 0);
    await expect(outputs.read(ref)).rejects.toThrow("damaged");
  });

  it("refuses a link, and removes the link without what it points to", async () => {
    const ref = await outputs.save("진짜");
    const outside = join(root, "outside");
    // what it points to is valid under this name, so only the link itself can be the reason
    await copyFile(fileOf(ref), outside);
    await rm(fileOf(ref));
    await symlink(outside, fileOf(ref));
    await expect(outputs.read(ref)).rejects.toThrow("ELOOP");
    await outputs.remove(ref);
    expect(await readdir(dir)).toEqual([]);
    expect(await readFile(outside, "utf8")).toContain("진짜");
  });

  it("refuses a pipe without waiting for it, and an oversized file", async () => {
    const ref = await outputs.save("a");
    await truncate(fileOf(ref), MAX_OUTPUT_BYTES + 1_000);
    await expect(outputs.read(ref)).rejects.toThrow("too large");
    execFileSync("mkfifo", [fileOf(PLANTED)]);
    await expect(outputs.read(PLANTED)).rejects.toThrow("not a regular file");
  });

  it("takes only a reference it could have made, and an absolute folder", async () => {
    await expect(outputs.read("../owner")).rejects.toThrow();
    await expect(outputs.remove("../owner")).rejects.toThrow();
    expect(() => new OutputFiles("outputs")).toThrow();
  });
});
