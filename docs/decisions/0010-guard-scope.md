# 0010 가드 적용 범위: 세션 이전 라우트와 me 분리 (2026-10-29)
결정: 절대 규칙 1(첫 줄 `requireStudent`/`requireTeacher`)의 대상은 세션을 전제로 하는 모든 라우트다. 세션이 생기기 전 단계인 `auth/*`(로그인·TOTP·로그아웃)와 `health`만 예외로 두고, 이들은 가드 대신 rate limit을 건다. 예외 목록은 정적 테스트의 허용 목록으로 고정한다. 학생·교사 겸용이던 `GET me`는 `GET me`(S, `requireStudent()`)와 `GET admin/me`(T, `requireTeacher()`)로 나눈다. 두 가드는 courseId를 생략할 수 있고, 생략하면 역할과 세션 유효성만 검사한다. 강좌 데이터에 닿는 라우트는 courseId를 반드시 넘긴다.
이유: 로그인 라우트는 세션을 요구할 수 없다. 역할을 둘 다 받는 가드를 따로 만들면 첫 줄 규칙이 흐려지고, 정적 검사도 "어느 가드든 하나"로 느슨해진다.
결과: 새 예외는 이 ADR을 고쳐야만 추가할 수 있다. `auth/logout`은 세션이 없어도 쿠키만 지우고 204를 돌려준다.
보강(2026-10-29, PR #14 리뷰): 허용 목록은 `auth/*` 패턴이 아니라 정확한 경로 다섯 개다 — `health`, `auth/student`, `auth/teacher`, `auth/teacher/totp`, `auth/logout`. 가드 호출은 `export const X = apiRoute(async () => { await requireX(...); ... })` 형태만 인정하고(래퍼가 없으면 가드의 401/403이 500이 된다), 가드와 `apiRoute`는 지정 모듈에서 원래 이름으로 import된 것만 인정한다. 정적 검사는 `src/app/**/route.*` 전체를 본다. `auth/teacher/totp`는 `requireMfaPending()`으로 비밀번호만 통과한 교사 세션을 확인한다.
보강(2026-10-29, ADR 0013): 허용 목록에 `auth/remember`를 더해 여섯 개가 된다.
