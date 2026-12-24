import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { connect as connectTcp, isIPv4, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isPublicHost } from "./policy";

const IDLE_MS = 60_000;
const CONNECT_MS = 10_000;
const MAX_CONNECTIONS = 256;

export type EgressDecision = { ok: true; address: string } | { ok: false; reason: "malformed" | "port" | "private" | "unresolved" };
export type Resolve = (host: string) => Promise<readonly string[]>;

const resolveIpv4: Resolve = async (host) => (await lookup(host, { all: true, family: 4 })).map((a) => a.address);

/**
 * Where a worker may connect to: port 443 of a host on the internet. The name is resolved here and
 * the connection goes to the address that was checked, so a name that points to a private address, or
 * changes to one a moment later, leads nowhere. One private address among several refuses them all.
 */
export async function decideEgress(authority: string, resolve: Resolve = resolveIpv4): Promise<EgressDecision> {
  const [, host = "", port] = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(authority) ?? [];
  if (!host) return { ok: false, reason: "malformed" };
  if (port !== "443") return { ok: false, reason: "port" };
  let name: string;
  try {
    name = new URL(`https://${host}`).hostname; // spells 0x7f.1 and 2130706433 as 127.0.0.1
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isPublicHost(name)) return { ok: false, reason: "private" };
  const addresses = isIPv4(name) ? [name] : await resolve(name).catch((): string[] => []);
  const [address] = addresses;
  if (!address) return { ok: false, reason: "unresolved" };
  return addresses.every((a) => isIPv4(a) && isPublicHost(a)) ? { ok: true, address } : { ok: false, reason: "private" };
}

export type EgressProxy = { readonly server: Server; close(): Promise<void> };

/**
 * The one way out for a browser, a desktop or a connector. It tunnels TLS and reads none of it, and
 * it asks nobody who they are: it has to listen on the internal network of the workers and nowhere
 * else. The caller starts it with `server.listen`. Plain http is refused.
 */
export function createEgressProxy(options: { resolve?: Resolve; dial?: (address: string) => Socket } = {}): EgressProxy {
  const { resolve, dial = (address) => connectTcp({ host: address, port: 443 }) } = options;
  const open = new Set<Duplex>();
  const server = createServer((_req, res) => {
    res.writeHead(403, { connection: "close" }).end();
  });
  server.maxConnections = MAX_CONNECTIONS;

  server.on("connect", (req, client: Duplex, head: Buffer) => {
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => client.destroy());
    const refuse = (status: string) => void client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);

    decideEgress(req.url ?? "", resolve).then(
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
          if (connected) client.destroy();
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
