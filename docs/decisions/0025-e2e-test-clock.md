# 0025 E2E 시험용 서버 시계: 단일 출처 `now()`, 파일 시계, 세 겹 가드 (2026-12-03)
결정: 서버의 "지금"을 `src/lib/time.ts`의 `now()` 한 곳으로 모으고, E2E 하네스가 띄운 **별도 앱 인스턴스(시계 앱)**에만 시험 시계를 켠다. 시계는 환경변수가 가리키는 **로컬 파일**에서 읽고, 켜지는 통로는 `src/instrumentation.ts`의 기동 훅 하나뿐이다. HTTP 엔드포인트는 만들지 않는다. 시간 판정(절대 규칙 3)을 우회하는 장치이므로 이 ADR이 가드를 정의하고 리뷰어가 보안을 검토한다. 사용자 결정 9(#142), 이슈 #167.

## 1. 배경
- #150 학생 AI E2E는 이번 달 남은 수업일이 0인 날 skip하고, admin-ai는 월말·남은 수업일 0인 날 skip한다. 그날 CI는 해당 경로를 검증하지 않고 녹색이 된다.
- 시간표 E2E(student-access·admin-access)는 시계를 못 바꿔 manual_opens 끝 시각을 DB에 초 단위로 넣고 실제 시간을 기다린다(종료 경고 시험 약 2분, 두 시험 합쳐 약 4분).
- E2E는 운영과 같은 `NODE_ENV=production` standalone 빌드로 돈다. **"production이면 시험 시계를 무시"는 쓸 수 없다**(시험이 켜 둔 앱이 곧 production이다). 그래서 가드는 모드가 아니라 환경(주소·파일·기동 경로)으로 건다.

## 2. 서버 "지금"의 단일 출처
- `src/lib/time.ts`에 이미 있는 `now()`를 유일한 출처로 삼는다(새 이름을 만들지 않는다: 이미 인증·관리 라우트 30여 곳이 쓴다). `now()`는 기본적으로 `new Date()`이고, 시계 훅이 설치돼 있을 때만 훅의 값을 돌려준다. 훅은 `globalThis`의 한 슬롯이며 설치는 3절의 기동 훅만 한다(time.ts는 클라이언트 번들에도 들어가므로 `node:fs`를 가져오지 않는다).
- **바꾸는 곳**: `src/app/api`·`src/app/(student|admin)`(서버 page)·`src/modules`·`src/lib`(time.ts 제외)의 `new Date()`(인자 없음)·`Date.now()` 중 서버 시각의 의미로 쓰이는 것 전부. 판정에 쓰는 것(isOpen·closedSheetTabs 인자, AI 한도·예산, 세션·remember·임시 비밀번호 만료)과 판정과 나중에 비교되는 저장 시각(엔트리 제출·저장 시각 `at` 기본값, AI 메시지 `created_at`)을 포함한다.
- **바꾸지 않는 곳(기준: 서버 now와 비교되지 않는 실제 시각)**: AI 예약 TTL(`limits.ts`의 `Date.now()`, 프로세스 안 경과 시간), 감사 기록·로그의 기록 시각, 파일 mtime 청소, 프로세스 상태(워커 포함 `worker/src`). 이들은 시계를 옮겨도 의미가 변하지 않아야 한다.
- **DB 기본값 주의**: `@default(now())`·raw SQL `now()`는 DB 시계(실제 시각)다. 서버 `now()`와 비교되는 열(예: `ai_messages.created_at`을 `gte 오늘 0시`로 세는 일일 한도)은 DB 기본값에 맡기지 않고 앱이 `now()`로 쓴다. 구현 첫 작업으로 비교되는 열을 전수해 목록을 PR 본문에 싣는다. 스키마 변경은 없다(값만 명시).
- 정적 시험: access-time-static은 위 범위의 `new Date()`(인자 없음)·`Date.now()`를 위반으로 잡고(`now()`·`at` 인자 사용 강제), 허용 목록(바꾸지 않는 곳)은 파일·줄 사유를 시험 안에 적는다.

## 3. 시계의 형태와 통로
- **형태**: 시계 파일은 JSON 한 개 `{ "at": "<ISO 시각>", "running": true|false, "setAtMs": <쓴 순간의 실제 epoch ms> }`. `running:true`면 `now = at + (실제 지금 - setAtMs)`(실제 속도로 흐름), `false`면 `at` 고정. 파일이 없거나 비면 실제 시각. 시험 중에 바꿀 수 있다: 시험 helper가 파일을 다시 쓰면 다음 `now()` 호출부터 바뀐다(mtime이 바뀔 때만 다시 읽는다. 운영 경로에는 파일 읽기가 없다).
- **통로는 파일뿐**이다. 네트워크 엔드포인트·헤더·쿠키·쿼리로 시계를 바꾸는 길은 없다(원격에서 닿는 면이 0). 파일 경로는 하네스가 만든 실행 폴더(0700) 안이고, 시험 코드(같은 사용자의 프로세스)만 쓴다.
- **켜기**: 환경변수 `E2E_CLOCK_FILE`(경로). 이 변수를 주는 곳은 `tests/e2e/support/run.ts`(scripts/e2e.ts가 부름)의 시계 앱 기동 한 곳뿐이다. 기본 앱 인스턴스에는 주지 않는다.
- **기동 훅** `src/instrumentation.ts`의 `register()`(nodejs 런타임에서만): 변수가 없으면 아무것도 하지 않고 끝난다. 있으면 아래 가드를 통과해야 훅을 설치한다. 가드 실패는 이유를 로그에 남기고 `process.exit(1)`로 기동을 끝낸다(예외만 던지면 서버가 계속 뜰 수 있다).

## 4. 가드(세 겹 + 하나)
1. **loopback 아니면 기동 거부**: `DATABASE_URL`의 호스트와 앱 바인드 `HOSTNAME`이 정확히 `127.0.0.1`·`localhost`·`::1`이어야 한다(접미사·부분 일치 금지, `?host=` 소켓 지정·다중 호스트 URL 거부, 파싱 실패 거부). `HOSTNAME`이 비어 있으면(전 인터페이스 바인드) 거부. 순수 함수(`assertLoopbackForTestClock(env)`)로 만들어 unit 시험.
2. **운영 설정에 변수가 없음을 정적 시험으로 확인**: 변수 이름 `E2E_CLOCK_FILE`이 나올 수 있는 파일을 허용 목록(time.ts·instrumentation·가드 모듈·tests/e2e·tests/unit·이 ADR 등)으로 한정하고, 저장소 추적 파일 전체에서 목록 밖 출현을 실패로 본다. 특히 `docker-compose.yml`·`Dockerfile`·`worker/Dockerfile`·`.env.example`·`Caddyfile`·`.github/workflows`·`.dockerignore` 검사를 이름으로 명시한다(허용 목록 방식이라 새 운영 파일이 생겨도 잡힌다). 이 시험은 `pnpm test`(unit)에서 돈다.
3. **켜지면 기동 로그에 경고**: `[TEST CLOCK ENABLED] ...`를 `console.warn`으로 한 줄(파일 경로, 현재 시계 값 포함).
4. (추가) **시계 훅의 설치 경로는 하나**: 정적 시험이 `globalThis` 훅 슬롯 이름을 time.ts·instrumentation 밖에서 쓰면 실패시킨다.
- 운영에서 변수가 새어 들어가도(예: compose의 `env_file: .env`) 운영 DB 호스트는 `db`이므로 1번이 기동을 막는다. 두 겹이 동시에 뚫려야 시계가 켜진다.
- 남는 위험: loopback에서 운영과 같은 빌드를 개발자가 일부러 시계를 켜고 띄우는 경우. 로컬 개발 PC이며 파일 쓰기 권한이 곧 장악이라 수용한다.

## 5. 시계 앱 인스턴스와 클라이언트 시계
- 하네스는 같은 standalone 빌드로 **두 번째 앱**(시계 앱)과 TLS 프록시를 같은 DB에 더 띄우고, Playwright 프로젝트를 `ipad-clock`·`chromebook-clock`으로 나눠 이 인스턴스만 보게 한다(workers 1, 시계 앱의 전역 상태를 시험이 직접 쓰므로). 기본 앱은 시계를 켜지 않아 기존 spec의 실제 시각 가정(워터마크 날짜 등)이 그대로다. 병렬 spec이 시계 변경에 영향받지 않는다.
- 학교 전체 상태(`ai_global`·휴업일)는 DB를 나누므로 기존 `exclusiveAiGlobal` 잠금을 그대로 쓴다.
- **브라우저 시계는 조작하지 않는다**(Playwright `page.clock`을 쓰지 않는다). 학생 시간표 화면은 응답 본문의 서버 `now`(access GET의 `now`)에 `performance.now` 경과를 더해 계산한다(access-clock.ts). 서버 시계를 옮기면 화면도 따라간다. HTTP `Date` 헤더에 기대는 표시(워터마크·문항 열람 오프셋)는 실제 시각을 그대로 보이며 이 ADR의 대상이 아니다(검증 spec은 기본 앱에서 돈다). `page.clock`을 쓰면 서버 시계와 어긋난 두 번째 시계가 생기고 폴링·`setTimeout` 타이머까지 가짜가 돼 시험이 실제 앱과 달라진다.
- 화면의 폴링(30초)은 시험에서 기다리지 않고 `page.reload()`나 경계 시각 자동 재확인(CHECK_SLACK)에 맡긴다.

## 6. worker
대상이 아니다. 하네스는 worker를 띄우지 않고(pg-boss 일정은 실제 시간·cron), `worker/src`는 `now` 인자의 기본값 `new Date()`를 유지한다. worker가 `src/modules` 코드를 공유해 부르면 훅이 없으므로 실제 시각이다. 시계 훅은 앱 프로세스 안에만 있다.

## 7. 기존 정적 시험
- `access-time-static`: 로컬 getter·서식 검사는 그대로 두고, 위 범위의 인자 없는 `new Date()`·`Date.now()` 금지 규칙을 더한다(허용 목록은 사유 명시).
- `student-tab-open-static`: `isOpen`·`closedSheetTabs`의 시각 인자 검사를 "`new Date()` 문자열"에서 "`now()` 호출"로 바꾼다. **강도**: 지금은 인자가 정확히 `new Date()`인 호출만 통과한다. 바꾼 뒤에는 `now()`(time.ts에서 가져온 것)만 통과시키고, `new Date(고정값)`·변수·`at`·고정 시각 리터럴은 실패한다. `now`라는 이름의 지역 변수·인자가 time.ts의 `now`가 아닐 수 있으므로, 인자가 호출식 `now()`이면서 파일이 `@/lib/time`에서 `now`를 가져오는지(AST)까지 본다. 예제 위반(`new Date()` 직접 사용, 고정 날짜, 지역 `now` 변수, 다른 모듈의 `now`)을 시험에 넣어 약해지지 않았음을 증명한다. 같은 이슈에서 정리할 #144 선택 사항(최상위 `return` 우회 예제)도 이때 추가한다.

## 8. 날짜에 기대는 E2E와 전환(skip 제거)
| 시험 | 지금 | 전환 |
|---|---|---|
| student-ai.spec(파일 skip `NO_SCHOOL_DAYS`) | 남은 수업일 0인 날 전체 skip, `currentSchoolYear()`·실제 오늘 | 시계 앱, 시계를 평일(남은 수업일 > 0)로 고정. 별도 시험: 월말 주말로 옮기면 상한 0이라 AI가 꺼진 안내가 보이고 질문이 429 |
| admin-ai.spec 휴업일 시험(skip 2건: 월말 마지막 평일, 남은 수업일 0) | 실제 오늘 기준 다음 평일 선택 | 시계 앱, 시계를 월 중순 평일로 고정해 항상 같은 날짜로 시험. 남은 수업일 0 표시는 월말 주말로 별도 시험 |
| admin-ai.spec 예산 소진 시험 | `monthStartOf(new Date())` | 시계 앱의 시계 월로 |
| student-access.spec(시간표 4건: 종료 경고 약 2분, 종료 순간, 긴 글, 닫힘 폴링) | manual_opens 끝 시각을 초 단위로 넣고 실제 시간을 기다림(`openTabForSeconds`) | 시계 앱. `running` 시계를 요일·시각 고정(예: 월 10:00:00)에서 시작해 manual_opens 끝을 시계 기준으로 만듦. 경고 시험을 둘로 나눔(경고 표시: 끝 61초 전에서 시작, 종료 순간: 끝 8초 전에서 시작). 대기 약 4분 → 약 30초 |
| admin-access.spec | `seoulParts(now())` 요일·`closeTabToday` | 시계 앱, 시계 고정으로 "내일 요일"·"오늘 하루 닫음"이 결정적. 앞으로 시간표 변경 시험이 요일·자정에 걸리는 문제 없음 |
| student-sheets.spec(`closeTabToday` 1건) | 실제 오늘 날짜 override | 기본 앱 유지(기능이 날짜 하나에 기대지 않고 override 날짜는 `today()`) — 시계 주입 불필요, 변경 없음 |
| student-problems.spec 워터마크 | 실제 오늘과 비교 | 기본 앱 유지(HTTP Date 헤더 표시, 실제 시각이 맞다) |
| teacher-export·teacher-aggregate·teacher-grading·security 등의 `new Date()`·`Date.now()` | DB 행 시각 채우기·상대 시각 | 변경 없음(날짜 판정에 기대지 않음) |
| `waitForTimeout`(student-screens, teacher-screens, hydration-race, student-materials, admin-problems) | 디바운스·동영상 위치 저장·UI 안정 대기 | 변경 없음(날짜가 아니라 UI 타이밍. 이 이슈 범위 밖) |
- 그 밖의 `test.skip`: hydration-race 터치 기기 한정(날짜 무관). 날짜 때문의 skip은 위 3건뿐이고 전부 없앤다.
- 시험: unit(가드: 외부 DB 주소·바인드·소켓 거부, 변수 없으면 실제 시각, 시계 파일 해석·running·없는 파일), 정적(운영 설정에 변수 없음, 훅 슬롯 한 경로, now() 강제), e2e(월말 주말·남은 수업일 0·종료 경계, iPad·크롬북).

## 9. 대안과 기각
- **브라우저만 시계 조작(`page.clock`)**: 서버 판정(423·isOpen·AI 상한)은 안 바뀐다. 월말·종료 경계를 서버가 판정하므로 검증이 안 된다. 기각.
- **DB 시각 조작 유지(지금 방식)**: manual_opens 끝 시각처럼 시험이 DB 행을 실제 시각 기준으로 만든다. 경계를 만들려면 실제 시간을 기다려야 하고(약 4분), 월말·수업일 0은 그날이 와야만 시험된다. 기각.
- **HTTP 시계 엔드포인트**: 시험이 시계를 쉽게 바꾸지만 운영 앱에 시간 판정 우회 면이 생긴다(인증·가드를 다시 설계해야 함). 파일 통로가 같은 일을 네트워크 면 없이 한다. 기각.
- **시험 모드 빌드 분리(`NEXT_PUBLIC` 플래그·별도 이미지)**: E2E가 운영과 같은 standalone을 검증하는 장점을 잃고 빌드가 둘이 된다. 기각.
- **고정 시각 환경변수 한 개(재시작 필요)**: 가드는 쉬우나 시험 안에서 경계를 옮길 수 없고 시험마다 앱을 재시작해야 한다. 기각.
- **시계 앱 없이 한 인스턴스 + 직렬 프로젝트**: 시계를 옮기는 동안 병렬 시험의 세션·remember 만료가 흔들리고, `dependencies`가 파일 필터와 어긋난다. 기각(시계 앱 분리 채택).

## 10. 이력
- 2026-12-03: 최초 작성(#167, 사용자 결정 9).
