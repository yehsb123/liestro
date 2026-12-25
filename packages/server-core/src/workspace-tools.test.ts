import { spawnSync } from "node:child_process";
import { createSecretKey, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CodeCheck,
  InMemorySessionStore,
  SpaceBundle,
  codeCheckTool,
  createSpaceHandler,
  dispatch,
  fileTool,
  openSession,
  spacePath,
  spaceTool,
  spacesOf,
  type Actor,
  type SandboxTool,
  type ServerAction,
} from "./index";

// The programs a worker runs, started here without one, on a folder of the test's own.

let top: string;
let root: string;
beforeEach(async () => {
  top = await mkdtemp(join(tmpdir(), "workspace-tools-"));
  root = join(top, "workspace");
  await mkdir(root);
});
afterEach(() => rm(top, { recursive: true, force: true }));

function run(tool: SandboxTool, action: ServerAction) {
  const [, ...args] = tool.argv(action);
  const { status, stdout } = spawnSync(process.execPath, [...args.slice(0, -1), root], { input: tool.input?.(action) ?? "", encoding: "utf8" });
  return { status, stdout };
}
const write = (path: string, text: string) => run(fileTool, { kind: "file.write", path, text });
const read = (path: string) => run(fileTool, { kind: "file.read", path });

describe("the file tool", () => {
  it("writes, reads and deletes a file", () => {
    expect(write("notes/회의.md", "화요일 $(id)").status).toBe(0);
    expect(read("notes/회의.md")).toEqual({ status: 0, stdout: "화요일 $(id)" });
    expect(run(fileTool, { kind: "file.delete", path: "notes/회의.md" }).status).toBe(0);
    expect(read("notes/회의.md").status).toBe(1);
  });

  it("follows no link out of the workspace", async () => {
    await writeFile(join(top, "outside"), "secret");
    await symlink(top, join(root, "folder"));
    await symlink(join(top, "outside"), join(root, "file"));
    for (const path of ["folder/outside", "file"]) expect(read(path), path).toEqual({ status: 1, stdout: "" });
    expect(write("folder/new", "x").status).toBe(1);
    expect(write("folder/deeper/new", "x").status).toBe(1);
    expect(run(fileTool, { kind: "file.delete", path: "folder/outside" }).status).toBe(1);
    // the link itself is replaced, and what it pointed to is left alone
    expect(write("file", "mine").status).toBe(0);
    expect(await readFile(join(top, "outside"), "utf8")).toBe("secret");
  });
});

describe("the code check", () => {
  it("finds broken code without running any", async () => {
    write("app/good.mjs", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(top, "ran"))}, "x");`);
    write("app/bad.js", "const = 1;");
    write("app/data.json", "{");
    const { stdout } = run(codeCheckTool, { kind: "code.run", workspace: "app", instruction: "check" });
    expect(CodeCheck.parse(JSON.parse(stdout))).toEqual({ executed: false, checked: 3, broken: ["app/bad.js", "app/data.json"] });
    await expect(readFile(join(top, "ran"))).rejects.toThrow("ENOENT");
  });

  it("has nothing to run for any other instruction", () => {
    expect(codeCheckTool.argv({ kind: "code.run", workspace: "app", instruction: "npm test" })).toEqual([]);
  });
});

describe("a Space", () => {
  it("is packed without its scripts, and not without an index.html", () => {
    write("site/style.css", "p{}");
    expect(run(spaceTool, { kind: "space.create", name: "menu", source: "site" }).status).toBe(1);
    write("site/index.html", "<p>메뉴</p>");
    write("site/app.js", "alert(1)");
    const { stdout } = run(spaceTool, { kind: "space.create", name: "menu", source: "site" });
    expect(SpaceBundle.parse(JSON.parse(stdout)).files.map((f) => f.path)).toEqual(["index.html", "style.css"]);
  });

  it("shows the public what was published, and its owner what was packed last", async () => {
    const owner: Actor = { kind: "user", id: "owner" };
    const system: Actor = { kind: "system", id: "runner" };
    let ms = Date.parse("2026-12-24T00:00:00.000Z");
    const now = () => new Date(ms).toISOString();
    const store = new InMemorySessionStore();
    const send = async (actor: Actor, command: unknown) => {
      ms += 1_000;
      const result = await dispatch(store, "s", command, { now: now(), actor });
      if (!result.ok) throw new Error(result.code);
      return result.state;
    };
    await openSession(store, { sessionId: "s", autonomyLevel: 3 }, { now: now(), actor: owner });
    await send(system, { type: "session.ready" });
    const done = async (taskId: string, action: ServerAction, outputRef?: string) => {
      const { tasks } = await send(owner, { type: "task.submit", taskId, action, reasonSummary: "because" });
      if (tasks.at(-1)?.status === "awaiting_approval") await send(owner, { type: "approval.approve", taskId });
      await send(system, { type: "task.start", taskId });
      return send(system, { type: "task.succeed", taskId, ...(outputRef ? { outputRef } : {}) });
    };
    const bundle = (html: string) =>
      JSON.stringify({ version: 1, files: [{ path: "index.html", base64: Buffer.from(html).toString("base64") }] });
    const outputs: Record<string, string> = { first: bundle("first"), second: bundle("second") };

    const linkKey = createSecretKey(randomBytes(32));
    const readOutput = async (_sessionId: string, ref: string) => outputs[ref];
    const server = createServer(createSpaceHandler({ sessions: store, linkKey, readOutput, clock: now }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const open = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
      return { status: response.status, text: await response.text(), policy: response.headers.get("content-security-policy") };
    };
    const space = { sessionId: "s", name: "menu" };
    try {
      await done("create", { kind: "space.create", name: "menu", source: "site" }, "first");
      const link = spacePath(space, linkKey);
      expect((await open(link)).status).toBe(404);

      await done("publish", { kind: "space.publish", name: "menu" });
      const state = await done("again", { kind: "space.create", name: "menu", source: "site" }, "second");
      expect(spacesOf(state)).toEqual([{ name: "menu", draftRef: "second", publishedRef: "first" }]);

      const shown = await open(link);
      expect(shown).toMatchObject({ status: 200, text: "first" });
      expect(shown.policy).toMatch(/^sandbox; default-src 'none'/);
      expect(shown.policy).not.toContain("script");

      const preview = spacePath(space, linkKey, { now: now() });
      expect((await open(preview)).text).toBe("second");
      ms += 11 * 60_000;
      expect((await open(preview)).status).toBe(404);
      expect((await open(spacePath(space, createSecretKey(randomBytes(32))))).status).toBe(404);

      await done("delete", { kind: "space.delete", name: "menu" });
      expect((await open(link)).status).toBe(404);

      await done("back", { kind: "space.create", name: "menu", source: "site" }, "second");
      await done("public", { kind: "space.publish", name: "menu" });
      await send(owner, { type: "session.pause" });
      expect((await open(link)).status).toBe(200);
      const last = spacePath(space, linkKey, { now: now() });
      expect((await open(last)).status).toBe(200);
      // whether its owner stops it or their access is withdrawn, the session ends up stopped
      await send(owner, { type: "session.stop" });
      expect((await open(link)).status).toBe(404);
      expect((await open(last)).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
