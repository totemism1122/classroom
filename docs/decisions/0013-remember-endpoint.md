# 0013 remember 사용 경로와 회전 경쟁 처리 (2026-10-29)
결정: ADR 0006의 remember 토큰을 다음과 같이 구현한다.
- 쿠키 `__Host-classroom_remember` = `<selector>.<validator>`(selector 16바이트, validator 32바이트, base64url). HttpOnly·Secure·SameSite=Lax·Path=/, Max-Age는 expires_at까지. DB에는 selector와 SHA-256(validator)만 둔다.
- 발급: `POST /api/auth/student` 본문의 `remember: true`이고 학생의 강좌가 remember_enabled일 때만 준다. 강좌가 OFF면 로그인은 성공하고 remember 쿠키만 주지 않는다(응답 `remember: false`). 학생당 유효 토큰이 이미 3개면 가장 오래 쓰지 않은 것(last_used_at, 없으면 발급 시각 = hard_expires_at − 90일)을 폐기한다.
- 사용: 세션이 없는 화면이 `POST /api/auth/remember`를 부른다(학생 로그인 화면이 열릴 때). 이 라우트는 ADR 0010 가드 예외 목록에 추가하는 여섯 번째 경로다. 처리: CSRF·본문 검사(ADR 0012와 같음) → selector 조회 → 폐기·만료(expires_at, hard_expires_at)·학생 inactive·강좌 OFF면 401 + remember 쿠키 삭제 → validator 일치면 회전(새 validator, prev_validator_hash ← 이전 값, last_used_at ← now, expires_at ← min(now + 30일, hard_expires_at)) 후 새 세션 발급, 200 `{ courseId }`.
- 도난 감지: selector는 맞는데 validator가 현재 값이 아니면 재사용이다(직전 값이든, 더 오래된 값이든, 아예 틀린 값이든). selector는 쿠키 안에서 validator와 함께만 다니므로 "selector만 아는 사람"은 위협으로 보지 않는다. 단, 마지막 회전(last_used_at) 뒤 30초 안이면 같은 기기의 동시 요청(탭 여러 개)으로 본다: 직전 값이면 트랜잭션 안에서 토큰을 다시 읽어 아직 폐기되지 않았음을 확인한 뒤 회전하지 않은 채 세션만 발급하고 remember 쿠키는 내려주지 않는다(브라우저에는 먼저 끝난 요청이 준 새 쿠키가 남는다). 직전 값도 아니면 401만 돌려주고 쿠키 삭제는 내려주지 않는다(늦게 도착한 응답이 최신 쿠키를 지우지 않게). 30초가 지난 재사용은 도난으로 보고 그 학생의 remember 토큰 전부와 세션 전부를 폐기하고, 담당 교사에게 `remember_reuse` 알림, audit `student.remember.reuse`를 남긴다. 공격자가 훔친 값으로 먼저 여러 번 회전해도, 피해자 기기가 옛 값을 내미는 순간 드러난다.
- 알려진 오탐: 회전이 커밋된 뒤 응답이 브라우저에 닿지 못하면(네트워크 유실, 로그인 화면이 열리며 보낸 요청이 화면 이동·iPad 잠자기·탭 닫기로 중단) 브라우저에는 옛 값이 남는다. 30초 안의 재시도는 세션만 받는다. 다음 사용 때 도난으로 판정되어 그 학생의 모든 기기가 해제된다. 드물고 안전한 쪽(재로그인 필요)으로 실패하므로 수용한다. 유예 경로에서 새 토큰을 따로 발급하면 30초 안에 도난 쿠키를 쓴 공격자도 별개의 영구 토큰을 얻게 되므로 하지 않는다.
- 코드 로그인 성공 시 요청에 실려 온 remember 쿠키는(validator가 맞으면) 같은 트랜잭션에서 폐기하고, 새로 발급하지 않으면 쿠키 삭제를 내려준다. 공용 기기에서 다른 학생의 remember가 남아 세션 만료 뒤 되살아나는 것을 막는다.
- 잠금: remember 발급의 학생 행 잠금은 `FOR NO KEY UPDATE`를 쓴다(세션·알림 INSERT의 외래키 KEY SHARE와 충돌해 교착이 나지 않게). 모든 트랜잭션은 remember 토큰 행을 세션 행보다 먼저 잠근다(회전·유예·도난·코드 로그인·로그아웃 공통). 공용 기기 두 대에서 서로 상대 학생의 remember가 남은 채 동시에 `remember: true`로 로그인하고 두 학생이 모두 3기기 한도에 걸린 경우에만 이론상 교차 대기가 생길 수 있다. PostgreSQL이 교착을 감지해 한쪽이 500으로 끝나며 보안 영향은 없어 수용한다. 전체 잠금 순서는 강좌(id 순) → 학생 행(NO KEY UPDATE) → remember 토큰 → 세션 → 학생의 key 열 UPDATE(FOR UPDATE)다. 학생 코드 로그인·코드 재발급·비활성화·이동은 학생 행을 가장 먼저 잠그고(로그인은 첫 문장에서 code_hash·status를 다시 확인한다), 회전·유예·도난·로그아웃은 학생 행을 잡지 않고 토큰 → 세션 순서만 지킨다. 세션·알림 INSERT의 외래키 KEY SHARE는 NO KEY UPDATE와 호환되므로 학생 행을 잡은 쪽을 기다리게 하지 않는다.
- 로그아웃은 그 기기의 remember 토큰도 폐기하고 쿠키를 지운다.
- 교사 세션에는 발급하지 않는다. selector·validator 추측은 2^128 이상이라 별도 rate limit을 두지 않는다.
이유: 세션 재발급을 가드 안에서 몰래 하면 모든 라우트가 쿠키를 써야 하고, 첫 줄 가드 규칙(ADR 0010)이 흐려진다. 회전 방식은 동시 요청 하나로 정상 학생의 모든 기기를 폐기할 수 있어 짧은 유예가 필요하다. 한계: 정상 회전 직후 30초 안에 도난한 직전 값을 한 번만 쓰고 다시 쓰지 않는 공격자는 12시간 세션 하나를 얻고 감지되지 않는다. 그 값을 30초 뒤에 다시 쓰면 드러난다.
결과: ADR 0010 허용 목록에 `auth/remember`를 더한다(목록은 ADR 0010 참조). 코드 재발급(#7)은 remember 토큰을 전부 폐기한다. 스키마 변경은 없다.
- 보존(이슈 216): 만료 또는 폐기한 지 30일이 지난 `remember_tokens`·`sessions` 행은 보존 정리 잡이 지운다(ADR 0023 4절). 재사용 감지는 폐기·만료가 아닌 토큰에만 하므로 달라지지 않는다. 지워진 selector는 같은 401과 쿠키 삭제를 받는다.

이력: 2026-10-29 최초 · 이슈 #7 리뷰로 잠금 순서를 학생 행부터 한 줄로 정리(로그인·재발급 경합 차단).
