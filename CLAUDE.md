# classroom — 2027학년도 교과 수업 운영 사이트

교사가 각자 자기 강좌를 운영하고 템플릿·문항·자료는 공유하는 수업 관리 사이트(owner 교사가 동료 교사를 초대, ADR 0014). 수업자료 게시판 · 연습문제 게시판 · 학습 포트폴리오 · 수행평가(시트 엔진) · 개별코드 로그인 · AI 질답(Haiku).
기획 원문(단일 진실): https://claude.ai/artifact/DsQAdzD4J55TcxKQegP7cg (탭 1 개요, 탭 2 구현 기획서, 탭 3 디자인, 탭 4 운영). 요약본은 ARCHITECTURE.md, 결정 근거는 docs/decisions/.

## 스택 (바꾸지 말 것)
TypeScript · Next.js(App Router) · PostgreSQL 16 + Prisma · pg-boss · Caddy · Tailwind + shadcn/ui · TanStack Table(자체 유형 그리드) · ExcelJS · KaTeX · PDF.js · LibreOffice headless(변환 전용 컨테이너) · @anthropic-ai/sdk · Vitest + Playwright · Docker Compose.

## 명령
pnpm dev · pnpm test · pnpm e2e · pnpm db:migrate · pnpm lint · docker compose up -d

## 절대 규칙
1. 모든 API 라우트의 첫 줄은 가드(`requireStudent(courseId)` · `requireTeacher(courseId)` · `requireOwner()` · `requirePasswordChange()`). 가드 없는 라우트는 ADR 0010의 예외 목록(세션 이전 라우트)뿐이고, 정적 테스트가 강제한다.
2. 학생 데이터(`students` · `sheet_entries` · `entry_attachments` · `cell_notes` · `sheet_due_extensions` · `ai_threads` · `ai_messages` · `access_*` · `audit_log`) 조회는 반드시 `where: { student_id: session.studentId }`(학생) 또는 `course.teacher_id = session.teacherId`(교사: `requireTeacher(courseId)`, 목록 조회는 `course: { teacherId }` 조건)를 포함. 교사 간 예외 없음, owner도 마찬가지. 템플릿·소단원·문항·자료만 공유 라이브러리로 모든 교사가 읽고 복사할 수 있고, 수정·삭제는 `requireTeacher(courseId)`로 소유 교사만(ADR 0014). 예외(ADR 0038): 교사가 묶은 같은 학생의 다른 행은 auth 모듈의 `linkedMembers(studentId)`로만 읽는다. 인자는 `session.studentId` 또는 확인을 마친 코드·remember 토큰의 학생 id다. 용도는 과목 목록·과목 바꾸기·평가 중 AI 막기·중복 세션 수·remember 발급·받기·도난 처리뿐이고, 다른 행의 학생이 쓴 내용은 읽지 않는다. 부를 수 있는 파일은 정적 시험이 고정한다.
3. 시간대와 마감 검사는 access 모듈의 판정 함수만 사용(ADR 0027). 직접 시각 비교 금지. 서버 시각 Asia/Seoul.
4. 교사는 학생 입력 셀을 수정할 수 없다(서버 403). 교사가 쓰는 것은 `teacherOnly` 열과 `cell_notes`뿐.
5. 개별코드 평문은 발급 직후 응답에만 존재. DB에는 Argon2id 해시만. remember 토큰은 selector+validator(해시) 방식, 코드 자체는 어디에도 저장 안 함.
6. Anthropic API 키는 서버 환경변수에만. 모델은 Haiku 5.5 고정. 학생당 과목마다 일일 30회와 월 예산 $90이 기본값이고 관리 교사(owner)만 화면에서 바꾼다. 하루 횟수는 1~100회, 월 예산은 $1~$90이며 월 예산은 서버 설정값보다 높일 수 없다(ADR 0039). 일일 전체 상한 = 남은 예산 ÷ 남은 수업일.
7. 영상은 서버에 올리지 않는다. 유튜브(일부 공개)·Vimeo 링크 임베드(youtube-nocookie, rel=0). ffmpeg 경로는 예비(기본 비활성).
8. 스키마·API·모듈 경계를 바꿔야 하면 코드 전에 ARCHITECTURE.md와 docs/decisions/에 ADR을 먼저 쓰고 PR에 링크.
9. PR에는 테스트 포함. E2E는 iPad(1024×768)·크롬북(1366×768) 뷰포트 둘 다 통과.
10. 같은 버그가 두 번째 보고되면 수정 전에 재현 테스트부터 작성. 추측 수정 반복 금지. 반복 수정으로 남은 죽은 코드는 PR 단위로 정리.
11. 색·간격은 tailwind.config의 토큰만 사용(ARCHITECTURE.md 디자인 토큰). hex 직접 쓰기 금지.

## 작업 방식
- 메인 세션: Opus. 구현은 `implementer`(Sonnet) 서브에이전트, 반복·정리 작업은 `helper`(Haiku) 서브에이전트에 위임. 이슈 하나 = 브랜치 하나 = PR 하나.
- 서브에이전트는 반드시 implementer·helper·reviewer 중 하나로 호출한다. 이름 없는 범용 서브에이전트와 Explore는 쓰지 않는다. 넓은 코드 탐색은 helper(Haiku)에게 맡기고, 수정할 파일은 implementer(Sonnet)가 직접 읽는다. 메인 세션은 조율·판단만 한다.
- 단계 순서와 관문: docs/PLAN.md. 관문을 통과하기 전에 다음 단계 착수 금지.
- 컨텍스트가 커지면 단계 경계에서 /clear. 큰 파일 읽기는 서브에이전트에게.

## 디렉터리
src/app/(student) 학생 화면 · src/app/admin 교사 화면 · src/app/api API · src/modules/{auth,courses,materials,problems,sheets,access,ai,audit} · src/components · src/lib · worker/ · prisma/ · tests/{unit,e2e} · scripts/
