# 0013 remember 사용 경로와 회전 경쟁 처리 (2026-10-29)
결정: ADR 0006의 remember 토큰을 다음과 같이 구현한다.
- 쿠키 `__Host-classroom_remember` = `<selector>.<validator>`(selector 16바이트, validator 32바이트, base64url). HttpOnly·Secure·SameSite=Lax·Path=/, Max-Age는 expires_at까지. DB에는 selector와 SHA-256(validator)만 둔다.
- 발급: `POST /api/auth/student` 본문의 `remember: true`이고 학생의 강좌가 remember_enabled일 때만 준다. 강좌가 OFF면 로그인은 성공하고 remember 쿠키만 주지 않는다(응답 `remember: false`). 학생당 유효 토큰이 이미 3개면 가장 오래 쓰지 않은 것(last_used_at, 없으면 발급 시각 = hard_expires_at − 90일)을 폐기한다.
- 사용: 세션이 없는 화면이 `POST /api/auth/remember`를 부른다(학생 로그인 화면이 열릴 때). 이 라우트는 ADR 0010 가드 예외 목록에 추가하는 여섯 번째 경로다. 처리: CSRF·본문 검사(ADR 0012와 같음) → selector 조회 → 폐기·만료(expires_at, hard_expires_at)·학생 inactive·강좌 OFF면 401 + remember 쿠키 삭제 → validator 일치면 회전(새 validator, prev_validator_hash ← 이전 값, last_used_at ← now, expires_at ← min(now + 30일, hard_expires_at)) 후 새 세션 발급, 200 `{ courseId }`.
- 도난 감지: validator가 prev_validator_hash와 같으면 재사용이다. 단, 마지막 회전(last_used_at) 뒤 30초 안이면 같은 기기의 동시 요청(탭 두 개, 네트워크 재시도)으로 보고, 회전하지 않은 채 세션만 발급하고 remember 쿠키는 내려주지 않는다(브라우저에는 먼저 끝난 요청이 준 새 쿠키가 남는다). 30초가 지난 재사용은 도난으로 보고 그 학생의 remember 토큰 전부와 세션 전부를 폐기하고, 담당 교사에게 `remember_reuse` 알림, audit `student.remember.reuse`를 남긴다. validator가 어느 쪽과도 맞지 않으면 401(토큰은 그대로 둔다. selector만 아는 사람이 남의 토큰을 지우지 못하게).
- 로그아웃은 그 기기의 remember 토큰도 폐기하고 쿠키를 지운다.
- 교사 세션에는 발급하지 않는다. selector·validator 추측은 2^128 이상이라 별도 rate limit을 두지 않는다.
이유: 세션 재발급을 가드 안에서 몰래 하면 모든 라우트가 쿠키를 써야 하고, 첫 줄 가드 규칙(ADR 0010)이 흐려진다. 회전 방식은 동시 요청 하나로 정상 학생의 모든 기기를 폐기할 수 있어 짧은 유예가 필요하다. 30초 유예 동안 도난 쿠키를 함께 쓰는 공격은 감지되지 않지만, 그 공격자는 같은 30초 안에 이미 회전된 정상 쿠키보다 앞서야 하고 다음 회전에서 드러난다.
결과: ADR 0010 허용 목록은 여섯 개(`health`, `auth/student`, `auth/remember`, `auth/teacher`, `auth/teacher/totp`, `auth/logout`). 코드 재발급(#7)은 remember 토큰을 전부 폐기한다. 스키마 변경은 없다.
