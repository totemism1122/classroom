# 0018 2단계 게시판: 자료·문항 스키마, 경로, 업로드, 마크다운, 캡처 억제 (2026-11-05)
결정: 2단계는 수업자료 게시판과 연습문제 게시판을 만든다. 표 여섯 개를 한 마이그레이션(`20261105090000_stage2_boards`)으로 더하고, 아래 여덟 가지를 정한다. 앱 코드는 이 ADR을 구현하는 뒤 이슈들이 쓴다.

## 1. 테이블
모든 id는 DB가 만드는 uuid, 시각은 timestamptz, 소유 기준은 `courses.teacher_id`(ADR 0014)다. 문항은 `course_id`를 따로 두지 않고 소단원을 통해 강좌에 속한다(`problems.unit_id → units.course_id`, 문항 조회·수정의 강좌 조건은 `unit: { courseId }`).
- `materials`(course_id, copied_from_id, title, body_md, pinned, published, created_at, updated_at). `published` 기본 false: 새 글과 복사본은 교사가 확인한 뒤 공개한다.
- `material_files`(material_id, kind, title, sort, blob_id nullable, external_url nullable, link_public nullable). kind는 pdf·hwp(hwpx 포함)·docx·xlsx·video_link·gdoc_link·video(서버 mp4, 예비)·other. 저장 파일 종류는 `blob_id`만, 링크 종류(video_link·gdoc_link)는 `external_url`만 가진다(CHECK `material_files_target_by_kind`). `link_public`은 gdoc_link에만 값이 있다(true·false = 공개 검사 결과, null = 검사 전·검사 실패; CHECK `material_files_link_public_gdoc_only`). video_link는 정규화한 주소(`https://www.youtube.com/watch?v=<11자>`, `https://vimeo.com/<숫자>`)만 저장하고 임베드 주소는 만들어 쓴다(ADR 0003).
- `file_blobs`(storage_key unique, original_name, mime, size, sha256, preview_key, status none·queued·ready·failed, ref_count, created_by_teacher_id, created_at): 서버가 저장한 파일 한 개 = 한 행. ADR 0014의 "자료 파일은 참조 공유, 마지막 참조가 사라질 때 삭제"를 이 행의 `ref_count`로 구현한다. 참조는 두 가지다: `material_files.blob_id` 한 행당 1, 문항 마크다운 안의 그림 참조(3절 문법)는 문항 하나당 1(같은 문항 안의 중복은 한 번으로 센다). 문항은 본문·정답·해설 세 열의 참조를 합쳐 센다. 앱은 참조를 더하고 빼는 쓰기와 같은 트랜잭션에서 `ref_count`를 고치고, 0이 되면 같은 요청에서 저장 파일을 지운다(실패하면 `ref_count = 0`·생성 24시간 이상인 행을 worker가 주기적으로 정리). `created_at`은 이 정리를 위해 ARCHITECTURE의 이전 표기에 더한 열이다. CHECK: ref_count ≥ 0, size > 0, sha256은 소문자 16진 64자.
- `units`(course_id, copied_from_id, chapter 대단원 이름, section 소단원 표기, title, sort, solution_visible_low·mid·high 기본 false).
- `problems`(unit_id, copied_from_id, difficulty low·mid·high, body_md, answer_md, solution_md, sort, published 기본 false). answer_md·solution_md 기본 빈 문자열.
- `problem_views`(problem_id, student_id, opened_at, dwell_ms ≥ 0 기본 0): 학생 데이터(절대 규칙 2). 한 번 열람 = 한 행이다. 학생 화면이 문항을 닫거나 숨길 때 `dwellMs`를 한 번 보내고(sendBeacon), 서버는 0~3,600,000으로 잘라 `opened_at = 수신 시각 − dwell_ms`로 기록한다(클라이언트 시계를 믿지 않는다).
- `copied_from_id`(materials·units·problems)는 같은 표를 가리키고 원본이 지워지면 null(SET NULL, ADR 0014).
- 삭제 정책(FK):
  - `problem_views.student_id → students`는 RESTRICT(학생을 빼는 방법은 inactive뿐, ADR 0009).
  - **`problem_views.problem_id → problems`는 CASCADE**(아래 "문항 삭제와 열람 기록").
  - 강좌 → 자료·소단원, 소단원 → 문항, 자료 → 첨부, 저장 파일 ← 첨부, 교사 → 저장 파일은 RESTRICT. 참조 수를 건너뛰는 DB CASCADE를 두지 않고, 삭제는 `ref_count`를 고치는 서비스 함수 한 곳으로만 한다(강좌 삭제는 학생이 없을 때만 가능하다는 ADR 0009에 자료·소단원이 없을 때만이 더해진다).
- 인덱스: materials(course_id, pinned, created_at), material_files(material_id, sort)·(blob_id), units(course_id, sort), problems(unit_id, difficulty, sort), problem_views(problem_id, opened_at)·(student_id, opened_at), copied_from_id 각각.

### 문항 삭제와 열람 기록: CASCADE로 정한다
- 열람 기록은 "어느 문항을 얼마나 봤나"를 담는 파생 기록이라 문항이 없으면 의미가 없다. 문항이 지워진 뒤에는 집계할 대상도, 이상 패턴(4단계)을 해석할 근거도 없다.
- RESTRICT로 두면 학생이 한 번이라도 연 문항은 교사가 지울 수 없게 된다. ADR 0014는 원본 수정·삭제를 소유 교사에게 보장하므로, 삭제가 막히면 비공개(`published = false`)로 숨기는 길만 남아 라이브러리가 계속 쌓인다.
- 지워지는 기록은 그 문항이 속한 강좌의 학생 것뿐이고(학생은 자기 강좌 문항만 연다), 지우는 교사가 바로 그 강좌의 소유자다. 다른 교사의 데이터가 사라지지 않고 학생 행도 남는다(student_id RESTRICT 유지). 사본은 별개 문항이라 영향이 없다.
- 문항 삭제는 audit에 문항 id와 지운 열람 기록 수를 남긴다(번호·이름은 남기지 않는다).

## 2. 경로: 강좌 밖 학생 경로를 강좌 아래로 옮긴다
ADR 0010의 `[courseId]` 가드 규칙(학생 경로는 `requireStudent(courseId)`)을 바꾸지 않기 위해 ARCHITECTURE 5절의 `GET files/:id`·`GET units/:id/problems`·`POST problems/:id/view`를 다음으로 바꾼다. 학생 경로는 모두 첫 줄 `requireStudent(courseId)`이고 대상이 그 강좌 안에 있고 공개 상태(`published`)인지 서버가 확인한다. 아니면 403(존재 여부를 알리지 않는다).
- `GET /api/courses/:courseId/files/:fileId`(S): `fileId`는 `material_files.id`. 자료가 이 강좌 소속·공개일 때만. 저장 파일은 Range 스트리밍(`Accept-Ranges`·206), docx·xlsx는 변환본(`preview_key`)과 원본을 구분해 준다. 링크 종류는 이 경로가 아니라 자료 목록 응답의 임베드 정보로 준다.
- `GET /api/admin/files/:fileId`(T): 첫 줄 `requireTeacher()`. 라이브러리 읽기이므로 모든 교사의 자료 파일을 볼 수 있다(ADR 0014).
- `GET /api/courses/:courseId/units/:unitId/problems`(S): 이 강좌의 소단원, 공개 문항만. `solution_visible_<난이도>`가 false인 난이도 문항은 `solution_md`를 응답에서 뺀다(서버가 거르므로 비공개 텍스트가 클라이언트에 가지 않는다).
- `POST /api/courses/:courseId/problems/:problemId/view`(S): `problem_views`에 한 행. 본문은 `{ dwellMs }`, 쓰기는 `student_id = session.studentId`로만.
- 문항 그림: `GET /api/courses/:courseId/problems/:problemId/images/:blobId`(S, 문항이 이 강좌 소속·공개이고 본문·정답·해설 중 하나가 `blob:<blobId>`를 담을 때만)와 `GET /api/admin/problems/:problemId/images/:blobId`(T, `requireTeacher()`, 라이브러리 읽기). 업로드는 `POST /api/admin/courses/:courseId/problem-images`(T, 3절 규칙, 응답은 `blobId`와 삽입할 마크다운 문자열)와 `POST /api/admin/courses/:courseId/materials/:materialId/files`(T, 저장 파일 업로드 또는 링크 JSON)다. 그림 두 경로와 업로드 두 경로는 이 ADR이 새로 정하고, 나머지 관리 CRUD는 ARCHITECTURE 5절의 기존 경로를 따른다.
- 공유 라이브러리: `GET /api/admin/library?kind=materials|units`(`templates`는 3단계)는 첫 줄 `requireTeacher()`, `POST /api/admin/courses/:courseId/library-copy {kind: material|unit|problem, id, targetUnitId?}`는 첫 줄 `requireTeacher(courseId)`(복사해 넣을 내 강좌). `problem`은 내 소단원(`targetUnitId`, 대상 소단원도 `courseId` 소속 검사)으로 복사하고 `material`·`unit`은 `courseId` 강좌로 복사한다. 사본은 `copied_from_id`를 기록하고 `published = false`·`pinned = false`로 시작한다. 자료 복사는 첨부 행을 새로 만들되 `blob_id`는 같은 값을 가리키고 `ref_count`를 올린다. 소단원 복사는 소속 문항을 모두 복사한다(문항 안의 그림 참조는 같은 blob을 가리키며 문항마다 `ref_count`를 올린다).
- 열람 기록 조회: 교사가 보는 `problem_views` 집계는 `problem: { unit: { course: { teacherId } } }` 조건을 쓴다.
## 3. 업로드
- 허용: pdf·docx·xlsx·hwp·hwpx 각 50MB(Caddy 상한 2GB와 별개로 앱이 센다), 문항 그림 png·jpg·webp 각 5MB. 그 밖(svg·gif·html·실행 파일·압축 파일)은 거부한다.
- 확장자와 매직바이트를 **둘 다** 검사한다: pdf `%PDF-`, png `89 50 4E 47 0D 0A 1A 0A`, jpg `FF D8 FF`, webp `RIFF????WEBP`, hwp `D0 CF 11 E0 A1 B1 1A E1`(OLE), docx·xlsx·hwpx는 ZIP(`50 4B 03 04`)에 더해 중앙 디렉터리에서 각각 `word/document.xml`·`xl/workbook.xml`·`Contents/content.hpf`(또는 `mimetype`)가 있는지만 본다(앱 서버는 압축을 풀지 않는다. 변환은 worker의 LibreOffice가 시간 제한을 두고 한다). 확장자와 내용이 어긋나면 400.
- `mime`·`kind`는 서버가 판정한 값을 저장한다(업로드 헤더의 Content-Type을 믿지 않는다). hwpx는 kind hwp로 둔다.
- `storage_key`는 서버가 `crypto.randomUUID()`로 만든다(예: `ab/ab12…`, 확장자 없음, 정규식으로 검증). 원본 이름은 `original_name`에 표시용으로만 두고 경로·헤더 이름에 그대로 쓰지 않는다(다운로드는 `Content-Disposition: attachment; filename*=UTF-8''…`, 제어문자·경로 구분자 제거). 모든 파일 응답에 `X-Content-Type-Options: nosniff`. 경로 조작(`..`·절대경로)은 키 형식 검증에서 걸린다.
- 업로드는 임시 경로에 받아 검사한 뒤 `file_blobs` 행과 함께 확정한다. 검사 실패 시 임시 파일을 지운다. docx·xlsx는 `status = queued`로 변환 큐에 등록하고(pdf·hwp는 none), 변환 실패(`failed`)는 원본 다운로드만 제공하고 교사에게 표시한다.
이유: 업로드는 교사 전용이라 바이러스 검사는 하지 않지만(기획서 4.3), 확장자만 믿으면 위장 파일이 그대로 학생 기기에 내려간다. 저장 경로를 서버가 정하면 경로 조작이 입력에서 사라진다.

## 4. 외부 요청: 구글 문서 공개 검사만 허용
ARCHITECTURE 1절의 "외부 호출은 Claude API뿐"을 "Claude API(서버 전용)와 구글 문서 공개 검사(HEAD)뿐"으로 고친다. 유튜브·Vimeo는 서버가 어떤 요청도 보내지 않는다(임베드 주소만 만든다).
- 호스트는 `docs.google.com` 고정. 교사가 붙인 주소에서는 문서 종류(`document`·`spreadsheets`·`presentation`)와 문서 ID만 뽑고, ID는 `^[A-Za-z0-9_-]{25,100}$`를 통과한 것만 쓴다. 서버가 `https://docs.google.com/<종류>/d/<ID>/preview`를 직접 만들어 HEAD를 보낸다(교사 입력이 호스트·경로·쿼리에 들어가지 않는다).
- 리다이렉트를 따라가지 않는다(`redirect: "manual"`). 200이면 `link_public = true`, 3xx(로그인 화면으로 가는 비공개 문서)·401·403·404는 false, 시간 초과(5초)·네트워크 오류는 null(검사 불가, 저장은 허용하고 교사에게 확인 안내).
- 교사가 링크를 저장하거나 "다시 확인"을 누를 때만 보낸다. 학생이 자료를 여는 요청에서는 보내지 않는다. 교사별 분당 횟수 제한을 둔다(구현 이슈가 값을 정한다).
- 임베드: 구글 문서는 `<iframe src=…/preview>`(새 창 열기 병행), 영상은 `youtube-nocookie.com/embed/<id>?rel=0&enablejsapi=1`, `player.vimeo.com/video/<id>`. CSP는 ADR 0019가 정한다: `frame-src`는 `www.youtube-nocookie.com`·`player.vimeo.com`·`docs.google.com` 세 호스트뿐이고, YouTube IFrame API·Vimeo Player SDK 스크립트는 nonce가 붙은 로더가 넣어 `strict-dynamic`으로 허용한다(호스트를 `script-src`에 더하지 않는다).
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
- sanitize 허용 목록(allowlist, 이것 밖은 모두 제거):
  - 태그: `p br hr strong em del code pre blockquote ul ol li h2 h3 h4 h5 h6 table thead tbody tr th td a img`와 수식을 위해 remark-math가 만드는 `code`(class `language-math math-inline`·`math-display`만)·`div`·`span`(같은 class만).
  - 속성: `a[href]`(프로토콜 `http`·`https`만, 렌더 때 `rel="noopener noreferrer"`·`target="_blank"` 강제), `img[src, alt]`(src는 아래 blob 변환 결과인 이 사이트의 상대 경로만), `th·td[align]`, 수식 요소의 `className`. `id`·`name`(DOM 덮어쓰기)·`style`·`class`(수식 외)·`on*`·`srcset`은 허용하지 않는다. `data:`·`javascript:`·`blob:` 프로토콜 거부.
- KaTeX 옵션: `trust: false`, `strict: "ignore"`, `throwOnError: false`(오류는 원문을 빨간 글씨로), `maxExpand: 1000`, `maxSize: 20`. 수식 길이는 하나당 2,000자. 글꼴·CSS는 `katex`의 CSS·글꼴을 자체 호스팅한다(외부 CDN 없음).
- 길이 상한: 자료 `body_md` 50,000자, 문항 `body_md`·`answer_md`·`solution_md` 각 20,000자(초과하면 400).
- **그림의 blob 참조 문법: `![설명](blob:<file_blobs.id>)`.** 표준 마크다운 이미지 문법에 `blob:` 스킴과 uuid(소문자, 형식 검증)만 쓴다. 이유: ① 편집기가 업로드 응답으로 이 문자열을 그대로 삽입하고 사람이 읽어도 의미가 보인다, ② 주소(`/api/...`)를 저장하지 않으므로 강좌·문항을 옮기거나 복사해도 본문이 그대로 유효하고 경로를 바꿔도 마이그레이션이 필요 없다, ③ 정규식 `blob:([0-9a-f-]{36})` 하나로 참조를 뽑아 `ref_count`를 계산·검사할 수 있다. 렌더러는 `blob:<id>`를 `/api/courses/:courseId/problems/:problemId/images/<id>`(교사 화면은 `/api/admin/problems/:problemId/images/<id>`)로 바꾸고, uuid가 아니거나 그 문항의 참조가 아니면 이미지를 지운다. 학생 화면은 이 주소를 `<canvas>`에 그린다(6절). 다른 사람의 blob id를 적어 넣어도 이미지 경로가 문항 소속·공개를 검사하므로 읽히지 않는다.
이유: unified 계열은 마크다운을 트리(AST)로 다뤄 정화가 구조 기준이고, 허용 목록이 코드 한 곳에 모인다. 정규식 치환 방식의 정화는 우회가 잦다. 렌더를 서버에 두면 비공개 해설이 응답에서 빠지는 것을 한 곳에서 보장한다.

## 8. 2단계에서 하지 않는 것
- 서버 mp4·ffmpeg 변환(예비 경로. 스키마의 `video` kind와 `file_blobs.status`는 이를 위해 열어 둔다. 기본 비활성).
- 열람 이상 패턴 알림(4단계, 알림 API). 이 ADR은 `problem_views`에 기록만 남긴다.
- 자료·문항의 시간대 제한(4단계). 2단계의 자료·문항은 `access.isOpen`을 쓰지 않고 `published`만 본다.
- "포트폴리오에 담기"(3단계, problem_ref 셀).
- 문항 xlsx 일괄 등록(PLAN 2단계, 기획서 4.4)은 새 표·열이 필요 없어 스키마에 넣지 않는다. 경로와 열 형식은 그 구현 이슈가 이 ADR의 `이력:`에 덧붙여 정한다.

결과: 스키마·ADR·ARCHITECTURE 3·4·5·7절이 이 문서와 같다. 보안 점검표에 파일 응답의 강좌 소속 검사, 해설 비공개 필터, 업로드 확장자·매직바이트, 구글 문서 검사의 호스트 고정이 추가되고, 이들은 2단계 관문에서 검증한다. 새 가드·예외 라우트는 없다(ADR 0010). 열람 기록·자료·문항의 교사 간 격리는 `tests/db/support/isolation.ts`의 표에 라우트가 생길 때 한 줄씩 더한다.
