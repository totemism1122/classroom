# 0025 E2E 시험용 서버 시계: 단일 출처 `now()`, 파일 시계, 세 겹 가드 (2026-12-03)
결정: 서버의 "지금"을 `src/lib/time.ts`의 `now()` 한 곳으로 모으고, E2E 하네스가 띄운 **별도 앱 인스턴스(시계 앱, 시계 프로젝트마다 하나)**에만 시험 시계를 켠다. 시계는 환경변수가 가리키는 **로컬 파일**에서 읽고, 켜지는 통로는 `src/instrumentation.ts`의 기동 훅 하나뿐이다. HTTP 엔드포인트는 만들지 않는다. 보안 검토(2026-12-03)에서 "고쳐서 승인"을 받았고, 아래 4·5절의 시험 DB 증명·URL 판정·파일 권한·변수 유입 차단·프로젝트별 시계가 그 반영이다. 시간 판정(절대 규칙 3)을 우회하는 장치이므로 이 ADR이 가드를 정의하고 리뷰어가 보안을 검토한다. 사용자 결정 9(#142), 이슈 #167.

## 1. 배경
- #150 학생 AI E2E는 이번 달 남은 수업일이 0인 날 skip하고, admin-ai는 월말·남은 수업일 0인 날 skip한다. 그날 CI는 해당 경로를 검증하지 않고 녹색이 된다.
- 시간표 E2E(student-access·admin-access)는 시계를 못 바꿔 manual_opens 끝 시각을 DB에 초 단위로 넣고 실제 시간을 기다린다(종료 경고 시험 약 2분, 두 시험 합쳐 약 4분).
- E2E는 운영과 같은 `NODE_ENV=production` standalone 빌드로 돈다. **"production이면 시험 시계를 무시"는 쓸 수 없다**(시험이 켜 둔 앱이 곧 production이다). 그래서 가드는 모드가 아니라 환경(주소·파일·기동 경로)으로 건다.

## 2. 서버 "지금"의 단일 출처
- `src/lib/time.ts`에 이미 있는 `now()`를 유일한 출처로 삼는다(새 이름을 만들지 않는다: 이미 인증·관리 라우트 30여 곳이 쓴다). `now()`는 기본적으로 `new Date()`이고, 시계 훅이 설치돼 있을 때만 훅의 값을 돌려준다. 훅은 `globalThis`의 한 슬롯이며 설치는 3절의 기동 훅만 한다(time.ts는 클라이언트 번들에도 들어가므로 `node:fs`를 가져오지 않는다).
- **바꾸는 곳**: `src/app/api`·`src/app/(student|admin)`(서버 page)·`src/modules`·`src/lib`(time.ts 제외)의 `new Date()`(인자 없음)·`Date.now()` 중 서버 시각의 의미로 쓰이는 것 전부. 판정에 쓰는 것(isOpen·closedSheetTabs 인자, AI 한도·예산, 세션·remember·임시 비밀번호 만료)과 판정과 나중에 비교되는 저장 시각(엔트리 제출·저장 시각 `at` 기본값, AI 메시지 `created_at`)을 포함한다.
- **바꾸지 않는 곳(기준: 서버 now와 비교되지 않는 실제 시각)**: AI 예약 TTL(`limits.ts`의 `Date.now()`, 프로세스 안 경과 시간), 감사 기록·로그의 기록 시각, 파일 mtime 청소, 프로세스 상태(워커 포함 `worker/src`). 이들은 시계를 옮겨도 의미가 변하지 않아야 한다.
- **DB 기본값 주의**: `@default(now())`·`@updatedAt`·raw SQL `now()`는 DB 시계(실제 시각)다. 서버 `now()`와 비교되는 열은 DB 기본값에 맡기지 않고 앱이 `now()`에서 온 값을 명시해서 쓴다(예: `entry_attachments.created_at`은 보류 첨부 정리 비교 때문에 `createdAt: at`을 더했다). 스키마 변경은 없다. `tests/unit/db-time-fields-static.test.ts`가 schema.prisma의 `@default(now())`·`@updatedAt` 필드 23개를 전부 "explicit(앱이 명시해서 씀)"·"real(실제 시각, 사유)"로 분류하고, 분류 안 된 새 필드가 생기면 실패한다. src·worker의 raw SQL `now()`·`CURRENT_*`·`clock_timestamp()` 등은 허용 목록(`ai/budget.ts`의 `updated_at` 4곳, worker의 고아 파일 청소 1곳) 밖이면 금지한다. 감사·알림·로그인 제한(login_attempts는 시각 열을 앱이 명시)을 now()와 비교하는 코드는 없음을 확인했다.
- 정적 시험: `tests/unit/server-now-static.test.ts`가 TS 검사기로 전역 `Date` 생성자 값(별칭·`globalThis`·구조분해 포함)의 `new Date(인자 없음)`·`Date.now`·`Date()`·`Reflect.construct`·`new Date(undefined)`·`new Date(Date.now())`·`performance.timeOrigin`·`Temporal.Now`·인자 없는(또는 `undefined`를 넘긴) `Intl.DateTimeFormat().format()`, `(globalThis as any).Date`를 잡는다. 범위는 `src/app`·`src/modules`·`src/lib`·`src/components`(`'use client'`가 없는 서버 컴포넌트)와 `src/proxy.ts`·`src/instrumentation.ts`다. 허용 목록(바꾸지 않는 곳)은 파일과 개수, 사유를 시험 안에 적는다.

## 3. 시계의 형태와 통로
- **형태**: 시계 파일은 JSON 한 개 `{ "at": "<ISO 시각>", "running": true|false, "setAtMs": <쓴 순간의 실제 epoch ms> }`. `running:true`면 `now = at + (실제 지금 - setAtMs)`(실제 속도로 흐름), `false`면 `at` 고정. 시험 중에 바꿀 수 있다: 시험 helper(`tests/e2e/support/clock.ts`)가 임시 파일에 쓰고 rename한다(앱이 쓰는 도중의 파일을 읽지 않게).
- **해석**: 파일이 없거나 비면 실제 시각. JSON이 깨졌거나 필드가 틀리면 **예외**(시험이 조용히 실제 시각으로 돌지 않는다). 다시 읽을지는 호출마다 stat한 `mtimeMs`·`ino`·`size`를 함께 비교해 정한다(바뀌었을 때만 읽는다). 운영 경로(변수 없음)에는 파일 읽기가 없다.
- **통로는 파일뿐**이다. 네트워크 엔드포인트·헤더·쿠키·쿼리로 시계를 바꾸는 길은 없다.
- **켜기**: 환경변수 `E2E_CLOCK_FILE`(경로)과 `E2E_CLOCK_DB_TOKEN`(시험 DB 표지 토큰). 주는 곳은 `tests/e2e/support/run.ts`의 시계 앱 기동 한 곳뿐이다.
- **기동 훅** `src/instrumentation.ts`의 `register()`: `NEXT_RUNTIME === "nodejs"`이고 변수가 있을 때만 `src/lib/test-clock-install.ts`를 동적 import한다(fs·DB 코드가 클라이언트·edge 번들에 섞이지 않는다). 가드가 하나라도 실패하면 이유를 로그에 남기고 `process.exit(1)`(예외만 던지면 서버가 계속 뜰 수 있다). 통과하면 `time.ts`의 슬롯(`Symbol.for("classroom.serverClock")`, `installServerClock`은 한 번만)에 reader를 꽂고 경고 로그를 남긴다.

## 4. 가드(세 겹 + 보강)
시험 시계는 아래가 **전부** 통과해야 켜진다(순서대로 검사, 하나라도 실패하면 기동 거부).
1. **운영 표지·플랫폼**: 앱 이미지(`Dockerfile`)·worker 이미지(`worker/Dockerfile`)에 `ENV CLASSROOM_RUNTIME=production-image`가 있고, 표지가 있으면 거부한다. `SITE_DOMAIN`이 있어도 거부한다(보조). win32는 파일 권한을 확인할 수 없어 지원하지 않고 거부한다(시계 프로젝트는 win32에서 돌지 않는다).
2. **URL 판정**: `DATABASE_URL`을 WHATWG URL로 파싱해 hostname이 정확히 `127.0.0.1`·`localhost`·`[::1]`이어야 한다(`localhost.`·`127.0.0.2`·`0.0.0.0`·IPv4-mapped IPv6·`%` 인코딩·`user@` 혼동·다중 호스트·파싱 실패는 거부). 쿼리는 허용 목록(`schema`)뿐이라 `host`·`hostaddr`·`port`·`service` 등은 거부한다. `pg-connection-string`의 해석(host·database)이 URL 판정과 같아야 한다. DB 이름은 `classroom_test`. 앱 `HOSTNAME`은 `127.0.0.1`·`localhost`·`::1`이어야 하고 비어 있으면 거부한다. 판정은 닫힌 쪽이다(`src/lib/test-clock-guard.ts`).
3. **시험 DB 증명**: loopback 판정만으로는 Docker 없이 한 서버에 둔 배포나 SSH 터널로 붙인 운영 DB를 막지 못한다. 기동 때 `select current_database(), inet_server_addr()::text`로 이름이 `classroom_test`이고 서버 주소가 `127.0.0.1`·`::1`인지 묻고(소켓 접속은 주소가 없어 거부), `e2e_clock_marker` 표의 행 하나가 하네스가 준 `E2E_CLOCK_DB_TOKEN`과 같아야 한다. 표지 표는 `tests/e2e/support/db-server.ts`가 **시험 DB를 띄울 때** 만드는 임시 표(`CREATE TABLE e2e_clock_marker(token text primary key)`)이며 마이그레이션·schema.prisma에는 없고 임시 DB와 함께 사라진다. 토큰은 실행마다 새로 만든 값이다. 표나 행이 없으면(운영 DB 포함) 거부한다.
4. **시계 파일 권한**: 경로가 `realpath`와 같아야 하고(심볼릭 링크 없음), `tmpdir()/classroom-e2e-*` 아래여야 한다. 부모 폴더는 프로세스 uid 소유·`mode & 0o077 == 0`이고 폴더 자체가 symlink가 아니어야 한다. 파일이 이미 있으면 일반 파일(symlink 아님)·uid 소유·group/other 쓰기 권한 없음.
5. **변수 유입 차단**: `harness.spawn`이 `process.env`를 합치므로 `childEnv`가 시계 변수를 상속분에서 지우고 하네스가 명시한 서비스(시계 앱, DB 표지용 db-server)에만 준다. 셸에 변수가 있어도 기본 앱·프록시·Playwright에는 가지 않는다. `prepareStandalone`이 두 앱 모두 기동 전에 `.next/standalone`의 `.env*`를 지운다(`removeStandaloneEnvFiles`).
6. **정적 시험(`tests/unit/test-clock-static.test.ts`)**: 시계 이름(`E2E_CLOCK_FILE`·`E2E_CLOCK_DB_TOKEN`·`TEST CLOCK ENABLED`·`installServerClock`·슬롯 키)이 나올 수 있는 파일을 허용 목록(기동 훅·설치 모듈·time.ts·tests·이 ADR)으로 한정한다. `docker-compose.yml`·`Dockerfile`·`worker/Dockerfile`·`.env.example`·`Caddyfile`·`.dockerignore`·`.github/workflows`는 허용 목록에 없다. 두 Dockerfile의 운영 표지도 이 시험이 확인한다.
7. **기동 경고와 하네스 확인**: 켜지면 `[TEST CLOCK ENABLED]`를 `console.warn`으로 남긴다. 하네스는 시계 앱의 출력에서 이 줄을 확인한 뒤에 시험을 시작하고, 기본 앱의 출력에 이 줄이 있으면 중단한다.
8. **브라우저 번들 확인**: `next build` 뒤 `.next/static`에 환경변수 이름·경고 문구·`installServerClock`·`e2e_clock_marker`가 없음을 하네스가 확인한다(`now()`가 클라이언트 번들에 들어가므로 슬롯 키는 대상이 아니다).
- E2E는 `NODE_ENV=production` standalone으로 돈다. **"production이면 무시"는 쓸 수 없다**(위 모든 가드가 모드가 아니라 환경·파일·DB 증명에 거는 이유).
- 운영에서 변수가 새어 들어와도(compose `env_file: .env`) 운영 표지·DB 호스트(`db`)·DB 이름·표지 행에서 막히고, 한 겹이 뚫려도 나머지가 막는다.
- 남는 위험: 개발자가 loopback에서 시험 DB(표지 행 포함)를 직접 만들어 시계를 켜는 경우. 개발 PC 장악과 같아 수용한다.

## 5. 시계 앱 인스턴스와 클라이언트 시계
- 하네스는 같은 standalone 빌드로 **프로젝트마다 앱 하나와 TLS 프록시 하나**를 같은 DB에 더 띄우고, Playwright 프로젝트 `ipad-clock`·`chromebook-clock`이 각자의 앱만 본다(`*.clock.spec.ts`만 시계 프로젝트에서 돌고 기본 프로젝트는 무시한다). 전역 workers가 2라 두 시계 프로젝트가 동시에 돌 수 있으므로 **시계 파일도 프로젝트마다 하나**(`<실행 폴더>/clock/<프로젝트>/clock.json`)다. 한 프로젝트 안의 여러 spec 파일은 프로젝트별 파일 잠금(`exclusiveClock`)으로 번갈아 쓴다. 기본 앱은 시계를 켜지 않아 기존 spec의 실제 시각 가정(워터마크 날짜 등)이 그대로다. 시계 앱은 `--project`로 기본 프로젝트만 고르거나 `E2E_NO_CLOCK=1`이면, 그리고 win32에서는 띄우지 않는다. `CI=true`이면 전부 돌리거나 시계 프로젝트를 고른 실행이 시계 앱을 띄우지 못하는 구성(`E2E_NO_CLOCK=1`·win32)은 시계 spec이 조용히 빠지지 않도록 실패시킨다. CI는 시계 프로젝트를 기본 프로젝트와 다른 작업(`e2e-clock`, 기기마다 하나, 워커 1)으로 돌고, 설정의 모든 프로젝트가 어느 작업에 드는지는 `tests/unit/e2e-ci-projects.test.ts`가 지킨다(이슈 274).
- 시계 앱이 공유 DB에 남기는 다른 날짜의 `ai_usage_daily` 행은 AI 전역 잠금 안에서(`ai-e2e.ts`의 `resetSharedState`) 시험 전후로 지운다(실제 오늘 행은 둔다).
- 학교 전체 상태(`ai_global`·휴업일)는 DB를 나누므로 기존 `exclusiveAiGlobal` 잠금을 그대로 쓴다.
- **브라우저 시계는 조작하지 않는다**(Playwright `page.clock`을 쓰지 않는다). 학생 시간표 화면은 응답 본문의 서버 `now`(access GET의 `now`)에 `performance.now` 경과를 더해 계산한다(access-clock.ts). 서버 시계를 옮기면 화면도 따라간다. HTTP `Date` 헤더에 기대는 표시(워터마크·문항 열람 오프셋)는 실제 시각을 그대로 보이며 이 ADR의 대상이 아니다(검증 spec은 기본 앱에서 돈다). `page.clock`을 쓰면 서버 시계와 어긋난 두 번째 시계가 생기고 폴링·`setTimeout` 타이머까지 가짜가 돼 시험이 실제 앱과 달라진다.
- 화면의 폴링(30초)은 시험에서 기다리지 않고 `page.reload()`나 경계 시각 자동 재확인(CHECK_SLACK)에 맡긴다.

## 6. worker
대상이 아니다. 하네스는 worker를 띄우지 않고(pg-boss 일정은 실제 시간·cron), `worker/src`는 `now` 인자의 기본값 `new Date()`를 유지한다. worker가 `src/modules` 코드를 공유해 부르면 훅이 없으므로 실제 시각이다. 시계 훅은 앱 프로세스 안에만 있다.

## 7. 기존 정적 시험
- `access-time-static`: 로컬 getter·서식 검사는 그대로 둔다. 인자 없는 `new Date()`·`Date.now()` 등 직접 호출 금지 규칙은 이 시험이 아니라 2절의 `server-now-static`에 있다(허용 목록은 사유 명시).
- `student-tab-open-static`: `isOpen`·`closedSheetTabs`의 시각 인자 검사를 "`new Date()` 문자열"에서 "`now()` 호출"로 바꾼다. **강도**: 지금은 인자가 정확히 `new Date()`인 호출만 통과한다. 바꾼 뒤에는 `now()`(time.ts에서 가져온 것)만 통과시키고, `new Date(고정값)`·변수·`at`·고정 시각 리터럴은 실패한다. `now`라는 이름의 지역 변수·인자가 time.ts의 `now`가 아닐 수 있으므로, 인자가 호출식 `now()`이면서 파일이 `@/lib/time`에서 `now`를 가져오는지(AST)까지 본다. 예제 위반(`new Date()` 직접 사용, 고정 날짜, 지역 `now` 변수, 다른 모듈의 `now`)을 시험에 넣어 약해지지 않았음을 증명한다. #144 선택 사항인 최상위 `return` 우회(판정 앞에서 `return`으로 빠져나가는 핸들러)는 검사가 실패로 보며 예제 시험이 있다.

## 8. 날짜에 기대는 E2E와 전환(skip 제거)
| 시험 | 지금 | 전환 |
|---|---|---|
| student-ai.spec(파일 skip `NO_SCHOOL_DAYS`) | 남은 수업일 0인 날 전체 skip, `currentSchoolYear()`·실제 오늘 | `student-ai.clock.spec.ts`: 시계를 수요일 2027-04-14 한낮으로 고정. 별도 시험: 2027-07-31(토)로 옮기면 상한 0이라 질문이 막히고 안내가 보인다 |
| admin-ai.spec(파일 전체가 오늘의 학년도·남은 수업일에 기댐, 휴업일 시험 skip 2건) | 실제 오늘 기준 다음 평일 선택 | `admin-ai.clock.spec.ts`: 월 중순 평일로 고정해 항상 같은 날짜로 시험. 남은 수업일 0 표시는 월말 토요일로 별도 시험 |
| admin-ai.spec 예산 소진 시험 | `monthStartOf(new Date())` | 시계 앱의 시계 월로 |
| student-access.spec(시간표 5건: 종료 경고·종료 순간·긴 글·423·안내) | manual_opens 끝 시각을 초 단위로 넣고 실제 시간을 기다림(`openTabForSeconds`) | `student-access.clock.spec.ts`: 월요일 한낮에서 흐르는 시계로 manual_opens 끝을 서버 시계 기준으로 만든다. 경고 시험(열린 뒤 약 70초 창)과 종료 순간 시험(약 30초 창)으로 나누고, 화면을 열기 직전에 창을 줄여 로그인 시간에 기대지 않는다. 대기 약 4분 → 약 1분 |
| admin-access.spec | `seoulParts(now())` 요일(자정 근처 실행에 취약) | `admin-access.clock.spec.ts`: 월요일 한낮으로 고정해 "내일 요일"·"오늘 종일"이 결정적 |
| student-sheets.spec(`closeTabToday` 1건) | 실제 오늘 날짜 override | 기본 앱 유지(기능이 날짜 하나에 기대지 않고 override 날짜는 `today()`) — 시계 주입 불필요, 변경 없음 |
| student-problems.spec 워터마크 | 실제 오늘과 비교 | 기본 앱 유지(HTTP Date 헤더 표시, 실제 시각이 맞다) |
| teacher-export·teacher-aggregate·teacher-grading·security 등의 `new Date()`·`Date.now()` | DB 행 시각 채우기·상대 시각 | 변경 없음(날짜 판정에 기대지 않음) |
| `waitForTimeout`(student-screens, teacher-screens, hydration-race, student-materials, admin-problems) | 디바운스·동영상 위치 저장·UI 안정 대기 | 변경 없음(날짜가 아니라 UI 타이밍. 이 이슈 범위 밖) |
- 그 밖의 `test.skip`: hydration-race 터치 기기 한정(날짜 무관). 날짜 때문의 skip은 위 3건뿐이고 전부 없앤다.
- 시계 동작 e2e(`test-clock.clock.spec.ts`): 두 시계 프로젝트가 동시에 서로 다른 시각을 써도 간섭하지 않음, 고정·흐름, 파일 삭제 시 실제 시각, 깨진 파일은 서버 오류. 기본 앱의 시각이 실제임은 `test-clock-off.spec.ts`가 본다. CI에서는 두 시계 프로젝트가 따로 돌아(이슈 274) 비간섭은 로컬 전체 실행(`pnpm e2e`)에서만 본다.
- 시험: unit(가드의 거부 사례 전부, 시계 파일 해석·running·깨진 파일, 하네스의 변수 차단), 정적(운영 설정에 변수 없음·운영 표지, now() 강제와 우회 예제, DB 시각 필드 분류), e2e(월말 주말·남은 수업일 0·종료 경계, 두 시계 앱의 비간섭(로컬 전체 실행에서만), iPad·크롬북).

## 9. 대안과 기각
- **브라우저만 시계 조작(`page.clock`)**: 서버 판정(423·isOpen·AI 상한)은 안 바뀐다. 월말·종료 경계를 서버가 판정하므로 검증이 안 된다. 기각.
- **DB 시각 조작 유지(지금 방식)**: manual_opens 끝 시각처럼 시험이 DB 행을 실제 시각 기준으로 만든다. 경계를 만들려면 실제 시간을 기다려야 하고(약 4분), 월말·수업일 0은 그날이 와야만 시험된다. 기각.
- **HTTP 시계 엔드포인트**: 시험이 시계를 쉽게 바꾸지만 운영 앱에 시간 판정 우회 면이 생긴다(인증·가드를 다시 설계해야 함). 파일 통로가 같은 일을 네트워크 면 없이 한다. 기각.
- **시험 모드 빌드 분리(`NEXT_PUBLIC` 플래그·별도 이미지)**: E2E가 운영과 같은 standalone을 검증하는 장점을 잃고 빌드가 둘이 된다. 기각.
- **고정 시각 환경변수 한 개(재시작 필요)**: 가드는 쉬우나 시험 안에서 경계를 옮길 수 없고 시험마다 앱을 재시작해야 한다. 기각.
- **시계 앱 없이 한 인스턴스 + 직렬 프로젝트**: 시계를 옮기는 동안 병렬 시험의 세션·remember 만료가 흔들리고, `dependencies`가 파일 필터와 어긋난다. 기각(시계 앱 분리 채택).
- **시계 앱 하나를 두 시계 프로젝트가 공유**: 전역 workers가 2라 두 프로젝트가 동시에 한 시계를 덮어쓴다(보안 검토 지적). 기각(프로젝트마다 앱·시계 파일 하나).

## 10. 이력
- 2026-12-03: 최초 작성(#167, 사용자 결정 9). 같은 날 보안 검토 반영: 시험 DB 증명·URL 판정 강화·시계 파일 권한·변수 유입 차단·프로젝트별 시계 앱·DB 시각 열 분류·now() 강제 정적 시험 확대·운영 표지.
