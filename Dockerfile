# syntax=docker/dockerfile:1
# app 이미지: Next.js standalone. 빌드에 DATABASE_URL 불필요.

FROM node:24-bookworm-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
# prisma CLI가 openssl을 확인한다
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
WORKDIR /app

FROM base AS deps
# postinstall(prisma generate)에 schema와 config가 필요하다
COPY package.json pnpm-lock.yaml prisma.config.ts ./
COPY prisma ./prisma
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

FROM base AS build
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# public이 없어도 runner 단계 COPY가 실패하지 않게 한다
RUN mkdir -p public && pnpm build
# 이 단계는 compose의 migrate 서비스 이미지이기도 하다. 빈 files 볼륨을 migrate가 먼저 붙여도 app·worker(uid 1001)의 것이 되게 한다.
RUN mkdir -p /data/files && chown 1001:1001 /data/files

FROM node:24-bookworm-slim AS runner
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV TZ=Asia/Seoul \
    NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    UV_THREADPOOL_SIZE=12 \
    CLASSROOM_RUNTIME=production-image
WORKDIR /app
# worker와 같은 uid/gid(1001): 공유 볼륨 /data/files 권한을 맞춘다
RUN groupadd --system --gid 1001 app \
    && useradd --system --uid 1001 --gid app --create-home app \
    && mkdir -p /data/files \
    && chown app:app /data/files
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
COPY --from=build --chown=app:app /app/public ./public
USER app
EXPOSE 3000
CMD ["node", "server.js"]
