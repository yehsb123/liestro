import { isIP } from "node:net";

/** What stands between a phone and this server, as whoever runs it has set it up. */
export type FrontSetup = {
  /** where this server listens */
  listenHost: string;
  /** the addresses people open, as origins */
  publicUrl: string;
  spaceUrl: string;
  /** where a CDN serves `/assets/`, if there is one */
  assetUrl?: string;
  /** whether web push is switched on */
  push: boolean;
};

const isLoopback = (host: string) =>
  host === "localhost" || host === "[::1]" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));

/** The port of a tailnet name that Spaces are on. The phone's page is on 443. */
export const TAILNET_SPACE_PORT = 8443;

/**
 * The two addresses of a server behind `tailscale serve`, from the machine's name in its tailnet. A
 * machine has one such name, so the two origins differ by their port. That keeps them apart here: a
 * Space runs no script, this server sets no cookie, and a device's lock is checked against the whole
 * origin.
 */
export function tailnetAddresses(host: string): { publicUrl: string; spaceUrl: string } {
  // `tailscale status --json` puts a dot at the end
  const name = host.trim().toLowerCase().replace(/\.$/, "");
  const label = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
  if (!new RegExp(`^${label}\\.${label}\\.ts\\.net$`).test(name)) {
    throw new Error("LIESTRO_TAILSCALE_HOST has to be the machine's full name, like liestro.tail1234.ts.net");
  }
  return { publicUrl: `https://${name}`, spaceUrl: `https://${name}:${TAILNET_SPACE_PORT}` };
}

/**
 * What is wrong with a setup, in words for whoever runs the server. `errors` are setups in which one
 * origin could read another's credentials, and the server must not start with them. `warnings` may be
 * right on a private network, which this server cannot see.
 *
 * This server speaks no TLS and believes no `X-Forwarded-*` header, so a proxy needs to tell it
 * nothing. `docs/CDN_AND_PROXY.md` has what a proxy and a CDN owe in return.
 */
export function checkFront({ listenHost, publicUrl, spaceUrl, assetUrl, push }: FrontSetup): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const body = new URL(publicUrl);

  if (body.origin === new URL(spaceUrl).origin) errors.push("Spaces need another origin than the phone's page");
  if (assetUrl !== undefined) {
    const assets = new URL(assetUrl);
    // on the origin of the Spaces a model's page would sit next to the files the phone's page loads
    if (assets.origin === new URL(spaceUrl).origin) errors.push("the static files need another origin than the Spaces");
    if (body.protocol === "https:" && assets.protocol !== "https:") errors.push("a page over https loads no static files over http");
  }

  if (body.protocol !== "https:" && !isLoopback(body.hostname)) {
    warnings.push("credentials travel unencrypted to the public address, unless a private network encrypts them");
  }
  if (body.protocol === "https:" && !isLoopback(listenHost)) {
    warnings.push("the port without TLS can be reached from other machines, next to the proxy");
  }
  if (push && body.protocol !== "https:" && !isLoopback(body.hostname)) {
    warnings.push("browsers allow web push over https only");
  }
  return { errors, warnings };
}
