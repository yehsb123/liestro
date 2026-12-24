import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT = 1_000_000;

/** `code` is null when the client was killed, for taking too long or for saying too much. */
export type DockerResult = { code: number | null; stdout: string; stderr: string };

/** Docker cannot be asked, or did not do what it was asked. Nothing is run instead. */
export class DockerUnavailable extends Error {
  override readonly name = "DockerUnavailable";
}

/** What the client needs to find its daemon. Nothing else of this process's environment goes along. */
const PASSED_ON = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "XDG_RUNTIME_DIR"];

/**
 * The docker command. Arguments go to it as a list and never through a shell. It lives in the
 * control area: whoever may use it may do anything on the host.
 */
export class DockerCli {
  /** `host` is the daemon's address, for one that is not the default. */
  constructor(private readonly options: { bin?: string; host?: string } = {}) {}

  run(
    args: readonly string[],
    options: { input?: string; timeoutMs?: number; maxOutput?: number } = {},
  ): Promise<DockerResult> {
    const { bin = "docker", host } = this.options;
    const { input = "", timeoutMs = DEFAULT_TIMEOUT_MS, maxOutput = DEFAULT_MAX_OUTPUT } = options;
    const env = Object.fromEntries(PASSED_ON.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));

    return new Promise((resolve, reject) => {
      const child = spawn(bin, [...(host ? ["--host", host] : []), ...args], { env, stdio: "pipe" });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let killed = false;
      const kill = () => {
        killed = true;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(kill, timeoutMs);
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxOutput) kill();
        else into.push(chunk);
      };
      child.stdout.on("data", collect(out));
      child.stderr.on("data", collect(err));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new DockerUnavailable(`docker could not be started: ${error.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
        resolve({ code: killed ? null : code, stdout: text(out), stderr: text(err) });
      });
      // a command that ends without reading its input closes the pipe; its exit code says the rest
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    });
  }

  /** The same, for when anything but success means that nothing can be relied on. */
  async must(args: readonly string[]): Promise<string> {
    const { code, stdout, stderr } = await this.run(args);
    if (code !== 0) throw new DockerUnavailable(`docker ${args[0]} failed: ${stderr.trim().slice(0, 500) || code}`);
    return stdout.trim();
  }
}
