import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WINDOWS = process.platform === "win32";

/**
 * The gate frees 3000 and 8787 on the way in and nothing frees them on the way out, so a runtime,
 * a web dev server and a file-watching agent outlive the run that started them. They are only
 * noticed later as spawn EPERM once enough have piled up.
 */
const PORTS = [
  { port: 3000, what: "web dev server" },
  { port: 8787, what: "runtime" },
];

/** How far up the tree a port's listener may sit from the pnpm/turbo call that owns it. */
const MAX_ANCESTORS = 8;

function run(file, args) {
  try {
    return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/** Every process on the machine as pid -> { ppid, command }, read once rather than per lookup. */
function processTable() {
  const table = new Map();
  if (WINDOWS) {
    // PowerShell writes in the console's ANSI codepage, so on a machine whose user folder is not
    // ASCII every command line comes back with that part replaced by question marks and no path
    // comparison can match. Only the output encoding is changed; the pipeline is the same.
    const out = run("powershell.exe", [
      "-NoProfile",
      "-Command",
      "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)\" }",
    ]);
    for (const line of out.split(/\r?\n/)) {
      const [pid, ppid, ...rest] = line.split("\t");
      if (pid && /^\d+$/.test(pid)) table.set(Number(pid), { ppid: Number(ppid), command: rest.join("\t") ?? "" });
    }
    return table;
  }
  const out = run("ps", ["-eo", "pid=,ppid=,args="]);
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), command: m[3] });
  }
  return table;
}

function listenersOn(port) {
  const pids = new Set();
  if (WINDOWS) {
    for (const line of run("netstat", ["-ano", "-p", "tcp"]).split(/\r?\n/)) {
      if (!line.includes("LISTENING")) continue;
      const parts = line.trim().split(/\s+/);
      const local = parts[1] ?? "";
      if (local.endsWith(`:${port}`)) pids.add(Number(parts[parts.length - 1]));
    }
  } else {
    for (const pid of run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).split("\n")) {
      if (pid.trim()) pids.add(Number(pid.trim()));
    }
  }
  pids.delete(0);
  return [...pids];
}

const ours = (command) => Boolean(command) && (command.includes(ROOT) || /@particle\//.test(command));

/**
 * The highest ancestor that is still this repo's, or null when the process is a stranger's.
 *
 * Killing the process holding the port is not enough: it is the leaf of `pnpm` -> `tsx watch` ->
 * `node`, and `tsx watch` starts a new one at the next file change, so the port comes back and
 * the run looks stopped when it is not. Going up to the pnpm call and taking that subtree down
 * stops it for good. A Next.js dev server's own command line names next rather than this repo,
 * which is the other reason the listener alone cannot say who it belongs to.
 */
function ownerOf(pid, table) {
  let current = pid;
  let owner = null;
  for (let step = 0; step < MAX_ANCESTORS; step++) {
    const entry = table.get(current);
    if (!entry) break;
    if (ours(entry.command)) owner = current;
    if (!entry.ppid || entry.ppid === current) break;
    current = entry.ppid;
  }
  return owner;
}

function kill(pid) {
  if (WINDOWS) run("taskkill", ["/PID", String(pid), "/T", "/F"]);
  else {
    // taskkill /T takes the subtree with it; SIGTERM does not, and the watcher that restarts the
    // server is one of those children, so the descendants are collected and signalled too.
    const table = processTable();
    const doomed = [pid];
    for (let i = 0; i < doomed.length; i++) {
      for (const [child, { ppid }] of table) {
        if (ppid === doomed[i] && !doomed.includes(child)) doomed.push(child);
      }
    }
    for (const victim of doomed.reverse()) {
      try {
        process.kill(victim, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
}

const stopped = [];
const leftAlone = [];

for (const { port, what } of PORTS) {
  const table = processTable();
  const pids = listenersOn(port);
  if (pids.length === 0) {
    console.log(`${port} (${what}): 안 떠 있음`);
    continue;
  }
  for (const pid of pids) {
    const owner = ownerOf(pid, table);
    if (owner === null) {
      leftAlone.push(`${port} PID ${pid}`);
      console.log(`${port}: PID ${pid} 는 이 레포가 띄운 것이 아니라 그대로 둠`);
      continue;
    }
    kill(owner);
    stopped.push(`${port} (${what}) PID ${owner}`);
    console.log(`${port} (${what}): PID ${owner} 끔${owner === pid ? "" : ` (포트를 쥔 ${pid} 의 주인)`}`);
  }
}

// The agent holds file watchers and listens on no port, so nothing above would find it.
{
  const table = processTable();
  const killed = new Set();
  for (const [pid, { command }] of table) {
    if (pid === process.pid || !ours(command)) continue;
    if (!command.includes("apps/agent") && !command.includes("apps\\agent")) continue;
    const owner = ownerOf(pid, table) ?? pid;
    if (killed.has(owner)) continue;
    killed.add(owner);
    kill(owner);
    stopped.push(`agent PID ${owner}`);
    console.log(`agent: PID ${owner} 끔`);
  }
}

const DOCKER = WINDOWS ? "docker.exe" : "docker";
const composeList = run(DOCKER, ["compose", "ls", "--format", "json"]);
if (!composeList) {
  console.log("docker: 응답 없음 (꺼져 있거나 설치 안 됨)");
} else {
  // `compose down` answers the same whether it tore a project down or there was none, so what is
  // running is read first. Reporting a stop that did not happen is the thing being avoided here.
  let running = [];
  try {
    const parsed = JSON.parse(composeList);
    running = Array.isArray(parsed) ? parsed : [];
  } catch {
    running = [];
  }
  const mine = running.filter((p) => typeof p?.ConfigFiles === "string" && p.ConfigFiles.includes(ROOT));
  if (mine.length === 0) {
    console.log("docker: 이 레포의 compose 는 안 떠 있음");
  } else {
    run(DOCKER, ["compose", "-f", resolve(ROOT, "docker-compose.yml"), "down"]);
    stopped.push(`docker compose (${mine.map((p) => p.Name).join(", ")})`);
    console.log(`docker: compose down 실행 (${mine.map((p) => p.Name).join(", ")})`);
  }
}

console.log(
  stopped.length === 0
    ? "\n끈 것 없음. 이미 다 꺼져 있었습니다."
    : `\n끈 것 ${stopped.length}개: ${stopped.join(", ")}`,
);
if (leftAlone.length > 0) console.log(`남의 것이라 그대로 둔 것: ${leftAlone.join(", ")}`);

// Saying it stopped without looking again is the failure this script exists to prevent: a watcher
// that restarts its server leaves the port open a moment later and the run still reads as stopped.
// A killed listener does not release its port the same instant, so the check waits first; without
// the pause this reports a server still up that is already gone.
if (stopped.length > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
const stillUp = [];
for (const { port, what } of PORTS) {
  const table = processTable();
  for (const pid of listenersOn(port)) {
    if (ownerOf(pid, table) !== null) stillUp.push(`${port} (${what}) PID ${pid}`);
  }
}
if (stillUp.length > 0) {
  console.log(`\n아직 떠 있음: ${stillUp.join(", ")}`);
  process.exitCode = 1;
}
