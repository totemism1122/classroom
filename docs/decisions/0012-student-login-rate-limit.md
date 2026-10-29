# 0012 학생 로그인 rate limit: 기기 키 + IP 상한 (2026-10-29)
결정: 학생 로그인(`POST /api/auth/student`)의 실패 제한은 두 층으로 둔다.
- 기기 키: `__Host-classroom_did` 쿠키(랜덤 16바이트, HttpOnly·Secure·SameSite=Lax, 1년). 없으면 로그인 응답에서 새로 준다. 기기 키 기준 실패 5회면 15분 잠금 → 잠긴 동안 429(`Retry-After`). 성공하면 그 기기 키의 실패 기록을 지운다.
- IP 상한: 같은 IP에서 15분 고정 창 안에 실패 200회면 15분 잠금. 학교 와이파이는 NAT라 반 전체가 IP 하나를 쓰므로 상한을 높게 잡는다. IP는 Caddy가 붙인 `X-Forwarded-For`의 맨 오른쪽 값을 쓴다(app 포트는 외부에 노출하지 않는다).
- login_attempts.key = HMAC-SHA256(SESSION_SECRET, "student:did:<did>" 또는 "student:ip:<ip>"). IP·기기 키 원문은 저장하지 않는다. did 쿠키 없이 온 요청은 기기 키 행을 만들지 않고 IP 행만 갱신해, 쿠키를 버리는 공격이 행을 무한히 늘리지 못하게 한다.
- 순서: Origin 검사(있으면 사이트와 같아야 함)와 JSON 본문 검사 → 잠금 확인 → 형식 검사(`isWellFormedCode`, 형식이 틀리면 해시 없이 실패로 센다) → Argon2id 해시(프로세스 안 동시 실행 4개, 대기 50개 초과 시 503 + `Retry-After`) → code_hash 조회 → active 학생만 성공.
- 실패 응답은 원인을 구분하지 않는다(401 `invalid_code`). 잠금은 429 `too_many_attempts`.
- 성공하면 요청에 실려 온 기존 세션을 폐기하고 새 세션을 발급한다(세션 고정 방지). audit_log에 `student.login`(meta: user-agent 요약). 같은 학생의 활성 세션이 2개 이상이면, 읽지 않은 같은 종류의 알림이 없을 때만 담당 교사에게 `duplicate_session` 알림을 남긴다.
- 실패는 하나씩 audit에 남기지 않는다. 잠금이 걸릴 때만 `student.login.locked`(meta: scope = device·ip·trusted-bypass)로 남기고, 입력값은 어디에도 싣지 않는다.
이유: IP 단독 5회 잠금은 한 학생의 오타로 반 전체를 막는다. 코드는 31^8 공간이고 학생은 수백 명이라 시도 1회의 성공 확률이 약 3.5×10^-10이다. IP당 15분 200회면 하루 2만 회 미만이라 무차별 대입이 성립하지 않는다. 기기 키는 정상 사용자의 오타를 빨리 끊고, ARCHITECTURE 7절 "코드 6회 실패 429"를 만족한다. 해시 동시 실행 상한은 ADR 0008의 메모리 한계(1회 19MiB) 때문이다.
결과: 숫자(5회·200회·15분·동시 4·대기 50)는 `src/modules/auth/rate-limit.ts` 상수로 두고 테스트로 고정한다. 교사 로그인(#6)은 이메일 기준 키로 같은 모듈을 쓴다. 오래된 login_attempts 행 정리는 5단계 worker 작업으로 둔다.
보강(2026-10-29, PR #15 리뷰):
- 본문 크기: `/api/auth/*`는 Caddy에서 8KB(`request_body max_size`), 앱에서 4KB까지만 읽고 넘으면 413. Content-Type이 `application/json`이 아니면 415, `Sec-Fetch-Site: cross-site`면 403. 로그아웃에도 같은 Origin·Sec-Fetch-Site 검사.
- 신뢰 기기: 로그인에 성공한 기기의 did 쿠키에 발급일과 서명 태그(HMAC, 용도 "trusted-did", 메시지 = did + 발급일)를 붙여 다시 내려준다. 발급일로부터 90일째까지 유효하고 91일째부터 무효(일반 did로 취급)다. 발급일은 서울 날짜의 epoch 일수다. 서명이 맞는 did는 IP가 잠겨 있어도 시도할 수 있다(기기 잠금 5회는 그대로, 실패는 IP 행에도 센다). 면제에는 두 상한이 있다. (1) 면제를 실제로 쓰는 시도(IP가 잠긴 상태에서 신뢰 did로 온 요청)는 해시 계산 전에 `student:trusted-bypass:<did>` 카운터를 먼저 올리고, 24시간에 10회를 넘으면 429로 거부한다. 성공해도 지우지 않는다. 먼저 올리므로 동시 요청으로 앞지를 수 없다. (2) 신뢰 표시 발급은 학생당 90일에 5개(`student:trust-issue:<studentId>`)까지만 하고, 넘으면 로그인은 되지만 새 did에 서명을 붙이지 않는다. 그래서 한 학생이 동시에 가질 수 있는 유효한 신뢰 did는 최대 10개(90일 창 두 개에 걸친 경우)이고, IP 잠금 밖 시도는 하루 최대 100회, 한 학기(180일) 약 1.8만 회다. 같은 IP의 기본 경로(하루 약 1.9만 회)보다 작다. 공모한 학생 k명이면 k배다. 카운터는 모두 login_attempts를 쓰므로 스키마는 바뀌지 않는다. 학생 한 명이 IP를 의도적으로 잠가도 이미 로그인해 본 기기는 막히지 않는다.
- IP 키: IPv6는 /64로 묶는다. CDN이나 `trusted_proxies`를 붙이면 XFF 맨 오른쪽이 프록시 주소가 되므로 IP 추출을 바꿔야 한다. 배포 때 Caddy가 실제 접속 IP를 보는지 확인한다(이슈 #10).
- 잠금이 걸리는 순간 이미 해시 게이트 안에 있던 요청(최대 54건)은 그대로 판정된다. 고정 창이라 창 경계에서는 짧게 2배까지 가능하다. 둘 다 상한이 있어 수용한다.
- HMAC은 용도 인자를 따로 받아 `purpose + "\0" + message`로 계산한다(rate limit 키와 신뢰 태그가 같은 입력을 만들지 않게).
