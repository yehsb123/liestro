import { request } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createEgressProxy, decideEgress } from "./index";

const endings: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of endings.splice(0)) await end();
});

describe("where a worker may connect to", () => {
  it.each([
    ["example.com:443", ["93.184.216.34"], { ok: true, address: "93.184.216.34" }],
    ["example.com:80", ["93.184.216.34"], { ok: false, reason: "port" }],
    ["example.com", [], { ok: false, reason: "malformed" }],
    ["[::1]:443", [], { ok: false, reason: "malformed" }],
    ["example.com:443", [], { ok: false, reason: "unresolved" }],
    // a public name for the cloud's metadata, alone or next to a public address
    ["rebind.example.com:443", ["169.254.169.254"], { ok: false, reason: "private" }],
    ["rebind.example.com:443", ["93.184.216.34", "10.0.0.1"], { ok: false, reason: "private" }],
    ["127.0.0.1:443", [], { ok: false, reason: "private" }],
    ["0x7f.1:443", [], { ok: false, reason: "private" }],
    ["db.internal:443", ["93.184.216.34"], { ok: false, reason: "private" }],
  ])("%s with %j", async (authority, addresses, decision) => {
    expect(await decideEgress(authority, async () => addresses)).toEqual(decision);
  });
});

describe("the egress proxy", () => {
  /** What the proxy answers to a CONNECT, and the tunnel. */
  async function ask(path: string, resolved: string[], port: number) {
    const dialled: string[] = [];
    const proxy = createEgressProxy({
      resolve: async () => resolved,
      dial: (address) => (dialled.push(address), connect({ host: "127.0.0.1", port })),
    });
    endings.push(() => proxy.close());
    await new Promise<void>((done) => proxy.server.listen(0, "127.0.0.1", done));
    const { status, socket } = await new Promise<{ status: number | undefined; socket: Socket }>((resolve, reject) => {
      const asked = request({ host: "127.0.0.1", port: (proxy.server.address() as AddressInfo).port, method: "CONNECT", path });
      asked.on("connect", (response, socket) => resolve({ status: response.statusCode, socket: socket as Socket }));
      asked.on("error", reject);
      asked.end();
    });
    socket.on("error", () => undefined);
    return { status, socket, dialled };
  }

  async function echo(): Promise<number> {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.pipe(socket);
    });
    endings.push(() => new Promise((done) => server.close(done)));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
  }

  it("tunnels to the address it checked", async () => {
    const { status, socket, dialled } = await ask("example.com:443", ["93.184.216.34"], await echo());
    expect(status).toBe(200);
    const answer = new Promise((resolve) => socket.once("data", (data: Buffer) => resolve(data.toString())));
    socket.write("hello");
    expect(await answer).toBe("hello");
    expect(dialled).toEqual(["93.184.216.34"]);
    socket.destroy();
  });

  it("dials nobody for a private address", async () => {
    const { status, socket, dialled } = await ask("example.com:443", ["192.168.0.1"], 1);
    expect(status).toBe(403);
    expect(dialled).toEqual([]);
    socket.destroy();
  });
});
