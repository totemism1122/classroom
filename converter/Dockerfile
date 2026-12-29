# syntax=docker/dockerfile:1
# converter 이미지: LibreOffice headless 변환만 한다(ADR 0032). npm 의존성이 없고 node가 TypeScript를 타입만 지워 실행한다. 빌드 컨텍스트는 저장소 루트.
FROM node:24-bookworm-slim

# ffmpeg는 설치하지 않는다. 영상은 외부 링크 임베드가 기본(절대 규칙 7).
# 예비 경로를 켤 때만 아래 패키지 목록에 ffmpeg를 추가한다.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libreoffice-writer libreoffice-calc \
        fonts-noto-cjk \
        tzdata \
    && rm -rf /var/lib/apt/lists/*

ENV TZ=Asia/Seoul \
    NODE_ENV=production

# soffice는 1003(converter-main.ts)으로 돈다. /exchange는 worker(1001)만 들어갈 수 있고, root인 감시 프로세스는 DAC_OVERRIDE로 읽고 쓴다.
# worker 이미지와 소유자·권한이 같아야 한다: 빈 볼륨은 먼저 붙인 이미지의 것을 따른다.
RUN groupadd --system --gid 1003 soffice \
    && useradd --system --uid 1003 --gid soffice --no-create-home soffice \
    && mkdir -p /exchange \
    && chown 1001:1001 /exchange \
    && chmod 700 /exchange
WORKDIR /app
RUN echo '{"type":"module"}' > package.json
COPY worker/src/soffice.ts worker/src/exchange.ts worker/src/converter-server.ts worker/src/converter-main.ts ./

# root로 시작한다: soffice를 다른 uid로 내려 띄워야 한다. capability는 compose가 넷만 남긴다.
CMD ["node", "converter-main.ts"]
