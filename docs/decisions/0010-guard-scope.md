# 0010 가드 적용 범위와 정적 검사 (2026-10-29, 개정 2026-10-29)
결정: 절대 규칙 1의 "첫 줄 가드"를 다음과 같이 정한다. 이 ADR이 가드 종류와 예외 목록의 유일한 기준이고, 다른 문서는 개수를 다시 적지 않고 여기를 가리킨다.
- 가드 네 가지(`src/modules/auth/guards.ts`):
  - `requireStudent(courseId?)`: 학생 세션, active 학생, courseId를 주면 소속 강좌 일치.
  - `requireTeacher(courseId?)`: 정식 교사 세션(TOTP 통과, 비활성 아님), courseId를 주면 `course.teacher_id === session.teacherId`(ADR 0014).
  - `requireOwner()`: requireTeacher의 모든 검사 + role owner(ADR 0014).
  - `requireMfaPending()`: 비밀번호만 통과한 교사 세션. `auth/teacher/*` 아래 라우트(totp, setup/start, setup/finish)에서만 쓴다.
  - courseId를 생략하면 역할과 세션 유효성만 본다. 강좌 데이터에 닿는 라우트는 courseId를 반드시 넘긴다. 실패는 무세션·만료·폐기 401, 그 밖(역할 불일치·타 강좌·없는 강좌·형식 오류·비활성)은 같은 403.
- 예외(가드 없이 rate limit·CSRF 검사로 보호하는 세션 이전 라우트), 정확한 경로만: `health`, `auth/student`, `auth/remember`(ADR 0013), `auth/teacher`, `auth/logout`. 로그아웃은 세션이 없어도 쿠키만 지우고 204.
- `GET me`(학생, `requireStudent()`)와 `GET admin/me`(교사, `requireTeacher()`)는 따로 둔다.
- 정적 검사(`tests/unit/api-guards-static.test.ts`)가 강제하는 형태:
  - 대상: `src/app/**/route.{ts,tsx,js,jsx,mts,cts,mjs,cjs}` 전체. `src/pages`·루트 `pages`·루트 `app`은 없어야 한다.
  - 핸들러는 `export const <METHOD> = apiRoute(async (...) => { await <가드>(...); ... })`만. 래퍼가 없으면 가드의 401/403이 500이 된다. `export *`·구조분해 export·`let`/`var`·`export default`·별칭 export 금지.
  - 가드와 `apiRoute`는 지정 모듈(`@/modules/auth/guards`, `@/lib/errors`)에서 원래 이름으로 import된 바인딩만 인정한다(같은 이름의 로컬 선언·별칭·type-only 금지).
  - 가드 인자는 식별자·속성 접근·리터럴·`(await params).x`만. 콜백 매개변수 기본값 금지(본문보다 먼저 실행된다).
  - 경로에 `[courseId]` 세그먼트가 있는 라우트(강좌 id를 받는 동적 세그먼트 이름은 `[courseId]` 하나뿐)의 가드는 `requireTeacher`/`requireStudent`이고, 인자는 그 핸들러의 둘째 매개변수에서 꺼낸 `(await params).courseId`(`{ params }`·`{ params: p }` 구조분해 또는 `(await ctx.params).courseId`)여야 한다. 상수·다른 키·본문 값·인자 없음은 위반이다. 가드 종류도 경로로 고정한다: `api/admin/**`와 `admin/**`(화면 폴더 아래 route handler) 아래는 `requireTeacher`만, 그 밖은 `requireStudent`만. 경로 판정 전에 URL에 나타나지 않는 route group `(x)`와 parallel route `@x` 폴더는 걷어 낸다. 강좌 id 동적 세그먼트는 이름이 `[courseId]`여야 하고(`courses` 바로 뒤의 `[id]`·`[cid]`·catch-all은 위반), 그렇지 않으면 이 규칙이 그 라우트를 알아보지 못한다. 서비스의 소유 검사가 있어도 가드가 강좌를 검사하지 않으면 심층 방어가 한 겹 빠진다(이슈 #29).
  - 예외 라우트도 `apiRoute` 형태를 쓴다.
이유: 로그인 라우트는 세션을 요구할 수 없다. 역할을 둘 다 받는 가드나 옵션 객체를 두면 첫 줄 규칙과 정적 검사가 느슨해진다. TOTP·첫 로그인 설정 라우트도 "비밀번호만 통과한 세션"이라는 조건이 있으므로 예외가 아니라 가드(`requireMfaPending`)로 다룬다.
결과: 새 예외나 새 가드는 이 ADR을 고쳐야만 추가할 수 있다.
이력: 2026-10-29 최초(PR #14) · 같은 날 PR #14 리뷰로 허용 목록을 정확한 경로로, 정적 검사 규칙 추가 · ADR 0013으로 `auth/remember` 추가 · ADR 0014와 복잡도 검토로 `requireOwner`·`requireMfaPending`을 가드로 두고 totp를 예외 목록에서 뺌(본문 통합 개정) · 2026-10-31 `[courseId]` 라우트의 가드 인자 규칙 추가(이슈 #29) · 2026-10-31 `health`도 `apiRoute`로 감싸고 예외 라우트 전부가 이 형태인지 정적 검사에 추가(#35).
대체(2026-11-07): `requireMfaPending`과 정식 교사 세션의 "TOTP 통과" 조건은 ADR 0021로 대체(가드는 `requirePasswordChange`로 바뀜).
