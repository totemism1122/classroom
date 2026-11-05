# 보안 점검표 대응 (1단계 관문 판정, 이슈 #11)

ARCHITECTURE.md 7절의 항목마다 그것을 확인하는 시험을 적고 판정한다. 검증 위치는 파일 경로와 시험 이름의 일부를 `::`로 이은 것이고, `tests/unit/security-checklist.test.ts`가 표의 항목이 7절과 같은 순서로 빠짐없이 있는지, 적힌 파일과 이름이 실제로 있는지 확인한다(7절을 고치면 이 표도 함께 고친다).

판정: `통과`는 그 항목의 기능이 생긴 단계까지의 검증을 마친 것(대부분 1단계 관문에서, 22번 CSP처럼 뒤 단계 이슈가 더한 항목은 그 이슈의 시험으로), `[n]단계에서 검증`은 기능이 생기는 n단계 관문(docs/PLAN.md)에서 검증하는 것이다. `통과 / [n]단계에서 검증`은 지금 있는 부분은 통과했고 나머지가 뒤 단계에 있다는 뜻이다.

요약: 통과 16개 · 일부 통과 2개 · 뒤 단계 4개 (전체 22개)

## 1. 7절 점검표

| # | 7절 항목 | 판정 | 검증 위치 | 비고 |
| - | - | - | - | - |
| 1 | 타 학생 데이터 403(열람 기록 [2]·엔트리 [3]·AI [4]) | 통과 / [2]·[3]·[4]단계에서 검증 | `tests/db/me-routes.test.ts::세션마다 자기 자신만 본다`<br>`tests/db/me-routes.test.ts::무세션 401, 교사 세션 403, 비활성 학생 403`<br>`tests/db/courses-api.test.ts::없는 학생·다른 강좌 학생·형식 오류는 404`<br>`tests/db/courses-api.test.ts::내 강좌 경로에 남의 학생 id를 넣으면 404`<br>`tests/e2e/security.spec.ts::다른 학생·다른 강좌`<br>`docs/PLAN.md::학생 간 403` | 1단계분: 학생용 API는 `/api/me`뿐이고 세션 주인만 돌려준다. 교사용 API에서 남의 강좌 학생 id를 넣으면 존재를 드러내지 않으려고 의도적으로 404다(403이 아니다). 학생 id·엔트리 id를 받는 학생 API가 생기는 단계에서 같은 규칙으로 다시 본다: 열람 기록 `problems/:id/view` [2], 엔트리·첨부 [3], `ai/threads/mine` [4]. |
| 2 | 타 강좌 403 | 통과 | `tests/db/guards.test.ts::타 강좌 학생은 403`<br>`tests/db/guards.test.ts::담당이 아닌 강좌는 403, 없는 강좌와 구별되지 않는다`<br>`tests/e2e/student-screens.spec.ts::로그인하지 않았거나 다른 강좌면 보호 페이지에서 로그인 화면으로 간다`<br>`tests/e2e/security.spec.ts::다른 학생·다른 강좌` |  |
| 3 | 교사 B가 교사 A의 강좌 URL을 열면 로그인이 아닌 403 화면(화면 가드, ADR 0016) | 통과 | `tests/e2e/admin-courses.spec.ts::교사 B에게는 교사 A의 강좌가 목록에 없고`<br>`tests/e2e/security.spec.ts::교사 B가 교사 A의 강좌 화면 URL을 열면 403 화면이고`<br>`tests/e2e/admin-teachers.spec.ts::teacher 역할에게는 교사 계정 메뉴가 없고`<br>`tests/unit/page-guards-static.test.ts::모든 page·layout의 첫 await가 화면 가드다` |  |
| 4 | 학생 로그인 IP 잠금 해제는 교사별 시간당 3번 상한(넘으면 429, ADR 0016) | 통과 | `tests/db/login-lock.test.ts::교사 한 명은 1시간에`<br>`tests/db/login-lock.test.ts::다른 교사의 상한은 독립이다`<br>`tests/e2e/admin-login-lock.spec.ts::학생 한 명이 일부러 IP를 잠가도` |  |
| 5 | 교사 간 격리: 교사 A → 교사 B의 학생 403(엔트리 [3]·시간표·AI 기록·감사 기록 [4]) | 통과 / [3]·[4]단계에서 검증 | `tests/db/courses-api.test.ts::교사 B가 교사 A의 강좌·명단·학생에 하는 모든 요청은 403이고 데이터는 그대로다`<br>`tests/db/courses-api.test.ts::교사 A도 교사 B의 강좌에는 똑같이 403이다`<br>`tests/db/courses-api.test.ts::A의 학생을 B의 강좌로 이동하는 것도 403`<br>`tests/db/courses-api.test.ts::교사 B의 id로 교사 A의 강좌·명단·학생을 다루는 모든 서비스 함수가 403`<br>`tests/db/login-lock.test.ts::무세션 401, 남의 강좌 403`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면`<br>`docs/PLAN.md::교사 간 엔트리 403`<br>`docs/PLAN.md::교사 간 시간표·AI·감사 기록 403` | 1단계에서 검증하는 부분은 교사 A → B의 강좌·학생 403이다. 엔트리 [3], 시간표·AI 기록·감사 기록 [4]는 아래 3절과 PLAN.md의 해당 단계 관문에서 검증한다. |
| 6 | 교사 A가 교사 B의 템플릿 [3]·문항·자료 [2]를 읽고 복사는 되지만 수정·삭제 403 | [2]·[3]단계에서 검증 | `docs/PLAN.md::템플릿 읽기·복사 허용·수정·삭제 403`<br>`docs/PLAN.md::교사 간 자료·문항 읽기·복사 허용·수정·삭제 403` | 템플릿 [3]·문항·자료 [2]는 1단계에 아직 없다. 3절 참조. |
| 7 | 시간 외 423 [4] | [4]단계에서 검증 | `docs/PLAN.md::시간 외 423` | access 모델과 isOpen은 4단계. |
| 8 | admin 라우트 학생 403/무세션 401 | 통과 | `tests/db/courses-api.test.ts::무세션 401, 학생 세션 403, 비밀번호만 통과한(mfa_pending) 교사 세션 403 - 모든 라우트`<br>`tests/db/teacher-accounts.test.ts::teacher 역할은 네 라우트 모두 403`<br>`tests/db/teacher-accounts.test.ts::무세션 401, mfa_pending(owner여도) 403`<br>`tests/db/teacher-accounts.test.ts::학생 세션은 403`<br>`tests/db/login-lock.test.ts::무세션 401, 남의 강좌 403`<br>`tests/db/me-routes.test.ts::무세션 401, 학생 세션 403, mfa_pending 교사 403`<br>`tests/unit/api-guards-static.test.ts::허용 목록 밖의 모든 핸들러는 apiRoute 안에서 첫 문장이 가드다`<br>`tests/e2e/admin-courses.spec.ts::학생 세션으로 관리자 화면을 열면 교사 로그인으로 간다`<br>`tests/e2e/security.spec.ts::admin 라우트: 세션이 없으면 401, 학생 세션이면 403이다` | security.spec은 `src/app/api/admin` 아래의 모든 route 파일과 메서드를 읽어 같은 기준을 적용한다(새 라우트도 자동으로 포함). |
| 9 | 코드 연속 실패 시 429(처음 쓰는 기기는 실패 6번 뒤 7번째 시도, ADR 0012) | 통과 | `tests/db/student-login.test.ts::5회 실패 후 6회째부터 429`<br>`tests/db/student-login.test.ts::처음 쓰는 기기(쿠키 없음)는 실패 6번 뒤 7번째 시도가 429다`<br>`tests/db/teacher-login.test.ts::비밀번호 5회 실패 뒤에는 맞는 비밀번호도 429`<br>`tests/e2e/student-screens.spec.ts::실패가 쌓이면 429 안내에 기다릴 시간이 나온다`<br>`tests/e2e/security.spec.ts::코드 연속 실패: 처음 쓰는 기기는 실패 6번 뒤 7번째 시도가 429이고` |  |
| 10 | 교사 신뢰 기기: 처음 보는 기기가 이메일 키를 잠가도 같은 교사의 신뢰 기기는 로그인되고, 신뢰 기기 자기 키 5회 실패는 잠기며, 위조·다른 교사·학생 표시와 reset 이전 표시는 면제되지 않고, 처음 보는 기기의 TOTP 추측은 이메일 키 상한을 유지 | 통과 | `tests/db/teacher-trusted-device.test.ts::처음 보는 기기에서 5번 틀려 이메일 키가 잠겨도 같은 교사의 신뢰 기기는`<br>`tests/db/teacher-trusted-device.test.ts::신뢰 기기 자기 키 5번 실패는 잠긴다`<br>`tests/db/teacher-trusted-device.test.ts::다른 교사 B의 신뢰 표시로는 A의 이메일 키 잠금을 피할 수 없다`<br>`tests/db/teacher-trusted-device.test.ts::위조된 표시(tag 변조·임의 문자열·교사 id 바꿔치기)는 면제되지 않는다`<br>`tests/db/teacher-trusted-device.test.ts::학생의 신뢰 did(서명 포함)는 교사 면제가 아니다`<br>`tests/db/teacher-trusted-device.test.ts::reset 전에 받은 표시는 새로 설정을 마친 뒤에도 면제되지 않고`<br>`tests/db/teacher-trusted-device.test.ts::비밀번호를 아는 공격자가 처음 보는 기기에서 TOTP를 추측하면 이메일 키가 막는다` |  |
| 11 | "이 기기 기억"을 체크하지 않으면 신뢰 표시를 발급하지 않고(같은 교사의 낡은 표시만 지움) 다른 교사의 표시는 그대로 유지(ADR 0017) | 통과 | `tests/db/teacher-trusted-device.test.ts::체크하지 않으면 표시를 주지 않고 발급 수도 세지 않는다`<br>`tests/db/teacher-trusted-device.test.ts::체크하지 않으면 같은 교사의 표시를 지운다`<br>`tests/db/teacher-trusted-device.test.ts::체크하지 않으면 다른 교사의 표시는 건드리지 않는다`<br>`tests/e2e/teacher-screens.spec.ts::이 기기 기억을 켜고 로그인하면 신뢰 표시 쿠키가 생기고` |  |
| 12 | 재발급 후 구 코드 불가 | 통과 | `tests/db/courses-api.test.ts::재발급: 새 코드를 주고, 구 코드 로그인 실패·구 세션 401·remember 401, 새 코드는 로그인된다`<br>`tests/db/login-reissue-race.test.ts::재발급이 코드를 바꾼 채 커밋 전이면, 구 코드 로그인은 기다렸다가 실패하고`<br>`tests/e2e/admin-courses.spec.ts::재발급·비활성화·강좌 이동`<br>`tests/e2e/security.spec.ts::재발급 후 구 코드 불가` |  |
| 13 | 쿠키 속성 | 통과 | `tests/unit/session-cookie.test.ts::HttpOnly · Secure · SameSite=Lax · Path=/ 이고 Domain은 없다`<br>`tests/db/student-login.test.ts::200 {courseId} + 세션 쿠키(HttpOnly·Secure·SameSite=Lax·Max-Age 12h·Path=/) + did 쿠키`<br>`tests/db/remember.test.ts::remember: true면 응답 remember:true + 쿠키`<br>`tests/db/teacher-trusted-device.test.ts::TOTP 성공 응답에만 쿠키가 붙고 속성은`<br>`tests/e2e/session-cookie.spec.ts::Secure 세션 쿠키가 페이지 fetch에 실려`<br>`tests/e2e/remember.spec.ts::이 기기 기억: 세션 쿠키가 없어도 remember 쿠키로`<br>`tests/e2e/security.spec.ts::쿠키 속성: 학생·교사 세션과 기기 키 쿠키는` | WebKit은 SameSite를 None으로 보고하므로 Lax 단언은 chromium 프로젝트에서만 한다. 서버가 보내는 속성은 db 시험이 고정한다. |
| 14 | 업로드 화이트리스트(확장자+매직바이트)·경로 조작·용량, 파일·그림 응답의 강좌 소속·공개 검사(타 강좌·비공개는 403), 구글 문서 검사의 호스트 고정·리다이렉트 미추적 [2] | [2]단계에서 검증 | `docs/PLAN.md::업로드·마크다운 sanitize` | 업로드는 2단계. 기준은 ADR 0018 3·4절. |
| 15 | 마크다운 sanitize(허용 목록, 원시 HTML 불가, javascript:와 data: 거부)와 해설 비공개 난이도의 solution_md와 그 그림 제외 [2] | [2]단계에서 검증 | `docs/PLAN.md::업로드·마크다운 sanitize` | 마크다운 입력은 2단계. 기준은 ADR 0018 7절. 시험 사례에 `//evil.host/x.png`(스킴 없는 외부 이미지), `https://…`·`data:` 이미지, 다른 문항의 blob id를 넣는다. |
| 16 | 비밀은 .env만(gitleaks) | 통과 | `.github/workflows/ci.yml::gitleaks/gitleaks-action`<br>`.gitignore::.env` | gitleaks CI 잡 결과는 이 PR의 CI에서 확인한다. |
| 17 | DB 포트 비노출 | 통과 | `tests/unit/compose-ports.test.ts::외부 포트는 caddy의 80·443뿐이다` | 서버 실측 절차: docs/deploy-checklist.md 1절. |
| 18 | 백업 암호화·서버 밖 복사 | 통과 | `tests/db/backup-restore.test.ts::백업 파일은 age 암호문이고 평문 SQL·시드 값이 보이지 않는다`<br>`tests/db/backup-restore.test.ts::files 백업 암호문에 원본 파일 이름·내용 바이트가 들어 있지 않다`<br>`tests/unit/backup-scripts.test.ts::성공한 최종 파일 경로들만 인자로 한 번 호출하고`<br>`tests/unit/backup-scripts.test.ts::훅이 실패하면 0이 아닌 코드로 끝나고 오래된 백업을 정리하지 않는다` | 복구 리허설은 5단계(PLAN.md). 실제 외부 복사는 docs/deploy-checklist.md 7번 수동 확인. |
| 19 | 감사 로그 | 통과 | `tests/db/audit.test.ts::행위자·강좌·행위·대상·meta를 기록하고`<br>`tests/db/audit.test.ts::비밀 키가 들어간 meta는 거부하고`<br>`tests/db/student-login.test.ts::실패는 하나씩 남기지 않고, 잠금이 걸리는 순간 한 번만`<br>`tests/db/courses-api.test.ts::audit에는 번호와 개수만 있고 이름·코드는 없다` | 기록하는 쪽만 1단계다. 조회 API(`GET admin/audit`)와 교사 간 감사 기록 격리는 4단계(5번 항목, 3절). |
| 20 | npm audit | 통과 | `.github/workflows/ci.yml::pnpm audit --prod --audit-level=high` | CI audit 잡 결과는 이 PR의 CI에서 확인한다. |
| 21 | 개인정보 컬럼 최소 | 통과 | `tests/db/schema.test.ts::students 열은 허용 목록과 정확히 같다`<br>`tests/db/audit.test.ts::IP를 저장하는 열이 없다` |  |
| 22 | CSP: 응답마다 헤더 1개, 요청마다 다른 nonce, 임베드 허용 목록(frame-src는 유튜브 nocookie·Vimeo·구글 문서 세 호스트뿐, ADR 0019) | 통과 | `tests/e2e/csp.spec.ts::CSP 헤더 1개, 모든 <script>에 같은 nonce, 요청마다 다른 nonce`<br>`tests/unit/csp.test.ts::요청마다 nonce가 다르다`<br>`tests/unit/csp.test.ts::frame-src 허용 목록은 정확히 세 호스트다`<br>`tests/e2e/student-materials.spec.ts::학생: 본문·pdf(canvas)` | 영상 임베드는 외부 SDK 스크립트 없이(iframe postMessage) 동작하고, 외부 스크립트 요청 0·위반 0임을 위 student-materials 시험이 iPad·크롬북에서 확인한다(외부 호스트는 가짜 문서, 실제 재생은 실기기 관문 #57). 근거 ADR 0019 "열어 둔 것"과 #50 이력. |

## 2. 교사 간 격리 대응표

이슈 #11이 1단계에서 검증하라고 나열한 대상이다. db 시험은 라우트와 서비스 함수를 직접 부르고(데이터가 그대로인지까지 본다), `security.spec`은 실제 브라우저의 교사 B 세션으로 같은 요청을 보낸다. 교사 A → B와 B → A 양쪽은 db 시험이 본다. 이 확인은 표 헬퍼 `tests/db/support/isolation.ts`의 `expectOtherTeacherForbidden`(라우트 모듈·메서드·경로·params·본문을 표로 받아, 다른 교사 세션의 요청이 모두 403이고 DB와 감사 기록이 그대로인지 본다)이 맡는다. 2~4단계의 새 교사 라우트도 이 표에 한 줄씩 더한다.

| 대상 | 판정 | 검증 위치 |
| - | - | - |
| 강좌 상세·수정(·삭제) | 통과 | `tests/db/courses-api.test.ts::교사 B가 교사 A의 강좌·명단·학생에 하는 모든 요청은 403이고 데이터는 그대로다`<br>`tests/db/courses-api.test.ts::교사 B의 id로 교사 A의 강좌·명단·학생을 다루는 모든 서비스 함수가 403`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면` |
| 명단 조회 | 통과 | `tests/db/courses-api.test.ts::교사 B가 교사 A의 강좌·명단·학생에 하는 모든 요청은 403이고 데이터는 그대로다`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면` |
| 학생 수정·재발급·이동 | 통과 | `tests/db/courses-api.test.ts::교사 B가 교사 A의 강좌·명단·학생에 하는 모든 요청은 403이고 데이터는 그대로다`<br>`tests/db/courses-api.test.ts::A의 학생을 B의 강좌로 이동하는 것도 403`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면` |
| 일괄 발급(슬롯)·명단 반영(미리보기·확정) | 통과 | `tests/db/courses-api.test.ts::교사 B가 교사 A의 강좌·명단·학생에 하는 모든 요청은 403이고 데이터는 그대로다`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면` |
| 로그인 잠금 확인·해제 | 통과 | `tests/db/login-lock.test.ts::무세션 401, 남의 강좌 403`<br>`tests/e2e/admin-courses.spec.ts::교사 B에게는 교사 A의 강좌가 목록에 없고`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면` |
| 목록 API(강좌 목록·내 정보)에 다른 교사의 데이터가 섞이지 않음 | 통과 | `tests/db/courses-api.test.ts::목록에는 내 강좌만 나오고 다른 교사의 강좌는 섞이지 않는다`<br>`tests/db/me-routes.test.ts::다른 교사의 강좌는 보이지 않는다`<br>`tests/e2e/security.spec.ts::교사 간 격리: 목록 API` |
| 화면: 교사 B 세션으로 A의 강좌 화면 URL을 열면 403 | 통과 | `tests/e2e/admin-courses.spec.ts::교사 B에게는 교사 A의 강좌가 목록에 없고`<br>`tests/e2e/security.spec.ts::교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면` |
| 알림 | [4]단계에서 검증 | `tests/db/student-login.test.ts::같은 학생의 활성 세션이 2개가 되면 담당 교사에게 duplicate_session 알림 1건`<br>`docs/PLAN.md::교사 간 알림 403·목록 혼입 없음` |
| 감사 로그 조회 | [4]단계에서 검증 | `docs/PLAN.md::교사 간 시간표·AI·감사 기록 403` |

알림: 1단계에는 알림을 쌓는 쪽만 있고 조회 API가 없다(담당 교사에게만 쌓이는 것은 위 시험이 확인한다). 조회·읽음 처리 API(`GET admin/notifications`)는 4단계 산출물로 배정했고(조회 조건 `teacherId` + `course: { teacherId }`), 교사 간 알림 403·목록 혼입 없음은 4단계 관문에서 검증한다. 감사 로그 조회(`GET admin/audit`)도 4단계이고, 두 조회 범위는 같은 ADR에서 착수 전에 정한다.

## 3. 뒤 단계에서 검증하는 교사 간 격리 항목

ADR 0014, 이슈 #11. 기능이 1단계에 아직 없으므로 행만 두고, 같은 항목이 docs/PLAN.md의 해당 단계 관문에 들어 있다.

| 항목 | 판정 | 검증 위치 |
| - | - | - |
| 교사 A → 교사 B의 엔트리 403 | [3]단계에서 검증 | `docs/PLAN.md::교사 간 엔트리 403` |
| 교사 A → 교사 B의 시간표·AI 기록 403 | [4]단계에서 검증 | `docs/PLAN.md::교사 간 시간표·AI·감사 기록 403` |
| 교사 A → 교사 B의 감사 기록 403, 강좌 없는 이벤트는 owner만 | [4]단계에서 검증 | `docs/PLAN.md::강좌 없는 이벤트는 owner만` |
| 교사 A가 교사 B의 템플릿을 읽고 복사는 성공, 수정·삭제는 403 | [3]단계에서 검증 | `docs/PLAN.md::템플릿 읽기·복사 허용·수정·삭제 403` |
| 교사 A가 교사 B의 문항·자료를 읽고 복사는 성공, 수정·삭제는 403 | [2]단계에서 검증 | `docs/PLAN.md::교사 간 자료·문항 읽기·복사 허용·수정·삭제 403` |
