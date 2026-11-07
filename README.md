# classroom

2027학년도 교과 수업 운영 사이트. 시작 전에 CLAUDE.md → ARCHITECTURE.md → docs/PLAN.md 순으로 읽는다.

## 시작
1. `cp .env.example .env` 후 값 채우기 (SITE_DOMAIN, 비밀번호, SESSION_SECRET, ANTHROPIC_API_KEY)
2. Claude Code 세션: `/model opus`. 서브에이전트는 `.claude/agents/`(implementer=Sonnet, helper=Haiku, reviewer=Opus)
3. 0단계 첫 이슈: Next.js + Prisma 스캐폴드, Dockerfile·worker/Dockerfile, CI. docs/PLAN.md 관문 기준.

### 로컬 개발
```
corepack pnpm install        # pnpm 버전은 package.json packageManager에 고정
pnpm dev                     # http://localhost:3000
pnpm lint && pnpm typecheck && pnpm test
```
E2E는 `pnpm exec playwright install chromium webkit` 후 `pnpm e2e`(인자는 playwright test로 전달: `pnpm e2e --project=ipad tests/e2e/smoke.spec.ts`).
`pnpm e2e`는 `scripts/e2e.ts`가 실행마다 빈 포트를 골라 임시 DB·앱·TLS 프록시를 띄우고, 앱은 운영 이미지와 같은 standalone 런타임(`node .next/standalone/server.js`, `.next/static`·`public` 복사 포함)이고, 프록시를 거친 `/api/health`가 200일 때 Playwright를 돌린 뒤 중단·실패·강제 종료 때도 전부 정리한다.
같은 PC에서 여러 worktree가 동시에 돌려도 포트가 겹치지 않는다. `playwright test`를 직접 부르면 포트가 없어 시작하지 않는다.
문제 조사용: `E2E_VERBOSE=1`(서버 로그를 실시간 출력), `E2E_PROXY_VERBOSE=1`(프록시가 모든 연결·요청 시간을 기록, 보려면 `E2E_VERBOSE=1`과 함께). 포트를 직접 정하려면 `E2E_APP_PORT`·`E2E_HTTPS_PORT`·`E2E_DB_PORT`(점유돼 있으면 즉시 실패). Playwright 워커는 기본 2개이며 `E2E_WORKERS`로 바꾼다.
`E2E_LOG_DIR=<폴더>`를 주면 앱·프록시 출력을 줄마다 시각을 붙여 `<폴더>/app.log`·`proxy.log` 등에 전부 남긴다(CI는 `e2e-logs/`). 시험이 재시도로 통과해도 남으므로 간헐 실패(flaky)를 조사할 때 첫 시도의 서버 쪽 기록을 볼 수 있다. 실패한 시도의 trace는 `test-results/`에 남고, CI는 실패가 아니어도 이 둘과 `playwright-report/`를 아티팩트로 올린다.
worker는 DB가 떠 있을 때 `pnpm worker`.

## 문서
- CLAUDE.md: 에이전트 규칙(절대 규칙 11개)
- ARCHITECTURE.md: 구성·데이터 모델·API·디자인 토큰·보안 점검표
- docs/PLAN.md: 6단계 로드맵과 관문
- docs/decisions/: ADR 0001~0017
- 기획 원문: https://claude.ai/artifact/DsQAdzD4J55TcxKQegP7cg
