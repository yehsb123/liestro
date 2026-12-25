import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildServer } from "./server";

/**
 * A page on evil.example can point its own name at 127.0.0.1. The browser then takes the runtime
 * for the page's own server, so the request is same-origin: no Origin header on a read, nothing
 * for the origin list to refuse. The name it asked for is still in Host, and that is not ours.
 *
 * Over a real socket where it can be, since `inject` never opens the port such a page would reach.
 */
const saved = { origins: process.env.DM_ALLOWED_ORIGINS, hosts: process.env.DM_ALLOWED_HOSTS, token: process.env.DM_INGEST_TOKEN };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
const restoreAll = () => {
  restore("DM_ALLOWED_ORIGINS", saved.origins);
  restore("DM_ALLOWED_HOSTS", saved.hosts);
  restore("DM_INGEST_TOKEN", saved.token);
};

let app: FastifyInstance;
let port = 0;
async function start(env: { origins?: string; hosts?: string }): Promise<void> {
  delete process.env.DM_INGEST_TOKEN;
  restore("DM_ALLOWED_ORIGINS", env.origins);
  restore("DM_ALLOWED_HOSTS", env.hosts);
  app = (await buildServer()).app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
}

function ask(host: string, path = "/api/sessions", method = "GET"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
/** The status line for a request written by hand: a WebSocket upgrade, or a Host node would not send. */
function askRaw(host: string, headers: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(["GET /ws/sessions/a HTTP/1.1", `Host: ${host}`, ...headers, "", ""].join("\r\n")));
    socket.once("data", (d) => {
      socket.destroy();
      resolve(d.toString().split("\r\n")[0] ?? "");
    });
    socket.on("error", reject);
  });
}
const UPGRADE = ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="];

describe("the names this runtime answers to", () => {
  beforeAll(() => start({ origins: "http://localhost:3000,https://body.example", hosts: "runtime, 192.168.1.20:8787" }));
  afterAll(async () => {
    await app.close();
    restoreAll();
  });

  it("refuses a name that was pointed at it, reads, writes, health and preflight alike", async () => {
    for (const [method, path] of [["GET", "/api/sessions"], ["GET", "/api/sessions/a/state"], ["GET", "/health"], ["POST", "/api/autonomy/4"], ["OPTIONS", "/api/events"]] as const) {
      const r = await ask(`evil.example:${port}`, path, method);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(JSON.parse(r.body)).toEqual({ error: "host not allowed" });
    }
  });

  it("refuses a WebSocket under such a name, and opens one under ours", async () => {
    // refused through `inject`, like the origin check's own test: after a real refused upgrade the
    // server's close never finishes, whichever check refused it
    const refused = await app.inject({ method: "GET", url: "/ws/sessions/a", headers: { host: "evil.example", connection: "upgrade", upgrade: "websocket" } });
    expect(refused.statusCode).toBe(403);
    expect(await askRaw(`localhost:${port}`, UPGRADE)).toContain(" 101 ");
  });

  it("answers to loopback however it is written, on any port", async () => {
    for (const host of ["localhost", "LOCALHOST", `localhost:${port}`, `127.0.0.1:${port}`, "127.0.0.1:8787", "127.0.0.2", `[::1]:${port}`]) {
      expect((await ask(host, "/health")).status, host).toBe(200);
    }
  });

  it("answers to the hosts of the allowed origins, and to the ones added by name", async () => {
    for (const host of ["body.example", "runtime:8787", "192.168.1.20", "192.168.1.20:8787"]) {
      expect((await ask(host)).status, host).toBe(200);
    }
  });

  it("is not taken in by a near miss", async () => {
    for (const host of ["localhost.evil.example", "evil-localhost", "127.0.0.1.evil.example", "sub.body.example", "evil.example#localhost", "evil.example@localhost", "localhost/evil", "192.168.1.21"]) {
      expect((await ask(host)).status, host).toBe(403);
    }
    expect(await askRaw("")).toContain(" 403 ");
  });
});

describe("DM_ALLOWED_HOSTS", () => {
  afterEach(restoreAll);

  it("can be empty, which adds nothing", async () => {
    await start({ hosts: "" });
    expect((await ask("localhost")).status).toBe(200);
    expect((await ask("runtime")).status).toBe(403);
    await app.close();
  });

  it("stops the runtime from starting on something that is not a host", async () => {
    for (const bad of ["*", "http://box.local", "box.local/path", "a b"]) {
      process.env.DM_ALLOWED_HOSTS = bad;
      await expect(buildServer(), bad).rejects.toThrow(/DM_ALLOWED_HOSTS/);
    }
  });
});
