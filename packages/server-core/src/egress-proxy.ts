import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { connect as connectTcp, createServer as createSocketServer, isIPv4, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { EgressAttempt, EgressOutcome } from "./egress-policy";
import { isPublicHost } from "./policy";

const IDLE_MS = 60_000;
const CONNECT_MS = 10_000;
/** How long a client has to hang up, once it was given all there is. */
const LINGER_MS = 10_000;
const MAX_CONNECTIONS = 256;

export type EgressDecision = { ok: true; address: string } | { ok: false; reason: Exclude<EgressOutcome, "allowed"> };
export type Resolve = (host: string) => Promise<readonly string[]>;
/** Whether a host is one the session may reach; see `sessionAllows`. */
export type Allows = (host: string) => Promise<boolean>;

const resolveIpv4: Resolve = async (host) => (await lookup(host, { all: true, family: 4 })).map((a) => a.address);

function targetOf(authority: string): { name: string; port: string } | undefined {
  const [, host = "", port = ""] = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(authority) ?? [];
  try {
    return host ? { name: new URL(`https://${host}`).hostname, port } : undefined; // spells 0x7f.1 and 2130706433 as 127.0.0.1
  } catch {
    return undefined;
  }
}

/**
 * Where a worker may connect to: port 443 of a host on the internet. The name is resolved here and
 * the connection goes to the address that was checked, so a name that points to a private address, or
 * changes to one a moment later, leads nowhere. One private address among several refuses them all.
 *
 * `allows` is asked before the name is looked up, because a lookup already carries the name out. Only a
 * caller that fixes the host itself may leave it out: any public host will do then.
 */
export async function decideEgress(authority: string, resolve: Resolve = resolveIpv4, allows?: Allows): Promise<EgressDecision> {
  const target = targetOf(authority);
  if (!target) return { ok: false, reason: "malformed" };
  const { name, port } = target;
  if (port !== "443") return { ok: false, reason: "port" };
  if (!isPublicHost(name)) return { ok: false, reason: "private" };
  if (allows && !(await allows(name))) return { ok: false, reason: "not_allowed" };
  const addresses = isIPv4(name) ? [name] : await resolve(name).catch((): string[] => []);
  const [address] = addresses;
  if (!address) return { ok: false, reason: "unresolved" };
  return addresses.every((a) => isIPv4(a) && isPublicHost(a)) ? { ok: true, address } : { ok: false, reason: "private" };
}

/** Told of every attempt before anything is dialled. When it rejects, nothing is. */
export type RecordEgress = (attempt: EgressAttempt) => Promise<void>;
export type EgressOptions = { resolve?: Resolve; dial?: (address: string) => Socket; record?: RecordEgress; lingerMs?: number };
/** For one session's proxy. Its list and its log cannot be left out. */
export type SessionEgress = EgressOptions & { allows: Allows; record: RecordEgress };

async function decideOnRecord(authority: string, options: EgressOptions, allows?: Allows): Promise<EgressDecision> {
  const decision = await decideEgress(authority, options.resolve, allows);
  const host = targetOf(authority)?.name;
  await options.record?.({ ...(host ? { host } : {}), outcome: decision.ok ? "allowed" : decision.reason });
  return decision;
}

const dial443 = (address: string) => connectTcp({ host: address, port: 443 });

/**
 * A way out to port 443 of one host, as a socket file at `path`. It is narrower than the proxy below:
 * whoever connects cannot say where to. The bytes are passed on unread, so it is up to the two ends
 * to speak TLS. One connection at a time; a host that may not be reached ends it without a word.
 */
export async function openEgressTunnel(path: string, host: string, options: EgressOptions = {}): Promise<{ close(): Promise<void> }> {
  const { dial = dial443 } = options;
  const open = new Set<Socket>();
  const server = createSocketServer((client) => {
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => client.destroy());
    decideOnRecord(`${host}:443`, options).then(
      (decision) => {
        if (client.destroyed) return;
        if (!decision.ok) return void client.destroy();
        const upstream = dial(decision.address);
        open.add(upstream);
        upstream.setTimeout(CONNECT_MS, () => upstream.destroy());
        upstream.on("connect", () => {
          upstream.setTimeout(IDLE_MS);
          client.pipe(upstream).pipe(client);
        });
        upstream.on("error", () => upstream.destroy());
        upstream.on("close", () => {
          open.delete(upstream);
          client.end(); // and not destroy, which would drop the end of an answer
        });
        client.on("close", () => upstream.destroy());
      },
      () => client.destroy(),
    );
  });
  server.maxConnections = 1;
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(path, done);
  });
  return {
    close: async () => {
      const closed = new Promise<void>((done) => server.close(() => done())); // this also removes the file
      for (const socket of open) socket.destroy();
      await closed;
    },
  };
}

/**
 * End a connection without dropping what is still on its way to a slow reader. One that stops reading,
 * or never hangs up itself, is cut off: a tunnel would otherwise count as open for ever.
 */
function endGently(client: Socket, lingerMs: number): void {
  client.setTimeout(IDLE_MS, () => client.destroy());
  client.end(() => {
    client.resume(); // nobody reads it any more, and unread it would not notice the other end hang up
    const timer = setTimeout(() => client.destroy(), lingerMs);
    client.once("close", () => clearTimeout(timer));
  });
}

export type EgressProxy = { readonly server: Server; close(): Promise<void> };

/**
 * The one way out for the browser and the desktop of one session. It tunnels TLS and reads none of it,
 * and it asks nobody who they are. So every session needs a proxy of its own, on an internal network
 * with that session's workers and nobody else: the network is what says whose connection it is. The
 * caller starts it with `server.listen`. Plain http is refused, and so is a host `allows` says no to.
 *
 * The list is asked for each new connection. One that is open already goes on until it ends.
 */
export function createEgressProxy(options: SessionEgress): EgressProxy {
  const { allows, dial = dial443, lingerMs = LINGER_MS } = options;
  const open = new Set<Duplex>();
  const server = createServer((_req, res) => {
    res.writeHead(403, { connection: "close" }).end();
  });
  server.maxConnections = MAX_CONNECTIONS;

  server.on("connect", (req, client: Duplex, head: Buffer) => {
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => client.destroy());
    const refuse = (status: string) => {
      client.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      endGently(client as Socket, lingerMs); // a plain server's connections are sockets
    };

    decideOnRecord(req.url ?? "", options, allows).then(
      (decision) => {
        if (client.destroyed) return;
        if (!decision.ok) return refuse("403 Forbidden");
        const upstream = dial(decision.address);
        open.add(upstream);
        let connected = false;
        upstream.setTimeout(CONNECT_MS, () => upstream.destroy());
        upstream.on("connect", () => {
          connected = true;
          upstream.setTimeout(IDLE_MS);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client).pipe(upstream);
        });
        upstream.on("error", () => upstream.destroy());
        upstream.on("close", () => {
          open.delete(upstream);
          if (connected) endGently(client as Socket, lingerMs);
          else refuse("502 Bad Gateway");
        });
        client.on("close", () => upstream.destroy());
      },
      () => refuse("502 Bad Gateway"),
    );
  });

  return {
    server,
    close: async () => {
      const closed = new Promise<void>((done) => server.close(() => done()));
      for (const socket of open) socket.destroy();
      server.closeAllConnections();
      await closed;
    },
  };
}
