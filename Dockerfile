# Three images from one file:
#   docker build --target runtime -t liestro-runtime .
#   docker build --target web     -t liestro-web .
#   docker build --target worker  -t liestro-worker .
# `docker compose --profile app build` makes the first two. No secret is needed to build, and none
# may be passed as a build argument, because arguments stay readable in the image.

# For a release, pin both by digest: --build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:...
ARG NODE_IMAGE=node:22-bookworm-slim
# the memory tool runs on node
ARG WORKER_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS source
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable
WORKDIR /app
# the download is cached for as long as the lockfile stays the same
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN pnpm fetch
COPY . .

FROM source AS runtime-files
# tsx runs the TypeScript as it is, so the development dependencies are part of the runtime
RUN pnpm install --offline --frozen-lockfile --filter "@particle/runtime..."
# screen-capture-obs is GPL and must not be in what is shipped
RUN rm -rf apps/web apps/extension apps/agent packages/screen-capture-obs

FROM source AS web-files
# the address the browser uses for the runtime is written into the pages here
ARG NEXT_PUBLIC_RUNTIME_URL=http://localhost:8787
ENV NEXT_PUBLIC_RUNTIME_URL=${NEXT_PUBLIC_RUNTIME_URL} NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --offline --frozen-lockfile --filter "@particle/web..."
RUN pnpm --filter @particle/web build
RUN rm -rf apps/web/.next/cache apps/runtime apps/extension apps/agent packages/screen-capture-obs

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production DM_HOST=0.0.0.0 DM_PORT=8787
WORKDIR /app/apps/runtime
# owned by the user that runs it, because a checkout may be closed to everybody but its owner
COPY --from=runtime-files --chown=node:node /app /app
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.DM_PORT || 8787) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# node itself and not pnpm, so that `docker stop` reaches the runtime and it closes its store
CMD ["node", "--import", "tsx", "src/index.ts"]

FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
WORKDIR /app/apps/web
COPY --from=web-files --chown=node:node /app /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]

# What `DockerSandboxHost` starts for one task. It is given its limits, its user and no network by
# the host; the image only has to bring `sleep`, `chown` and the tools. Push it and name it by its
# digest, because `WorkerSpec` refuses a tag.
FROM ${WORKER_IMAGE} AS worker
RUN mkdir -p /workspace && chown 10001:10001 /workspace
WORKDIR /workspace
USER 10001:10001
CMD ["sleep", "3600"]
