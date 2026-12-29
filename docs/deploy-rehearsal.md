# 배포 연습 순서표 (두 번째)

`docs/deploy-checklist.md`를 실제 Docker로 다시 해 보는 순서다. 첫 연습(#182·#183) 뒤에 DB 계정 분리(#198), 변환 전용 컨테이너(#211), 보관 기간(#216), 사진 정보 지우기(#215), 과제별 마감(#166)이 들어갔다.

2026-12-30에 로컬에서 한 번 실행했다(Docker Desktop, arm64 맥, 가상 자료, 로그인·입력은 API). 한 것: 0절(처음 배포), 2절 대신 `116e777`에서 점검표 8절로 업데이트, 3절(백업·복원·재삭제), 4절 대신 `116e777`로 "복원" 되돌리기와 다시 올리기, 5절(변환·사진·보관 정리). **하지 않은 것: 브라우저 화면 조작, `57953db`에서 올리기(2절), "코드만" 되돌리기(4절 1번).** 2·4절의 `57953db` 순서는 아직 실행한 적이 없다.

표시: ★는 1분이 넘을 것으로 보는 단계다. 시간의 "실측"은 로컬 연습(arm64 맥, 작은 가상 자료. 2026-12-28 첫 연습, "실측 2초 안"은 2026-12-30)의 값이고 "추정"은 재지 않은 값이다. 연습하면서 실제 값을 적는다.

## 0. 규칙과 준비
- **가상 자료만 쓴다.** 학생 이름은 `가상01` 같은 값, 파일은 `scripts/fixtures`와 아래에서 만드는 사진만 쓴다. `ANTHROPIC_API_KEY`는 비운다.
- 연습 폴더와 compose 프로젝트를 새로 쓴다: `drill-new`(빈 서버), `drill-up`(업데이트·되돌리기), `drill-restore`(복원). 지우는 명령은 이 셋의 폴더에서만 실행한다. **`classroom-dev-db`·`classroom-dev-pgdata`와 다른 기존 컨테이너·볼륨은 건드리지 않는다.** `docker system prune`·`docker volume prune`은 쓰지 않는다.
- 시작 전 `docker ps -a`와 `docker volume ls`를 적어 두고 끝에서 비교한다. 80·443을 쓰는 것이 없는지 본다(`lsof -nP -iTCP:80 -iTCP:443 -sTCP:LISTEN`). 한 번에 한 프로젝트만 띄우고 나머지는 `docker compose stop`.
- `brew install age` 뒤 연습용 키: `mkdir -p ~/classroom-drill && age-keygen -o ~/classroom-drill/key.txt`.
- 폴더마다: `git clone <저장소> ~/classroom-drill/<이름>` → `cp .env.example .env && chmod 600 .env`(`drill-up`은 `git switch --detach 57953db`로 옮긴 **뒤에** 그 버전의 `.env.example`로 만든다) → 점검표 0절 1번의 비밀값(폴더마다 새로 만들되 `drill-restore`는 `drill-up`의 사본) → 아래 줄 추가.
  ```
  SITE_DOMAIN=classroom.localhost
  COMPOSE_PROJECT_NAME=<폴더 이름>
  COMPOSE_FILE=docker-compose.yml:compose.local.yml
  BACKUP_AGE_RECIPIENT=<연습용 공개키>
  ```
  `compose.local.yml`(커밋하지 않는다):
  ```
  services:
    caddy:
      ports: !override ["127.0.0.1:80:80", "127.0.0.1:443:443"]
  ```
- HTTPS 확인: `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .` 뒤 `curl --cacert root.crt https://classroom.localhost/api/health`. 프로젝트마다 CA가 다르다.

## 1. 빈 서버에서 첫 배포 (`drill-new`, 최신 master)
| # | 명령 | 기대 결과 | 실패하면 볼 곳 | 시간 |
|---|---|---|---|---|
| 1 | `docker compose build` | 오류 없음 | 빌드 출력, 디스크 여유 | ★ 2~5분(실측 112~267초, converter 분리 뒤는 추정) |
| 2 | `docker compose run --rm --build migrate` | `DB 권한을 맞췄습니다: classroom_app, classroom_worker` | `docker compose logs db`, `.env`의 `DATABASE_URL` 비밀번호 | ★ 1분 안팎(추정) |
| 3 | `docker compose up -d` 뒤 `docker compose ps` | caddy·app·worker·converter·db가 `Up` | `docker compose logs <서비스>` | 30초(추정) |
| 4 | `docker compose logs worker` | `worker ready`, `렌더 백필: ... 실패 0` | `DB 권한이 없습니다`면 2번 | 10초 |
| 5 | `docker compose run --rm --build migrate pnpm teacher:create` | `owner 교사를 만들었습니다` | 비밀번호 12자 이상 | 1분 안팎(입력 포함, 추정) |
| 6 | `curl --cacert root.crt https://classroom.localhost/api/health`, 브라우저에서 교사 로그인 | `{"status":"ok"}`, 로그인됨 | `logs caddy`·`logs app` | ★ 2분(직접 조작) |
| 7 | 점검표 1·2절의 명령, 6절의 worker·converter 격리 확인 | 문서의 기대값 | `docker compose config`(비밀값이 나오니 복사하지 않는다) | ★ 3분 |
| 8 | `docker compose down && docker compose up -d` | 같은 계정으로 로그인됨 | `logs db` | 30초(추정) |
| 9 | `docker compose stop` | 모두 멈춤 | | 10초 |

## 2. 이전 버전에서 업데이트 (`drill-up`, 자료가 든 DB)
이전 버전은 첫 연습 뒤의 `57953db`(계정 분리·converter 전, `migrate` 서비스 없음)다.

| # | 명령 | 기대 결과 | 실패하면 볼 곳 | 시간 |
|---|---|---|---|---|
| 1 | `git switch --detach 57953db` 뒤 0절대로 `.env`·`compose.local.yml`을 만들고 `docker compose build` | 빌드 성공 | 빌드 출력 | ★ 3~5분(worker에 LibreOffice, 추정) |
| 2 | `docker compose up -d db` 뒤 `docker build --target build -t drill-up-migrate .`, `docker run --rm --network drill-up_default --env-file .env drill-up-migrate pnpm db:deploy` | 마이그레이션 적용 | `logs db`(준비 전이면 다시) | ★ 1~2분(추정) |
| 3 | `docker compose up -d`, `docker run --rm -it --network drill-up_default --env-file .env drill-up-migrate pnpm teacher:create` | 교사 로그인됨 | `logs app` | ★ 2분 |
| 4 | 화면에서 가상 자료를 넣는다: 학년도, 강좌, 학생 3명(코드를 적어 둔다), 자료에 docx·xlsx, 문항 1개(그림 포함), 사진 칸이 있는 시트에 학생 사진 첨부와 제출 | 변환 `ready`, 학생 로그인·제출 됨 | `logs worker` | ★ 15분(직접 조작) |
| 5 | `git switch master && git pull` 뒤 `.env`에 `APP_DB_PASSWORD`·`WORKER_DB_PASSWORD` 추가 | 새 compose가 읽힘 | 값을 빼면 `...가 필요합니다`(한 번 확인해 본다) | 30초 |
| 6 | `docker inspect -f '{{.Image}}' "$(docker compose ps -q app)"`를 적고 `docker compose build` | 성공 | 빌드 출력, 메모리 | ★ 2~5분(추정) |
| 7 | `docker compose stop app worker` | 둘 다 멈춤 | | 10초 |
| 7-1 | `docker compose start app worker` 뒤 6번의 `docker inspect`를 다시, `logs worker`, 로그인. 확인하면 `docker compose stop app worker` | 이미지 ID가 6번과 같고(옛 버전) 로그인됨 | `docker compose ps -a` | 1분 |
| 8 | 아래 "행 수·해시"를 `before-` 이름으로 저장 | 두 파일 생성 | | 30초 |
| 9 | `BACKUP_DIR="$PWD/backups/before-update-57953db" ./scripts/backup.sh` | 파일 두 개와 `완료`(훅 없음 경고는 정상) | 스크립트 오류 줄. 실패하면 점검표 8절 5번(`start app worker`) | 10초(실측 2초) |
| 10 | **일부러 `migrate` 없이** `docker compose up -d` 뒤 `logs worker`, 다시 `docker compose stop app worker` | worker가 `DB 권한이 없습니다` 또는 접속 오류로 재시작 반복 | | 1분 |
| 11 | `docker compose run --rm --build migrate` | 마이그레이션 적용, `DB 권한을 맞췄습니다` | 오류 난 마이그레이션 이름, `logs db` | ★ 1분 안팎(추정) |
| 12 | `docker compose up -d && docker compose up -d --force-recreate caddy` | 다섯 서비스 `Up`, `worker ready`, 백필 `실패 0` | `logs` | 30초(추정) |
| 13 | 4번의 계정·학생 코드로 로그인, 자료·첨부 내려받기, 행 수를 `after-`로 저장해 비교 | 로그인됨, 파일 해시 같음. 행 수 차이는 다음뿐이다: `problem_views`가 목록에서 없어지고, `sheet_due_extensions`가 0행으로 생기며, `_prisma_migrations`가 늘고, 로그인·확인으로 `sessions`·`audit_log`·`login_attempts`가 늘 수 있다. 정리 대상(고아 파일·첨부)은 줄 수 있다 | `logs app` | ★ 5분(직접 조작) |

행 수·해시(8·13번, 3절에서도 쓴다):
```
docker compose exec -T db sh -c 'psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > ~/classroom-drill/before-rows.txt <<'SQL'
SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text::int
FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1;
SQL
docker compose run --rm -T --no-deps app sh -c 'cd /data/files && find . -type f -exec sha256sum {} + | sort -k2' > ~/classroom-drill/before-files.txt
```

## 3. 백업과 다른 볼륨으로 복원, 지운 학생의 재삭제
| # | 명령 | 기대 결과 | 실패하면 볼 곳 | 시간 |
|---|---|---|---|---|
| 1 | (`drill-up`) 행 수·해시를 `bk-`로 저장하고 `./scripts/backup.sh` | `backups/`에 `db-*`·`files-*`, `head -c 21`이 `age-encryption.org/v1` | 스크립트 오류 줄 | 30초 |
| 2 | (`drill-up`) 화면에서 학생 `가상03`을 비활성화 → 삭제. 나온 uuid를 적는다 | 명단에서 없어짐 | `logs app` | ★ 2분 |
| 3 | `docker compose stop`. (`drill-restore`, `.env`는 `drill-up` 사본에 프로젝트 이름만 바꿈) `docker compose build` | 성공 | 빌드 출력 | ★ 2분(캐시, 실측 112초) |
| 4 | `docker compose up -d db` 뒤 점검표 5절 3번의 `pg_isready` 대기 | 준비됨 | `logs db` | 30초 |
| 5 | `./scripts/restore.sh --identity ~/classroom-drill/key.txt --files <files-*.age> <db-*.age>` → `restore` 입력 | `DB 복원 완료`, `파일 복원 완료`, `DB 권한을 맞췄습니다` | `[restore]` 줄. 실패 때 DB는 그대로다 | ★ 1분 안팎(migrate 빌드 포함, 복원만은 실측 4초) |
| 6 | 행 수·해시를 `restore-`로 저장해 `bk-`와 비교 | 같다. 지운 `가상03`이 **되살아나 있다** | | 30초 |
| 7 | `docker compose run --rm --build migrate node --import tsx scripts/reapply-erasures.ts <uuid>` | `다시 지웠습니다`, `지움 1, 없음 0` | `SESSION_SECRET`·`FILES_DIR` 값 | ★ 1분 안팎(실측 2초 안) |
| 8 | 7번을 한 번 더 | `없는 학생이라 건너뜁니다`, 종료 코드 0 | | 30초 |
| 9 | `docker compose up -d` | 다섯 서비스 `Up`, 교사·남은 학생 로그인, 첨부 내려받기, `가상03` 코드는 거부 | `logs app`·`logs worker` | ★ 5분(직접 조작) |
| 10 | 실패 경로: app이 떠 있는 채 `restore.sh`, 틀린 비밀키 | 둘 다 거부, DB 그대로 | | 1분 |
| 11 | `docker compose stop app worker` 뒤 같은 백업을 `--clean`으로 (컴퓨터 이름·프로젝트 입력), 7번, `up -d` | 성공, `worker ready` | 거부 메시지의 순서를 따른다 | ★ 3분 |

## 4. 되돌리기 (`drill-up`)
점검표 8절 "되돌리기"의 "복원"을 따른다. `57953db`에는 삭제 재적용 스크립트가 없어 **운영에서는 되돌리면 안 되는 버전**이다(연습이라 한다). 3절이 끝난 뒤 `drill-restore`를 `docker compose stop`.

| # | 명령 | 기대 결과 | 실패하면 볼 곳 | 시간 |
|---|---|---|---|---|
| 1 | 코드만: `git switch --detach <master의 직전 병합 중 migrations 차이가 없는 커밋>` → 8절의 명령. 다시 최신으로: **switch 전에** 지금 커밋을 적고(업데이트 1번) `git switch master` 뒤 8절 업데이트 2번부터 | 양쪽 다 로그인됨 | `logs app` | ★ 8분(빌드 두 번, 추정) |
| 2 | `git diff --stat 57953db HEAD -- prisma/migrations` | 차이가 있다(복원 경로) | | 10초 |
| 3 | 8절의 `pgboss.bam` 확인 | 0행 | 0행이 아니면 여기서 멈추고 기록 | 10초 |
| 4 | `docker compose stop app worker`, `BACKUP_DIR="$PWD/backups/before-restore" ./scripts/backup.sh` | 파일 두 개 | | 10초 |
| 5 | `git switch --detach 57953db && docker compose build` | 성공 | 빌드 출력 | ★ 1~5분(추정) |
| 6 | 점검표 5절 4번의 dropdb·createdb, `before-update-57953db` 두 파일을 `age -d`로 열어 본 뒤 `--clean` 없이 복원 | `DB 복원 완료`, `파일 복원 완료` | `[restore]` 줄 | 30초 |
| 7 | 2절 2번의 `db:deploy`(이 커밋의 방식), `docker compose up -d --remove-orphans && docker compose up -d --force-recreate caddy` | converter 컨테이너가 없고 `Up` | `docker compose ps -a` | ★ 2분 |
| 8 | 2절 4번의 계정·학생으로 로그인, 행 수를 `before-`와 비교 | 업데이트 전과 같다(`가상03` 포함) | `logs app` | ★ 3분 |
| 9 | 지금 커밋을 먼저 적고(업데이트 1번) `git switch master` 뒤 점검표 8절 업데이트 2번부터 | 최신으로 돌아옴 | | ★ 8분 |

## 5. 변환·사진·보관 정리 (`drill-up`, 최신 master)
| # | 명령 | 기대 결과 | 실패하면 볼 곳 | 시간 |
|---|---|---|---|---|
| 1 | 교사 화면에서 `scripts/fixtures`의 docx·xlsx를 올리고 점검표 6절의 SQL | 둘 다 `ready`, converter가 다시 `Up` | `logs converter`·`logs worker` | ★ 2분 |
| 2 | 변환본 pdf를 열어 한글을 눈으로 본다 | 글자가 깨지지 않음 | converter 이미지의 글꼴 | ★ 2분 |
| 3 | `docker compose stop converter` 뒤 docx를 올림 → `docker compose up -d converter` | 올린 지 1분 뒤 `변환기가 응답하지 않습니다`, queued → converter를 올리면 `ready` | `logs worker` | ★ 10분(정리 주기) |
| 4 | 아래 "가상 사진"을 학생 시트에 첨부하고 아래 "남은 촬영 정보 확인"을 실행. 내려받은 사진·사진 zip도 `grep -c SECRET-` | `없음`, 0. 사진은 바르게 보임 | `logs app` | ★ 3분 |
| 5 | 아래 "오래된 행"을 넣고 "보관 정리"를 실행 | 출력의 `audit`·`login_attempts`가 1 이상, 다시 세면 0, 작업 기록에 `audit.prune`의 화면 이름이 생김 | 출력의 `보존 정리 실패(...)`, `migrate` 여부 | 30초 |
| 6 | `docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select name, cron, timezone from pgboss.schedule"'` | `file-maintenance` 10분, `retention-prune` `30 3 * * *` Asia/Seoul | `logs worker` | 10초 |

가상 사진(가짜 촬영 정보를 넣은 JPEG, 호스트의 저장소 폴더에서):
```
python3 - <<'PY'
import os
s = open("tests/fixtures/files/sample.jpg", "rb").read()
seg = lambda m, b: bytes([0xFF, m]) + (len(b) + 2).to_bytes(2, "big") + b
exif = seg(0xE1, b"Exif\0\0MM\0*\0\0\0\x08\0\0\0\0\0\0SECRET-DEVICE")
open(os.path.expanduser("~/classroom-drill/photo.jpg"), "wb").write(s[:2] + exif + seg(0xFE, b"SECRET-COMMENT") + s[2:])
PY
```
남은 촬영 정보 확인:
```
docker compose exec app sh -c 'grep -rl SECRET- /data/files || echo 없음'
```
오래된 행:
```
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
INSERT INTO audit_log (actor_type, action, created_at) VALUES ('system', 'rehearsal.old', now() - interval '400 days');
INSERT INTO login_attempts (key, window_started_at) VALUES ('rehearsal-old', now() - interval '100 days');
SQL
```
보관 정리(03:30을 기다리지 않고 worker 계정으로 바로 실행한다):
```
docker compose exec -T worker node --import tsx -e 'import("./worker/src/retention.ts").then(async (m) => { console.log(await m.pruneRetention()); process.exit(0); })'
```

## 6. 뒷정리
1. 걸린 시간, 문서와 달랐던 곳, 실패한 단계를 이슈에 적는다. 비밀값과 `docker compose config`·`inspect` 출력은 붙이지 않는다.
2. `drill-new`·`drill-up`·`drill-restore` **각 폴더에서** `docker compose ls -a`로 이름이 `drill-*`인지 확인하고 `docker compose down -v --rmi local`. `drill-up-migrate` 이미지는 `docker image rm drill-up-migrate`.
3. `~/classroom-drill` 폴더(키·`.env`·백업)를 지운다.
4. `docker ps -a`와 `docker volume ls`가 시작 전과 같은지 본다.
