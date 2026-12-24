# ADR 0010: Workers without Docker, and one choice of sandbox per server

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-24

## Context

ADR 0009 can only run a task in a Docker container. Development machines and small servers may have
no Docker daemon, and then nothing can run and nothing about isolation can be tried.

## Decision

- **A second host.** `BwrapSandboxHost` starts one bubblewrap worker per task from the same
  `workerSpec`. `DockerSandboxHost` is unchanged. Both are a `SandboxHost`, which is what
  `runInSandbox` and `reconcile` take.
- **What a worker sees.** An empty root with the host's `/usr`, the loader's cache and
  `/etc/alternatives`, all read-only, its own `/proc` and `/dev`, a `/tmp` in memory, and its
  session's directory as `/workspace`. The host's files, sockets and databases are not in it, and it
  has a network with nothing but a loopback of its own.
- **Never root, to the host either.** A server that runs as root starts bubblewrap as uid 10001. A
  server that runs as an ordinary user maps the worker to that user.
- **Limits come from cgroup v2.** Root writes the cgroup itself; an ordinary user goes through
  `systemd-run --user`. Without either there is no worker. Limits per process are not used instead,
  because a worker may start many processes.
- **Looked at before it works.** The worker first waits. The host reads its user, capabilities,
  namespaces, mounts, network, filter and limits from `/proc` and the cgroup, and signs the isolation
  report only when nothing differs. The process that was looked at then becomes the tool.
- **A filter for system calls**, because bubblewrap has none of its own.
- **Choosing.** `selectSandbox` tries the candidates in order, Docker first by default, and says why
  one was passed over. It is asked once, when a server starts. A task is refused when the chosen host
  stops working and is never handed to the other, because the session's files are not there.

## Consequences

- The filter lists what is refused. Docker's lists what is allowed and is stricter.
- The `image` in the report of a bubblewrap worker is a digest of the bubblewrap version, the filter,
  the host's release and the paths shown. It does not cover the files in `/usr`, which are the
  host's and can be read by the worker.
- `/tmp` allows programs to be run from it, which it does not under Docker.
- When the server runs as an ordinary user, its workers are that user to the host. What separates
  them is what they can see. Running the server as root gives them a user of their own.
- A bubblewrap worker ends with the server that started it. A Docker container outlives it and waits
  for `reconcile`. In both cases the task ends as `unknown` once its lease has run out.
- Changing from one host to the other does not move any files. Before a change, let the old host's
  tasks end and run `reconcile` with it, because a host cannot tell whether the other's workers are
  gone. The bubblewrap host refuses to say so for a name that is not its own; the Docker host finds
  no container and takes that for gone.
- The size of `/workspace` is not limited, as with a Docker volume.
- Both share the host's kernel, as ADR 0007 already says.
