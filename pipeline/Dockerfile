# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f pipeline/Dockerfile .
FROM --platform=linux/arm64 node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS build
WORKDIR /repo
RUN corepack enable \
  && apt-get update \
  && apt-get install -y --no-install-recommends lbzip2 \
  && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY pipeline/package.json pipeline/
RUN pnpm install --frozen-lockfile --filter @randomify/pipeline...
COPY packages/shared packages/shared
COPY pipeline pipeline
RUN pnpm --filter @randomify/shared --filter @randomify/pipeline build
RUN pnpm --filter @randomify/pipeline --prod --config.inject-workspace-packages=true deploy /out
RUN mkdir /scratch

FROM --platform=linux/arm64 gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe
WORKDIR /app
COPY --from=build --chown=65532:65532 /out/package.json ./package.json
COPY --from=build --chown=65532:65532 /out/node_modules ./node_modules
COPY --from=build --chown=65532:65532 /out/dist ./dist
COPY --from=build --chown=65532:65532 /scratch /scratch
COPY --from=build /usr/bin/lbzip2 /usr/bin/lbzip2
# Fargate copies the image's directory, owner and mode included, into a task volume only at a VOLUME path.
VOLUME ["/scratch", "/tmp"]
ENV NODE_ENV=production
USER 65532:65532
CMD ["dist/run/job.js"]
