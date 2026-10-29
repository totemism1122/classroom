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
E2E는 `pnpm exec playwright install chromium webkit` 후 `pnpm e2e`. worker는 DB가 떠 있을 때 `pnpm worker`.

## 문서
- CLAUDE.md: 에이전트 규칙(절대 규칙 11개)
- ARCHITECTURE.md: 구성·데이터 모델·API·디자인 토큰·보안 점검표
- docs/PLAN.md: 6단계 로드맵과 관문
- docs/decisions/: ADR 0001~0012
- 기획 원문: https://claude.ai/artifact/DsQAdzD4J55TcxKQegP7cg
