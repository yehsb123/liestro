import { mkdtemp, readdir, rm } from "node:fs/promises";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SecretValue,
  bwrapArgs,
  curlConfig,
  openEgressTunnel,
  readCurlAnswer,
  requestFor,
  workerSpec,
  type ConnectorRequest,
} from "./index";

// What can be checked without a worker. A real one is in `integration/bwrap.itest.ts`.

const ISSUE = requestFor({ op: "github.create_issue", repo: "acme/app", title: 'a "quoted" \\ title', body: "one\ntwo" });
const linesOf = (request: ConnectorRequest, token = "token-1") =>
  curlConfig(request, new SecretValue(token), "/workspace/x.sock").split("\n");

/** Reads a quoted value the way curl's manual says it does. */
const unquoted = (line = "") => (/^[a-z-]+ = "(.*)"$/.exec(line)?.[1] ?? "").replace(/\\(.)/g, "$1");

describe("what curl is told", () => {
  it("is the request, the token and the one way out", () => {
    const lines = linesOf(ISSUE);
    expect(lines).toContain('url = "https://api.github.com/repos/acme/app/issues"');
    expect(lines).toContain('request = "POST"');
    expect(lines).toContain('unix-socket = "/workspace/x.sock"');
    expect(lines).toContain('header = "authorization: Bearer token-1"');
    expect(lines).toContain('proto = "=https"');
    expect(lines.join("\n")).not.toMatch(/insecure|location|^proxy/m);
  });

  it("carries the body unchanged, whatever is in it", () => {
    const body = unquoted(linesOf(ISSUE).find((line) => line.startsWith("data-raw")));
    expect(body).toBe(ISSUE.body);
    expect(JSON.parse(body)).toEqual({ title: 'a "quoted" \\ title', body: "one\ntwo" });
  });

  it("cannot get an option or a header more from a token or a request", () => {
    for (const token of ["a\nurl = x", "a\r\nx: y", "a b", "토큰"]) expect(() => linesOf(ISSUE, token), token).toThrow();
    expect(() => linesOf({ ...ISSUE, body: 'x"\noutput = "/workspace/y' })).toThrow();
    const quoted = linesOf(ISSUE, 'a"b').filter((line) => line.includes("Bearer"));
    expect(quoted).toEqual(['header = "authorization: Bearer a\\"b"']);
  });
});

describe("what curl printed", () => {
  it("is a body and a status", () => {
    expect(readCurlAnswer('{"a":1}\n\n201')).toEqual({ status: 201, body: '{"a":1}\n' });
    expect(readCurlAnswer("\n204")).toEqual({ status: 204, body: "" });
  });

  it.each(["", "200", "body\n000", "body\n", "body\n2000"])("is no answer when it is %j", (printed) => {
    expect(() => readCurlAnswer(printed)).toThrow("no answer");
  });
});

describe("a connector's worker", () => {
  it("gets no network from bubblewrap and only its own directory", () => {
    const image = `bwrap.local/system@sha256:${"a".repeat(64)}`;
    const args = bwrapArgs(workerSpec({ profile: "connector", image, sessionId: "s" }), [{ path: "/usr" }], (v) => `/state/${v}`);
    expect(args).toContain("--unshare-net");
    expect(args.filter((arg) => arg === "--bind")).toHaveLength(1);
  });
});

describe("the tunnel of a connector", () => {
  let folder = "";
  const endings: (() => Promise<unknown>)[] = [];
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "tunnel-"));
  });
  afterEach(async () => {
    for (const end of endings.splice(0).reverse()) await end();
    await rm(folder, { recursive: true, force: true });
  });

  /** Say something through a tunnel, and collect what comes back until it ends. */
  async function say(text: string, resolved: string[]) {
    // answers more than one packet holds and hangs up, so that a lost end would be noticed
    const service = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (data) => socket.end(`${data.toString()}${"x".repeat(300_000)}end`));
    });
    await new Promise<void>((done) => service.listen(0, "127.0.0.1", done));
    endings.push(() => new Promise((done) => service.close(done)));
    const { port } = service.address() as AddressInfo;

    const dialled: string[] = [];
    const path = join(folder, "t.sock");
    const tunnel = await openEgressTunnel(path, "api.example.com", {
      resolve: async () => resolved,
      dial: (address) => (dialled.push(address), connect({ host: "127.0.0.1", port })),
    });
    endings.push(() => tunnel.close());
    const answer = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      const client = connect(path, () => client.write(text));
      client.on("data", (chunk: Buffer) => chunks.push(chunk));
      client.on("error", () => undefined);
      client.on("close", () => resolve(Buffer.concat(chunks).toString()));
    });
    return { answer, dialled };
  }

  it("leads to the address that was checked, and passes on an answer to its end", async () => {
    const { answer, dialled } = await say("hello", ["93.184.216.34"]);
    expect(dialled).toEqual(["93.184.216.34"]);
    expect(answer.startsWith("hello")).toBe(true);
    expect(answer.endsWith("end")).toBe(true);
    expect(answer).toHaveLength(300_008);
  });

  it("leads nowhere when the name points to a private address", async () => {
    expect(await say("hello", ["10.0.0.1"])).toEqual({ answer: "", dialled: [] });
  });

  it("leaves no socket behind", async () => {
    const tunnel = await openEgressTunnel(join(folder, "t.sock"), "api.example.com");
    expect(await readdir(folder)).toEqual(["t.sock"]);
    await tunnel.close();
    expect(await readdir(folder)).toEqual([]);
  });
});
