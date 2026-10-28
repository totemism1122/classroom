# 0012 학생 로그인 rate limit: 기기 키 + IP 상한 (2026-10-29)
결정: 학생 로그인(`POST /api/auth/student`)의 실패 제한은 두 층으로 둔다.
- 기기 키: `__Host-classroom_did` 쿠키(랜덤 16바이트, HttpOnly·Secure·SameSite=Lax, 1년). 없으면 로그인 응답에서 새로 준다. 기기 키 기준 실패 5회면 15분 잠금 → 잠긴 동안 429(`Retry-After`). 성공하면 그 기기 키의 실패 기록을 지운다.
- IP 상한: 같은 IP에서 15분 고정 창 안에 실패 200회면 15분 잠금. 학교 와이파이는 NAT라 반 전체가 IP 하나를 쓰므로 상한을 높게 잡는다. IP는 Caddy가 붙인 `X-Forwarded-For`의 맨 오른쪽 값을 쓴다(app 포트는 외부에 노출하지 않는다).
- login_attempts.key = HMAC-SHA256(SESSION_SECRET, "student:did:<did>" 또는 "student:ip:<ip>"). IP·기기 키 원문은 저장하지 않는다. did 쿠키 없이 온 요청은 기기 키 행을 만들지 않고 IP 행만 갱신해, 쿠키를 버리는 공격이 행을 무한히 늘리지 못하게 한다.
- 순서: Origin 검사(있으면 사이트와 같아야 함)와 JSON 본문 검사 → 잠금 확인 → 형식 검사(`isWellFormedCode`, 형식이 틀리면 해시 없이 실패로 센다) → Argon2id 해시(프로세스 안 동시 실행 4개, 대기 50개 초과 시 503 + `Retry-After`) → code_hash 조회 → active 학생만 성공.
- 실패 응답은 원인을 구분하지 않는다(401 `invalid_code`). 잠금은 429 `too_many_attempts`.
- 성공하면 요청에 실려 온 기존 세션을 폐기하고 새 세션을 발급한다(세션 고정 방지). audit_log에 `student.login`(meta: user-agent 요약). 같은 학생의 활성 세션이 2개 이상이면, 읽지 않은 같은 종류의 알림이 없을 때만 담당 교사에게 `duplicate_session` 알림을 남긴다.
- 실패는 하나씩 audit에 남기지 않는다. 잠금이 걸릴 때만 `student.login.locked`(meta: scope = device·ip)로 남기고, 입력값은 어디에도 싣지 않는다.
이유: IP 단독 5회 잠금은 한 학생의 오타로 반 전체를 막는다. 코드는 31^8 공간이고 학생은 수백 명이라 시도 1회의 성공 확률이 약 3.5×10^-10이다. IP당 15분 200회면 하루 2만 회 미만이라 무차별 대입이 성립하지 않는다. 기기 키는 정상 사용자의 오타를 빨리 끊고, ARCHITECTURE 7절 "코드 6회 실패 429"를 만족한다. 해시 동시 실행 상한은 ADR 0008의 메모리 한계(1회 19MiB) 때문이다.
결과: 숫자(5회·200회·15분·동시 4·대기 50)는 `src/modules/auth/rate-limit.ts` 상수로 두고 테스트로 고정한다. 교사 로그인(#6)은 이메일 기준 키로 같은 모듈을 쓴다. 오래된 login_attempts 행 정리는 5단계 worker 작업으로 둔다.
