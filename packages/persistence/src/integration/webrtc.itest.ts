import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { expect, it } from "vitest";
import { watchAndSteer } from "./webrtc-ends";

/**
 * A watched desktop over real UDP sockets. `webrtc-library.test.ts` does the same with the datagrams
 * handed over inside the process. It needs no Docker, but a machine that may send UDP to its own
 * address: `pnpm test:integration:webrtc`.
 */

/** What becomes of one datagram from a socket on this address to another on it. */
function sendTo(address: string, family: "IPv4" | "IPv6"): Promise<string> {
  const type = family === "IPv6" ? "udp6" : "udp4";
  const [from, to] = [createSocket(type), createSocket(type)];
  return new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve("sent and never arrived"), 1_000);
    const end = (what: string) => {
      clearTimeout(timer);
      resolve(what);
    };
    for (const socket of [from, to]) socket.on("error", (error) => end(error.message));
    to.on("message", () => end("arrived"));
    to.bind(0, address, () => from.send("x", to.address().port, address, (error) => error && end(error.message)));
  }).finally(() => {
    from.close();
    to.close();
  });
}

// without this one, a machine that holds UDP back looks like a fault of the library
it("runs on a machine that delivers UDP to its own address", async () => {
  const own = Object.values(networkInterfaces())
    .flatMap((each) => each ?? [])
    // those that WebRTC offers and that need no zone
    .filter(({ internal, address }) => !internal && !address.startsWith("fe80:"));
  const seen = await Promise.all(own.map(async ({ address, family }) => `${family}: ${await sendTo(address, family)}`));
  expect(seen).toContainEqual(expect.stringMatching(/: arrived$/));
});

it("carries input and the worker's packets over a real network", watchAndSteer, 30_000);
