import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EgressLog,
  InMemorySessionStore,
  createEgressProxy,
  decideEgress,
  dispatch,
  hostAllowed,
  openSession,
  sessionAllows,
  type Actor,
  type EgressAttempt,
  type SessionEgress,
} from "./index";
import { until } from "./integration/world";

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
  async function ask(path: string, resolved: string[], port: number, more: Partial<SessionEgress> = {}) {
    const dialled: string[] = [];
    const seen: EgressAttempt[] = [];
    const lookedUp: string[] = [];
    const proxy = createEgressProxy({
      allows: async (host) => host === "example.com",
      record: async (attempt) => void seen.push(attempt),
      ...more,
      resolve: async (host) => (lookedUp.push(host), resolved),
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
    return { status, socket, dialled, seen, lookedUp };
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

  /** A host that says all of this to whoever connects and then hangs up. */
  async function says(answer: Buffer): Promise<number> {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end(answer);
    });
    endings.push(() => new Promise((done) => server.close(done)));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
  }

  /** A tunnel through a proxy of its own, from the first byte of the proxy's answer on. */
  async function tunnel(port: number, client: { allowHalfOpen?: boolean } = {}, more: Partial<SessionEgress> = {}) {
    const proxy = createEgressProxy({
      allows: async () => true,
      record: async () => undefined,
      resolve: async () => ["93.184.216.34"],
      dial: () => connect({ host: "127.0.0.1", port }),
      ...more,
    });
    endings.push(() => proxy.close());
    await new Promise<void>((done) => proxy.server.listen(0, "127.0.0.1", done));
    const socket = connect({ host: "127.0.0.1", port: (proxy.server.address() as AddressInfo).port, ...client });
    endings.push(async () => socket.destroy());
    socket.on("error", () => undefined);
    socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n");
    return { proxy, socket };
  }
  const ESTABLISHED = "HTTP/1.1 200 Connection Established\r\n\r\n";

  it("passes on the end of an answer that its reader had no room for yet", async () => {
    let host: Socket | undefined;
    const server = createServer((socket) => void (host = socket.on("error", () => undefined)));
    endings.push(() => new Promise((done) => server.close(done)));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { proxy, socket } = await tunnel((server.address() as AddressInfo).port);
    let inProxy: Socket | undefined;
    proxy.server.on("connect", (_request, client) => void (inProxy = client as Socket));
    await until("the tunnel is open", async () => host !== undefined && (inProxy?.bytesWritten ?? 0) > 0);

    // small pieces, one by one, until one has to wait in the proxy because nobody reads
    const piece = Buffer.alloc(4_096, "x");
    let sent = ESTABLISHED.length;
    while (inProxy?.writableLength === 0) {
      host?.write(piece);
      sent += piece.length;
      while (inProxy.bytesWritten < sent) await new Promise((done) => setImmediate(done));
    }
    const hungUp = new Promise<void>((done) => host?.once("close", () => done()));
    host?.end();
    await hungUp;
    await new Promise((done) => setTimeout(done, 50));

    let got = 0;
    socket.on("data", (chunk: Buffer) => void (got += chunk.length));
    await new Promise<void>((done) => socket.once("close", () => done()));
    expect(got).toBe(sent);
  });

  it("does not keep a connection whose other end never hangs up", async () => {
    const { proxy, socket } = await tunnel(await says(Buffer.from("bye")), { allowHalfOpen: true }, { lingerMs: 50 });
    let text = "";
    socket.on("data", (chunk: Buffer) => void (text += chunk.toString()));
    await new Promise<void>((done) => socket.once("end", done));
    expect(text).toBe(`${ESTABLISHED}bye`);
    const connections = () => new Promise<number>((done) => proxy.server.getConnections((_error, count) => done(count)));
    await until("the proxy has let go", async () => (await connections()) === 0, 3_000);
  });

  it("does not keep one it refused either", async () => {
    const { proxy, socket } = await tunnel(1, { allowHalfOpen: true }, { allows: async () => false, lingerMs: 50 });
    socket.resume();
    await new Promise<void>((done) => socket.once("end", done));
    const connections = () => new Promise<number>((done) => proxy.server.getConnections((_error, count) => done(count)));
    await until("the proxy has let go", async () => (await connections()) === 0, 3_000);
  });

  it("dials nobody for a private address", async () => {
    const { status, socket, dialled, seen } = await ask("example.com:443", ["192.168.0.1"], 1);
    expect(status).toBe(403);
    expect(dialled).toEqual([]);
    expect(seen).toEqual([{ host: "example.com", outcome: "private" }]);
    socket.destroy();
  });

  it("neither looks up nor dials a host that is not on the list, and writes it down", async () => {
    const { status, socket, dialled, seen, lookedUp } = await ask("evil.example:443", ["93.184.216.34"], 1);
    expect(status).toBe(403);
    expect([dialled, lookedUp]).toEqual([[], []]);
    expect(seen).toEqual([{ host: "evil.example", outcome: "not_allowed" }]);
    socket.destroy();
  });

  it("dials nobody when the list cannot be read or the attempt cannot be written down", async () => {
    const broken = async () => Promise.reject(new Error("the disk is full"));
    for (const more of [{ allows: broken }, { record: broken }]) {
      const { status, socket, dialled } = await ask("example.com:443", ["93.184.216.34"], 1, more);
      expect(status).toBe(502);
      expect(dialled).toEqual([]);
      socket.destroy();
    }
  });
});

describe("a session's list of hosts", () => {
  it("means the host itself, or everything below a star", () => {
    const list = ["example.com", "*.cdn.example"];
    for (const good of ["example.com", "EXAMPLE.com.", "a.cdn.example", "a.b.cdn.example"]) expect(hostAllowed(list, good), good).toBe(true);
    for (const bad of ["www.example.com", "notexample.com", "cdn.example", "evilcdn.example", "example.com.evil.test"]) {
      expect(hostAllowed(list, bad), bad).toBe(false);
    }
  });

  it("is that session's alone, starts empty, and counts from the next connection on", async () => {
    const now = "2026-12-25T00:00:00.000Z";
    const actor: Actor = { kind: "user", id: "owner" };
    const store = new InMemorySessionStore();
    for (const sessionId of ["s", "other"]) await openSession(store, { sessionId }, { now, actor });
    const set = (hosts: string[]) => dispatch(store, "s", { type: "session.set_hosts", hosts }, { now, actor });
    const allows = sessionAllows(store, "s");
    expect(await allows("example.com")).toBe(false);
    expect((await set(["example.com"])).ok).toBe(true);
    expect(await allows("example.com")).toBe(true);
    expect(await sessionAllows(store, "other")("example.com")).toBe(false);
    expect(await sessionAllows(store, "none")("example.com")).toBe(false);

    await set([]);
    expect(await allows("example.com")).toBe(false);
    await set(["example.com"]);
    await dispatch(store, "s", { type: "session.stop" }, { now, actor });
    expect(await allows("example.com")).toBe(false);

    const agent: Actor = { kind: "agent", id: "a" };
    expect(await dispatch(store, "other", { type: "session.set_hosts", hosts: ["example.com"] }, { now, actor: agent })).toEqual({
      ok: false, code: "actor_not_allowed",
    });
  });
});

describe("the record of connections", () => {
  it("is kept per session, newest first, survives a line that was cut off, and does not grow for ever", async () => {
    const folder = await mkdtemp(join(tmpdir(), "egress-"));
    endings.push(() => rm(folder, { recursive: true, force: true }));
    const pathOf = (sessionId: string) => join(folder, "log", sessionId);
    const log = new EgressLog({ pathOf, clock: () => "2026-12-25T00:00:00.000Z", maxBytes: 1_000 });
    expect(await log.list("s")).toEqual([]);
    await Promise.all(["a", "b"].map((name) => log.add("s", "proxy", { host: `${name}.example`, outcome: "allowed" })));
    await log.add("other", "connector", { outcome: "malformed" });
    await appendFile(pathOf("s"), '{"at":"2026-');
    await log.add("s", "proxy", { host: "c.example", outcome: "not_allowed" });
    expect((await log.list("s")).map((r) => r.host)).toEqual(["c.example", "b.example", "a.example"]);
    expect(await log.list("other")).toHaveLength(1);

    for (let i = 0; i < 40; i += 1) await log.add("s", "proxy", { host: `n${i}.example`, outcome: "allowed" });
    const kept = await log.list("s");
    expect(kept[0]?.host).toBe("n39.example");
    expect(kept.length).toBeLessThan(40);
    expect((await readdir(join(folder, "log"))).sort()).toEqual(["other", "s", "s.1"]);
  });
});
