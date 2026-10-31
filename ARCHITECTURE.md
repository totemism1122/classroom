# ARCHITECTURE

기획서 탭 2의 요약. 상세는 원문 참조. 충돌 시 원문이 우선하되, 원문을 고친 뒤 이 파일도 같은 PR에서 고친다.

## 1. 구성
VPS 1대(국내 리전, 2vCPU·4GB·80GB) · Docker Compose 4컨테이너: caddy(HTTPS, 업로드 2GB 제한) · app(Next.js 화면+API) · db(PostgreSQL 16) · worker(Node + LibreOffice headless; ffmpeg 예비). 외부 호출은 Claude API(서버 전용)뿐. 영상은 외부 링크 임베드.
파일 변환은 pg-boss 큐 → worker → 파일 볼륨 + DB 상태.

## 2. 역할
학생: 개별코드 로그인, 소속 강좌 자료·문항 열람, 본인 포트폴리오·수행평가 작성(오픈 시간 내), AI 질문.
교사(teacher): 자기 강좌를 운영한다. 학생 데이터(명단·엔트리·메모·열람 기록·시간표·AI 기록·감사 로그)는 내 강좌 것만 본다. 템플릿·문항·자료는 공유 라이브러리로 모든 교사가 읽고 내 강좌로 복사할 수 있으며, 원본 수정·삭제는 소유 교사만 한다. 교사(owner): teacher 권한 + 교사 계정 관리(동료 교사 초대·임시 비밀번호 재발급·비활성화), 학년도 생성, 전역 AI 설정. owner도 남의 강좌 학생 데이터에는 접근하지 않는다(ADR 0014). 교사 계정은 비밀번호+TOTP, 자동 로그인 없음, 첫 로그인 때 비밀번호 변경과 TOTP 등록.

## 3. 데이터 모델 (소유자 = student_id, 단계별 마이그레이션 — 1단계 보강은 ADR 0009)
teachers(email, password_hash, totp_secret_enc, totp_pending_secret_enc, role owner·teacher, must_change_password, temp_password_expires_at, disabled_at) · school_years(year, read_only) · courses(year, subject, grade, class_no, teacher, remember_enabled) · students(course_id, number, name nullable, code_hash unique, code_issued_at, status) · sessions(token_hash, student|teacher, mfa_pending) · remember_tokens(selector, validator_hash, prev_validator_hash, device_label, expires_at, hard_expires_at, revoked_at; 학생당 3) · login_attempts(key, fail_count, locked_until) · notifications(teacher, kind, read_at) · materials(course_id, copied_from_id) · material_files(kind: pdf·hwp·docx·xlsx·video_link·gdoc_link·video·other, external_url, preview_path, status) · units(course_id, copied_from_id) · problems(copied_from_id, difficulty low·mid·high, body_md, answer_md, solution_md) · problem_views · sheet_templates(course_id, copied_from_id, mode: assessment 기본·portfolio, schema_json, version) · sheet_entries(template, student, data_json, status empty·draft·submitted·graded, score) · sheet_entry_versions(최근 50) · entry_attachments · cell_notes(entry, cell_ref, teacher, body) · access_windows(weekday, starts, ends) · access_overrides(on_date, mode) · manual_opens(until) · ai_settings(course: enabled, daily_limit_per_student=30, extra_prompt; 전역: monthly_budget_usd=90, school_days_json) · ai_threads · ai_messages(tokens, cost_usd) · audit_log · jobs(pg-boss).

### 시트 템플릿 schema_json
```json
{ "version": 1, "mode": "assessment", "layout": "rows", "rowMode": "fixed", "rowCount": 5,
  "columns": [
    { "key": "date", "label": "날짜", "type": "date", "width": 110 },
    { "key": "problem", "label": "문항", "type": "problem_ref", "width": 260 },
    { "key": "attempt", "label": "나의 풀이", "type": "long_text", "width": 320, "required": true },
    { "key": "result", "label": "결과", "type": "select", "options": ["정답", "오답", "미완"] },
    { "key": "photo", "label": "풀이 사진", "type": "image", "maxCount": 1 },
    { "key": "score", "label": "점수", "type": "number", "teacherOnly": true, "min": 0, "max": 10 },
    { "key": "feedback", "label": "교사 의견", "type": "long_text", "teacherOnly": true } ],
  "export": { "sheetName": "수행평가", "includeTeacherColumns": true } }
```
type: text · long_text · number · date · select · checkbox · image · problem_ref · (formula 2학기). mode=portfolio면 problem_ref·AI 패널·제출 없는 누적 작성이 켜지고 학생 화면 포트폴리오 탭에 노출. 열 삭제는 숨김 처리(데이터 보존), 템플릿 수정 시 version 증가·key 기준 병합.

## 4. 모듈 요약
- auth: 코드 8자(대문자+숫자, 0·O·1·I·L 제외) CSPRNG → 결정적 Argon2id(고정 salt + CODE_PEPPER, code_hash 색인 조회, ADR 0008). 명단 화면에 코드 일부도 표시하지 않음. 학생 로그인 rate limit은 기기 키 + IP 상한 + 신뢰 기기(ADR 0012), 자동 로그인은 remember 토큰(ADR 0013). 세션 쿠키 HttpOnly·Secure·SameSite=Lax 12h. 실패 5회/15분 잠금(학생: 기기 키 5회 + IP 15분 200회, 해시 전 잠금 확인, ADR 0012). 재발급 시 구 코드·세션·remember 토큰 전부 폐기. remember: 30일, 사용 시 validator 회전, 절대 만료 90일, 구 validator 재사용 = 도난 → 전체 폐기 + 교사 알림. 강좌별 ON/OFF. 교사: 이메일·비밀번호 → TOTP. 교사 잠금은 이메일 키 5회/15분이 기본이고(비밀번호·TOTP 실패 합산, 선차감), 정식 로그인을 마친 기기에 주는 교사 전용 신뢰 쿠키(`__Host-classroom_tdev`, 교사·TOTP 등록 세대에 서명으로 묶임, 90일, TOTP·첫 로그인 설정 화면의 "이 기기 기억" 체크박스(기본 해제, 본문 `trustDevice`)를 켰을 때만 발급)가 있으면 이메일 키 대신 교사+기기 키 5회/15분으로 센다(이메일만 아는 사람의 15분 반복 잠금 완화, ADR 0017). 초대된 교사는 임시 비밀번호(7일) → 첫 로그인에서 비밀번호 변경 + TOTP 등록(ADR 0014).
- 화면(ADR 0015): 보호 페이지와 그 레이아웃은 첫 줄에서 requireStudentPage(courseId)/requireTeacherPage()(modules/auth/page-guards.ts, 가드는 그대로 호출하고 401·403만 /login·/admin/login 리다이렉트로 바꿈). 학생 로그인 화면은 열릴 때 POST auth/remember를 먼저 부르고, 자동 로그인되면 강좌 홈에 "○번 학생으로 들어왔습니다 · 내가 아니에요" 안내. 교사 첫 로그인(next:setup)은 새 비밀번호 + QR(클라이언트 렌더, URI는 화면 상태에만) + 6자리. 공통 셸(components/shell): 사이드바 240/64px, 선택은 localStorage "classroom.sidebar", 767px 이하 서랍.
- 관리자 화면(ADR 0016): /admin/courses(학년도·강좌), /admin/courses/:courseId/students(명단·슬롯 발급·명단 미리보기→확정·재발급·이동·상태), /admin/teachers(owner 전용). 화면 가드는 requireCoursePage(courseId)·requireOwnerPage()로 교사 세션이 아니면 로그인으로, 남의 강좌·owner 아님은 403 안내 화면(forbidden())으로 보낸다. 발급·재발급·명단 확정 응답의 평문 코드와 교사 초대·재발급의 임시 비밀번호는 응답을 받은 화면의 메모리에만 두고(저장소·URL·서버 저장 금지, 새로고침하면 사라짐, 이탈 경고) 인쇄용 쪽지는 브라우저 인쇄로만 PDF가 된다. 학생 로그인 IP 잠금은 교사가 자기 네트워크 것만 확인·해제하고(교사별 시간당 3번, 넘으면 429) audit에 남긴다(기기 잠금·최근 잠금 목록 없음).
- 교사 간 격리(ADR 0014): 강좌 소속 데이터의 소유 기준은 courses.teacher_id. requireTeacher(courseId)는 course.teacher_id === session.teacherId를 검사(불일치 403). 학생 데이터는 예외 없이 내 강좌만, 강좌 id 없는 목록 조회도 내 강좌로 한정. 공유 라이브러리(템플릿·소단원·문항·자료): GET admin/library?kind=templates|units|materials로 모든 교사가 읽고, POST admin/courses/:courseId/library-copy로 내 강좌에 사본(copied_from_id 기록, 동기화 없음, 사본은 내 강좌 안에서 완결 — 다른 강좌 문항 참조는 함께 복사, 자료 파일은 참조 공유). 원본 수정·삭제는 /api/admin/courses/:courseId/... 아래 API로만, 소유 교사만. owner 전용 라우트는 requireOwner().
- courses: 명단 업로드(번호·이름) 또는 인원 수만으로 번호 슬롯 선발급 → 출석부 확정 후 번호로 이름 매칭(코드 불변). 강좌 배정·이동은 명단에서 교사가(내 강좌끼리만; 이동·비활성·재발급은 그 학생의 세션·remember를 폐기). 명단 반영은 미리보기(쓰기 없음)와 확정을 나누고, 명단에 없는 번호는 보고만 한다. 읽기 전용 학년도의 강좌·명단은 생성·이름 변경·명단 반영·이동·자동 로그인 켜기를 409로 막되, 비활성화·코드 재발급·강좌의 자동 로그인 끄기(PATCH `rememberEnabled:false` 하나만 담긴 요청)는 허용한다(접근을 끊는 수단은 막지 않는다. 끄기에 다른 필드가 섞이면 부분 적용 없이 409). 끄기는 읽기 전용 여부와 무관하게 같은 트랜잭션에서 그 강좌 학생들의 remember 토큰을 모두 폐기하므로, 다시 켜도 옛 쿠키는 되살아나지 않는다(이미 열린 학생 세션은 끊지 않고 수명 12시간 그대로). 평문 코드는 발급·재발급·명단 확정 응답에만 있고, audit에는 번호·개수만 남긴다(이름 없음).
- materials: 업로드(pdf·hwp·docx·xlsx, 50MB) → 변환 큐(docx·xlsx→pdf). hwp는 다운로드 + 교사 pdf 병행 안내. gdoc_link: 문서 ID 추출 → /preview iframe, 공개 설정 HEAD 검사. video_link: 유튜브·Vimeo ID → 임베드. 파일 응답은 소속 검사 후 Range 스트리밍.
- problems: 소단원 × 난이도 4~5문항, 마크다운+KaTeX+그림. 캡처 억제: user-select none, 우클릭·복사·인쇄 차단, visibilitychange 흐림, 반투명 워터마크(번호·이름·시각, 10%), 1문항씩 표시, 그림은 canvas, 열람 로그.
- sheets: 템플릿 편집기(열·유형·옵션·필수·teacherOnly·행 모드·미리보기·버전·복제), 학생 그리드(열 머리글 고정, 유형별 입력기, 활성 셀 상단 스크롤), 자동 저장 2초/셀 이탈(PATCH 변경 셀만, If-Match 버전, 409 병합), IndexedDB 오프라인 보관, 제출(assessment만), xlsx 내보내기(템플릿당 시트 1장 또는 학생별, 교사 열 포함 옵션, 이미지는 링크+zip, 메모는 셀 주석), problem_ref 모달.
- access: isOpen = manual_opens 유효 → open; overrides 해당일 → 그 값; 아니면 access_windows. 종료 1분 전 경고, 종료 시 마지막 저장 보존.
- 열람 모드: 교사가 명단에서 학생 클릭 → 학생 화면과 같은 컴포넌트를 viewer=teacher로. teacherOnly 열만 편집, 학생 셀은 cell_notes만. 집계 보기(학생×열, 정렬·필터·일괄 점수·xlsx).
- ai: POST /api/ai/ask → 세션·오픈·학생 일일 30회·일일 전체 상한·월 예산 검사 → 시스템 프롬프트(고정 지침+교사 지침, 캐시) + 문항·답안·최근 4턴 → Haiku 5.5 스트리밍(SSE) → ai_messages 기록. 지침: 정답·최종 수치 금지, 맞는 부분 짚고 다음 한 걸음만 질문, 과목 외 거절, 한국어 3~5문장. 80%에서 교사 알림, 100% 자동 OFF. 이름·번호는 전송하지 않음.

## 5. API (전부 /api, 오류 {error:{code,message}}, S=학생 본인, T=담당 교사, ⏱=시간대 검사. 가드 종류·예외 목록은 ADR 0010)
POST auth/student · POST auth/remember(ADR 0013) · POST auth/teacher, auth/teacher/totp(선택 `trustDevice: boolean`, ADR 0017) · POST auth/logout · GET me(S) · GET admin/me(T) · GET courses/:id/materials · GET files/:id · admin/courses/:courseId/materials CRUD(T) · GET courses/:id/units, units/:id/problems · POST problems/:id/view(S) · admin/courses/:courseId/units, …/problems CRUD(T) · GET courses/:id/templates · GET entries/mine ⏱(S) · PATCH entries/:id ⏱(S·T) · POST entries/:id/submit ⏱(S) · POST entries/:id/attachments ⏱ · POST entries/:id/notes(T) · GET admin/courses/:courseId/templates/:id/entries(T) · GET …/templates/:id/export.xlsx(T) · admin/courses/:courseId/templates CRUD(T) · GET admin/library?kind=templates|units|materials(모든 교사, 읽기) · POST admin/courses/:courseId/library-copy(T) · GET admin/school-years(T) · POST·PATCH admin/school-years(owner) · admin/courses CRUD(T, 내 강좌만) · admin/courses/:courseId/students 목록·추가·수정(이름·번호·상태)(T, 하드 삭제 없음: 학생을 빼는 방법은 inactive뿐, ADR 0009) · POST …/students/slots(인원 수로 선발급)·…/students/roster?mode=preview|apply(명단 반영: 붙여넣기 JSON {text} 또는 xlsx 바이트, 1MB, 미리보기 후 확정)(T) · POST …/students/:id/reissue·…/students/:id/move(T, 대상 강좌도 소유 검사) · GET admin/courses/:courseId/login-lock · POST …/login-lock/release(T, 요청한 교사 접속 IP의 학생 로그인 IP 잠금만, ADR 0016) · POST·GET admin/teachers, POST admin/teachers/:id/reset·disable(owner, requireOwner) · POST auth/teacher/setup/start·finish(첫 로그인, ADR 0014, finish도 선택 `trustDevice`) · admin/courses/:courseId/access CRUD(T) · GET access/:courseId · POST ai/ask ⏱(S) · GET ai/threads/mine(S) · admin/courses/:courseId/ai/settings, …/ai/threads(T) · admin/ai/global(owner) · GET admin/audit(T) · GET health.

## 6. 디자인 토큰
접이식 좌측 사이드바(펼침 240px·접힘 64px 레일, 상태 기억, 그리드 진입 시 자동 접기, ≤767px는 햄버거 서랍). 분기점 768·1024.
색: 바탕 #FFFFFF · 보조 바탕 #F5F7FB · 선 #D5DBEA · 진한 선 #B9C3DB · 글 #1F2328 · 보조 글 #5B6168 · 강조 #115E59(hover #0F766E, 연한 배경 #E6F4F1) · 성공 #15803D · 경고 #B45309 · 오류 #B91C1C.
글꼴 Pretendard 자체 호스팅, 본문 16/1.6, 셀 15, 머리글 13/600, 코드 JetBrains Mono. 간격 4px 배수, 터치 44px, 행 44px, 모서리 8px, 본문 최대 폭 maxWidth reading 720px(768~1023px)·page 1200px(1024px~). 다크 모드 미지원(토큰만 분리). 아이콘 Lucide, 글자 병기.

## 7. 보안 점검표 (1단계 관문. [n] 표시 항목은 기능이 생기는 n단계 관문에서 검증)
타 학생 데이터 403 · 타 강좌 403 · 교사 B가 교사 A의 강좌 URL을 열면 로그인이 아닌 403 화면(화면 가드, ADR 0016) · 학생 로그인 IP 잠금 해제는 교사별 시간당 3번 상한(넘으면 429, ADR 0016) · 교사 간 격리: 교사 A → 교사 B의 학생 403(엔트리 [3]·시간표·AI 기록 [4]) · 교사 A가 교사 B의 템플릿 [3]·문항·자료 [2]를 읽고 복사는 되지만 수정·삭제 403 · 시간 외 423 [4] · admin 라우트 학생 403/무세션 401 · 코드 연속 실패 시 429(처음 쓰는 기기는 실패 6번 뒤 7번째 시도, ADR 0012) · 교사 신뢰 기기: 처음 보는 기기가 이메일 키를 잠가도 같은 교사의 신뢰 기기는 로그인되고, 신뢰 기기 자기 키 5회 실패는 잠기며, 위조·다른 교사·학생 표시와 reset 이전 표시는 면제되지 않고, 처음 보는 기기의 TOTP 추측은 이메일 키 상한을 유지(ADR 0017) · 재발급 후 구 코드 불가 · 쿠키 속성 · 업로드 화이트리스트·경로 조작·용량 [2] · 마크다운 sanitize [2] · 비밀은 .env만(gitleaks) · DB 포트 비노출 · 백업 암호화·서버 밖 복사 · 감사 로그 · npm audit · 개인정보 컬럼 최소. 배포 점검·백업/복구 절차: docs/deploy-checklist.md (scripts/backup.sh, restore.sh).
