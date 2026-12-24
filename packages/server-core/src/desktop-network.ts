import { createHmac, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { digestOf } from "./digest";

/** As `RTCConfiguration.iceServers` takes it. */
export type IceServer = { urls: string[]; username?: string; credential?: string };

/** A relay of one's own. A public STUN server would learn who watches a desktop and when, so none is built in. */
export const TurnUrl = z.string().max(300).regex(/^turns?:[A-Za-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/);

/** Longer than a desktop is shared for, because a relay asks again while it is in use. */
const TURN_TTL_S = 70 * 60;

/**
 * A relay's name and password for one viewer, good for a little over an hour. This is the scheme of
 * coturn's `use-auth-secret`: the relay knows the same secret and nothing has to be registered. The
 * name holds a digest, so that the relay's log does not say who it was.
 */
export function turnServer(
  relay: { urls: readonly string[]; secret: KeyObject },
  viewer: { id: string; deviceId?: string },
  now: string,
): IceServer {
  const until = Math.floor(Date.parse(now) / 1_000) + TURN_TTL_S;
  const who = digestOf("liestro.turn.v1", { id: viewer.id, deviceId: viewer.deviceId ?? null }).slice(0, 16);
  const username = `${until}:${who}`;
  // SHA-1 is what the scheme prescribes
  return { urls: [...relay.urls], username, credential: createHmac("sha1", relay.secret).update(username).digest("base64") };
}

/**
 * Whether the server may send to what a viewer names as their address. A phone in the same private
 * network is fine. The server itself and a cloud's metadata service are not: no viewer is there, and
 * a candidate for them would have the desktop's machine knock on its own doors.
 */
export function isViewerCandidate(line: string): boolean {
  if (line === "") return true; // says that there are no more
  // foundation, component, transport, priority, address, port, "typ", type
  const [, , , , address = "", port = "", typ] = line.replace(/^candidate:/, "").split(" ");
  if (typ !== "typ" || !/^\d{1,5}$/.test(port) || address.includes("%")) return false;
  if (isIP(address) === 0) return /^[A-Za-z0-9-]+\.local$/.test(address); // a browser that hides its address
  if (isIP(address) === 4) return !/^(0|127)\./.test(address) && !address.startsWith("169.254.");
  // `URL` has one spelling for each address, and `::ffff:` would be an IPv4 address in disguise
  const plain = new URL(`http://[${address}]`).hostname;
  return plain !== "[::1]" && plain !== "[::]" && !plain.startsWith("[::ffff:");
}

/** The candidates that are already in a session description. */
export function candidatesIn(sdp: string): string[] {
  return [...sdp.matchAll(/^a=(candidate:[^\r\n]*)/gm)].map(([, line = ""]) => line);
}
