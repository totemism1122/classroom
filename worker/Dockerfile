# syntax=docker/dockerfile:1
# worker 이미지: pg-boss 작업 처리 + LibreOffice headless 변환. 빌드 컨텍스트는 저장소 루트.
FROM node:24-bookworm-slim

# ffmpeg는 설치하지 않는다. 영상은 외부 링크 임베드가 기본(절대 규칙 7).
# 예비 경로를 켤 때만 아래 패키지 목록에 ffmpeg를 추가한다.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libreoffice-writer libreoffice-calc \
        fonts-noto-cjk \
        openssl tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    TZ=Asia/Seoul \
    NODE_ENV=production \
    CLASSROOM_RUNTIME=production-image
RUN corepack enable

# app 이미지와 같은 uid/gid(1001): 공유 볼륨 /data/files 권한을 맞춘다. LibreOffice는 쓰기 가능한 HOME이 필요하다.
RUN groupadd --system --gid 1001 app \
    && useradd --system --uid 1001 --gid app --create-home app \
    && mkdir -p /data/files \
    && chown app:app /data/files
WORKDIR /app

# prod 의존성만 설치. postinstall(prisma generate)에 schema와 config가 필요하다.
COPY package.json pnpm-lock.yaml prisma.config.ts ./
COPY prisma ./prisma
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod

# 이후 src/modules를 공유하므로 src 전체와 tsconfig(paths)를 함께 둔다
COPY tsconfig.json ./
COPY src ./src
COPY worker ./worker

USER app
CMD ["node", "--import", "tsx", "worker/src/index.ts"]
