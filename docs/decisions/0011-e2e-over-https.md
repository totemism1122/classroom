# 0011 Secure 쿠키는 끄지 않고 E2E를 HTTPS로 (2026-10-29)
결정: 세션·remember 쿠키는 개발·시험 환경에서도 `Secure`를 유지한다. 대신 E2E는 HTTPS로 돌린다. E2E 하네스(`scripts/e2e.ts`, 이슈 #17)가 실행마다 빈 포트를 골라 임시 DB·운영 이미지와 같은 standalone 서버(`node .next/standalone/server.js`, http)·그 앞의 시험 전용 TLS 프록시(자체 서명 인증서, 실행 때마다 생성)를 직접 띄우고 끝나면 정리하며, `baseURL`은 https, `ignoreHTTPSErrors: true`로 둔다. 운영은 Caddy가 TLS를 끝내고 app은 http로 받으므로 구성이 같다.
이유: WebKit(아이패드 프로젝트)은 http://localhost에서 Secure 쿠키를 페이지 요청에 싣지 않는다(PR #14 리뷰 실험: Chromium은 보냄, WebKit은 안 보냄). `ctx.cookies()`·`ctx.request`에는 쿠키가 보여서 E2E가 거짓으로 통과할 수도 있다. 개발용으로 Secure를 끄는 스위치는 운영에 잘못 켜질 위험이 있다.
결과: E2E 스모크 하나가 WebKit·Chromium 양쪽에서 Secure 쿠키가 페이지 fetch에 실리는지 확인한다. 세션 만료 비교(`expires_at <= now`)는 수업 시간대 검사가 아니므로 절대 규칙 3의 대상이 아니다.
이력: 2026-10-29 최초(PR #14) · 이슈 #17로 E2E 서버 기동을 Playwright webServer에서 하네스로 옮김 · 이슈 #8로 앱 서버를 `next start`에서 standalone 런타임으로 바꿈(ADR 0015).
