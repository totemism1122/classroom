# 0030 app·worker의 DB 계정에서 superuser 권한 빼기 (2026-12-29)
상태: 제안 (이슈 198, 구현은 리뷰 뒤)

## 문제
`postgres` 이미지의 `POSTGRES_USER`는 superuser이고 app과 worker가 이 계정(`DATABASE_URL`)으로 접속한다. worker는 올라온 문서를 LibreOffice로 여는 곳이라, 뚫리면 `COPY ... FROM PROGRAM`으로 db 컨테이너에서 명령을 실행하고 모든 표를 읽을 수 있다. app 컨테이너도 `env_file: .env`로 superuser 비밀번호를 받는다.

## 결정 (추천안)
실행 중인 컨테이너만 일반 계정으로 내린다. 일회성 운영 명령은 지금의 superuser를 그대로 쓴다.

| 계정 | 쓰는 곳 | 권한 |
|---|---|---|
| 소유자 = 지금의 `POSTGRES_USER`(superuser) | db 컨테이너(백업·복구), 마이그레이션, `teacher:create`, 삭제 재적용(ADR 0028) | 전부. app·worker 컨테이너에는 비밀번호를 주지 않는다 |
| `classroom_app` | app | public 모든 표의 SELECT·INSERT·UPDATE·DELETE(`_prisma_migrations` 제외), pgboss 표의 DML과 함수 실행. DDL·TRUNCATE·서버 명령 없음 |
| `classroom_worker` | worker | 아래 표의 것만. 학생이 쓴 내용은 읽지 못한다 |

마이그레이션 계정과 백업 계정은 따로 만들지 않는다. 교사 한 사람이 운영하고, 그 명령은 서버 셸에서만 실행되며, 서버 셸이 있으면 계정 분리와 상관없이 DB를 모두 다룰 수 있다.

### worker 권한
`worker/src`와 worker가 가져오는 모듈의 쿼리에서 뽑고, 임시 PostgreSQL에서 실제 함수를 이 계정으로 돌려 확인했다.

| 표 | 권한 | 쓰는 일 |
|---|---|---|
| `file_blobs` | SELECT, UPDATE, DELETE | 변환, 고아 blob 정리 |
| `material_files` | SELECT(`blob_id`) | 참조 확인 |
| `problem_images` | SELECT(`problem_id`, `blob_id`, `field`) | 참조 확인, 렌더 백필 |
| `problems` | SELECT(`id`, `*_md`, `*_html`, `render_version`), UPDATE(`*_html`, `render_version`) | 렌더 백필 |
| `materials` | SELECT(`id`, `body_md`, `body_html`, `render_version`), UPDATE(`body_html`, `render_version`, `updated_at`) | 렌더 백필 |
| `entry_attachments` | SELECT(`id`, `storage_key`) | 학생 첨부 고아 파일 정리 |
| `audit_log` | INSERT, SELECT(`id`, `created_at`), DELETE | 보존 정리와 그 기록 |
| `notifications` | SELECT(`id`, `read_at`), DELETE | 보존 정리 |
| `ai_messages` | SELECT(`id`, `created_at`, `thread_id`), DELETE | 보존 정리 |
| `ai_threads` | SELECT(`id`, `created_at`), DELETE | 보존 정리 |
| pgboss 표·함수 | DML, EXECUTE | 큐 |
| 함수 `cleanup_orphan_attachments(cutoff)` | EXECUTE | 고아 학생 첨부 행 정리 |

`students`, `sheet_entries`, `sheet_entry_versions`, `sheet_templates`, `cell_notes`, `teachers`, `sessions`, `remember_tokens`, `courses`, `access_*`, `ai_usage_daily`, `login_attempts` 등 나머지는 권한이 없다.

코드에서 바뀌어야 하는 곳은 둘이다.
- **고아 학생 첨부 정리**(`maintenance.ts`의 `deleteOrphanAttachments`)는 `sheet_entries.data_json`과 제출 이력(학생 답)을 읽는다. 같은 SQL을 `SECURITY DEFINER` 함수로 옮기고(마이그레이션, `SET search_path = public, pg_temp`, `REVOKE ... FROM PUBLIC`) worker는 실행만 한다. 함수는 지운 행의 `storage_key`만 돌려준다. `FOR UPDATE`에 필요한 `sheet_entries`의 UPDATE 권한도 worker에 주지 않게 된다.
- **`audit.prune` 기록**: Prisma `create`는 `RETURNING *`라 `audit_log` 전체의 SELECT가 필요해 거부된다. `record()`가 `createMany`를 쓰게 바꾼다(반환값을 쓰는 곳이 없다. INSERT만으로 되는 것을 확인했다).

## pg-boss
- `pgboss` 스키마는 **소유자**가 만들고 올린다(`pg-boss migrate`, `PGBOSS_DATABASE_URL`). app·worker는 DML만 한다.
- worker를 pgboss의 소유자로 두지 않는다. 그러면 뚫린 worker가 `pgboss.job`에 트리거를 달거나 `create_queue` 함수를 바꿔, app이 작업을 넣을 때 app 권한으로 학생 자료를 읽게 만들 수 있다.
- 런타임 코드는 바꾸지 않는다. 설치된 버전이 같으면 `boss.start()`(기본값 `migrate: true`)는 DDL 없이 시작하는 것을 확인했다. pg-boss를 올린 배포에서 소유자 단계를 빠뜨리면 런타임의 마이그레이션이 권한 오류로 실패한다.
- 시작 때 만드는 객체: 설치 때 표·함수·`queue_stats` 날짜 파티션이 생긴다. 이후 런타임은 `queue`·`schedule` 행만 넣는다. 통계 저장(`persistQueueStats`)은 쓰지 않아(기본값) 새 파티션을 만들지 않는다. 켜려면 이 결정을 다시 본다(파티션 생성은 소유자만 된다).
- app은 `send` 전에 `createQueue`를 부른다. 큐는 `partition` 옵션이 없어 행 하나만 넣으므로 DML로 된다.

## 적용 방법
- `pnpm db:deploy`가 세 가지를 차례로 한다: `prisma migrate deploy`, `pg-boss migrate`, `scripts/db-roles.ts`(새로 만듦).
- `db-roles.ts`는 여러 번 돌려도 같은 결과다. 계정이 없으면 만들고, 비밀번호를 환경변수 값으로 맞추고, DB의 `PUBLIC` 권한을 거두고, 두 계정의 권한을 **모두 거둔 뒤 다시 준다**. 표에서 뺀 권한이 남지 않는다. 비밀번호는 비어 있으면 실패한다.
- 새 표: app은 `ALTER DEFAULT PRIVILEGES`(소유자, public·pgboss)로 따라오고 스크립트도 다시 준다. worker는 목록에 적은 것만 갖는다(빠뜨리면 거부되는 쪽).
- 운영 명령을 짧게: compose에 `migrate` 서비스(`profiles: ["tools"]`, `build` 단계 이미지, `env_file: .env`, 명령 `pnpm db:deploy`)를 둔다. `docker compose run --rm migrate` 한 줄이 지금의 `docker build` + `docker run --network ...`를 대신한다.

### 환경변수와 compose
- `.env`에 `APP_DB_PASSWORD`, `WORKER_DB_PASSWORD`를 더한다(`openssl rand -hex 24`). `.env.example`에도 더한다. `DATABASE_URL`·`POSTGRES_*`는 소유자 값 그대로다.
- app: `env_file: .env`를 없애고 필요한 값만 `environment`에 적는다(`DATABASE_URL`은 `classroom_app`과 `APP_DB_PASSWORD`로 compose가 조립, `SESSION_SECRET`, `CODE_PEPPER`, `ANTHROPIC_API_KEY`, `AI_*`, `REMEMBER_*`, `FILES_DIR`, `TZ`, `UV_THREADPOOL_SIZE`). 그대로 두면 app이 superuser 비밀번호를 계속 받는다.
- worker: `DATABASE_URL`을 `classroom_worker`로 조립해 준다. db 서비스는 바뀌지 않는다.
- 정적 시험: `.env.example`의 모든 키가 "app에 준다 / 주지 않는다"로 분류돼야 하고(새 변수를 빠뜨리지 않게), app·worker에 `POSTGRES_*`와 상대 계정 비밀번호가 없어야 한다.

### 백업·복구
- `backup.sh`는 바뀌지 않는다(db 컨테이너 안에서 소유자로 덤프, `pgboss` 제외). 덤프에 계정은 없고 `restore.sh`는 `--no-privileges`라 **복원하면 권한이 사라진다**. DB를 새로 만들면(`dropdb`·`createdb`) DB 단위 설정도 사라지고, 함수는 `PUBLIC` 실행 권한이 다시 생긴다. `pgboss`도 없다.
- 그래서 복원 뒤에는 마이그레이션이 없어도 **반드시** `docker compose run --rm migrate`를 돌리고 app·worker를 켠다. `restore.sh`가 끝에 이 명령을 알리고, 점검표 5절의 순서를 고친다. 빠뜨리면 app은 권한 오류, worker는 `pg-boss is not installed`로 실패한다(열린 채 돌아가지 않는다).
- 새 서버(빈 볼륨): 별도 초기화 스크립트 없이 같은 명령이 계정을 만든다.
- 이미 만든 DB에 적용: `.env`에 두 값 추가 → `docker compose build` → `stop app worker` → `run --rm migrate` → `up -d`. 되돌리기는 compose를 이전 버전으로 돌리면 된다(소유자 계정은 그대로).

### 개발·시험·CI
- `pnpm dev`와 개발 DB, seed: 바뀌지 않는다(superuser 접속).
- `db` 시험(embedded-postgres): `tests/db/db-roles.test.ts`를 더한다.
  1. `db-roles` 적용 뒤 worker의 실제 권한(카탈로그의 표·열·함수)이 위 표와 **정확히** 같다. app은 `_prisma_migrations`를 뺀 모든 public 표에 DML이 있다. 새 표·새 권한은 차이로 드러난다.
  2. `worker/src`의 정리·보존·변환·백필 함수를 worker 계정 접속으로 실제 돌린다(데이터를 넣고). 코드가 권한 밖의 열을 읽으면 실패한다.
  3. 거부 확인: worker의 `COPY ... TO/FROM PROGRAM`, `pg_read_file`, `students`·`sheet_entries` SELECT, pgboss의 CREATE·TRIGGER. app의 `COPY ... PROGRAM`, `CREATE`·`ALTER`·`DROP`·`TRUNCATE`.
  4. 복원 흐름: `--no-privileges` 복원 뒤 `db-roles`를 다시 돌리면 1이 성립한다.
- e2e: app 서버를 `classroom_app` 접속으로 띄운다(준비·seed는 소유자). app이 DML 밖의 것을 쓰면 여기서 드러난다. CI에 새 서비스는 없다.

## 버린 안
- **계정 하나(일반 계정)를 app·worker가 함께 씀**: 서버 명령은 막지만 worker가 학생 자료를 모두 읽는다.
- **마이그레이션 소유자도 일반 계정, 백업 계정 분리**: `.env` 비밀번호와 초기화 절차가 늘고, 막는 것은 서버 셸을 이미 가진 사람뿐이다.
- **학생 자료를 다루는 정리를 app으로 옮김**: worker의 학생 표 권한이 0이 되지만 app에 예약 실행기를 새로 두어야 한다.
- **보존 정리도 `SECURITY DEFINER` 함수로**: 뚫린 worker가 감사 기록·AI 기록을 기간과 상관없이 지우는 것까지 막는다. 지금은 보존 조건이 TS 한 곳에 있는 쪽을 택했다(아래 남는 위험). 리뷰에서 원하면 함수 하나를 더한다.

## 남는 위험 (이 결정으로 막지 못함)
- **파일 볼륨**: worker는 `/data/files` 전체(학생 사진 `entry/` 포함)를 읽고 지울 수 있고, soffice는 worker와 같은 uid라 그 파일과 worker 프로세스의 환경(`classroom_worker` 비밀번호)을 읽을 수 있다. DB 계정 분리와 별개의 후속 이슈다(soffice를 다른 uid로, 학생 파일 분리).
- 뚫린 worker는 문항·자료의 `*_html`을 바꿀 수 있고(학생 화면에 나온다, 스크립트는 CSP가 막는다), `audit_log`·AI 기록·알림의 행을 지울 수 있다(내용은 읽지 못한다).
- `db-roles`가 `ALTER ROLE ... PASSWORD`를 보내므로, 그 문장이 오류를 내면 db 로그에 비밀번호가 남을 수 있다.

## 확인한 것과 못 한 것 (2026-12-29, 임시 `postgres:16`, pg-boss 12.38.0)
확인:
- 현재 마이그레이션 전부와 `pg-boss migrate` 적용 뒤 위 권한으로, worker 계정에서 시작·큐와 예약 등록·`supervise`·고아 blob·고아 파일·첨부 고아 파일·변환·렌더 백필이 성공했다. 함수로 옮긴 SQL은 worker 계정에서 실행됐다(지울 대상이 없는 상태).
- app 계정에서 작업 넣기(현재 코드 그대로)가 성공했고, 서버 명령·스키마 변경·`TRUNCATE`·`_prisma_migrations` 읽기·정리 함수 실행이 거부됐다. worker 계정의 거부 항목(위 3)도 확인했다.
- 현재 코드의 고아 첨부 직접 SQL과 `audit.prune`의 `create`는 worker 계정에서 거부된다. `createMany`는 된다.
- `--no-owner --no-privileges` 복원 뒤: app 권한 없음, worker가 함수를 `PUBLIC`으로 실행 가능, `pgboss` 없음, 런타임 시작 실패.
- 기본 권한을 준 뒤 만든 표는 app만 읽는다.

못 함:
- app의 모든 기능을 `classroom_app`으로 돌려 보지 않았다(구현 때 e2e로 확인).
- 함수가 실제 고아 첨부를 지우는 경우, 백업 암호화까지 포함한 `restore.sh` 전 과정, 배포 이미지에서의 `migrate` 서비스.
- 03:30 예약 실행과 여러 날에 걸친 pg-boss 동작(날짜가 바뀐 뒤 파티션).

## 구현 순서
1. 실패하는 `db-roles` 시험 → `scripts/db-roles.ts`, 마이그레이션(함수), `maintenance.ts`, `record()`.
2. compose·`.env.example`·`db:deploy`·`migrate` 서비스, 정적 시험, e2e 접속 계정.
3. `restore.sh` 안내, 점검표 0·5·6·8절, ARCHITECTURE.md 7절.
