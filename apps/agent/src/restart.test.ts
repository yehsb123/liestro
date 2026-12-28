import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The agent itself, piped, against a runtime that goes away and comes back.
 *
 * Only the piped-output sense is on: no window is read, no picture is taken, no path is watched.
 */
const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let server: Server | null = null;
let agent: ChildProcess | null = null;
afterEach(() => {
  agent?.kill();
  server?.closeAllConnections();
  server?.close();
});

const types: string[] = [];
function runtime(port: number): Promise<number> {
  return new Promise((ready, failed) => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST") types.push((JSON.parse(body) as { type: string }).type);
        res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true }));
      });
    });
    server.once("error", failed);
    server.listen(port, "127.0.0.1", () => ready((server!.address() as AddressInfo).port));
  });
}
const until = async (what: string, met: () => boolean): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (!met()) {
    if (Date.now() > deadline) throw new Error(`waited too long for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe("a runtime that restarted while the agent ran", () => {
  it("hears again what this agent watches, with the first event it takes", async () => {
    const port = await runtime(0);
    let stderr = "";
    agent = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: APP,
      env: {
        ...process.env,
        DM_RUNTIME_URL: `http://127.0.0.1:${port}`,
        DM_INGEST_TOKEN: "",
        DM_WATCH_PATHS: "",
        DM_WATCH_WINDOWS: "0",
        DM_CAPTURE: "0",
        DM_CAPTURE_APPS: "",
        DM_SCREEN_READ: "0",
      },
      stdio: ["pipe", "ignore", "pipe"],
    });
    agent.stderr!.on("data", (c) => (stderr += String(c)));
    await until("the first announcement", () => types.includes("sensor.layers_changed"));

    server!.closeAllConnections();
    await new Promise((r) => server!.close(r));
    agent.stdin!.write("Tests  1 failed | 1 passed (2)\n");
    await until("a failed delivery", () => stderr.includes("was not delivered"));

    types.length = 0;
    await runtime(port);
    agent.stdin!.write("Tests  2 passed (2)\n");
    await until("a delivery", () => types.includes("development.test_passed"));
    await new Promise((r) => setTimeout(r, 500)); // the announcement is queued behind it
    expect(types).toEqual(["development.test_passed", "sensor.layers_changed"]);
  }, 60_000);
});
