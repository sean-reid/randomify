# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f pipeline/Dockerfile .
FROM --platform=linux/arm64 node:25-trixie-slim@sha256:aabbe39553d15ede8a97cc60c9e1a97034ff772afcf696ea42b94e7f5f2ec71b AS build
WORKDIR /repo
RUN corepack enable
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
ENV NODE_ENV=production
USER 65532:65532
CMD ["dist/run/job.js"]
