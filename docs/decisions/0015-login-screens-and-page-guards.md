# 0015 로그인 화면, 화면(서버 컴포넌트) 가드, 공통 셸 (2026-10-30)
결정: 이슈 #8의 화면은 기존 API(스키마·API 변경 없음) 위에서 다음 규칙으로 만든다.
- 화면 가드: 보호 페이지(`/courses/[courseId]`, `/admin`)와 그 레이아웃은 `src/modules/auth/page-guards.ts`의 `requireStudentPage(courseId)` / `requireTeacherPage()`를 첫 줄에서 부른다. 이 둘은 `requireStudent`/`requireTeacher`(ADR 0010)를 그대로 호출하고, 가드가 던진 `HttpError`(401·403)만 `/login`·`/admin/login` 리다이렉트로 바꾼다. 다른 오류(DB 장애 등)는 그대로 던진다. 레이아웃과 페이지는 서로 독립적으로 렌더되므로 각자 호출해야 하며(레이아웃의 가드는 페이지를 보호하지 않는다), 같은 요청 안의 중복 조회는 `React.cache`로 합친다. 화면에서 읽는 본인 정보도 가드가 돌려준 studentId·teacherId 조건으로만 조회한다(절대 규칙 2). API 라우트의 정적 검사(`tests/unit/api-guards-static.test.ts`)는 그대로다.
- 학생 로그인 화면은 열릴 때 `POST /api/auth/remember`를 먼저 부른다(ADR 0013). 성공하면 `/courses/<id>?notice=auto-login`으로 가고, 그 페이지가 "○번 학생으로 들어왔습니다 · 내가 아니에요"를 보여 준다("내가 아니에요"와 "다른 학생으로 로그인"은 먼저 `POST /api/auth/logout`으로 이 기기의 remember를 폐기한다). 코드 로그인에서 "이 기기 기억"을 골랐는데 응답이 `remember:false`면 `?notice=remember-off`로 안내한다. 안내 종류는 서버가 허용 목록으로만 고른다.
- 코드 입력은 대문자 표시, 공백·하이픈 무시, 8자 제한을 클라이언트에서 한다. 형식이 틀린 코드(0·O·1·I·L 포함, 8자 미만)는 서버가 실패 횟수에 세므로(ADR 0012) 보내기 전에 화면에서 막는다. 규칙은 서버와 같은 `src/modules/auth/code-format.ts`(서버 전용 의존 없음)를 쓴다. 자동 제출은 하지 않는다: "이 기기 기억"을 코드 입력 뒤에 체크하는 학생의 선택이 무시되기 때문이다.
- 교사 첫 로그인(`next:"setup"`)의 QR은 클라이언트(uqr, MIT, 의존성 없음)에서 그린다. otpauth URI(TOTP 비밀 포함)는 컴포넌트 상태에만 두고 저장소·URL·외부 서비스로 내보내지 않는다.
- 사이드바 접힘 선택은 localStorage `classroom.sidebar`에 기억하고, 저장소가 막혀 있어도 던지지 않는다(이 탭에서는 값 유지). 선택이 없으면 폭이 정한다(1024px 이상 펼침, 768~1023px 접힘, 767px 이하 서랍). 선택이 없을 때의 폭 차이는 CSS 분기점이 정해 서버 렌더와 첫 화면이 같다.
- 글꼴: Pretendard 가변(SIL OFL 1.1)을 npm 패키지 `pretendard@1.3.9`의 dynamic-subset woff2로 자체 호스팅한다(빌드가 앱과 함께 내보낸다, 외부 CDN 없음). 아이콘은 `lucide-react@1.65.0`, QR은 `uqr@0.1.3`. 모두 정확한 버전으로 고정한다.
- E2E 앱 서버는 운영과 같은 standalone 런타임(`node .next/standalone/server.js`, `.next/static`·`public` 복사 포함)으로 띄운다(이슈 #8 검토 결과).
이유: 화면이 API 가드를 거치지 않고 데이터를 읽는 경로가 생기므로, 화면용 가드 래퍼를 한 곳에 두고 같은 가드를 쓰게 해 우회를 막는다. 공용 기기에서 이전 학생으로 자동 로그인되는 위험(ADR 0013)은 화면에서 눈에 띄는 안내와 한 번에 끝나는 되돌리기로 줄인다. 운영 이미지와 E2E의 런타임이 다르면 standalone 추적이 놓친 파일(네이티브 모듈, 폰트 등)을 운영에서야 발견한다.
결과: 새 보호 화면은 `requireStudentPage`/`requireTeacherPage`로 시작한다. 시트 그리드 진입 시 사이드바 자동 접기(디자인 제안서)는 그리드 단계에서 `writeSidebarPref`를 쓴다.
이력: 2026-10-30 최초(이슈 #8).
