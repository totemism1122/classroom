# 0022 3단계 시트 엔진: 템플릿·엔트리 스키마, 상태, 동시성, 학생 첨부, 시간대 연결 (2026-12-01)
결정: 3단계는 시트 템플릿 편집기, 학생 그리드(자동 저장·오프라인·제출), problem_ref, 학생 첨부, 교사 열람·채점, xlsx 내보내기를 만든다. 표 다섯 개를 한 마이그레이션(`20261201090000_stage3_sheets`)으로 더하고 아래 일곱 가지를 정한다. 앱 코드는 이 ADR을 구현하는 뒤 이슈(#105~#115)가 쓴다. 이 ADR은 이슈 #31의 사용자 해석 확정(2026-12-01) 세 가지를 그대로 옮긴다: ① 마감 뒤 미제출 임시저장본도 교사 화면·xlsx에 '미제출(임시저장)'로 포함, ② 자동 저장이 곧 임시저장이고 제출은 학생 버튼으로만(시스템은 대신 제출하지 않음), ③ `access.isOpen`은 3단계에 "항상 열림"으로 먼저 두고 엔트리 쓰기 라우트에 연결하며 정적 시험으로 막는다.

## 1. 테이블
모든 id는 DB가 만드는 uuid, 시각은 timestamptz, 소유 기준은 `courses.teacher_id`(ADR 0014). JSON 열은 jsonb이고 CHECK로 객체임을 보장한다.
- `sheet_templates`(course_id, copied_from_id, title, mode, schema_json, version, published, archived_at, created_at, updated_at)
  - `mode`: `assessment`(기본)·`portfolio`(enum `sheet_mode`). `version`은 1부터이고 수정할 때마다 서비스가 1씩 올린다(#105).
  - `schema_json`은 ARCHITECTURE 3절의 문서다. `mode`·`version`은 열과 문서 안에 같은 값이 들어 있어야 하고 DB가 CHECK로 지킨다(`sheet_templates_schema_mode_matches`, `…_schema_version_matches`): 내보내기·복사가 문서만 보고도 자기 자신을 설명할 수 있고, 열이 색인·필터의 기준이다.
  - `published` 기본 false(새 템플릿과 복사본은 비공개로 시작). `archived_at`이 있으면 학생에게 숨는다(아래 삭제 정책). CHECK: title 공백 아님.
  - `copied_from_id`는 같은 표를 가리키고 원본이 지워지면 null(SET NULL, ADR 0014).
- `sheet_entries`(template_id, student_id, data_json, teacher_json, status, version, score, submitted_at, graded_at, reopened_at, last_saved_at, created_at, updated_at)
  - **학생당 템플릿당 한 행**(유일 제약 `(template_id, student_id)`). 가변 행(portfolio·growable)도 한 행이고 행들은 `data_json` 안의 배열이다.
  - `data_json`은 학생이 쓰는 셀만, `teacher_json`은 `teacherOnly` 열의 값만 담는다. 두 JSON을 **물리적으로 나눈 이유**: 절대 규칙 4(교사는 학생 입력 셀을 쓸 수 없고 학생은 teacherOnly 열을 쓸 수 없다)를 한 열에 섞인 값을 가르는 코드가 아니라 "학생 경로는 data_json만, 교사 경로는 teacher_json만 갱신한다"로 지키게 하고, 교사 쓰기가 학생 입력을 덮어쓰는 실수를 구조적으로 막기 위해서다. 응답은 두 JSON을 합쳐 주되 서버가 열 종류로 가른다(#107·#111).
  - 모양: `data_json = { "rows": [ { "id": "<rowId>", "cells": { "<columnKey>": <값> } } ] }`, `teacher_json = { "cells": { "<rowId>": { "<columnKey>": <값> } } }`. 값의 허용 형태는 #105의 유형별 검증이 정한다(image 셀의 값은 첨부 id 배열, problem_ref는 문항 id와 요약).
  - **행 식별(`rowId`)**: 행을 지우거나 순서를 바꿔도 메모·첨부·교사 값이 따라가도록 행마다 바뀌지 않는 id를 둔다. 고정 행(`rowMode: fixed`)은 템플릿이 정하는 `r1`…`r<rowCount>`(서버가 만들고 `data_json.rows`에는 값이 쓰인 행만 들어간다), 가변 행(`growable`·portfolio)은 **클라이언트가 만드는 uuid**다(오프라인에서 행을 추가할 수 있어야 하므로 서버가 줄 수 없다). 형식 `^[A-Za-z0-9_-]{1,40}$`, 한 엔트리 안에서 유일(서버 검사). 행을 지워도 그 행의 `cell_notes`와 `teacher_json` 값은 지우지 않는다(교사가 쓴 것이 학생의 삭제로 사라지지 않게. 화면 표시는 #111). 첨부는 지운다(아래 3).
  - `status`(enum `sheet_entry_status`): `empty`(기본)·`draft`·`submitted`·`graded`. 상태 전이는 2절. `version` 1부터(DB에 행이 없는 가상 empty는 API에서 version 0). `score` numeric(7,2) nullable, 0 이상(스냅숏 표에도 같은 열이 있다). `submitted_at`·`graded_at`·`reopened_at`·`last_saved_at` nullable.
  - CHECK: 상태와 시각이 어긋나지 않는다 — `submitted`·`graded`이면 `submitted_at`이 있고(`sheet_entries_submitted_at_by_status`), `graded`이면 `graded_at`이 있으며 아닐 때는 없다(`…_graded_at_by_status`), `empty`가 아니면 `last_saved_at`이 있고(`…_saved_at_by_status`), `empty`면 `data_json`은 빈 객체다(`…_empty_has_no_input`). `data_json`은 1MiB, `teacher_json`은 256KiB 이하(`…_json_size`, 클라이언트가 크기를 정하지 못하게 하는 바닥 방어). `sheet_templates.schema_json`도 256KiB 이하(`…_schema_size`).
  - `course_id`를 **중복 저장하지 않는다**. 강좌는 항상 `template.course_id` 하나에서만 나온다. 중복하면 "엔트리의 강좌 = 템플릿의 강좌"를 복합 FK `(template_id, course_id)`로 따로 지켜야 하고, 학생 이동(`students/:id/move`, 같은 교사의 강좌끼리)이 그 일관성과 부딪친다. 교사 쪽 조회는 `template: { courseId, course: { teacherId } }`(목록은 `template: { course: { teacherId } }`), 학생 쪽은 `studentId = session.studentId`에 `template: { courseId }`를 더한다. 조인 한 단계 비용은 학급 규모에서 무시할 수 있다. 학생이 다른 강좌로 이동하면(ADR 0009) 옛 강좌의 엔트리는 그대로 옛 템플릿에 남고 새 강좌 화면에는 나오지 않는다(소유 교사는 같다). **엔트리 학생과 템플릿 강좌의 일치는 DB가 아니라 생성 시점의 서비스 검사**다(학생 경로는 세션 학생의 강좌 = 템플릿 강좌, 교사 경로는 5절의 studentId 조회). 이동 뒤에는 어긋날 수 있고 이는 정상이다. **사용자 결정(2026-12-01) B**: 이동한 학생의 옛 템플릿 엔트리는 엔트리 기준으로 옛 강좌 교사의 목록·xlsx에 그대로 나오고 '다른 강좌로 이동'으로 표시한다(#111·#112).
- `sheet_entry_versions`(entry_id, student_id, version, data_json, teacher_json, status, score, submitted_at, graded_at, reason, created_at)
  - 엔트리의 쓰기 **직후 상태**를 그대로 복사한 스냅숏(`score`·`submitted_at`·`graded_at`까지 복사해 제출 시각·점수가 분쟁 때 증거가 된다). 세 이유 모두 같은 규칙이다. `reason`(enum `entry_version_reason`)은 `submit`·`reopen`·`periodic`. 유일 제약 `(entry_id, version)`.
  - 남기는 시점: ① 학생이 제출할 때(`submit`), ② 교사가 재작성을 허용할 때(`reopen`: 허용 직후 상태 = version n+1, status `draft`, 학생 입력·교사 값·score는 그대로, `submitted_at`·`graded_at`은 null. 채점 점수와 teacher_json은 이 reopen 스냅숏(직후 상태)에 남고, 제출 내용은 직전 `submit` 스냅숏이, 채점 시각은 audit(`sheet.grade`)가 남긴다. 직전 상태를 따로 복사하지 않으므로 `(entry_id, version)` 유일 제약과 부딪치지 않는다), ③ 자동 저장 중 마지막 스냅숏에서 10분 이상 지났을 때(`periodic`). 모두 엔트리를 쓰는 같은 트랜잭션에서 남긴다.
  - 보관: `periodic`은 엔트리별 **최근 50개**만 남기고 같은 트랜잭션에서 초과분을 지운다. `submit`·`reopen`은 지우지 않는다(제출본은 분쟁 때의 증거라 자동 저장 스냅숏에 밀려 사라지면 안 되고, 제출·재작성 횟수만큼이라 적다). 화면·복원 UI는 3단계에 없고 기록만 한다.
  - `student_id`는 엔트리의 학생과 항상 같다(복합 FK, 아래). 엔트리 삭제는 없지만 삭제되면 함께 지운다(CASCADE). 복합 FK의 ON UPDATE는 NO ACTION이다(id·student_id는 바뀌지 않는다).
- `entry_attachments`(entry_id, student_id, column_key, row_id, storage_key, original_name, mime, size, sha256, created_at): 학생이 이미지 셀에 올린 파일 한 개 = 한 행. 4절.
- `cell_notes`(entry_id, student_id, teacher_id, row_id, column_key, body, created_at, updated_at): 교사가 학생 셀에 다는 메모(ADR 0005). 셀 하나에 메모 하나(유일 제약 `(entry_id, row_id, column_key)`, 쓰기는 upsert), body 1~2000자(CHECK). xlsx에서는 셀 주석이 된다. `teacher_id`는 강좌를 가진 교사로 서비스가 채우고 `requireTeacher(courseId)`가 보장한다. **메인 판단**: 셀 메모는 학생 열(teacherOnly 아님)에만 달 수 있다. teacherOnly key에 대한 메모 쓰기는 400(결정 L의 일관 적용).

- **열 key 규칙**(#105가 schema 검증에 쓰고 DB가 `entry_attachments.column_key`·`cell_notes.column_key`에 CHECK로 같게 건다): `^[A-Za-z][A-Za-z0-9_]{0,39}$`, 템플릿 안에서 유일. 엔트리가 있으면 삭제한 열은 hidden으로 남고(같은 key·유형·teacherOnly로 다시 보내면 복원, 다르면 거부, 엔트리가 있는 템플릿의 같은 key의 유형·teacherOnly 변경도 거부하고 새 key로 새 열을 만든다), 엔트리가 없으면 지운다(#105 `mergeTemplateSchema`).
- **schema 정책 규칙**(#105 `src/modules/sheets`): teacherOnly 열은 required·image·problem_ref를 쓸 수 없다. portfolio는 growable만이고 required가 없다(제출이 없다). 숨기지 않은 열이 1개 이상 있어야 하고, 학생 열이 0개이면 관찰기록 표(결정 H)로 assessment·고정 행만 허용한다. 상한: schema 256KiB(jsonb 텍스트 바이트, DB CHECK와 같다), 열 60개(hidden 포함), 고정 행 1~200, 라벨 60자, 선택지 30개·각 60자, width 60~600, image maxCount 1~10(기본 1), text 500자, long_text 10000자, number |x|≤1e15, date 1900~2100년, version ≤ 2147483647. 길이 단위는 UTF-16 코드 유닛(JS `string.length`)이고 모든 문자열에서 NUL·외톨이 서로게이트를 거부한다. 새 템플릿의 version은 생성 경로(#106)가 1로 강제한다.

### 삭제 정책(FK)과 학생 데이터 소유
- 학생 데이터는 `sheet_entries`·`sheet_entry_versions`·`entry_attachments`·`cell_notes`이고 **모두 `student_id`를 직접 가진다**(절대 규칙 2의 `where: { studentId: session.studentId }`를 어느 표에서나 같은 모양으로 쓰기 위해). 세 자식 표의 `student_id`가 엔트리의 학생과 다른 행은 만들 수 없도록 `(entry_id, student_id) → sheet_entries(id, student_id)` **복합 FK**를 둔다(`sheet_entries`에 `(id, student_id)` 유일 제약이 있다). 서비스 코드의 실수로 한 학생의 엔트리에 다른 학생 소유로 첨부·메모가 붙을 수 없다.
- `student_id → students`는 네 표 모두 **RESTRICT**(학생을 빼는 방법은 inactive뿐, ADR 0009).
- `sheet_entries.template_id → sheet_templates`는 **RESTRICT**: 템플릿 삭제는 엔트리가 하나라도 있으면 DB가 막고 API는 409 `has_entries`로 답한다. 이때 교사에게는 **보관**(`archived_at`)을 권한다. 보관한 템플릿은 학생 목록·새 엔트리에서 빠지지만 기존 엔트리는 교사 화면·xlsx에서 그대로 열린다(복원 = `archived_at` null). 엔트리가 없는 템플릿(비공개 초안·방금 만든 것)은 하드 삭제를 허용한다.
- `sheet_templates.course_id → courses`는 RESTRICT(강좌는 학생·자료·소단원이 없을 때만 지워지고, 템플릿도 같은 조건이 된다. `deleteCourse`의 P2003 → 409 처리가 그대로 받는다).
- `sheet_entry_versions.entry_id`·`cell_notes.entry_id → sheet_entries`는 **CASCADE**(DB 안의 기록뿐이라 건너뛸 정리가 없다). `entry_attachments.entry_id`는 **RESTRICT**: 파일이 디스크에 있으므로 행만 DB가 지우면 파일이 고아가 된다. 첨부 삭제는 서비스 함수 한 곳이 행을 지운 같은 트랜잭션에서 키를 모으고 커밋 뒤에 파일을 지운다(ADR 0018의 blob 삭제와 같은 순서). 엔트리를 지우는 경로는 3단계에 없다.
- `cell_notes.teacher_id → teachers`는 RESTRICT(교사는 비활성화만 한다).
- 인덱스: sheet_templates(course_id, created_at)·(copied_from_id), sheet_entries(student_id)·(template_id, status), sheet_entry_versions(student_id)(유일 제약이 entry 조회를 맡는다), entry_attachments(entry_id, row_id, column_key)·(student_id), cell_notes(student_id)·(teacher_id).

## 2. 상태
`empty → draft → submitted → graded`. 시스템은 **어떤 경우에도 대신 제출하지 않는다**(마감·세션 만료·시간대 종료 어느 것도 `draft`를 `submitted`로 바꾸지 않는다).
- `empty`: 엔트리 행이 있지만 학생 입력이 없다. 학생이 처음 저장하기 전에 교사가 teacherOnly 값을 쓰려 할 때 서버가 만드는 행이 이 상태이고, 그 밖에는 **행이 아예 없다**. 행은 학생이 처음 저장할 때(`POST courses/:courseId/templates/:templateId/entry`) 만들어지고, 행이 없으면 `GET entries/mine`이 version 0의 empty로 보여 준다(GET이 쓰지 않는다).
- `draft`: 학생의 첫 자동 저장 때 `empty → draft`. 자동 저장이 곧 임시저장이다(#31). 변경 2초 뒤 또는 셀 이탈 때 바뀐 셀만 서버에 저장하고, 오프라인이면 기기(IndexedDB)에 두었다가 재시도한다(저장소 규칙은 #108). `draft`·`empty`에서만 학생이 쓸 수 있다.
- `submitted`: **학생이 제출 버튼을 눌렀을 때만**(`POST courses/:courseId/entries/:entryId/submit`). `assessment` 템플릿만 제출할 수 있고(portfolio는 400 `not_submittable`), 필수 열 검사(#105)를 통과해야 한다. 저장한 적 없는 `empty` 엔트리의 제출은 400 `entry_empty`다. `submitted_at`을 기록하고 `submit` 스냅숏을 남긴다. 제출 뒤 학생의 엔트리·첨부 쓰기는 403(`reopen` 전까지).
- `graded`: 교사의 **명시적 채점 완료 동작**(경로는 #111). teacherOnly 값·점수를 쓴다고 자동으로 바뀌지 않는다. 채점 뒤에도 teacherOnly 값은 고칠 수 있고 상태는 그대로다.
- `reopen`(재작성 허용, 교사): `submitted`·`graded → draft`. `submitted_at`·`graded_at`을 지우고 `reopened_at`을 기록하며 `reopen` 스냅숏을 남긴다. 학생 입력과 교사 값·메모는 그대로 둔다.
- portfolio는 제출이 없다. `empty → draft`만 있고 계속 `draft`로 누적된다. 교사의 teacherOnly·메모 쓰기는 상태와 무관하게 허용한다(상태를 바꾸지 않는다).
- **마감 뒤 `draft`는 교사 화면·xlsx에 포함**하고 상태 열에 assessment는 **'미제출(임시저장)'**, 제출본은 '제출', 채점본은 '채점 완료', 행 없음·`empty`는 '미작성', portfolio의 `draft`는 '작성 중'으로 보여 제출본과 구분한다(#111·#112).

- **사용자 결정(2026-12-01) A**: `graded`는 교사의 '채점 완료' 동작으로만 되고 점수 입력으로 자동 전이하지 않는다.
- **사용자 결정(2026-12-01) C**: 읽기 전용 학년도에서는 학생의 저장·제출·첨부와 교사의 채점·메모·재작성 허용·teacherOnly 쓰기가 모두 409다. 읽기와 xlsx 내보내기는 허용한다.
- **사용자 결정(2026-12-01) D(L이 teacherOnly 부분을 고친다)**: 셀 메모는 assessment에서는 `graded` 뒤에만, portfolio에서는 쓰자마자 학생에게 보인다(채점 전 의견이 새지 않게 서버가 학생 응답에서 거른다. #111). teacherOnly 열은 아래 L을 따른다.
- **사용자 결정(2026-12-01) L**: teacherOnly 열은 정의(라벨·유형·옵션)와 값 모두 학생에게 **어떤 경우에도**(채점 전·후, assessment·portfolio 모두) 보이지 않는다. 교사 화면·xlsx 전용이다(사용자 답: "학생에게 절대 안 보임", 관찰기록 표를 학생에게 숨긴 것과 같은 방침). 그래서 학생용 템플릿 목록은 teacherOnly 열 정의를 빼고, 학생 경로의 `entries/mine`·`ETag` 응답·409 `current`는 `teacher`를 항상 `{}`로 준다. 셀 메모는 L의 대상이 아니라 결정 D 그대로다. **메인 판단**: L의 사용자 답은 수행평가 맥락이었으나 teacherOnly가 학생에게 보일 이유가 portfolio에도 없어 portfolio에도 적용한다(어긋나면 되돌리기 쉽다: 학생 응답의 거르는 한 곳).
  - **메인 판단**: 셀 메모는 학생 열(teacherOnly 아님)에만 달 수 있다. teacherOnly key에 대한 메모 쓰기는 400(결정 L의 일관 적용).
- **사용자 결정(2026-12-01) M**: 엔트리 총점(`sheet_entries.score`)은 학생에게 어떤 경우에도 보이지 않는다(결정 L과 같은 취지, 교사 화면·xlsx 전용). 학생 응답(`entries/mine`·쓰기 응답·409 `current`)은 `score`를 싣지 않는다.
- **사용자 결정(2026-12-01) N**: 가변 행 엔트리의 행 수 상한은 500이다(`LIMITS.growableRows`). 쓰기 결과가 넘으면 400 `too_many_rows`("행은 500개까지 쓸 수 있습니다"). 고정 행은 rowCount 상한(200)이 이미 있다.
- **D와 재작성 허용**: 문자 그대로 적용한다. `graded → draft`로 재작성이 허용되면 다시 `graded`가 될 때까지 assessment의 셀 메모는 학생에게 숨겨진다(값은 지우지 않는다. teacherOnly 값은 L로 늘 숨겨져 있다).
- **사용자 결정(2026-12-01) E**: 엔트리가 있는 템플릿은 행 수(rowCount) 감소와 가변 행→고정 행 전환을 거부한다(학생 행이 사라진다). 이때 '템플릿을 복제해 새로 만드세요'로 안내한다. rowCount 증가와 고정→가변은 허용한다. 엔트리가 없으면 모두 허용.
- **사용자 결정(2026-12-01) F**: 엔트리가 있는 템플릿은 mode(수행평가/포트폴리오) 변경을 금지한다. 엔트리가 없으면 허용. 일반 표 ↔ 관찰기록 표(결정 H) 전환도 같은 종류 변경이라 금지한다(학생 열을 hidden으로만 남기는 경우 포함).
- **사용자 결정(2026-12-01) G**: assessment 제출의 필수 검사는 고정 행이면 r1…rN 모든 행의 필수 열, 가변 행이면 최소 1행이 있어야 하고 있는 행의 필수 열이다(행 0개 + 필수 열 있음 → 빠짐). 필수 체크박스는 true여야 한다. 저장한 적 없는 empty 엔트리는 그 전에 `entry_empty`로 막는다.
- **사용자 결정(2026-12-01) H(관찰기록 표)**: 학생 열(숨기지 않은 비 teacherOnly 열)이 0개인 템플릿은 교사만 기록하는 관찰기록 표이고 **assessment·고정 행으로만** 만들 수 있다(`parseTemplateSchema`가 거부, 사용자 답: 행은 고정 행만, 학생에게는 보이지 않게 쉬운 쪽). 판정은 `isObservationSheet(schema)`.
  - **학생에게 보이지 않는다**. 학생 경로의 템플릿 목록과 `entries/mine`에서 빠지고, 학생의 첫 저장·PATCH·submit·첨부는 미게시 템플릿과 같은 응답인 **403**으로 거부한다(3절 ②의 소유자 조건 조회 직후 `isObservationSheet`이면 미게시 템플릿과 같은 403이다. isOpen보다 앞이라 닫힌 시간에도 423이 아니라 403이므로 존재가 새지 않는다). 따라서 결정 D(메모 학생 공개)·L은 이 표에 적용되지 않는다(학생에게 아무것도 보이지 않는다). 필수 열 검사는 빈 배열이다.
  - **상태(이 표에 한한 예외, 2절의 draft·graded·portfolio 문장에 대한)**: 교사가 엔트리 행을 만들고(`POST admin/courses/:courseId/templates/:templateId/entries {studentId}`) teacherOnly 값을 쓰기 시작하면 `draft`(`last_saved_at`을 채움. `empty`로 만든 행은 `data_json`이 `{}`이고 `last_saved_at`이 null이라 `empty_has_no_input`·`saved_at_by_status`를 만족). 교사의 '기록 완료'는 `empty` 또는 `draft`에서 곧바로 `graded`가 되고 이때 `last_saved_at`·`submitted_at`·`graded_at`을 같은 시각으로 채운다(`submitted_at_by_status`·`graded_at_by_status`·`saved_at_by_status`를 만족, 스키마 변경 없음. 이 표에서 `submitted_at`은 기록 확정 시각이다). 학생 제출은 없다. `reopen`은 `submitted_at`·`graded_at`을 지우고 `draft`로 되돌린다.
  - **교사 목록·xlsx 상태 문구**: '기록 없음'(행 없음·`empty`)·'기록 중'(`draft`)·'기록 완료'(`graded`). '미제출(임시저장)'·'제출'은 쓰지 않는다. xlsx의 제출 시각 열은 이 표에서 '기록 확정 시각'으로 쓴다(#112).
  - **audit**: `sheet.grade`(기록 완료)와 `sheet.reopen`만 남고 `sheet.submit`은 없다.
- **사용자 결정(2026-12-01) I**: '채점 완료'(`graded`)는 `submitted` 엔트리에서만 된다(관찰기록 표는 결정 H의 `empty`·`draft` → 기록 완료 예외를 그대로 둔다). `draft`(미제출) 엔트리에는 교사가 점수·의견(teacherOnly)·메모를 적어 둘 수 있지만 `graded`로 바꿀 수 없고, 결정 L(teacherOnly 값)·D(메모)에 따라 학생에게 보이지 않는다(#111).
- **사용자 결정(2026-12-01) J**: 오프라인 보관분(IndexedDB)은 학생별 키로 나눠 보관한다. 로그아웃 때 마지막 전송을 시도하고, 실패분이 있으면 경고한 뒤 기기에 남겨 같은 학생이 다시 들어오면 전송한다. 7일이 지나면 삭제한다(#108).
- **사용자 결정(2026-12-01) K**: 보관(`archived_at`)과 게시 취소(`published = false`)는 **학생 화면에서만** 숨기고 작성분은 보존한다. 교사 화면은 그대로이고 채점·xlsx도 계속 된다. 교사는 보관함에서 복원(`archived_at = null`)할 수 있고 화면은 3단계에 둔다(#106). 엔트리가 하나라도 있으면 삭제는 409 `has_entries`이고 화면은 보관을 권한다(1절).
- **메인 판단(이슈 106, ADR 0014 적용)**:
  - 다른 강좌의 템플릿 id를 내 강좌 경로에 넣으면 404다(materials와 같다. 남의 강좌 경로 자체는 가드에서 403).
  - 템플릿 복제(`POST …/templates/:templateId/duplicate`)는 같은 강좌에 새 템플릿을 만든다: 비공개, version 1, `copied_from_id` = 원본, 제목은 "<원본> (복사)", **hidden 열은 뺀다**(숨긴 열은 기존 엔트리의 데이터를 보존하려는 것인데 사본에는 엔트리가 없다). 엔트리·첨부는 복사하지 않는다. 복제는 엔트리 때문에 막힌 변경(결정 E·F)의 우회 경로이므로 엔트리가 있는 템플릿도 복제할 수 있다.
  - 학생용 `GET courses/:courseId/templates`는 게시·미보관·관찰기록 표 아님만 주고, 열 정의는 hidden과 teacherOnly 열을 뺀다(결정 L). 학생에게 줄 때 `export` 설정과 `copiedFromId`는 빼서 준다.
  - 게시·보관은 별도 라우트 없이 `PATCH`의 `published`·`archived`(boolean) 필드다. 제목·게시·보관 변경은 version을 올리지 않고 **schema 변경(열·행·옵션·export)만** 올린다(내용이 같으면 올리지 않는다).
  - 문서(`schema`)를 보내는 PATCH는 `schema.version`을 **기대 버전**으로 쓴다: 저장된 version과 다르면 409 `template_stale`(본문 `current`에 최신 템플릿)이고 아무것도 쓰지 않는다(오래된 편집기 탭이 다른 탭의 저장을 덮어쓰거나, 그사이 숨겨진 열의 key를 새 열로 오인해 '복원'하는 사고를 막는다). 제목·게시·보관만 있는 PATCH는 버전과 무관하다. 편집기의 새 열 key는 `c` + 짧은 무작위 문자열이다(열 key 규칙 안, 기존·숨긴 key와 충돌 검사).
  - 400 `invalid_schema`는 본문에 `issues`(path·code·message)를 싣는다.
  - 템플릿 복사(#113) 때 함께 복사되는 참조 문항은 사본이 비공개로 시작한다(위 '사본은 비공개로 시작' 원칙, ADR 0014).
- **메인 판단(이슈 107, 엔트리 API)**:
  - 본문·검사 순서·409 `current`는 3절 그대로다. 오류 코드를 이렇게 쓴다: 400 `if_match_required`·`entry_empty`·`not_submittable`·`required_missing`(본문 `missing`, '행 없음' 분기는 rowId·key·label이 null), `rows_not_allowed`(고정 행에 add·remove·order), 403 `teacher_only_column`·`entry_locked`(제출·채점된 엔트리의 쓰기·재제출), 409 `read_only`·`not_reopenable`(재작성 허용 대상이 submitted·graded가 아님)·`template_stale`(첫 저장 중 템플릿 mode가 바뀜), 413 `entry_too_large`(data_json 1MiB 초과).
  - 적용 순서는 `rows.add` → `cells` → `rows.remove` → `rows.order`다. `cells`가 가리키는 행이 없으면 만든다(409 뒤에 자기 변경을 그대로 다시 보낼 수 있다). 고정 행은 값이 없는 행을 `data_json.rows`에서 빼고 번호 순으로 둔다.
  - 제출의 `If-Match`는 선택이다(서버의 최신 내용을 확정하는 동작이라 필수로 두지 않고, 보내면 그 버전과 같을 때만 제출한다). 제출 검사 순서는 portfolio 400 → 제출 뒤 403 → empty 400 → 필수 빠짐 400 → 읽기 전용 409 → (If-Match가 있으면) 버전 409다.
  - 학생 응답(`entries/mine`·쓰기 응답·409 `current`)의 `data`는 숨기지 않은 학생 열의 값만 준다(삭제한 열의 보존 값은 주지 않는다). 점수는 결정 M으로 주지 않는다. 셀 메모는 숨긴·teacherOnly 열의 것은 어느 경우에도 거른다.
  - 내용이 없는 첫 저장(적용 결과에 행이 없음)은 엔트리를 만들지 않고 200으로 version 0·id null의 empty를 돌려준다(행 없음, 교사 화면 '미작성' 유지).
  - 같은 값을 다시 보내는 PATCH는 쓰지 않고 현재 상태(version 그대로)를 돌려준다. periodic 스냅숏의 기준 시각은 마지막 스냅숏(없으면 엔트리를 만든 시각)이다.
  - 학생 쓰기 라우트는 소유자 조건 조회(isOpen의 tab을 얻는다)를 트랜잭션 밖에서 한 번, 행 잠금(`FOR UPDATE`) 뒤 트랜잭션 안에서 한 번 더 한다. 학생이 이미지 셀에 넣는 첨부 id가 이 엔트리·열·행의 것인지는 이슈 109, 행·셀 삭제 때의 첨부 삭제도 이슈 109가 이 쓰기 함수에 붙인다.
- **메인 판단(이슈 108, 학생 그리드)**:
  - 화면: `/courses/:courseId/assessment`·`/portfolio`(목록)와 `/courses/:courseId/<mode>/:templateId`(그리드). 주소의 mode가 템플릿의 mode와 다르거나 학생에게 보이지 않는 템플릿이면 404다. 사이드바 메뉴 "수행평가"·"포트폴리오"가 이 목록으로 간다.
  - 저장·보관 모듈은 화면과 분리해 `src/modules/sheets/client/`에 둔다(변경 묶음 `changes`, 상태 기계 `autosave`, 보관소 `offline-store`, 보관분 전송 `sync`, HTTP 연결 `http`).
  - **보관 시점(결정 J의 구체화)**: 변경은 서버로 보내기 *전에도* 기기(IndexedDB)에 두고 서버가 확인하면 지운다. "네트워크 실패 때 보관"만 하면 2초 디바운스 사이의 새로고침·탭 닫기·앱 종료에서 입력이 사라지기 때문이다(보관분의 키·7일 삭제·학생 분리는 결정 J 그대로). 보관소가 막혀 있어도(사생활 보호 모드 등) 저장은 계속된다.
  - 보관 위치: DB `classroom-sheets`의 `pending`, 키 `<학생 id>/<템플릿 id>`(uuid 둘), 값은 강좌 id·아직 서버가 확인하지 않은 변경(셀 값·행 추가/삭제)·마지막 변경 시각이다. 개별코드·이름·번호는 키에도 값에도 넣지 않는다. 조회는 항상 학생 id로 하고(다른 학생의 것은 보이지도 전송되지도 않는다) 마지막 변경 후 7일이 지난 것은 모든 학생 것에서 지운다.
  - 응답 처리: 네트워크 실패·5xx·401은 오프라인(보관 유지, 15초마다·온라인 복귀·탭 복귀 때 재시도), 423·게시 취소·보관·읽기 전용 409·그 밖의 403은 보관을 유지한 채 멈추고 안내를 보인다(다시 열리면 다음 전송 때 보낸다. 사용자 결정 O), 400·413은 안내를 보이고 보관을 유지한다(다음 변경 때 다시 시도). 셀 값 오류 400 `invalid_request`와 403 `teacher_only_column`(템플릿이 바뀌어 대기 변경이 맞지 않게 된 경우)은 사용자 결정 P로 처리한다. 400 `rows_not_allowed`·`too_many_rows`는 셀 오류가 아니다. 409 version_conflict와 template_stale는 3절 규칙 그대로이고 template_stale 재시도는 최대 2번이다. 409 `session_changed`는 아래 M1이다.
  - **로그아웃**(결정 J): 셸이 로그아웃 요청 전에 마지막 전송을 시도하고(요청마다 수 초 제한), 못 보낸 것이 있으면 "이 기기에 보관, 같은 번호로 다시 로그인하면 전송" 경고를 묻는다(취소하면 로그아웃하지 않는다). 보관소 목록을 읽지 못하면 "남은 변경을 확인하지 못했습니다" 경고를 같은 방식으로 묻는다. 학생 화면 어디서든 들어올 때·온라인 복귀·탭 복귀 때도 이 학생의 보관분을 보낸다.
  - **사용자 결정(2026-12-01) O(보관분 폐기)**: 기기 보관분은 엔트리가 이미 제출·채점된 경우(403 `entry_locked`, 또는 current·`entries/mine`의 상태가 submitted·graded)에만 버리고 "보내지 못한 변경 N개를 버렸습니다"를 알린다. 게시 취소·보관·읽기 전용 409·그 밖의 403은 보관을 유지한 채 멈추고(다시 열리면 보낸다) 아니면 7일 정리에 맡긴다. 이전의 메인 판단(403·읽기 전용 409·내려간 템플릿의 보관분 폐기)을 대체한다.
  - **사용자 결정(2026-12-01) P(무효가 된 값)**: 템플릿 변경으로 맞지 않게 된 미전송 값은 화면에 "템플릿이 바뀌어 저장하지 못한 값: …"을 보여 준 뒤 버리고 나머지는 보낸다. 구현: 위 400·403이면 템플릿을 다시 읽고 `resolveWritableColumn`·`validateCellValue`·`isValidRowId`로 대기 변경을 다시 검사해 무효한 셀만 떼어 내고 나머지를 보낸다(한 번의 전송 시도 안에서 한 번만. 그래도 거부되면 안내를 보이고 멈춘다). 값은 표 위 안내에 열 이름과 함께 보이고 칸이 남아 있으면 그 칸도 강조한다.
  - **M1 여러 탭 세션 섞임(API 계약 변경)**: 한 브라우저의 탭들은 쿠키(세션)를 공유하므로 한 탭에서 로그아웃하고 다른 학생이 로그인하면, 다른 탭에 남은 학생 A의 화면·보관분이 학생 B의 세션으로 B의 엔트리에 저장된다. 그래서 학생 쓰기 API(첫 저장 `POST …/templates/:templateId/entry`·`PATCH …/entries/:entryId`·`POST …/entries/:entryId/submit`, 이슈 109의 첨부 쓰기도 같다)와 `GET entries/mine`은 요청 헤더 `X-Student-Id: <학생 id>`(화면이 기대하는 학생)를 받는다. 값이 세션의 학생과 다르면 아무것도 쓰거나 주지 않고 **409 `session_changed`**("다른 학생으로 로그인되어 있습니다. 새로 고침하세요.")다. 헤더가 없으면 **400 `student_id_required`**로 거부한다(화면 클라이언트가 항상 보내므로 헤더 없는 경로를 열어 두지 않는다). 이 검사는 가드·같은 사이트 검사 바로 뒤, 소유자 조회·isOpen보다 앞이다(어떤 조회·쓰기도 하기 전). 클라이언트는 `session_changed`에서 보관분을 지우지 않고 저장기를 멈추며 "다른 학생으로 로그인되어 있습니다. 새로 고침하세요"를 보인다(보관분은 A가 다시 로그인하면 전송된다). 보조로 로그인·로그아웃 때 BroadcastChannel로 다른 탭을 새로 고침한다.
  - **마운트 때 최신 읽기(뒤로 가기)**: 브라우저의 뒤로 가기는 옛 화면 데이터를 다시 쓸 수 있어, 그리드는 마운트 때 `entries/mine`을 한 번 읽어 서버 버전이 더 높으면 그 내용으로 기준을 바꾸고 읽는 동안 입력을 막는다.
  - 제출은 서버에 저장된 내용을 확정하므로 화면이 먼저 미전송 변경을 저장하고(저장하지 못하면 제출하지 않는다) 확인 창을 거친다. 필수 빠짐은 그 칸을 강조하고, 행이 하나도 없어 빠진 경우(`rowId` null)는 칸 강조 없이 안내 문장으로 알린다.
  - 입력창 글자는 16px이다(셀 읽기 글자는 15px): 16px 미만이면 iPad Safari가 초점이 갈 때 화면을 확대한다(전역 규칙 globals.css). 그리드에 들어오면 사이드바를 접되 저장하지 않는 임시 값이라 사용자의 접기·펼치기 선택은 그대로다.
  - image·problem_ref 셀은 이슈 109·110이 입력기를 더하기 전까지 읽기 전용 자리다(값이 있으면 사진 장수·문항 요약을 보인다).
- 감사 기록(audit_log): 제출(`sheet.submit`, 학생)·재작성 허용(`sheet.reopen`, 교사)·채점 완료(`sheet.grade`, 교사)를 남긴다. target은 엔트리 id, meta는 템플릿 id와 학생 번호만(이름 없음, ADR 0009의 audit 규칙). 자동 저장·메모·teacherOnly 값은 남기지 않는다.
- problem_ref 셀이 가리키는 문항이 지워졌거나 비공개가 되면 학생·교사 화면은 '삭제된 문항'·'비공개 문항'으로 표시하고 셀 값(참조와 요약)은 보존한다(상세는 #110).

## 3. 동시성: 버전과 If-Match
- 엔트리의 `version`은 정수이고 **내용이 바뀌는 모든 쓰기**(학생 셀·행 변경, 교사 teacherOnly 쓰기, 제출, 재작성 허용, 채점)에서 1 올라간다. 내용이 바뀌지 않는 요청(같은 값 재전송)은 올리지 않는다.
- `PATCH`(학생 `courses/:courseId/entries/:entryId`, 교사 `admin/courses/:courseId/entries/:entryId`)는 `If-Match: "<version>"`(따옴표 포함 한 값)이 **필수**다. 없거나 모양이 틀리면 400 `if_match_required`. GET·쓰기 응답은 `ETag: "<version>"`을 같이 준다.
- 본문은 바뀐 것만: `{ cells: [{ rowId, key, value }], rows?: { add?: [{ id }], remove?: [rowId], order?: [rowId] } }`. `value: null`은 지움. 교사는 `cells`에 teacherOnly 열만 쓸 수 있다.
- 서버는 한 트랜잭션에서 엔트리 행을 `FOR UPDATE`로 잠그고 `student_id`(학생 경로)·`template.course.teacherId`(교사 경로) 조건과 상태·열 종류를 검사한 뒤 `version`이 같을 때만 반영한다. 검사 순서와 상태 코드: ① 가드(401·403) → ② **소유자 조건으로 엔트리·템플릿 조회**(학생은 `studentId = session.studentId`와 `template.courseId`, 교사는 `template.course.teacherId`. 없거나 남의 것이면 403이고 **`studentId` 조건 없는 선조회는 금지**) → ③ isOpen(학생 경로만, 423. `tab`은 ②에서 얻은 템플릿 mode로 정한다) → ④ 형식(400) → ⑤ 학생이 teacherOnly 열을 쓰거나 교사가 학생 열을 쓰면 403 → ⑥ 학생이 `submitted`·`graded` 엔트리에 쓰면 403(이어 적용한 결과 `data_json`이 1MiB를 넘으면 413 `entry_too_large`, 가변 행이 500개를 넘으면 400 `too_many_rows`. 이 400은 적용 결과로 판정하므로 teacherOnly 403·`entry_locked` 403보다 뒤에 온다) → ⑦ 읽기 전용 학년도면 409(2절 사용자 결정 C) → ⑧ 버전 불일치 409. 소유자 조회가 isOpen보다 앞이라 남의 엔트리는 시간과 무관하게 403이고 닫힌 시간에도 존재 여부가 새지 않는다.
- **409 응답**: `{ "error": { "code": "version_conflict", "message": "..." }, "current": { "id": "<entryId>", "version": <n>, "status": "...", "data": <data_json>, "teacher": <teacher_json> } }`. 클라이언트가 다시 읽지 않고 병합할 수 있게 최신 상태를 응답에 싣는다. 학생 경로의 `current.teacher`(그리고 `GET entries/mine`·`ETag` 응답)는 결정 L로 항상 `{}`다. 셀 메모는 결정 D로 거른다: assessment 엔트리가 `graded` 전이면 싣지 않는다(portfolio는 그대로 싣는다). 첫 저장 경쟁(같은 학생이 두 기기에서 동시에 처음 저장하면 유일 제약 위반)도 같은 409와 `current`로 답한다.
- **첫 저장 중 템플릿 mode 변경**: 엔트리가 없는 템플릿은 mode를 바꿀 수 있어, 첫 저장이 isOpen에 쓴 mode와 잠금 뒤의 mode가 다르면 409 `template_stale`이다. 이 409에는 `current`가 없고, 클라이언트는 템플릿(`GET courses/:courseId/templates`)을 다시 읽어 재시도한다.
- **클라이언트 병합 규칙**: 409를 받으면 사용자에게 오류로 보이지 않게 ① 아직 서버가 확인하지 않은 자기 변경(보낸 셀·행 연산)을 `current` 위에 다시 적용하고(같은 셀을 양쪽이 바꿨으면 자기 값이 이긴다 — 주 경우는 같은 학생의 다른 기기이고 같은 학생이므로 마지막 쓴 값이 맞다), ② `current.version`으로 다시 보낸다. 행 연산은 멱등이다(이미 있는 id 추가·없는 id 삭제는 건너뜀). 3번 연속 409면 멈추고 "다른 곳에서 바뀌었습니다" 상태로 두고 보관분을 지우지 않는다. 학생 셀과 teacherOnly 셀은 쓰는 사람이 달라 겹치지 않는다. 교사가 teacherOnly를 쓰면 `version`이 올라가므로 학생의 다음 자동 저장은 409를 한 번 받고(`current.teacher`는 `{}`이다) 자동으로 재전송한다. 교사의 쓰기도 같은 규칙으로 병합한다(학생이 그 사이 저장하면 409).
- **기대 학생 헤더(M1, 2절)**: 학생 쓰기 요청과 `entries/mine`은 `X-Student-Id` 헤더를 받는다(없으면 400 `student_id_required`, 세션의 학생과 다르면 409 `session_changed`). 위 검사 순서의 ①(가드) 바로 뒤, ②(소유자 조회) 앞에 온다.
- 오류 응답의 형식은 ARCHITECTURE 5절의 `{error:{code,message}}`이고 본문에 덧붙는 필드는 409 `version_conflict`의 `current`, 409 `template_stale`의 `current`(최신 템플릿), 400 `invalid_schema`의 `issues`다(`HttpError`의 `extra`는 #106이 더했다).
- **첫 저장·엔트리 생성의 잠금 규칙(#107 인계)**: 첫 저장과 엔트리를 만드는 모든 경로(교사 `POST admin/…/templates/:templateId/entries` 포함)는 트랜잭션 첫머리에 템플릿 행을 `FOR KEY SHARE`(또는 `FOR SHARE`)로 잠근 **뒤에** schema·published·archived·관찰기록 표 여부를 읽고 검증한 다음 INSERT한다. 잠금 순서는 템플릿 → 엔트리다. 템플릿 수정·삭제(`FOR UPDATE`)와 직렬화되어 결정 E·F와 삭제 정책을 우회하지 못한다. 기다리는 동안 템플릿이 지워지면 FK 위반(23503/P2003)이고 학생 경로는 미게시와 같은 403, 교사 경로는 404로 답한다.

## 4. 학생 첨부 저장: file_blobs와 분리
- 학생 파일은 `file_blobs`(교수 자료 전용, ADR 0018)에 넣지 않고 `entry_attachments`에 둔다. 공유 라이브러리(모든 교사가 읽고 복사)와 학생 데이터(담당 교사만)를 한 표에 섞으면 읽기 권한의 기준이 둘이 되고 라이브러리 복사가 학생 파일을 끌어갈 위험이 생긴다. 템플릿 복사는 스키마만 복사하므로(#113) 학생 첨부는 복사 대상이 아니다(ADR 0014).
- 열: `column_key`(템플릿의 image 열, 형식은 위 열 key 규칙), `row_id`(2절), `storage_key`(서버가 만든 uuid 키, unique), `original_name`(표시용으로만), `mime`·`size`·`sha256`(서버가 판정한 값). CHECK: `original_name`은 1~255자, mime은 `image/png`·`image/jpeg`·`image/webp`, `0 < size ≤ 5MiB`, sha256은 소문자 16진 64자, `storage_key`는 `entry/<ab>/<uuid>` 모양, `row_id`는 2절의 형식(`cell_notes.row_id`도 같다).
- 형식은 **png·jpeg·webp만**, 5MB. 확장자와 매직바이트를 둘 다 본다(ADR 0018 3절의 `sniff`와 같은 방식). **HEIC는 받지 않는다**: 서버에 HEIC 디코더가 없고, iPad Safari는 `<input type="file" accept="image/*">`로 고른·촬영한 사진을 올릴 때 JPEG로 바꿔 보내는 것이 보통이라 학생 기기에서는 문제가 없다고 본다. 이 가정은 실기기에서 확인이 필요하다 — 이슈 #109(촬영·업로드 구현)와 5단계 파일럿 항목으로 넘긴다(HEIC가 그대로 올라오면 415와 "사진을 JPEG로 바꿔 주세요" 안내).
- 저장 위치: 같은 `FILES_DIR` 볼륨의 **`entry/` 하위**(`entry/<uuid 앞 2글자>/<uuid>`). 교수 자료는 루트의 2자리 폴더에 있고 worker의 "행 없는 확정 파일" 정리(ADR 0018)는 그 2자리 폴더만 훑으므로 학생 첨부를 건드리지 않는다(DB 시험이 이 격리를 고정한다). 학생 첨부의 고아 파일 정리(업로드 도중 죽은 `.tmp`, 행 없는 파일, 24시간 지나도 어떤 셀도 참조하지 않는 첨부 행)는 #109가 worker에 별도 단계로 더한다.
- 셀과 첨부의 연결: image 셀의 값은 첨부 id 배열이고 `maxCount`는 서비스가 검사한다. 파일 서빙은 강좌 소속·소유자 검사 뒤에만(학생은 `student_id = 세션 학생`, 교사는 `entry.template.course.teacherId = 세션 교사`, 같은 403으로 존재 여부를 알리지 않는다).
- 삭제 시점: 학생이 셀에서 지우거나 행을 지울 때 첨부 행을 지우고 **파일은 커밋 뒤에** 지운다. 파일 삭제가 실패해도 행이 이미 없으므로 끊긴 참조는 없고 오류만 기록한다. 제출 뒤에는 첨부 추가·삭제 모두 403.

## 5. 경로와 가드(ADR 0010)
ADR 0010은 `api/admin/**`를 교사 전용, 그 밖의 `[courseId]` 아래를 학생 전용으로 고정한다. 그래서 ARCHITECTURE 5절 초안의 `PATCH entries/:id ⏱(S·T)` 한 경로는 둘로 나뉜다. 모든 경로는 `/api` 아래이고 첫 줄 가드의 `courseId`는 `(await params).courseId`다.
- 학생(`requireStudent(courseId)`, 대상은 이 강좌의 공개·미보관 템플릿과 내 엔트리만, 아니면 403): `GET courses/:courseId/templates` · `GET courses/:courseId/entries/mine` · `POST courses/:courseId/templates/:templateId/entry`(첫 저장 ⏱) · `PATCH courses/:courseId/entries/:entryId` ⏱ · `POST courses/:courseId/entries/:entryId/submit` ⏱ · `POST·DELETE courses/:courseId/entries/:entryId/attachments[/:attachmentId]` ⏱ · `GET …/attachments/:attachmentId`(읽기).
- 교사(`requireTeacher(courseId)`, 시간대 검사 없음): `admin/courses/:courseId/templates`(목록·생성·수정·삭제·복제) · `GET …/templates/:templateId/entries`(학생별 상태 목록, 엔트리 없는 학생 포함) · `POST …/templates/:templateId/entries`(`{studentId}`, 엔트리 없는 학생에게 teacherOnly를 쓰려 할 때 `empty` 행을 만든다. 템플릿은 `{ id, courseId }`로, 학생은 `{ id: studentId, courseId: 템플릿의 강좌 }`로 조회하고 없으면 `students.ts`의 기존 코드와 같은 404 `학생을 찾을 수 없습니다.`로 거부한다. 다른 강좌 학생의 엔트리는 만들어지지 않는다) · `GET·PATCH …/entries/:entryId`(PATCH는 teacherOnly 열만) · `POST …/entries/:entryId/reopen` · 채점 완료 · `…/entries/:entryId/notes`(메모 upsert·삭제) · `GET …/entries/:entryId/attachments/:attachmentId` · `GET …/templates/:templateId/export.xlsx`. 라이브러리 읽기·복사는 ADR 0014·0018의 `admin/library`·`library-copy`(`kind: template`).
- 학생 쓰기 라우트의 순서는 **가드 → 같은 사이트 검사 → 기대 학생 헤더 검사(M1, 2절) → 소유자 조건 조회 → isOpen → 나머지**다(3절 검사 순서). `GET entries/mine`도 가드 바로 뒤에 같은 헤더 검사를 둔다. 학생 경로의 엔트리·첨부 조회는 모두 `studentId = session.studentId`를 조건에 둔다(절대 규칙 2).
- 읽기 전용 학년도의 템플릿 생성·수정·삭제·복사는 409(강좌와 같은 규칙). 엔트리 쓰기의 읽기 전용 409는 2절 사용자 결정 C.
- #114 시드를 다시 돌릴 때 기존 시드 데이터는 첨부(행·파일) → 엔트리(버전·메모는 CASCADE) → 템플릿 순으로 지워야 한다(RESTRICT).
- 교사 쓰기는 학생의 열람 시간대와 무관하다(채점은 마감 뒤에 한다). 그래서 admin 엔트리 쓰기 라우트는 `isOpen`을 부르지 않고, 정적 시험이 이것도 고정한다(6절).

## 6. 시간대: isOpen 자리 구현과 정적 시험
- `src/modules/access/index.ts`에 `isOpen(courseId, tab, now): Promise<boolean>`를 둔다. **3단계의 본문은 항상 `true`**다. 타입은 4단계가 그대로 쓴다: `tab`은 학생 탭(`materials`·`problems`·`portfolio`·`assessment`·`ai`), `now`는 호출자가 넘기는 `Date`다(서버 시각 Asia/Seoul 변환은 판정 로직의 몫, `src/lib/time.ts`). 4단계는 이 함수 안만 채우고(manual_opens → overrides → access_windows, ARCHITECTURE 4절) 라우트는 고치지 않는다.
- 학생이 엔트리를 쓰는 모든 라우트의 핸들러 본문은 가드 다음에 다음 모양의 검사를 직접 둔다: `if (!(await isOpen(courseId, tab, new Date()))) throw new HttpError(423, "…", "closed")`. `tab`은 소유자 조건으로 조회한 템플릿의 mode에서 정한다(assessment → `assessment`, portfolio → `portfolio`). 그래서 `isOpen`은 가드 바로 다음이 아니라 소유자 조회 다음에 온다. 첫 인자는 가드에 넘긴 courseId와 같은 식이다. 423 분기는 3단계에서는 닿지 않는다(3단계 시험은 호출 연결을 보고, 시간 외 423 동작은 4단계 관문의 7절 [4] 항목이다).
- **정적 시험**(`tests/unit/entry-write-open-static.test.ts`): 학생 엔트리 쓰기 라우트 = `src/app/**/route.ts` 중 URL 세그먼트가 `admin`이 아니고 `[courseId]` 뒤에 `entries`·`entry` 세그먼트가 있는 파일의 `POST`·`PATCH`·`PUT`·`DELETE` 핸들러. 이 핸들러는 ① `@/modules/access`에서 원래 이름으로 import한 `isOpen`을 ② `if` 조건 안에서 `await`로 부르고 ③ 그 `if`의 분기가 `throw` 문장 하나이거나 블록의 마지막 문장이 `throw`이며 ④ 가드 문장보다 뒤에 있고 ⑤ 첫 인자가 가드에 넘긴 courseId와 같은 식이어야 한다. 또 admin이 아닌 경로에 `entries`·`entry` 세그먼트가 있는데 `[courseId]`가 없으면 위반이다(엔트리 경로는 `courses/[courseId]` 아래, 5절). 한계: 검사는 "호출이 있고 가드 뒤다"까지이고, `isOpen`이 쓰기보다 앞에 오는지는 정적으로 보지 않는다(소유자 조회·형식 검사 같은 읽기 사이에 올 수 있으므로 순서는 코드 리뷰가 본다). 반대로 admin 엔트리 쓰기 라우트는 `isOpen`을 import하거나 부르면 실패한다. 찾는 규칙 자체는 고정 예제(맞는 라우트·빠뜨린 라우트·결과를 안 쓰는 호출·await 없는 호출·GET·교사 라우트·무관한 라우트)로 검증하고, 실제 `src/app`의 엔트리 라우트(이슈 107의 다섯 개)에도 같은 규칙을 돌린다(새 라우트는 자동으로 걸린다).

## 7. 3단계에서 하지 않는 것
- `formula` 열(2학기 검토, ADR 0002)과 셀 병합·조건부 서식.
- AI 패널: 4단계. portfolio 화면에는 자리(빈 영역)만 둔다.
- `isOpen`의 판정 로직(manual_opens·overrides·windows), 시간 외 423 동작, 종료 1분 전 경고, 관리자 시간표 화면: 4단계.
- 엔트리 버전 이력의 조회·복원 화면(기록만 남긴다), 엔트리 삭제 경로, 학생 간 공유·댓글.

이유: 한 학생의 한 템플릿 작성물을 한 행으로 두면 자동 저장·제출·채점이 모두 한 행의 버전 하나로 직렬화되어 경합 규칙이 단순해진다. 학생·교사 값을 물리적으로 나누면 절대 규칙 4가 저장 계층에서도 드러난다. 학생 파일을 교수 자료와 분리하면 읽기 권한의 기준이 표마다 하나로 유지된다(ADR 0014). 시간대 검사를 3단계에 먼저 연결해 두고 정적 시험으로 막으면 4단계가 판정 로직만 바꿔도 연결이 빠질 수 없다.
결과: 마이그레이션은 표·열거형만 더하므로 빈 DB와 시드된 DB에 같게 적용된다. `docs/PLAN.md` 3단계 관문에 "자동 제출 없음, 임시저장/제출 상태 구분" 시험과 isOpen 연결 정적 시험이 들어간다. ARCHITECTURE 3·4·5·7절을 이 ADR에 맞춘다. 7절 [3] 항목(학생 간 엔트리·첨부 403, 교사 간 엔트리 403, 템플릿 읽기·복사 허용·수정·삭제 403)은 이 설계와 맞고, 교사가 학생 입력 셀을 쓰는 403과 학생이 teacherOnly 열을 쓰는 403은 #107·#111의 db 시험이 맡는다.
이력: 2026-12-01 최초(이슈 #104, #31 사용자 해석 확정 반영) · 같은 날 리뷰 반영(스냅숏 규칙 통일과 증거 열, 검사 순서, 사용자 결정 A~D, 감사 기록, 열 key·길이 CHECK) · 이슈 106 착수 때 사용자 결정 I·J·K와 템플릿 API 메인 판단 추가 · 이슈 107 엔트리 API 메인 판단 추가 · 결정 M·N 추가.
