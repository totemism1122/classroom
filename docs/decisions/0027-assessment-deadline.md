# 0027 수행평가 과제별 마감: 서버가 판정한다 (2026-12-28)
상태: **제안**. 끝의 "사용자 확인 필요"를 정한 뒤 본문을 고치고 상태를 "유효"로 바꾼다. 그 전에는 구현하지 않는다.

결정(추천안): 수행평가 템플릿에 마감 시각을 둘 수 있다(선택). 마감이 지나면 서버가 학생의 쓰기·사진·제출을 423 `deadline_passed`로 거부한다. 자동 제출은 없고 초안은 그대로 남는다. 학생별 연장은 새 표에 둔다.

배경(이슈 166): 닫힌 시간에 기기에 쓴 변경은 다음 열림 때 올라온다(`src/modules/sheets/client/sync.ts`, `autosave.ts` 머리말). 서버는 그 변경이 언제 쓰였는지 알 수 없다. 시간표는 강좌·탭 단위라(`access_windows`) 과제 하나의 시간 제한이 되지 않는다.

## 1. 마감의 자리와 형식
- `sheet_templates.due_at timestamptz NULL`. 템플릿은 강좌에 속하므로(`course_id`) 따로 "배정" 표를 두지 않는다. NULL이면 마감이 없다.
- 순간(instant)으로 저장한다. 교사는 한국 날짜와 시각(분 단위)을 넣고 서버가 `seoulInstant`로 바꾼다(`src/lib/time.ts`). 초는 0이다.
- 수행평가에만 둔다. CHECK `due_at IS NULL OR mode = 'assessment'`(`sheet_templates_due_assessment_only`). 마감이 있는 템플릿을 portfolio로 바꾸면 400이고 마감을 먼저 지운다. 관찰기록 표는 학생에게 보이지 않으므로 400이다.
- 마감 변경은 `schema_json`과 `version`을 건드리지 않는다(제목·게시·보관과 같다, ADR 0022 결정 K).

## 2. 학생별 연장
- 새 표 `sheet_due_extensions(id, template_id, student_id, until_at timestamptz, created_at)`, 유일 `(template_id, student_id)`. `template_id`는 CASCADE(설정이다), `student_id`는 RESTRICT(학생 데이터다).
- 그 학생의 실제 마감은 `due_at`과 `until_at` 중 늦은 쪽이다. `due_at`이 NULL이면 마감이 없고, 교사가 마감을 지우면 그 템플릿의 연장 행도 지운다(다시 정했을 때 옛 연장이 살아나지 않게).
- 엔트리가 없는 학생(결석)에게도 줄 수 있다. 연장은 엔트리를 만들지 않으므로 템플릿 수정·삭제 규칙(`hasEntries`, `templates.ts`)에 영향이 없다.
- 학생 데이터라 교사 조회·쓰기는 `template: { courseId, course: { teacherId } }`, 학생 조회는 `studentId = session.studentId`를 건다(절대 규칙 2).

## 3. 판정
- **경계**: `지금 < 마감`이면 쓸 수 있다. 마감 정각부터 닫힌다(시간표 구간의 반열림 규칙과 같다, `rules.ts`).
- **시간표와의 관계**: 둘 다 통과해야 쓴다. `manual_opens`·`access_overrides`로 탭을 열어도 지난 마감은 열리지 않는다. 마감을 늘리는 방법은 마감 변경과 학생별 연장뿐이다.
- **한 곳**: 시각 비교는 `src/modules/access`에만 둔다(절대 규칙 3).
  - `rules.ts`: `isBeforeDeadline({ dueAt, extendedUntil }, at): boolean` 순수 함수.
  - `deadlines.ts`: `loadDeadline(tx, courseId, studentId, templateId)`와 연장 표의 읽기·쓰기. `sheet_due_extensions`는 시간표 표처럼 access 밖에서 직접 읽지 않는다(`access-time-static.test.ts`의 목록에 더한다).
  - `at`은 호출부가 `now()`로 넘긴다. E2E 시험 시계(ADR 0025)가 그대로 적용된다.
- **쓰기 쪽**: `src/modules/sheets`에 `assertBeforeDeadline(tx, scope, templateId)` 하나를 두고 학생 쓰기 트랜잭션 안에서 부른다.

## 4. 막는 경로
라우트는 모두 `src/app/api/courses/[courseId]/` 아래다.

| 라우트 | 서비스 함수 |
| - | - |
| `templates/[templateId]/entry` POST (첫 저장) | `createFirstEntry` |
| `entries/[entryId]` PATCH (셀·행 추가·삭제·순서) | `saveEntryChanges` |
| `entries/[entryId]/submit` POST | `submitEntry` |
| `entries/[entryId]/attachments` POST | `addAttachment` → `placeAttachment` |
| `templates/[templateId]/entry/attachments` POST | `addFirstAttachment` → `placeAttachment` |
| `entries/[entryId]/attachments/[attachmentId]` DELETE | `deleteAttachment` |

- `addAttachment`·`addFirstAttachment`는 본문을 받기 전에도 한 번 검사한다(5MB를 받고 거부하거나 분당 한도를 쓰지 않게). 확정 판정은 트랜잭션 안이다.
- 교사 쓰기(채점·메모·재작성 허용)와 worker 정리는 마감을 보지 않는다. AI 질문은 마감과 무관하다(과제 단위가 아니다).
- **정적 시험**: `entry-write-open-static.test.ts`를 넓힌다. ① 학생 엔트리 쓰기 핸들러는 위 표의 서비스 함수 목록 중 하나를 불러야 한다(새 라우트가 목록 밖 함수를 쓰면 실패한다). ② 목록의 각 함수가 가는 트랜잭션에 `await assertBeforeDeadline(`가 있는지 소스(AST)로 확인한다. ③ 교사 라우트는 부르지 않는다.

## 5. 동시성
- 학생 쓰기 트랜잭션은 **템플릿 행 `FOR KEY SHARE` → 엔트리 행 `FOR UPDATE`** 순서로 잠근 뒤 마감을 읽고 `now()`를 읽는다. 지금 `saveEntryChanges`·`submitEntry`·`placeAttachment`·`deleteAttachment`는 템플릿을 잠그지 않으므로(`lockOwnEntry`만) 잠금을 더한다. 순서는 ADR 0022 3절과 같다.
- 교사의 마감·연장 변경은 템플릿 행을 `FOR UPDATE`로 잠근다(`lockTemplate`). 그래서 변경이 커밋된 뒤에 옛 마감으로 커밋되는 쓰기는 없다.
- 판정 시각은 요청이 도착한 때가 아니라 쓰기를 확정하는 때다. 마감 직전에 시작한 느린 사진 업로드는 거부될 수 있다. 지금 `submitEntry` 등의 `at = now()` 기본값은 잠금 전에 정해지므로 판정에는 쓰지 않는다.

## 6. 응답과 화면
- 검사 순서: 가드 → 소유자 조회(403) → `isOpen`(423 `closed`) → 형식 → … → 마감(423 `deadline_passed`, 본문에 `dueAt`) → 읽기 전용 → 버전. 닫힌 탭에서 마감도 지났으면 `closed`가 먼저다. 다음 열림 때 `deadline_passed`를 받는다.
- **기기 보관분(IndexedDB)**: `client/http.ts`가 423을 코드로 가른다. `deadline_passed`는 새 상태 `expired`다. 저장기는 다시 시도하지 않고, 보관분은 **버리지 않는다**(연장받으면 올라간다. 7일 뒤에는 `PENDING_TTL_MS`로 지워진다). 문구: "마감이 지나 서버에 저장되지 않았습니다. 이 기기에만 남아 있습니다." 화면 없는 전송(`PendingSync`)과 로그아웃도 남은 수에 넣고 같은 이유를 알린다. 사진은 기기에 보관하지 않으므로 업로드 실패 문구만 보인다. 옛 화면이 모르는 코드를 받으면 `closed`처럼 보관하므로 안전하다.
- **읽기**: 마감 뒤에도 내 표를 읽을 수 있다(수행평가 탭이 열린 시간에, ADR 0024 2절). 입력은 잠근다.
- **학생 화면**: 과제 목록과 표 위에 "마감 M월 D일 HH:MM"과 남은 시간을 보인다. `GET courses/:courseId/access` 응답에 `deadlines: { templateId: ISO }`(내 연장을 반영한 값)를 더한다. 화면은 지금처럼 서버의 `now`와 단조 시계 차이로만 남은 시간을 어림한다(`use-tab-access.ts`). 마감 1분 전에 한 번 저장하고 정각에 잠근다(`createTimeGate`와 같은 방식). 교사가 마감을 바꾸면 다음 조회(30초 안팎)에 반영된다.
- **교사 화면**: 템플릿 편집기에서 마감 지정·변경·삭제, 엔트리 목록에서 학생별 연장 지정·취소와 현재 실제 마감 표시. 과거 시각을 넣으면 "지금 바로 닫힙니다" 확인을 받는다.
- API: 마감은 기존 `PATCH admin/courses/:courseId/templates/:templateId`에 `dueAt`(ISO 또는 null). 연장은 `PUT`·`DELETE admin/courses/:courseId/templates/:templateId/extensions/:studentId`(`requireTeacher(courseId)`). 읽기 전용 학년도는 409.

## 7. 마감 뒤
- **자동 제출 없음**(ADR 0022 결정). 초안과 사진은 지우지 않는다. 교사 화면과 xlsx에는 지금처럼 '미제출(임시저장)'로 나온다.
- 미제출 초안은 `graded`로 바꿀 수 없다(`gradeEntry`는 `submitted`만). 교사 전용 열과 총점은 쓸 수 있지만 셀 메모는 학생에게 보이지 않는다(assessment는 `graded`일 때만). 아래 확인 항목.
- **재작성 허용**은 상태만 `draft`로 되돌린다(`reopenEntry`). 마감은 풀지 않는다. 마감이 지난 과제를 다시 쓰게 하려면 연장도 함께 준다. 화면이 재작성 허용 때 이 사실을 알리고 연장 입력을 보인다.
- **마감 변경·삭제**: 언제든 가능하다. 늘리면 다시 쓸 수 있고, 앞당기면 그 순간부터 닫힌다. 이미 제출한 기록은 그대로다.

## 8. 복사·감사
- **복사하지 않는다**: 같은 강좌 복제(`duplicateTemplate`)와 라이브러리 복사(`copyTemplate`)의 사본은 마감이 없고 연장도 복사하지 않는다. 마감은 그 반의 일정이다. 두 함수는 열을 골라 만들기 때문에 추가 코드 없이 그렇게 된다. 라이브러리 미리보기에도 싣지 않는다.
- **감사**: 마감 변경은 `template.update`의 `fields`에 `due_at`, `meta.dueAt`(새 값 또는 null). 연장은 `sheet.extend`·`sheet.extend_cancel`(`target` 템플릿 id, `meta`는 학생 번호와 `until`). 거부된 학생 요청은 남기지 않는다.

## 9. 시험
- 단위: `isBeforeDeadline`의 직전·정각·직후, 연장이 늦을 때·이를 때, 마감 없음. 정적 시험 확장(고정 예제 포함). 클라이언트 `deadline_passed` → `expired`, 보관 유지, 재시도 없음.
- db: 4절의 여섯 경로 각각 마감 직전 성공·정각 거부. 탭 열림 + 마감 지남, 탭 닫힘 + 마감 전. 기기 보관분 순서(닫힘 → 마감 뒤 열림 → 거부, 서버 내용 불변). 연장 학생만 성공, 다른 학생 거부. 재작성 허용만으로는 거부. 마감 앞당기기와 쓰기 동시 실행. 복사본에 마감 없음. CHECK. 남의 강좌 교사의 연장 403, 학생 403. 감사. 자동 제출 없음(`no-auto-submit.test.ts`).
- e2e(iPad·크롬북, 시험 시계): 마감 지정 → 학생이 남은 시간 확인 → 정각 잠금과 안내 → 새로 고쳐도 초안 유지 → 연장 뒤 보관분 전송.

## 이유
- 마감을 서버가 판정해야 기기 보관분 우회가 막힌다. 기기 쪽 버림은 조작할 수 있다(이슈 166 결정 기록).
- 연장을 엔트리 열이 아니라 별도 표에 두면 결석생에게 빈 엔트리를 만들지 않고, 상태 전이(재작성 허용)와 섞이지 않는다.

## 결과
- 마이그레이션 하나: `sheet_templates.due_at`, CHECK, `sheet_due_extensions`.
- 학생 삭제(ADR 0028)의 대상 표가 하나 늘어난다.
- 학생 쓰기마다 템플릿 행 `KEY SHARE` 잠금이 하나 늘어난다. 같은 템플릿의 학생끼리는 서로 막지 않는다.

## 사용자 확인 필요
1. **학생별 연장 방식.** (가) 학생·과제마다 연장 시각을 둔다(새 표). (나) 재작성 허용이 그 학생의 마감을 푼다. (다) 개별 연장 없이 과제 마감만 늘린다. **추천 (가)**: (나)는 제출한 학생만 대상이라 결석·미제출 학생을 도울 수 없고, (다)는 반 전체가 다시 열린다.
2. **마감 뒤 기기 보관분.** (가) 기기에 남기고 연장받으면 올린다. (나) 바로 버리고 몇 개를 버렸는지 알린다. **추천 (가)**: 되돌릴 수 없는 삭제를 피한다. 공용 기기에는 최대 7일 남는다(지금과 같다).
3. **마감 뒤 미제출 초안의 채점.** (가) 지금대로 둔다(채점 완료하려면 연장해 학생이 제출). (나) 마감이 지난 초안은 교사가 `graded`로 바꿀 수 있게 한다(ADR 0022 결정 I 변경). **추천 (가)**: 상태 규칙을 바꾸지 않는다. 다만 메모를 보이게 하려면 학생의 제출이 필요하다.

## ARCHITECTURE에 반영할 내용 (확정 뒤)
- 3절: `sheet_templates.due_at`, `sheet_due_extensions`와 삭제 정책.
- 4절 access: `isBeforeDeadline`·`loadDeadline`. "시간표는 `isOpen`, 과제 마감은 `isBeforeDeadline`, 둘 다 access 모듈"로 규칙 3의 설명을 넓힌다. CLAUDE.md 규칙 2의 학생 데이터 표 목록과 규칙 3 문구에 반영할지는 사용자가 정한다.
- 5절 API: 템플릿 PATCH의 `dueAt`, 연장 라우트, 학생 쓰기의 423 `deadline_passed`, access 응답의 `deadlines`.
