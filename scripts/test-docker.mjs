import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * packages/server-core uses Unix sockets, directory fsync and bubblewrap, so its tests fail on
 * Windows and macOS for reasons that say nothing about the code. This runs them on Linux.
 *
 *   pnpm test:docker              unit tests of server-core and persistence, and WebRTC over real UDP
 *   pnpm test:docker --isolation  server-core against real bubblewrap workers
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = "node:22-bookworm-slim";
const isolation = process.argv.includes("--isolation");

// Tracked and new files, with uncommitted edits, and nothing .gitignore keeps out: a .env stays here.
const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: ROOT,
  maxBuffer: 64 * 1024 * 1024,
});
if (listed.status !== 0) {
  console.error("git ls-files failed. Run this inside the repository.");
  process.exit(1);
}
const deleted = new Set(
  spawnSync("git", ["ls-files", "-z", "--deleted"], { cwd: ROOT }).stdout.toString().split("\0"),
);
const files = listed.stdout
  .toString()
  .split("\0")
  .filter((file) => file && !deleted.has(file));

const install = "corepack enable && pnpm install --frozen-lockfile --reporter=append-only";
const unit = `${install} >/tmp/install.log 2>&1 || { tail -20 /tmp/install.log; exit 1; }
pnpm --filter @particle/server-core test && pnpm --filter @particle/persistence test && pnpm test:integration:webrtc`;

// The kernel refuses child groups with limits while a process sits in the top group, so every
// process moves down one level first. The server image does the same in container.ts.
const bwrap = `set -e
# the last five are what a desktop and a browser worker run
{ apt-get update -qq && apt-get install -y -qq --no-install-recommends bubblewrap curl ca-certificates xvfb openbox ffmpeg xdotool chromium; } >/tmp/apt.log 2>&1 || { tail -20 /tmp/apt.log; exit 1; }
${install} >/tmp/install.log 2>&1 || { tail -20 /tmp/install.log; exit 1; }
mkdir -p /sys/fs/cgroup/init
for pid in $(cat /sys/fs/cgroup/cgroup.procs); do echo "$pid" > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || true; done
pnpm test:integration:bwrap`;

const asNode = `mkdir /w && cd /w && tar x --no-same-owner && chown -R node:node /w && corepack enable
exec su node -c 'cd /w && sh /tmp/run.sh'`;
const asRoot = `mkdir /w && cd /w && tar x --no-same-owner && exec sh /tmp/run.sh`;

const docker = spawn(
  "docker",
  [
    "run",
    "--rm",
    "-i",
    "--memory",
    "4g",
    // Only a real bubblewrap worker needs these. The container goes away with the run.
    ...(isolation ? ["--privileged", "--cgroupns", "private"] : []),
    "-e",
    "CI=1",
    "-e",
    "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
    "-e",
    `RUN=${isolation ? bwrap : unit}`,
    IMAGE,
    "sh",
    "-c",
    `printf '%s' "$RUN" > /tmp/run.sh && chmod 644 /tmp/run.sh && ${isolation ? asRoot : asNode}`,
  ],
  { stdio: ["pipe", "inherit", "inherit"] },
);
docker.on("error", () => {
  console.error("Docker is not available. Start Docker and try again.");
  process.exit(1);
});

const tar = spawn("tar", ["-c", "-f", "-", "--null", "-T", "-"], {
  cwd: ROOT,
  stdio: ["pipe", "pipe", "inherit"],
});
tar.stdin.end(files.join("\0") + "\0");
tar.stdout.pipe(docker.stdin);
docker.stdin.on("error", () => {});
docker.on("exit", (code) => process.exit(code ?? 1));
