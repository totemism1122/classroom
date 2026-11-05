# 0018 2단계 게시판: 자료·문항 스키마, 경로, 업로드, 마크다운, 캡처 억제 (2026-11-05)
결정: 2단계는 수업자료 게시판과 연습문제 게시판을 만든다. 표 일곱 개를 한 마이그레이션(`20261105090000_stage2_boards`)으로 더하고, 아래 여덟 가지를 정한다. 앱 코드는 이 ADR을 구현하는 뒤 이슈들이 쓴다.

## 1. 테이블
모든 id는 DB가 만드는 uuid, 시각은 timestamptz, 소유 기준은 `courses.teacher_id`(ADR 0014)다. 문항은 `course_id`를 따로 두지 않고 소단원을 통해 강좌에 속한다(`problems.unit_id → units.course_id`, 문항 조회·수정의 강좌 조건은 `unit: { courseId }`).
- `materials`(course_id, copied_from_id, title, body_md, pinned, published, created_at, updated_at). `published` 기본 false: 새 글과 복사본은 교사가 확인한 뒤 공개한다.
- `material_files`(material_id, kind, title, sort, blob_id nullable, external_url nullable, link_public nullable). kind는 pdf·hwp(hwpx 포함)·docx·xlsx·video_link·gdoc_link·video(서버 mp4, 예비)·other. 저장 파일 종류는 `blob_id`만, 링크 종류(video_link·gdoc_link)는 `external_url`만 가진다(CHECK `material_files_target_by_kind`). `link_public`은 gdoc_link에만 값이 있다(true·false = 공개 검사 결과, null = 검사 전·검사 실패; CHECK `material_files_link_public_gdoc_only`). video_link는 정규화한 주소(`https://www.youtube.com/watch?v=<11자>`, `https://vimeo.com/<숫자>`)만 저장하고 임베드 주소는 만들어 쓴다(ADR 0003).
- `file_blobs`(storage_key unique, original_name, mime, size, sha256, preview_key, status none·queued·ready·failed, created_by_teacher_id, created_at): 서버가 저장한 파일 한 개 = 한 행. **교수 자료(자료 첨부·문항 그림) 전용**이다. 3단계의 학생 업로드(`entry_attachments`)는 이 표를 쓰지 않고 다른 표를 쓴다(공유 라이브러리와 학생 데이터를 섞지 않는다). 참조 수 열은 없다: 참조는 `material_files.blob_id`와 `problem_images.blob_id`의 행이고 "참조 수"는 두 표의 행 수다(아래 "blob 참조·삭제"). `created_at`은 고아 정리(24시간)를 위해 더한 열이다. CHECK: size > 0, sha256은 소문자 16진 64자.
- `units`(course_id, copied_from_id, chapter 대단원 이름, section 소단원 표기, title, sort, solution_visible_low·mid·high 기본 false).
- `problems`(unit_id, copied_from_id, difficulty low·mid·high, body_md, answer_md, solution_md, sort, published 기본 false). answer_md·solution_md 기본 빈 문자열.
- `problem_images`(problem_id, blob_id, field body·answer·solution; PK (problem_id, blob_id, field)): 문항 마크다운 안의 그림 참조(7절 문법)를 문항 저장 때 다시 계산해 둔 표. 그림 응답의 권한 검사와 blob 참조 수가 이 표를 쓴다. problem_id는 CASCADE, blob_id는 RESTRICT.
- `problem_views`(problem_id, student_id, opened_at, dwell_ms ≥ 0 기본 0): 학생 데이터(절대 규칙 2). 학생 화면이 문항을 닫거나 숨길 때 `dwellMs`를 한 번 보내고(sendBeacon), 서버는 0~1,800,000(30분)으로 잘라 `opened_at = 수신 시각 − dwell_ms`로 기록한다(클라이언트 시계를 믿지 않는다). 남용 방지: 같은 학생·같은 문항의 직전 기록이 끝난 시각(`opened_at + dwell_ms`)에서 60초 안에 시작한 열람은 새 행을 만들지 않고 그 행의 `dwell_ms`에 더한다(합계도 30분 상한). 학생당 분당 30건을 넘으면 429.
- `copied_from_id`(materials·units·problems)는 같은 표를 가리키고 원본이 지워지면 null(SET NULL, ADR 0014).
- 삭제 정책(FK):
  - `problem_views.student_id → students`는 RESTRICT(학생을 빼는 방법은 inactive뿐, ADR 0009).
  - **`problem_views.problem_id → problems`는 CASCADE**(아래 "문항 삭제와 열람 기록").
  - **`problem_images.problem_id → problems`는 CASCADE, `problem_images.blob_id`·`material_files.blob_id → file_blobs`는 RESTRICT**: 참조되는 blob 행은 DB가 지우지 못하게 막는다.
  - 강좌 → 자료·소단원, 소단원 → 문항, 자료 → 첨부, 교사 → 저장 파일은 RESTRICT. 삭제는 참조 행을 지운 같은 트랜잭션에서 blob 조건부 삭제를 실행하는 서비스 함수 한 곳으로만 한다(강좌 삭제는 학생이 없을 때만 가능하다는 ADR 0009에 자료·소단원이 없을 때만이 더해진다).
- 인덱스: materials(course_id, pinned, created_at), material_files(material_id, sort)·(blob_id), units(course_id, sort), problems(unit_id, difficulty, sort), problem_images(blob_id), problem_views(problem_id, opened_at)·(student_id, opened_at), copied_from_id 각각.

### blob 참조·삭제: 참조 표 + FK RESTRICT
ADR 0014의 "자료 파일은 참조 공유, 마지막 참조가 사라질 때 삭제"를 참조 수 열이 아니라 참조 표의 행으로 구현한다. 열은 동시 요청에서 어긋나지만(읽고 쓰는 사이에 다른 요청이 끼어든다) FK는 DB가 직렬화한다.
- 삭제(해제 절차): 서비스 한 곳이 같은 트랜잭션에서 ① 참조 행(`material_files` 또는 `problem_images`)을 지우고, ② `SELECT id FROM file_blobs WHERE id = $1 FOR UPDATE`로 blob 행을 **먼저 잠그고**, ③ **별도 문장으로** `DELETE FROM file_blobs WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM material_files WHERE blob_id = $1) AND NOT EXISTS (SELECT 1 FROM problem_images WHERE blob_id = $1) RETURNING storage_key, preview_key`를 실행한다. 돌려받은 키의 실제 파일은 **커밋한 뒤에** 지운다(파일 삭제가 실패해도 행이 이미 없어 끊긴 참조는 생기지 않고 오류만 기록한다). ②와 ③을 한 문장으로 합치면 안 된다(아래).
- 직렬화 근거(임시 PostgreSQL 16, READ COMMITTED에서 확인): 참조를 추가하는 쪽은 FK 검사로 blob 행에 `FOR KEY SHARE` 잠금만 걸고 blob 행을 새 버전으로 만들지 않는다. 그래서 ②의 `FOR UPDATE`가 그 커밋을 기다린 뒤 풀리고, ③은 **새 스냅숏**을 받아 방금 커밋된 참조를 보고 0행으로 끝나며 트랜잭션은 오류 없이 커밋된다. ②를 빼고 `DELETE … WHERE NOT EXISTS`만 쓰면 기다리던 삭제가 이미 정해진 스냅숏의 NOT EXISTS를 다시 평가하지 않고 지우러 가서 **항상 23503(RESTRICT 위반)**이 나고, 오류가 난 트랜잭션은 통째로 중단되어 문항 삭제·수정 요청이 롤백되므로(500) "아직 참조됨으로 읽고 넘어간다"는 불가능하다. 또 마지막 두 참조를 두 트랜잭션이 동시에 지울 때 ②가 없으면 서로의 미커밋 삭제를 못 봐 둘 다 0행으로 끝나 blob이 고아로 남는다(②가 있으면 둘째가 첫째의 커밋을 기다렸다가 지운다). 삭제가 먼저 blob 행을 지운 뒤(커밋 전) 참조를 추가하면 추가하는 쪽이 FK 위반(23503)으로 실패하고 API는 409로 응답한다. 어느 쪽이든 참조 행은 있는데 blob이 없는 상태가 생기지 않는다(`tests/db/stage2-schema.test.ts` 경합 1·2·3이 이 순서들을 실제로 겹쳐 확인한다).
- 문항 저장: 문항 행을 `FOR UPDATE`로 잠그고, 본문·정답·해설의 `blob:<id>`를 파싱해 `problem_images`를 다시 계산해 차이만 반영한다(빠진 참조는 지우고 위 삭제 절차, 새 참조는 추가). 새로 참조하는 blob은 ① 존재하고 ② mime이 `image/png`·`image/jpeg`·`image/webp`이며 ③ 내가 올린 것(`created_by_teacher_id` = 나)이거나 이미 어떤 자료·문항이 참조 중인 것(라이브러리 읽기 대상)이어야 한다. 하나라도 어기면 400이다. 24시간이 지나 이미 정리된 blob을 참조해 저장해도 ①에서 400이다.
- 자료 첨부의 blob은 내가 올린 것만 허용한다. 남의 파일은 library-copy 경로로만 가져온다.
- 고아 정리: 올렸지만 어디에서도 참조되지 않은 blob(업로드 후 저장을 안 한 경우)은 worker가 한 문장으로 지운다: `WITH c AS (SELECT id FROM file_blobs WHERE created_at < now() - interval '24 hours' AND NOT EXISTS (…material_files…) AND NOT EXISTS (…problem_images…) FOR UPDATE SKIP LOCKED) DELETE FROM file_blobs WHERE id IN (SELECT id FROM c) AND NOT EXISTS (…) AND NOT EXISTS (…) RETURNING storage_key, preview_key`(후보를 잠그고 같은 문장 안에서 참조를 다시 확인하며, 다른 트랜잭션이 잠근 행은 건너뛴다). 파일은 커밋 뒤에 지운다.

### 문항 삭제와 열람 기록: CASCADE로 정한다
- 열람 기록은 "어느 문항을 얼마나 봤나"를 담는 파생 기록이라 문항이 없으면 의미가 없다. 문항이 지워진 뒤에는 집계할 대상도, 이상 패턴(4단계)을 해석할 근거도 없다.
- RESTRICT로 두면 학생이 한 번이라도 연 문항은 교사가 지울 수 없게 된다. ADR 0014는 원본 수정·삭제를 소유 교사에게 보장하므로, 삭제가 막히면 비공개(`published = false`)로 숨기는 길만 남아 라이브러리가 계속 쌓인다.
- 지워지는 기록은 그 문항이 속한 강좌의 학생 것뿐이고(학생은 자기 강좌 문항만 연다), 지우는 교사가 바로 그 강좌의 소유자다. 다른 교사의 데이터가 사라지지 않고 학생 행도 남는다(student_id RESTRICT 유지). 사본은 별개 문항이라 영향이 없다.
- 문항 삭제는 audit에 문항 id와 지운 열람 기록 수를 남긴다(번호·이름은 남기지 않는다).

## 2. 경로: 강좌 밖 학생 경로를 강좌 아래로 옮긴다
ADR 0010의 `[courseId]` 가드 규칙(학생 경로는 `requireStudent(courseId)`)을 바꾸지 않기 위해 ARCHITECTURE 5절의 `GET files/:id`·`GET units/:id/problems`·`POST problems/:id/view`를 다음으로 바꾼다. 학생 경로는 모두 첫 줄 `requireStudent(courseId)`이고 대상이 그 강좌 안에 있고 공개 상태(`published`)인지 서버가 확인한다. 아니면 403(존재 여부를 알리지 않는다).
- `GET /api/courses/:courseId/files/:fileId`(S): `fileId`는 `material_files.id`. 자료가 이 강좌 소속·공개일 때만. 저장 파일은 Range 스트리밍(`Accept-Ranges`·206), docx·xlsx는 변환본(`preview_key`)과 원본을 구분해 준다. 링크 종류는 이 경로가 아니라 자료 목록 응답의 임베드 정보로 준다.
- `GET /api/admin/files/:fileId`(T): 첫 줄 `requireTeacher()`. 라이브러리 읽기이므로 모든 교사의 자료 파일을 볼 수 있다(ADR 0014).
- `GET /api/courses/:courseId/units/:unitId/problems`(S): 이 강좌의 소단원, 공개 문항만. 응답에는 본문(렌더한 HTML)만 넣고 정답·해설은 넣지 않는다.
- `GET /api/courses/:courseId/problems/:problemId/answer`(S): 학생이 "확인"을 누르면 받는다. 문항이 이 강좌 소속·공개일 때 정답(`answer_md`)을 렌더해 주고, 해설(`solution_md`)은 그 소단원의 `solution_visible_<난이도>`가 true일 때만 넣는다(서버가 거르므로 비공개 텍스트가 클라이언트에 가지 않는다).
- `POST /api/courses/:courseId/problems/:problemId/view`(S): `problem_views`에 한 행. 본문은 `{ dwellMs }`, 쓰기는 `student_id = session.studentId`로만.
- 문항 그림: `GET /api/courses/:courseId/problems/:problemId/images/:blobId`와 `GET /api/admin/problems/:problemId/images/:blobId`(T). 조건은 둘 다 `problem_images` 조인 한 번으로 정한다. 학생 경로: 문항이 이 강좌 소속·공개이고 `problem_images`에 `(problemId, blobId, field)` 행이 있으며, `field`가 body·answer이거나 solution이면서 그 소단원의 `solution_visible_<난이도>`가 true일 때만(본문·정답의 그림은 항상, 해설의 그림은 해설이 공개된 뒤에만, 그 밖은 403). 교사 경로: 첫 줄 `requireTeacher()`(라이브러리 읽기)를 거친 뒤 그 문항이 그 blob을 참조하기만 하면 되고 해설의 그림도 허용한다. 학생이 다른 문항의 blob id를 적어 넣어도 이 조인에서 걸린다. 업로드는 `POST /api/admin/courses/:courseId/problem-images`(T, 3절 규칙, 응답은 `blobId`와 삽입할 마크다운 문자열)와 `POST /api/admin/courses/:courseId/materials/:materialId/files`(T, 저장 파일 업로드 또는 링크 JSON)다. 그림 두 경로와 업로드 두 경로는 이 ADR이 새로 정하고, 나머지 관리 CRUD는 ARCHITECTURE 5절의 기존 경로를 따른다.
- 공유 라이브러리: `GET /api/admin/library?kind=materials|units`(`templates`는 3단계)는 첫 줄 `requireTeacher()`, `POST /api/admin/courses/:courseId/library-copy {kind: material|unit|problem, id, targetUnitId?}`는 첫 줄 `requireTeacher(courseId)`(복사해 넣을 내 강좌). `problem`은 내 소단원(`targetUnitId`, 대상 소단원도 `courseId` 소속 검사)으로 복사하고 `material`·`unit`은 `courseId` 강좌로 복사한다. 사본은 `copied_from_id`를 기록하고 `published = false`·`pinned = false`로 시작한다. 자료 복사는 첨부 행을 새로 만들되 `blob_id`는 같은 값을 가리킨다(참조 행이 늘어난 것이 곧 참조 수 증가다). 소단원 복사는 소속 문항을 모두 복사하고 문항마다 `problem_images` 행을 새로 만든다(같은 blob을 가리킨다). 남의 blob을 내 것으로 가져오는 길은 이 경로뿐이다.
- 열람 기록 조회: 교사가 보는 `problem_views` 집계는 `problem: { unit: { course: { teacherId } } }` 조건을 쓴다.

## 3. 업로드
- 허용: pdf·docx·xlsx·hwp·hwpx 각 50MB(Caddy 상한 2GB와 별개로 앱이 센다), 문항 그림 png·jpg·webp 각 5MB. 그 밖(svg·gif·html·실행 파일·압축 파일)은 거부한다.
- 확장자와 매직바이트를 **둘 다** 검사한다: pdf `%PDF-`, png `89 50 4E 47 0D 0A 1A 0A`, jpg `FF D8 FF`, webp `RIFF????WEBP`, hwp `D0 CF 11 E0 A1 B1 1A E1`(OLE)에 더해 OLE 안의 `FileHeader` 스트림이 `HWP Document File`로 시작하는지(미니 스트림의 첫 17바이트만 읽는다. OLE 매직바이트만 보면 `.doc`·`.xls`가 `.hwp`로 통과한다, #47 리뷰), docx·xlsx·hwpx는 ZIP(`50 4B 03 04`)에 더해 중앙 디렉터리에서 각각 `word/document.xml`·`xl/workbook.xml`·`Contents/content.hpf`가 있는지만 본다(hwpx는 `mimetype` 항목을 판별에 쓰지 않는다: EPUB·ODT에도 있다)(앱 서버는 압축을 풀지 않는다. 변환은 worker의 LibreOffice가 시간 제한을 두고 한다). 확장자와 내용이 어긋나면 400.
- `mime`·`kind`는 서버가 판정한 값을 저장한다(업로드 헤더의 Content-Type을 믿지 않는다). hwpx는 kind hwp로 둔다.
- `storage_key`는 서버가 `crypto.randomUUID()`로 만든다(예: `ab/ab12…`, 확장자 없음, 정규식으로 검증). 원본 이름은 `original_name`에 표시용으로만 두고 경로·헤더 이름에 그대로 쓰지 않는다(다운로드는 `Content-Disposition: attachment; filename*=UTF-8''…`, 제어문자·경로 구분자 제거). 모든 파일 응답에 `X-Content-Type-Options: nosniff`. 경로 조작(`..`·절대경로)은 키 형식 검증에서 걸린다.
- 업로드는 임시 경로에 받아 검사한 뒤 `file_blobs` 행과 함께 확정한다. 검사 실패 시 임시 파일을 지운다. docx·xlsx는 `status = queued`로 변환 큐에 등록하고(pdf·hwp는 none), 변환 실패(`failed`)는 원본 다운로드만 제공하고 교사에게 표시한다.
이유: 업로드는 교사 전용이라 바이러스 검사는 하지 않지만(기획서 4.3), 확장자만 믿으면 위장 파일이 그대로 학생 기기에 내려간다. 저장 경로를 서버가 정하면 경로 조작이 입력에서 사라진다.

## 4. 외부 요청: 구글 문서 공개 검사만 허용
ARCHITECTURE 1절의 "외부 호출은 Claude API뿐"을 "Claude API(서버 전용)와 구글 문서 공개 검사(HEAD)뿐"으로 고친다. 유튜브·Vimeo는 서버가 어떤 요청도 보내지 않는다(임베드 주소만 만든다).
- 호스트는 `docs.google.com` 고정. 교사가 붙인 주소에서는 문서 종류(`document`·`spreadsheets`·`presentation`)와 문서 ID만 뽑고, ID는 `^[A-Za-z0-9_-]{25,100}$`를 통과한 것만 쓴다. 서버가 `https://docs.google.com/<종류>/d/<ID>/preview`를 직접 만들어 HEAD를 보낸다(교사 입력이 호스트·경로·쿼리에 들어가지 않는다).
- 리다이렉트를 따라가지 않는다(`redirect: "manual"`). 200이면 `link_public = true`, 3xx(로그인 화면으로 가는 비공개 문서)·401·403·404는 false, 시간 초과(5초)·네트워크 오류는 null(검사 불가, 저장은 허용하고 교사에게 확인 안내).
- 교사가 링크를 저장하거나 "다시 확인"을 누를 때만 보낸다. 학생이 자료를 여는 요청에서는 보내지 않는다. 교사별 분당 횟수 제한을 둔다(구현 이슈가 값을 정한다).
- 임베드: 구글 문서는 `<iframe src=…/preview>`(새 창 열기 병행), 영상은 `youtube-nocookie.com/embed/<id>?rel=0&enablejsapi=1`, `player.vimeo.com/video/<id>`. CSP는 ADR 0019 "정책"·"열어 둔 것" 절이 정한다: `frame-src`는 `www.youtube-nocookie.com`·`player.vimeo.com`·`docs.google.com` 세 호스트뿐이고, YouTube IFrame API·Vimeo Player SDK 스크립트는 nonce가 붙은 로더가 넣어 `strict-dynamic`으로 허용한다(호스트를 `script-src`에 더하지 않는다).
이유: 공개가 아닌 문서는 학생에게 로그인 화면이 떠서 쓸모가 없으므로 올리는 순간 알려야 한다. 호스트·ID·경로를 서버가 만들면 SSRF(서버가 내부 주소를 두드리게 하는 요청)가 막히고, 리다이렉트를 따르지 않으면 우회 경로가 없다.

## 5. 영상 이어보기
재생 위치는 학생 기기의 localStorage에만 저장한다. 키는 `classroom.video.<studentId>.<material_files.id>`, 값은 초 단위 숫자 하나다. 서버 테이블·API는 없다. 위치는 재생 중 10초마다와 일시정지·이탈 때 쓰고, 끝 5초 안이면 지운다. 위치 읽기·이동은 YouTube IFrame API·Vimeo Player SDK를 쓰고 불러오지 못하면 이어보기만 포기한다(재생은 정상). 접근은 try/catch로 감싼다(저장소가 막혀도 화면은 동작).
이유: 기기별 이어보기면 충분하고 서버에 학생 행동 데이터를 늘리지 않는다(개인정보 최소). 크롬북·아이패드는 학생이 기기를 나눠 쓸 수 있으므로 키에 학생 id를 넣어 서로의 위치가 섞이지 않게 한다.

## 6. 캡처 억제 (기획서 탭 1의 3.4절)
웹에서 캡처를 막을 수는 없다. 목표는 "대량 유출을 번거롭게 하고 유출 시 출처를 식별"이다. 계층별 수단과 한계:
- 복사 차단: 문항 영역에 `user-select: none`·`-webkit-touch-callout: none`, `contextmenu`·`copy`·`cut`·`dragstart` 차단, `@media print`로 빈 페이지, Ctrl+P·S 차단. 한계: 개발자 도구로 해제할 수 있다.
- 렌더링: 문항은 한 번에 1문항만 DOM에 둔다. 그림은 `<img>`가 아니라 `<canvas>`에 그린다(이미지를 `fetch`로 받아 그린 뒤 객체 URL을 해제; 길게 눌러 저장·우클릭 저장 방지). 한계: 스크린샷은 못 막는다. 수식 텍스트는 KaTeX DOM이므로 복사는 위 차단에만 기댄다.
- 노출 제한: `visibilitychange`·`blur`로 탭 이탈·창 비활성 때 내용을 흐리게 한다. 한계: 1문항씩은 찍힌다.
- 워터마크(가장 실효적): 문항 위에 반투명 대각선 반복 문구를 겹친다. 문구는 **`번호 이름 MM-DD HH:mm`**(이름이 없으면 번호만, 예 `07 홍길동 10-21 10:52`), 불투명도 **10%**, `pointer-events: none`. 시각은 서버 응답 시각(Asia/Seoul)이다. 지워지면 `MutationObserver`가 되살린다. 한계: 편집으로 지울 수 있으나 번거롭다.
- 로그: `problem_views`에 열람 시각·체류 시간을 남긴다(1절). 이상 패턴 알림은 4단계. 한계: 사후 확인이다.
- 아이패드: `-webkit-user-select: none`. 화면 기록은 막을 수 없다(DRM 영상에만 해당).
운영 면에서는 "연습문제는 학습용이며 평가 문항과 다르다"고 안내해 유출 동기를 낮춘다(운영 제안서).

## 7. 마크다운
- **서버에서 렌더하고 정화한 HTML만 클라이언트에 준다.** 해설 공개 조건(`solution_visible_*`)이 서버에서 걸러지므로 비공개 마크다운이 응답에 없고, 클라이언트에 마크다운 파서·정화기를 싣지 않는다. 교사 편집기 미리보기도 `POST`로 서버가 렌더한 결과를 쓴다(같은 파이프라인).
- 라이브러리(이 이슈에서는 설치하지 않고 문서만, 설치할 때 정확한 버전을 고정하고 `npm audit`를 본다): **unified**, `remark-parse`, `remark-gfm`(표·취소선만, 각주·태스크 목록은 끈다), `remark-math`, `remark-rehype`(`allowDangerousHtml: false`), 자체 `rehype` 플러그인(blob 이미지 변환), **`rehype-sanitize`**, **`rehype-katex`**(KaTeX), `rehype-stringify`. 순서는 **sanitize를 KaTeX보다 앞**에 둔다: KaTeX가 만드는 마크업(class·style)은 정화 대상이 아니라 신뢰하는 출력이므로 허용 목록을 넓히지 않아도 된다.
- 원시 HTML은 허용하지 않는다(`<script>`·`<iframe>`·`on*`·`style`은 모두 문자 그대로 이스케이프되거나 버려진다).
- KaTeX는 0.16.21 이상으로 고정한다(그 아래 버전의 알려진 취약점). CSP `img-src`는 `'self' blob:`(canvas에 그리려고 받은 그림)만 두고 `data:`와 외부 이미지 호스트를 허용하지 않는다(ADR 0019 "정책" 절의 `img-src` 항목).
- sanitize 허용 목록(allowlist, 이것 밖은 모두 제거):
  - 태그: `p br hr strong em del code pre blockquote ul ol li h2 h3 h4 h5 h6 table thead tbody tr th td a img`와 수식을 위해 remark-math가 만드는 `code`(class `language-math math-inline`·`math-display`만)·`div`·`span`(같은 class만).
  - 속성: `a[href]`(프로토콜 `http`·`https`만, 렌더 때 `rel="noopener noreferrer"`·`target="_blank"` 강제), `img[src, alt]`(src는 아래 blob 변환 결과인 이 사이트의 상대 경로만), `th·td[align]`, 수식 요소의 `className`. `id`·`name`(DOM 덮어쓰기)·`style`·`class`(수식 외)·`on*`·`srcset`은 허용하지 않는다. `data:`·`javascript:`·`blob:` 프로토콜 거부.
- KaTeX 옵션: `trust: false`, `strict: "ignore"`, `throwOnError: false`(오류는 원문을 빨간 글씨로), `maxExpand: 1000`, `maxSize: 20`. 수식 길이는 하나당 2,000자. 글꼴·CSS는 `katex`의 CSS·글꼴을 자체 호스팅한다(외부 CDN 없음).
- 길이 상한: 자료 `body_md` 50,000자, 문항 `body_md`·`answer_md`·`solution_md` 각 20,000자(초과하면 400).
- **그림의 blob 참조 문법: `![설명](blob:<file_blobs.id>)`.** 표준 마크다운 이미지 문법에 `blob:` 스킴과 uuid(소문자, 형식 검증)만 쓴다. 이유: ① 편집기가 업로드 응답으로 이 문자열을 그대로 삽입하고 사람이 읽어도 의미가 보인다, ② 주소(`/api/...`)를 저장하지 않으므로 강좌·문항을 옮기거나 복사해도 본문이 그대로 유효하고 경로를 바꿔도 마이그레이션이 필요 없다, ③ 정규식 `blob:([0-9a-f-]{36})` 하나로 참조를 뽑아 문항 저장 때 `problem_images`를 다시 계산할 수 있다. 렌더러(blob 변환 플러그인)는 `blob:<id>`를 `/api/courses/:courseId/problems/:problemId/images/<id>`(교사 화면은 `/api/admin/problems/:problemId/images/<id>`)로 바꾸고, uuid가 아니거나 그 문항의 `problem_images`에 없는 참조는 이미지를 지운다. **`blob:` 스킴이 아닌 `img`는 모두 지운다**(`https://…`·`data:`·`//evil.host/x.png` 같은 스킴 없는 주소 포함. 외부 이미지는 추적 픽셀이 되고 CSP와도 어긋난다). 학생 화면은 이 주소를 `<canvas>`에 그린다(6절). 다른 사람의 blob id를 적어 넣어도 저장 때 3절 조건(내가 올렸거나 이미 참조 중인 이미지)에서 400이고, 읽을 때도 `problem_images` 조인(2절)에서 걸린다.
이유: unified 계열은 마크다운을 트리(AST)로 다뤄 정화가 구조 기준이고, 허용 목록이 코드 한 곳에 모인다. 정규식 치환 방식의 정화는 우회가 잦다. 렌더를 서버에 두면 비공개 해설이 응답에서 빠지는 것을 한 곳에서 보장한다.

## 8. 2단계에서 하지 않는 것
- 서버 mp4·ffmpeg 변환(예비 경로. 스키마의 `video` kind와 `file_blobs.status`는 이를 위해 열어 둔다. 기본 비활성).
- 열람 이상 패턴 알림(4단계, 알림 API). 이 ADR은 `problem_views`에 기록만 남긴다.
- 자료·문항의 시간대 제한(4단계). 2단계의 자료·문항은 `access.isOpen`을 쓰지 않고 `published`만 본다.
- "포트폴리오에 담기"(3단계, problem_ref 셀).
- 문항 xlsx 일괄 등록(PLAN 2단계, 기획서 4.4)은 새 표·열이 필요 없어 스키마에 넣지 않는다. 경로와 열 형식은 그 구현 이슈가 이 ADR의 `이력:`에 덧붙여 정한다.

결과: 스키마·ADR·ARCHITECTURE 3·4·5·7절이 이 문서와 같다. 보안 점검표에 파일 응답의 강좌 소속 검사, 해설과 해설 그림의 비공개 필터, 업로드 확장자·매직바이트, 구글 문서 검사의 호스트 고정이 추가되고, 이들은 2단계 관문에서 검증한다. 새 가드·예외 라우트는 없다(ADR 0010). 열람 기록·자료·문항의 교사 간 격리는 `tests/db/support/isolation.ts`의 표에 라우트가 생길 때 한 줄씩 더한다.
이력: 2026-11-05 #47 구현에서 정한 것. (1) 교수 자료 업로드 경로 `POST /api/admin/courses/:courseId/files`(T, 본문은 파일 바이트 그대로, 이름은 `?name=`, 응답 `{ blob: { id, name, kind, mime, size, status } }`)를 더했다. 서비스는 `src/modules/files/upload.ts` 하나이고, 자료 첨부(`…/materials/:materialId/files`)와 문항 그림(`…/problem-images`)은 첨부·참조 처리를 더해 같은 서비스를 쓴다(이 둘의 경로 이름은 2절 그대로). (2) 업로드 거부 코드: 허용 밖 확장자·확장자 위장·손상은 415(3절의 "400"을 이것으로 바꾼다), 빈 파일·이름 없음은 400, 한도 초과는 413. 한도는 문서 50MiB·그림 5MiB(1024² 기준이라 윈도우 탐색기의 "50MB"와 맞는다)이고 Caddy는 업로드 경로에 51MiB를 건다. (3) 학생 파일 응답(2절)은 타 강좌·미공개·없는 id·형식 오류·링크 종류를 모두 같은 403으로 돌려준다. 교사 경로는 없는 id가 404다. docx·xlsx 변환본은 `?variant=preview`(변환이 끝난 `ready`일 때만, 아니면 404)이고 기본은 원본이다. (4) 파일 응답 헤더: `Content-Type`은 저장된 mime(허용 표 밖이면 `application/octet-stream`), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`(ADR 0019 "파일 경로는 proxy에서 뺀다"), `Cache-Control: private`, inline은 pdf·png·jpeg·webp뿐이고 그 밖은 attachment, 이름은 `filename`(ASCII 대체)과 RFC 5987 `filename*`. Range는 범위 하나만 받고(206·416), 여러 범위·문법 오류는 전체 200이다. (5) `status = queued` 기록까지만 하고 변환 큐 등록은 #48이 한다. blob 해제 절차와 "참조해도 되는 blob" 검사는 `src/modules/files/refs.ts`(`releaseBlob`, `findBlobReferenceableBy`)가 한 곳이다. (6) hwp·hwpx 판정 강화(3절)와 읽기 전용 학년도 강좌에 올리면 409(`read_only`)를 더했다(#47 리뷰).
이력(#51): (1) 마크다운 의존성을 고정했다: unified 11.0.5, remark-parse 11.0.0, remark-math 6.0.0, remark-rehype 11.1.2, rehype-sanitize 6.0.0, rehype-katex 7.0.1, rehype-stringify 10.0.1, katex 0.16.47(0.16.x의 최신. rehype-katex 7이 ^0.16을 요구하고 0.19는 아직 맞지 않는다). 7절의 `remark-gfm`은 각주·태스크 목록·자동 링크를 하나씩 끌 수 없어 쓰지 않고, 표·취소선 확장만 직접 붙인다(mdast-util-gfm-table 2.0.1·mdast-util-gfm-strikethrough 2.0.1·micromark-extension-gfm-table 2.1.2·micromark-extension-gfm-strikethrough 2.1.0, remark-gfm이 내부에서 쓰는 바로 그 패키지). 취소선은 `~~`만이다(한글 글의 `3~5개` 같은 물결표 범위가 취소선이 되지 않게). (2) 원시 HTML은 `<script>`를 버리는 대신 **구문 자체를 끈다**(micromark의 htmlFlow·htmlText 비활성): 태그처럼 생긴 글자는 일반 글자가 되어 이스케이프되어 나오고(`&#x3C;script>`), `a<b and c>d`처럼 부등호가 든 글도 사라지지 않는다. (3) 허용 목록은 7절보다 좁다: remark-math가 수식 자리에 만드는 것은 `code`·`pre>code`이므로 `div`·`span`은 허용하지 않는다(KaTeX 출력은 sanitize 뒤에 붙는다). 제목은 h2부터라 `#`(h1)는 h2로 올린다. `a[href]`는 절대 `http`·`https` 주소만이고 상대 경로·`//host`·`mailto`는 링크를 풀어 글자만 남긴다. 수식 하나가 2,000자를 넘으면 수식으로 그리지 않고 원문을 코드로 보여 준다(저장은 거부하지 않는다). KaTeX 오류는 `throwOnError: false`라 KaTeX가 원문을 빨간 글씨(`katex-error` 또는 오류색 mathcolor)로 그린다. (4) 그림 참조는 정규식이 아니라 렌더러와 같은 파서의 AST(이미지·참조 정의 노드)에서 뽑는다: 코드·수식·일반 글자 안의 `blob:`은 참조가 아니다. (5) 경로·응답: 순서 변경은 `PUT admin/courses/:courseId/units/order`(강좌의 모든 소단원 id)와 `PUT …/units/:unitId/problems/order`(`{difficulty, ids}`, 한 난이도 묶음의 모든 문항 id)이고 id가 현재 목록과 다르면 409다. 소단원 삭제는 문항이 남아 있으면 409(`unit_not_empty`): 문항을 지우는 일에는 열람 기록 삭제 audit이 따르므로 연쇄 삭제를 두지 않는다. 학생의 소단원 목록은 공개 문항이 있는 소단원만 난이도별 공개 문항 수와 함께 준다. 학생의 `answer` 응답은 `{answerHtml}`이고 해설이 공개된 난이도에서만 `solutionHtml`이 필드째 더해진다. 교사의 문항 목록·저장 응답은 마크다운 원문과 교사용 그림 주소로 렌더한 `bodyHtml·answerHtml·solutionHtml`을 준다. 문항 그림 업로드 응답은 `{ blobId, markdown: "![그림](blob:<id>)" }`이고 그림이 아닌 형식은 415다. 참조 검사 실패는 400(`invalid_image`), 참조를 넣는 순간 blob이 지워졌으면(FK 위반) 409다. 읽기 전용 학년도의 소단원·문항 쓰기는 409다(강좌·명단과 같은 규칙). 소단원·문항 변경 잠금 순서는 소단원 행 → 문항 행 → blob 행이다.
