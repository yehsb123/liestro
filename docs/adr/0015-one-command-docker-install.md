# ADR 0015: One Docker command, the same on every machine

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-25

## Decision

- **The default needs no privilege and no settings.** `docker compose up -d` starts Postgres, the runtime,
  the web body and a daily copy of the database. The `app` profile is gone.
- **The Liestro server is a profile, because it is privileged.** Bubblewrap needs namespaces, `/proc` and
  cgroups that Docker keeps from an ordinary container. The Docker socket would give the server as much,
  and Docker workers have no backup and no connectors.
- **Keys are made in the container, on the first start,** by the same script as without Docker, into a
  volume of their own. The database password is not: existing volumes and `pnpm runtime` rely on `dm`.
- **A container clears two things first.** It moves its processes out of its top cgroup, so that limits can
  be handed down. It forgets the workers of an earlier container, whose pid namespace is gone.
- **The daily copy leaves out `server_*`.** It is not encrypted and knows no deletions, which the data
  security design requires. That data has the command of ADR 0014.
- **Only Caddy listens beyond loopback.** Cloud and on-premises differ in how they are reached, not in what
  runs.

## Consequences

- `docker compose up` without a service name now takes ports 3000 and 8787 as well. For the database alone
  it is `docker compose up -d postgres`, as the documents already said.
- Whoever breaks into the server's container has the machine, as with `deploy/liestro.service`.
- On Ubuntu 23.10 and later AppArmor may still refuse the workers, and then the server does not start.
- Two server containers on one state volume would forget each other's workers. Compose starts one.
- The Liestro server's data is only backed up when somebody runs the command.
