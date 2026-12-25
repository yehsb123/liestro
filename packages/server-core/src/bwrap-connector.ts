import { execFile } from "node:child_process";
import { access, lchown } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BwrapSandboxHost } from "./bwrap-sandbox";
import { CA_BUNDLE } from "./bwrap-worker";
import type { ConnectorRequest } from "./connector-calls";
import { CONNECTOR_TOOL, type ConnectorAnswer, type ConnectorHost, type OpenConnector } from "./connectors";
import type { EgressLog } from "./egress-policy";
import { openEgressTunnel, type EgressOptions } from "./egress-proxy";
import { SandboxUnavailable } from "./sandbox";
import type { SecretValue } from "./secrets";

const CURL = "/usr/bin/curl";
const CALL_SECONDS = 60;
/** Below what `ConnectorAnswer` takes, which is below the 1 MB at which a worker is ended. */
const MAX_ANSWER_BYTES = 900_000;
/** The kernel's limit for the name of a socket, without the zero byte at its end. */
const MAX_SOCKET_PATH = 107;

/**
 * What curl is told, on its input and not in its arguments, because those can be read by every
 * process of the machine. Certificates are checked, and no redirect is followed: that is curl's
 * default, and the token must not go anywhere else.
 */
export function curlConfig(request: ConnectorRequest, token: SecretValue, socket: string): string {
  const secret = token.reveal();
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new Error("the token cannot be put into a header");
  const headers = Object.entries({ ...request.headers, authorization: `Bearer ${secret}` });
  const options: [string, string][] = [
    ["url", request.origin + request.path],
    ["request", request.method],
    ["unix-socket", socket],
    // the spec names a proxy, and this worker has the socket in its place
    ["noproxy", "*"],
    ["proto", "=https"],
    ["cacert", CA_BUNDLE],
    ["max-time", String(CALL_SECONDS)],
    ["max-filesize", String(MAX_ANSWER_BYTES)],
    ...headers.map(([name, value]): [string, string] => ["header", `${name}: ${value}`]),
    // `data-raw`, because the other ways to send text read a file when it starts with an @
    ...(request.body !== undefined ? [["data-raw", request.body] satisfies [string, string]] : []),
    ["write-out", "\\n%{http_code}"],
  ];
  const lines = options.map(([name, value]) => {
    // one more line would be one more option
    if (/[\0\r\n]/.test(value)) throw new Error(`the ${name} cannot be handed to curl`);
    return `${name} = "${value.replace(/["\\]/g, "\\$&")}"`;
  });
  return ["silent", "globoff", "tlsv1.2", "http1.1", ...lines, ""].join("\n");
}

/** What curl printed: the body, and the status on a line of its own after it. */
export function readCurlAnswer(printed: string): ConnectorAnswer {
  const at = printed.lastIndexOf("\n");
  const status = printed.slice(at + 1);
  if (at < 0 || !/^[1-5]\d\d$/.test(status)) throw new Error("the service gave no answer");
  return { status: Number(status), body: printed.slice(0, at) };
}

/**
 * Sends the requests of connectors, each from a bubblewrap worker of its own. The worker has no
 * network. Its one way out is a socket in its directory that leads to the one host the request is
 * for, and TLS is spoken inside the worker, so what carries the bytes cannot read the token.
 */
export class BwrapConnectorHost implements ConnectorHost {
  constructor(
    private readonly host: BwrapSandboxHost,
    private readonly options: Omit<EgressOptions, "record"> = {},
    /** Each connection is written down here before it is made. The server always gives one. */
    private readonly log?: Pick<EgressLog, "add">,
  ) {}

  /** Rejects with the reason when this machine lacks something a call needs. Workers see its /usr. */
  async check(): Promise<void> {
    const { stdout } = await promisify(execFile)(CURL, ["--version"]).catch(() => {
      throw new SandboxUnavailable(`${CURL} could not be started`);
    });
    if (!/^Features:.*\bUnixSockets\b/m.test(stdout)) throw new SandboxUnavailable(`${CURL} cannot use a socket file`);
    await access(CA_BUNDLE).catch(() => {
      throw new SandboxUnavailable(`there are no certificates at ${CA_BUNDLE}`);
    });
  }

  async open(sessionId: string): Promise<OpenConnector> {
    const { host, options, log } = this;
    const egress: EgressOptions = { ...options, record: async (attempt) => log?.add(sessionId, "connector", attempt) };
    const { spec, identity, worker, isolation } = await host.openWorker(sessionId, CONNECTOR_TOOL, "connector");
    const { workerId } = identity;
    let tunnel: { close(): Promise<void> } | undefined;
    let closed = false;
    const close = async () => {
      closed = true;
      try {
        await host.remove(workerId);
      } finally {
        await tunnel?.close();
        tunnel = undefined;
      }
    };

    try {
      const mount = spec.mounts.find((m) => m.type === "volume");
      if (mount?.type !== "volume") throw new SandboxUnavailable("the worker has no directory");
      // a name of its own, because two calls of one session share the directory, and a short one
      const name = workerId.slice(2, 10);
      const outside = join(host.directoryOf(mount.volume), name);
      if (Buffer.byteLength(outside) > MAX_SOCKET_PATH) {
        throw new SandboxUnavailable("the path of the state directory is too long for a socket in it");
      }

      const send = async (request: ConnectorRequest, token: SecretValue): Promise<ConnectorAnswer> => {
        // the proof may be minutes old by now
        if ((await host.faults(worker.pid, spec)).length > 0) throw new SandboxUnavailable("the worker is not isolated any more");
        const config = curlConfig(request, token, `${mount.target}/${name}`);
        if (tunnel) throw new Error("a worker sends one request");
        const opened = await openEgressTunnel(outside, new URL(request.origin).hostname, egress);
        tunnel = opened;
        // it was closed while the socket was being made, and has not seen it
        if (closed) {
          await opened.close();
          throw new SandboxUnavailable("the worker was closed");
        }
        // only its owner may connect. `lchown`, because the worker could have put a link in its place
        if (process.getuid?.() === 0) await lchown(outside, host.hostUid(spec), host.hostUid(spec));
        const { code, stdout } = await worker.run([CURL, "-q", "--config", "-"], { input: config, timeoutMs: (CALL_SECONDS + 5) * 1_000 });
        // what curl says about it is left out, because it may quote what it was given
        if (code !== 0) throw new Error(`curl ended with ${code}`);
        return readCurlAnswer(stdout);
      };
      return { transport: { send }, worker: { authority: host.deps.authority, identity, isolation }, close };
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }
}
