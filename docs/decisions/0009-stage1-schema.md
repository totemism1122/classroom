# 0009 1단계 스키마: 단계별 마이그레이션과 보강 열·테이블 (2026-10-28)
결정: 마이그레이션은 단계마다 그 단계 테이블만 추가한다. 1단계는 teachers · school_years · courses · students · sessions · remember_tokens · login_attempts · notifications · audit_log. ARCHITECTURE 3절에 없던 것은 다음과 같이 보강한다.
- teachers: email(unique), password_hash, totp_secret_enc(AES-256-GCM, 키는 .env의 TOTP_ENC_KEY), totp_enabled_at, role(owner·assistant)
- school_years: year(unique), starts_on, ends_on, read_only(학년도 종료 시 읽기 전용)
- courses: remember_enabled(기본 false, ADR 0006 강좌별 ON/OFF), unique(school_year, subject, grade, class_no)
- students: code_issued_at, status(active·inactive), unique(course, number), code_hash unique(ADR 0008). 번호·이름 외 개인정보 열은 두지 않는다
- sessions: token_hash(SHA-256, 원 토큰은 쿠키에만), student_id·teacher_id 중 정확히 하나(CHECK), mfa_pending(교사 TOTP 전 단계), expires_at, last_seen_at, revoked_at
- remember_tokens: prev_validator_hash(회전 직전 값, 재사용 = 도난 감지용), last_used_at
- login_attempts(새 테이블): key(해시한 rate limit 키), fail_count, window_started_at, locked_until
- notifications(새 테이블): teacher, course?, student?, kind, body, read_at — remember 도난·중복 세션·AI 예산 알림
- audit_log: actor_type(student·teacher·system), actor_id, course_id, action, target, meta(json). IP는 저장하지 않는다
이유: 2·3단계가 병렬로 진행되므로 전체 모델을 한 번에 확정하면 뒤 단계 설계가 앞 단계 마이그레이션에 묶인다. 보강 항목은 4절 auth 동작(잠금, TOTP, remember 회전, 교사 알림)을 저장하려면 필요하다.
결과: 2~4단계는 각자 마이그레이션을 추가한다. 시각 열은 timestamptz, 서버 시각은 Asia/Seoul.
구현 세부(2026-10-28 보강): id는 전부 DB가 만드는 uuid. notifications·audit_log에 created_at. enum은 teacher_role·student_status·actor_type, notifications.kind는 단계마다 늘어나므로 text. audit_log.actor_id는 FK 없음(학생·교사·시스템 혼합). 삭제 정책: students → courses는 RESTRICT(학생 제거는 status=inactive, 삭제 요청의 영구 삭제만 ADR 0028. 강좌는 학생이 없을 때만 삭제. 3단계 sheet_entries → students도 RESTRICT로 둔다). sessions·remember_tokens는 소유자 삭제 시 CASCADE, notifications의 course·student 참조는 SET NULL, courses는 school_year·teacher에 RESTRICT. audit_log는 actor_id와 마찬가지로 course_id도 FK 없이 uuid만 보존(참조 대상이 지워져도 기록 불변. 학생 개인 삭제의 식별값 지우기만 예외, ADR 0028 5절). CHECK: 학년도 starts_on < ends_on, 번호·학년·반 > 0, remember expires_at <= hard_expires_at, mfa_pending이면 teacher 세션, fail_count >= 0, teachers.email은 소문자만.
상태: 부분 대체 — teachers의 역할·열과 courses의 unique(학년도, 교사, 과목, 학년, 반)는 ADR 0014가 현행이다.
대체(2026-11-07): `totp_secret_enc`·`totp_enabled_at`(`TOTP_ENC_KEY`)와 `sessions.mfa_pending`·그 CHECK는 ADR 0021로 대체(삭제).
