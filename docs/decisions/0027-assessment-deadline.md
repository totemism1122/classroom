# 0027 수행평가 과제별 마감: 서버가 판정한다 (2026-12-28)
상태: 유효

결정: 수행평가 템플릿에 마감 시각을 둘 수 있다(선택). 마감이 지나면 서버가 학생의 쓰기·사진·제출을 423 `deadline_passed`로 거부한다. 자동 제출은 없고 초안은 그대로 남는다. 학생별 연장은 새 표에 둔다. 학생별 연장 시각은 사용자 결정(2026-12-28, 이슈 166)이고, 기기 보관분 유지와 채점 규칙 현행은 조율 판단이다.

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
- **연장 주기(PUT)**: 같은 트랜잭션에서 템플릿을 `FOR UPDATE`로 잠그고, 학생을 `{ id: studentId, courseId, status: "active", course: { teacherId } }`로 읽어 없으면 404다(`createTeacherEntry`와 같은 모양, `teacher-entries.ts:281`). 템플릿의 `due_at`이 NULL이면 409 `no_deadline`. 취소(DELETE)는 이동·비활성 학생의 행도 지울 수 있게 위의 소유 조건만 건다.
- **ADR 0024 7절과의 관계**: "학생별 예외는 하지 않는다"는 시간표에 대해 그대로다. 이 연장은 과제 마감만 늘리고 탭을 열지 않는다. 탭이 닫혀 있으면 연장받은 학생도 쓸 수 없고, 연장 화면이 "시간표가 닫혀 있으면 '지금 열기'가 따로 필요합니다(반 전체가 열립니다)"라고 알린다.

## 3. 판정
- **경계**: `지금 < 마감`이면 쓸 수 있다. 마감 정각부터 닫힌다(시간표 구간의 반열림 규칙과 같다, `rules.ts`).
- **시간표와의 관계**: 둘 다 통과해야 쓴다. `manual_opens`·`access_overrides`로 탭을 열어도 지난 마감은 열리지 않는다. 마감을 늘리는 방법은 마감 변경과 학생별 연장뿐이다.
- **한 곳**: 시각 비교는 `src/modules/access`에만 둔다(절대 규칙 3).
  - `rules.ts`: `isBeforeDeadline({ dueAt, extendedUntil }, at): boolean` 순수 함수.
  - `deadlines.ts`: `loadDeadline(tx, courseId, studentId, templateId)`와 연장 표의 읽기·쓰기. `sheet_due_extensions`는 시간표 표처럼 access 밖에서 직접 읽지 않는다(`access-time-static.test.ts`의 목록에 더한다).
  - `at`은 호출부가 `now()`로 넘긴다. E2E 시험 시계(ADR 0025)가 그대로 적용된다.
- **쓰기 쪽**: `lockOwnEntry`(`entries.ts:265`, 호출 4곳: `saveEntryChanges`·`submitEntry`·`placeAttachment`·`deleteAttachment`)에 템플릿 잠금과 마감 읽기를 합친다. 마감을 돌려주고, 호출부가 `entry_locked` 검사 뒤에 판정한다. 첨부는 `assertWritableEntry` 안(제출 뒤 403 다음, 읽기 전용 앞)에 넣으면 사전 검사·업로드·삭제가 함께 막힌다.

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

- `createFirstEntry`는 `lockOwnEntry`를 지나지 않으므로 템플릿 잠금 뒤에 따로 마감을 읽어 판정한다. `addFirstAttachment`는 같은 트랜잭션의 `placeAttachment`가 거부하면 만든 엔트리까지 되돌아간다.
- `addAttachment`·`addFirstAttachment`는 본문을 받기 전에도 한 번 검사한다(5MB를 받고 거부하거나 분당 한도를 쓰지 않게). 확정 판정은 트랜잭션 안이다.
- 교사 쓰기(채점·메모·재작성 허용)와 worker 정리는 마감을 보지 않는다. AI 질문은 마감과 무관하다(과제 단위가 아니다). 수행평가 중 AI 차단은 이슈 #193 참고.
- **정적 시험**: 함수별 AST 검사는 두지 않는다. 판정 위치가 `lockOwnEntry` 주변 한 곳이라 db 시험이 여섯 경로를 직접 막는다. 지금의 `entry-write-open-static.test.ts`(라우트의 `isOpen`)는 그대로이고, `access-time-static.test.ts`의 access 전용 표에 `sheet_due_extensions`를 더한다.

## 5. 동시성
- 학생 쓰기 트랜잭션은 **템플릿 행 `FOR KEY SHARE` → 엔트리 행 `FOR UPDATE`** 순서로 잠근 뒤 마감을 읽고 `now()`를 읽는다. 지금 `lockOwnEntry`는 엔트리만 잠그므로(`FOR UPDATE OF e`) 템플릿 잠금을 앞에 더한다. 순서는 ADR 0022 3절과 같다.
- 재작성 허용도 같은 순서(템플릿 먼저, 엔트리 다음)다. 지금 `reopenEntry`는 엔트리만 잠근다(`entries.ts:414`). 연장을 함께 쓰므로 템플릿은 `FOR UPDATE`다.
- 교사의 마감·연장 변경은 템플릿 행을 `FOR UPDATE`로 잠근다. 그래서 변경이 커밋된 뒤에 옛 마감으로 커밋되는 쓰기는 없다.
- 판정 시각은 요청이 도착한 때가 아니라 쓰기를 확정하는 때다. 마감 직전에 시작한 느린 사진 업로드는 거부될 수 있다. 지금 `submitEntry` 등의 `at = now()` 기본값은 잠금 전에 정해지므로 판정에는 쓰지 않는다.

## 6. 응답과 화면
- 라우트의 검사 순서는 지금과 같다: 가드 → 같은 사이트 → 기대 학생 헤더 → 소유자 조회(403) → `isOpen`(423 `closed`) → 형식. 마감(423 `deadline_passed`, 본문에 `dueAt`)은 서비스에서 다음 위치에 낀다.
  - 자동 저장: 형식 400 → 교사 전용 열 403 → `entry_locked` 403 → **마감** → 첨부·문항 값 400 → 크기 413 → 읽기 전용 409 → 버전 409.
  - 제출: portfolio 400 → `entry_locked` 403 → **마감** → 빈 엔트리 400 → 필수 열 400 → 읽기 전용 409 → 버전 409.
  - 사진 올리기·지우기: 열·행 400·403 → `entry_locked` 403 → **마감** → 읽기 전용 409 → 한도·본문(올리기) 또는 첨부 조회(지우기).
  - 첫 저장: 템플릿 확인(403·409 `template_stale`) → 형식 400 → 엔트리가 이미 있으면 409 `version_conflict` → **마감** → 값·크기 → 읽기 전용 409.
- 닫힌 탭에서 마감도 지났으면 `closed`가 먼저다. 다음 열림 때 `deadline_passed`를 받는다.
- **기기 보관분(IndexedDB)**: 지금은 다시 보낼 때 최신 서버 버전 위에 자기 변경을 얹는다(`client/sync.ts:122-137`, `autosave.ts:377-390`). 그래서 iPad 1의 "A"가 마감으로 거부되어 남고, 연장 뒤 iPad 2에서 "B"를 저장하면, iPad 1의 자동 전송이 "A"로 덮는다. 다음으로 바꾼다.
  - 보관 기록(`PendingRecord`, `offline-store.ts:9-17`)에 `baseVersion`(그 변경이 올라타 있는 서버 버전. 엔트리가 없으면 0)과 `deadlineRejected` 표시를 더한다. `baseVersion`은 처음 보관할 때 정하고, 자기 저장이 성공했을 때만 올린다. 화면을 다시 열어 최신 버전을 읽어도 바꾸지 않는다. 거부 당시의 서버 버전으로 잡으면, 거부 전에 다른 기기가 저장한 내용을 덮을 수 있다.
  - 표시가 있는 보관분은 다시 시도하지 않는다(새로 고친 뒤에도). 서버가 `entries/mine`의 그 과제에 `duePassed: false`를 줄 때만 본다. 시각 비교는 서버가 한다.
  - 그때 서버 버전이 `baseVersion`과 같으면 자동으로 보낸다. 다르면 보내지 않고 학생이 **올리기**(최신 내용 위에 내 변경을 얹는다)와 **버리기** 중에 고른다. 자동 전송한 순간 409 `version_conflict`가 와도 지금처럼 다시 얹어 보내지 않고 이 선택으로 보낸다. 교사가 점수·의견을 써도 버전이 오르므로 선택 화면은 "다른 기기에서 바뀌었다"고 단정하지 않는다.
  - **이는 ADR 0022 결정 J("다시 들어오면 전송")와 O("다시 열리면 보낸다")를 마감 거부분에 한해 바꾼다.** 시간표로 닫힌 경우는 지금대로다. #166 구현 PR에서 ADR 0022 본문을 고친다.
  - 저장 상태는 새로 만들지 않고 기존 `closed`에 문구만 달리한다: "마감이 지나 서버에 저장되지 않았습니다. 이 기기에만 남아 있습니다." 화면 없는 전송(`PendingSync`)과 로그아웃도 남은 수에 넣는다.
  - 내용이 그대로면 `updatedAt`을 바꾸지 않는다. 지금은 거부될 때마다 `persist()`가 새로 써서(`autosave.ts:465` → `:304`, `sync-runner.tsx:27-36`) 7일이 끝나지 않는다. 실제 삭제는 마지막 변경에서 7일이 지난 뒤 **그 기기에서 학생 화면을 열 때** 일어난다(`purgeExpired`는 `sync-runner.tsx:32`에서만 부른다).
  - 사진은 기기에 보관하지 않는다. 올렸지만 셀에 붙지 못한 사진은 24시간 뒤 지워지므로, 그 id를 담은 보관분은 연장 뒤 `invalid_attachment`로 빠지고 다시 올리라고 알린다.
  - 옛 화면이 모르는 코드를 받으면 `closed`로 보관한다.
- **읽기**: 마감 뒤에도 내 표를 읽을 수 있다(수행평가 탭이 열린 시간에, ADR 0024 2절). 입력은 잠근다.
- **학생 화면**: 과제 목록과 표 위에 "마감 M월 D일 HH:MM"과 남은 시간을 보인다. `GET courses/:courseId/access` 응답에 `deadlines: { templateId: ISO }`(내 연장을 반영한 값)를 더한다. **게시되고 보관되지 않은 과제만** 싣고, 수행평가 탭이 닫혀 있으면 빈 객체다(ADR 0024 2절: 과제가 미리 보이지 않게). 화면은 지금처럼 서버의 `now`와 단조 시계 차이로만 남은 시간을 어림한다(`use-tab-access.ts`). 마감 1분 전에 한 번 저장하고 정각에 잠근다(`createTimeGate`와 같은 방식). 교사가 마감을 바꾸면 다음 조회(30초 안팎)에 반영된다.
- **교사 화면**: 템플릿 편집기에서 마감 지정·변경·삭제, 엔트리 목록에서 학생별 연장 지정·취소와 현재 실제 마감 표시. 과거 시각을 넣으면 "지금 바로 닫힙니다" 확인을 받는다.
- API: 마감은 기존 `PATCH admin/courses/:courseId/templates/:templateId`에 `dueAt`(ISO 또는 null). 연장은 `PUT`·`DELETE admin/courses/:courseId/templates/:templateId/extensions/:studentId`(`requireTeacher(courseId)`). 읽기 전용 학년도는 409.

## 7. 마감 뒤
- **자동 제출 없음**(ADR 0022 결정). 초안과 셀에 붙은 사진은 지우지 않는다. 셀에 붙지 못한 사진은 지금처럼 24시간 뒤 worker가 지운다(`worker/src/maintenance.ts:104-119`). 교사 화면과 xlsx에는 지금처럼 '미제출(임시저장)'로 나온다.
- 미제출 초안은 `graded`로 바꿀 수 없다(`gradeEntry`는 `submitted`만). 교사 전용 열과 총점은 쓸 수 있지만 셀 메모는 학생에게 보이지 않는다(assessment는 `graded`일 때만). 이 상태 규칙은 그대로 둔다(조율 판단). 채점을 끝내려면 연장해서 학생이 제출하게 한다.
- **재작성 허용**: 그 학생의 실제 마감이 지났으면 같은 요청에 연장 시각(`extendUntil`)을 받고, 없으면 409 `extension_required`다. 상태를 `draft`로 되돌리는 것과 연장을 한 트랜잭션으로 한다. 마감이 없거나 남아 있으면 지금과 같다. 요청에 `If-Match`가 있으면 마감보다 버전을 먼저 본다(ADR 0022 3절, 이슈 367).
- **마감 변경·삭제**: 언제든 가능하다. 늘리면 다시 쓸 수 있고, 앞당기면 그 순간부터 닫힌다. 이미 제출한 기록은 그대로다.

## 8. 복사·감사
- **복사하지 않는다**: 같은 강좌 복제(`duplicateTemplate`)와 라이브러리 복사(`copyTemplate`)의 사본은 마감이 없고 연장도 복사하지 않는다. 마감은 그 반의 일정이다. 두 함수는 열을 골라 만들기 때문에 추가 코드 없이 그렇게 된다. 라이브러리 미리보기에도 싣지 않는다.
- **감사**: 마감 변경은 `template.update`의 `fields`에 `due_at`, `meta.dueAt`(새 값 또는 null). 연장은 `sheet.extend`·`sheet.extend_cancel`(`target`은 **학생 id**, `meta`는 `templateId`·`studentNumber`·`until`. 학생 삭제 때 학생 id로 익명화된다, ADR 0028 5절). 거부된 학생 요청은 남기지 않는다.

## 9. 시험
- 단위: `isBeforeDeadline`의 직전·정각·직후, 연장이 늦을 때·이를 때, 마감 없음. 클라이언트 `deadline_passed` → `closed`와 마감 문구, 표시 저장, 재시도 없음(새로 고친 뒤에도), 거부 반복에도 `updatedAt` 불변, 버전이 같으면 자동 전송, 다르면 선택 대기, 올리기·버리기.
- 위의 "A/B" 두 기기 순서(거부 전·후에 B를 저장한 두 경우)에서 B가 덮이지 않는다.
- db: 4절의 여섯 경로 각각 마감 직전 성공·정각 거부. 탭 열림 + 마감 지남, 탭 닫힘 + 마감 전. 기기 보관분 순서(닫힘 → 마감 뒤 열림 → 거부, 서버 내용 불변). 연장 학생만 성공, 다른 학생 거부. 재작성 허용만으로는 거부. 마감 앞당기기와 쓰기 동시 실행. 복사본에 마감 없음. CHECK. 남의 강좌 교사의 연장 403, 학생 403, 내 강좌 경로에 **남의 학생 id**를 넣으면 404, 비활성 학생 404, 마감 없는 템플릿 409. 마감 뒤 재작성 허용에 연장이 없으면 409. access의 `deadlines`에 미게시·보관 과제 없음, 닫힌 탭에서 빈 객체. 감사. 자동 제출 없음(`no-auto-submit.test.ts`).
- e2e(iPad·크롬북, 시험 시계): 마감 지정 → 학생이 남은 시간 확인 → 정각 잠금과 안내 → 새로 고쳐도 초안 유지 → 연장 뒤 보관분 전송.

## 이유
- 마감을 서버가 판정해야 기기 보관분 우회가 막힌다. 기기 쪽 버림은 조작할 수 있다(이슈 166 결정 기록).
- 연장을 엔트리 열이 아니라 별도 표에 두면 결석생에게 빈 엔트리를 만들지 않고, 상태 전이(재작성 허용)와 섞이지 않는다.

## 결과
- 마이그레이션 하나: `sheet_templates.due_at`, CHECK, `sheet_due_extensions`.
- 학생 삭제(ADR 0028)의 대상 표가 하나 늘어난다.
- CLAUDE.md 절대 규칙 2의 학생 데이터 표 목록에 `sheet_due_extensions`를 더하고, 규칙 3을 "access 모듈의 판정 함수만 사용"으로 넓힌다(사용자 승인 2026-12-28). 실제 수정은 #166 구현 PR에서 한다.
- ADR 0022 결정 J·O를 마감 거부분에 한해 바꾸고, 보관 기록에 열 두 개가 늘어난다.
- #166 구현 PR에서 ADR 0024 29행·65행("학생별 예외는 하지 않는다"에 과제 마감 연장은 이 ADR이라는 말)과 ADR 0022 45행(재작성 허용에 `extendUntil`)도 함께 고친다.
- 학생 쓰기마다 템플릿 행 `KEY SHARE` 잠금이 하나 늘어난다. 같은 템플릿의 학생끼리는 서로 막지 않는다.

## ARCHITECTURE에 반영할 내용 (#166 구현 PR)
- 3절: `sheet_templates.due_at`, `sheet_due_extensions`와 삭제 정책.
- 4절 access: `isBeforeDeadline`·`loadDeadline`. "시간표는 `isOpen`, 과제 마감은 `isBeforeDeadline`, 둘 다 access 모듈"로 규칙 3의 설명을 넓힌다.
- 5절 API: 템플릿 PATCH의 `dueAt`, 연장 라우트, 재작성 허용의 `extendUntil`, 학생 쓰기의 423 `deadline_passed`, access 응답의 `deadlines`, `entries/mine` 과제의 `duePassed`.
