# 0023 감사 기록·알림 조회 범위와 보존 (2026-12-03)
결정: 4단계에서 만드는 감사 기록 조회(`GET /api/admin/audit`)와 알림 조회·읽음 처리(`GET /api/admin/notifications`, `POST /api/admin/notifications/:id/read`, `POST /api/admin/notifications/read-all`)의 범위, 응답에 싣는 값, 두 테이블의 보존 기간을 정한다. 범위의 세 가지 갈래(교사 본인 계정 기록, 지운 강좌의 기록, 보존 기간)는 사용자 결정이다(2026-12-03, 이슈 #140). 나머지는 그 결정과 절대 규칙 2·ADR 0014에서 따라 나오는 구현 규칙이다. 스키마는 바꾸지 않는다(새 열·새 색인·마이그레이션 없음).

## 1. 감사 기록 조회 범위
`audit_log`에는 강좌·교사와의 관계(FK)가 없다(`course_id`는 FK 없는 uuid, `actor_id`도 FK 없음). 그래서 Prisma의 `course: { teacherId }` 조건을 쓸 수 없고, 범위는 아래 세 집합의 합으로 정의한다. 교사 T가 보는 기록:
- (A) 내 강좌 기록: `course_id`가 지금 `courses.teacher_id = T`인 강좌 id 중 하나. 강좌 id 집합은 같은 요청에서 `courses`를 `teacher_id = T`로 조회해 얻고(또는 같은 조건의 서브쿼리), 그 밖의 강좌 id는 섞지 않는다. 소유 판단 기준은 기록을 남긴 시점이 아니라 **지금의** `courses.teacher_id`다(강좌 이관 기능은 없다. 이관이 생기면 기록도 새 교사에게 따라가며, 그때 이 줄을 다시 본다, ADR 0014).
- (B) 내 계정 기록(사용자 결정): `course_id IS NULL AND actor_type = 'teacher' AND actor_id = T`. 지금 코드로는 `teacher.login`·`teacher.password_change`가 해당한다. 교사가 모르는 로그인을 직접 알아챌 수 있게 하려는 것이다. 다른 교사가 T를 대상으로 한 기록(owner의 `teacher.reset`·`teacher.disable`, `target`이 T)과 시스템 기록(`teacher.login.locked`·`teacher.login.trust_cap`)은 (B)에 들지 않는다. 행위자가 T가 아니기 때문이다.
- (C) owner만: `course_id IS NULL`인 모든 기록. 다른 교사의 계정 기록, 학년도 기록(`school_year.*`), 교사 계정 관리(`teacher.invite`·`reset`·`disable`·`recover_owner`·`create_owner`), 강좌 없는 시스템 기록(`student.login.locked`·`teacher.login.locked`·`teacher.login.trust_cap`·아래 `audit.prune`)이 여기에 든다. 이슈 #33의 2번(owner용 로그인 잠금 이력)은 이 집합으로 해결된다. owner도 (A)는 자기 강좌만이다. 남의 강좌 기록은 보지 않는다(ADR 0014).

보이지 않는 기록:
- 지운 강좌의 기록(사용자 결정): `course_id`가 있지만 그 강좌 행이 더 없으면 (A)에도 (C)에도 들지 않는다. DB와 백업에만 남고 화면·API로는 아무도 보지 않는다. 강좌는 학생이 0명일 때만 지울 수 있고(`deleteCourse`), 기록의 `meta`에는 학생 번호만 있고 이름은 없다. 보존 기간(3절)이 지나면 함께 지워진다.
- 비활성 교사의 강좌 기록: 그 강좌의 `teacher_id`는 비활성 교사이고 그 교사는 가드에 막히므로 아무도 보지 않는다. owner에게 예외를 두지 않는다(ADR 0014). 강좌 이관은 별도 ADR이다.

## 2. 감사 기록 API
`GET /api/admin/audit`(T). 첫 줄 `requireTeacher()`(강좌 경로가 아니므로 강좌 인자 없음, ADR 0010). 질의 값:
- `scope=courses|account|system`(기본 `courses`). `courses`는 (A), `account`는 (B), `system`은 (C)다. 교사가 `system`을 요청하면 403이다(owner 판정은 가드가 돌려준 세션의 역할로 한다. 따로 `requireOwner()`를 부르지 않는다. 첫 줄 가드는 하나다). 세 scope를 하나의 목록으로 섞지 않는다. 화면이 탭으로 나눠 보여 주고, 질의가 단순해진다.
- `courseId`(선택, `scope=courses`일 때만): 내 강좌가 아니거나 없는 강좌거나 형식이 틀리면 403이다(`requireTeacher(courseId)`와 같은 판정·같은 응답. 존재 여부를 흘리지 않는다).
- `action`(선택): 접두사 일치(`sheet.`, `student.login` 등). 허용 문자는 소문자·숫자·`.`·`_`이고 64자까지다. 그 밖은 400이다.
- `from`·`to`(선택, ISO 날짜, Asia/Seoul 날짜 경계): 기간.
- `cursor`(선택): 직전 응답의 `nextCursor`. `(created_at, id)` 내림차순 키셋 페이지이고, 서버가 서명하지 않는 불투명 문자열이다(내용을 바꿔도 범위 조건은 그대로 적용되므로 범위를 넘지 못한다).
- `limit`: 기본 50, 최대 100.
응답 `{ items: [{ id, createdAt, actorType, actorLabel, courseId, action, target, meta }], nextCursor }`. 규칙:
- `meta`·`target`은 저장된 값 그대로다. 기록하는 쪽 규칙이 그대로 유지된다: `record()`의 `assertNoSecrets`(코드·토큰 등 비밀 키 거부)에 더해, 새 action을 추가할 때 `meta`·`target`에 학생 이름·평문 코드·IP·이메일을 싣지 않는다(지금 모든 호출이 지킨다. 번호·개수·uuid·키 이름·요약 기기명만).
- `actorLabel`은 서버가 범위 안에서만 채운다. 학생 행위자는 그 학생이 **지금** 내 강좌 학생이면 `"<번호>번 <이름>"`, 아니면(다른 강좌로 이동, 다른 교사 강좌) `null`이다(이동한 학생의 이름은 새 강좌 교사의 학생 데이터다). 교사 행위자는 본인이면 `"나"`, `scope=system`(owner)에서는 그 교사의 이메일이다(owner는 교사 계정 관리 화면에서 이미 이메일을 본다). (A)에서 다른 교사가 행위자일 수는 없다(강좌 쓰기는 소유 교사만 한다). 시스템은 `"시스템"`이다.
- 색인: 기존 `(course_id, created_at)`로 (A)·(C)를 처리한다(`course_id IS NULL`도 이 색인의 앞부분이다). (B)는 `course_id IS NULL` 행 중에서 `actor_id`로 거르는데, 학교 한 곳 규모(교사 수 명, 보존 1년)에서는 충분하다. 느려지면 그때 `(actor_id, created_at)` 색인을 ADR 이력과 함께 더한다.
- 조회 자체는 감사 기록으로 남기지 않는다(조회할 때마다 기록이 늘어 목록을 덮는다).

## 3. 알림 조회·읽음 처리
`notifications`에는 FK가 있다(`teacher_id` CASCADE, `course_id`·`student_id` SET NULL). 교사 T가 보는 알림은 다음 조건을 만족하는 행이다(`docs/PLAN.md`의 이중 조건):
`teacherId = T AND ( course: { teacherId: T } OR (courseId IS NULL AND studentId IS NULL) )`.
- 앞쪽은 강좌 알림(지금의 `duplicate_session`·`remember_reuse`)이다. 받는 교사가 그 강좌의 **지금** 소유자일 때만 보인다. 강좌가 지워져 `course_id`가 null이 되고 `student_id`가 남은 알림은 보이지 않는다(지운 강좌의 기록과 같은 취급).
- 뒤쪽은 강좌·학생과 무관한 교사 개인 알림이다. 4단계의 `ai_budget` 중 학교 공용 월 예산(ADR 0004) 알림처럼 강좌가 없는 것이 여기에 든다(누구에게 보낼지는 4단계 AI 이슈가 정한다). 받는 교사 본인만 본다.
- 본문(`body`)은 저장된 문장 그대로다. 강좌 알림의 본문에는 만들 때의 `"<번호>번 <이름>"`이 들어 있고, 그때 그 학생은 받는 교사의 강좌 학생이었다(만들 때 `student.course.teacherId`를 받는 교사로 쓴다). 학생이 나중에 다른 강좌로 옮겨도 알림은 옛 강좌에 남고 본문은 그때의 기록이다. 새 강좌 교사에게는 보이지 않는다.

API:
- `GET /api/admin/notifications`(T). 첫 줄 `requireTeacher()`. 질의 `unread=1`(선택), `cursor`, `limit`(기본 30, 최대 100). 정렬은 `(created_at, id)` 내림차순. 응답 `{ items: [{ id, kind, body, courseId, studentId, createdAt, readAt }], nextCursor, unreadCount }`. `unreadCount`는 같은 범위 조건으로 센 읽지 않은 수다(머리글 배지용, `limit=0`이면 목록 없이 수만).
- `POST /api/admin/notifications/:id/read`(T). 첫 줄 `requireTeacher()`. 위 범위 조건과 `id`를 함께 건 `updateMany`로 `read_at = now()`(이미 읽었으면 그대로)이다. 범위에 없는 id(다른 교사, 지운 강좌, 없는 id, 형식 오류)는 모두 같은 403이다(존재 여부를 흘리지 않는다). 성공은 200 `{ id, readAt }`.
- `POST /api/admin/notifications/read-all`(T). 첫 줄 `requireTeacher()`. 범위 안의 읽지 않은 알림을 모두 읽음으로 바꾸고 `{ updated }`를 돌려준다.
- 읽음 처리가 생기면 `duplicate_session`의 "읽기 전에는 더 만들지 않는다" 규칙(`tests/db/student-login.test.ts`)이 비로소 다음 알림을 만든다. 5단계 개통 전에 이 API가 있어야 하는 이유다(`docs/PLAN.md`).
- 알림 읽음 처리는 감사 기록으로 남기지 않는다.

## 4. 보존 기간(사용자 결정)
worker 정리 잡(`worker/src/maintenance.ts`, 10분 주기)에 단계를 더한다.
- `audit_log`: `created_at`이 1년(365일)보다 오래된 행을 지운다.
- `notifications`: `read_at`이 90일보다 오래된 행을 지운다. 읽지 않은 알림은 기간과 상관없이 지우지 않는다.
- 한 번에 지우는 행 수는 테이블마다 5,000행까지다(긴 잠금과 WAL 급증을 막는다. 남은 행은 다음 주기에 지운다).
- 지운 행이 있으면 `audit.prune`(행위자 system, 강좌 없음, `meta: { audit, notifications }` 개수)을 남긴다. owner가 (C)에서 본다. 이 기록도 1년 뒤 같은 규칙으로 지워진다.
- 지운 행은 백업 보존 기간 동안 백업에만 남는다(`scripts/backup.sh`). 복구하면 지운 행이 되살아나지만 다음 정리 주기에 다시 지워진다.

## 5. 남는 위험·하지 않는 것
- 비활성 교사에게 온 알림·강좌 기록은 아무도 읽지 않는다. 읽지 않은 알림은 지우지 않으므로 그 교사의 알림은 쌓인다(`duplicate_session`은 읽기 전 재생성 없음, `remember_reuse`는 도난 사건마다 1건). 강좌 이관 ADR이 생길 때 함께 정한다.
- 1년보다 오래된 감사 기록은 사고 조사에 쓸 수 없다(백업 보존 기간 안이면 백업에서 복구해 볼 수 있다).
- 교사는 다른 교사·owner가 자기 계정에 한 일(재발급·비활성화)과 자기 계정의 잠금 기록을 감사 화면에서 보지 못한다(owner만). 재발급·비활성화는 로그인할 수 없게 되므로 본인이 바로 알게 된다.
- 감사 기록 내보내기(xlsx·csv)는 이번 범위가 아니다.

이유: 절대 규칙 2와 ADR 0014는 학생 데이터(감사 기록·알림 포함)를 지금의 강좌 소유 교사에게만 보이게 한다. `audit_log`에는 관계가 없으므로 "지금 내 강좌의 id 집합"으로 범위를 풀어야 하고, 이렇게 하면 지운 강좌·비활성 교사의 기록은 자연히 아무에게도 보이지 않는다. 사용자는 교사가 자기 로그인 기록을 직접 보는 편이 낫다고 정했다(모르는 로그인을 본인이 알아챈다). 지운 강좌의 기록을 owner에게 보이면 ADR 0014의 "owner도 남의 강좌 학생 데이터를 보지 않는다"에 예외가 생기고, teacher_id 열을 더하면 스키마 변경과 채우기가 필요하다. 그래서 사용자는 둘 다 고르지 않았다. 보존은 개인정보 최소 원칙에 따라 기간을 두되, 사고 조사에 필요한 1년은 남긴다. 범위 밖 id를 모두 같은 403으로 답하는 것은 기존 `requireTeacher(courseId)`의 관례와 같다.

결과: 4단계 구현 이슈가 이 ADR을 따른다. 관문 시험(`docs/PLAN.md` 4단계, 보안 점검표 7절 [4]):
- 교사 B는 교사 A의 강좌 기록을 `courseId`로 요청하면 403이고, `scope=courses` 목록에는 A의 강좌 기록이 섞이지 않는다.
- 일반 교사의 `scope=system`은 403이다. `scope=account`에는 본인 기록만 있다(다른 교사의 `teacher.login` 없음).
- owner의 `scope=system`에는 강좌 없는 기록이 모두 있고, 다른 교사 강좌의 기록은 어느 scope에도 없다.
- 지운 강좌의 기록은 어느 교사·어느 scope에도 없다.
- 교사 간 알림: B는 A의 알림을 목록에서 보지 못하고, 읽음 처리하면 403이며 A의 `read_at`은 그대로다.
- 강좌가 지워진 알림과 다른 강좌로 옮긴 학생의 알림이 새 강좌 교사에게 보이지 않는다.
- 정리 잡은 1년 넘은 감사 기록과 90일 넘게 읽은 알림만 지우고, 읽지 않은 알림은 남긴다.
- `actorLabel`은 이동한 학생과 다른 교사의 학생에게 `null`이다.
네 라우트의 첫 줄 가드는 기존 정적 시험(`tests/unit/api-guards-static.test.ts`)이 강제한다.

이력: 2026-12-03 최초(#140, 사용자 결정 3건 반영).
