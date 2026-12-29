#!/usr/bin/env bash
# 복구: backup.sh가 만든 age 파일을 비밀키로 복호화해 DB(와 선택적으로 파일 볼륨)에 되돌린다. 평문은 디스크에 쓰지 않는다.
#
# 사용법
#   scripts/restore.sh [--identity 비밀키파일] [--files files-*.tar.age] [--clean] [--yes] db-*.dump.age
#
# 옵션
#   --identity FILE  age 비밀키 파일 (또는 BACKUP_AGE_IDENTITY). 비밀키는 저장소·서버에 두지 않고 복구할 때만 가져온다.
#   --files FILE     파일 볼륨 백업도 복원한다. 기존 파일 위에 풀며 지우지는 않는다.
#   --clean          DB: 백업에 들어 있는 객체(테이블 등)를 먼저 DROP한 뒤 만든다 (pg_restore --clean --if-exists).
#                    백업에 없는 객체는 그대로 남는다. 빈 DB를 원하면 DB를 새로 만들어 --clean 없이 복원한다.
#                    --clean이 없으면 이미 객체가 있는 DB에서는 오류로 멈춘다.
#                    백업과 DB의 스키마 버전이 같을 때만 쓴다. DB에만 있는 마이그레이션이 있으면 바꾸기 전에 거부한다.
#   --yes            확인 프롬프트 생략 (비대화 실행용). 없으면 이 컴퓨터 이름·복원 대상·DB 이름을 보여 주고 터미널에서
#                    'restore'를 입력하게 한다. --clean이면 'restore' 대신 보여 준 이 컴퓨터 이름(hostname)과
#                    compose 프로젝트 이름(local 모드는 컴퓨터 이름만)을 입력해야 한다.
#
# DB 복원은 한 트랜잭션이라 도중에 실패하면 DB가 바뀌지 않는다. 복원 전에 파일 전체를 한 번 복호화해 무결성을 확인한다.
# docker 모드에서 app 또는 worker가 실행 중이면 거부한다(먼저 docker compose stop app worker).
# 복원은 app·worker DB 계정의 권한을 되살리지 않는다(--no-privileges). docker 모드는 복원 뒤 `docker compose run --rm --build migrate`를
# 스스로 실행해 마이그레이션·pg-boss 스키마·권한을 맞춘다(ADR 0030). local 모드는 안내만 한다.
#
# 환경변수
#   BACKUP_MODE          docker(기본) | local(시험용). backup.sh와 같다.
#   local 모드 전용
#   RESTORE_DATABASE_URL 복원 대상 DB 주소 (필수. 백업 대상 BACKUP_DATABASE_URL과 일부러 따로 받는다)
#   RESTORE_FILES_DIR    --files를 쓸 때 풀 폴더 (필수)
set -euo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT_DIR"

BACKUP_MODE=${BACKUP_MODE:-docker}
identity=${BACKUP_AGE_IDENTITY:-}
files_backup=""
clean=0
assume_yes=0
db_backup=""

log() { printf '[restore] %s\n' "$*" >&2; }
die() { log "오류: $*"; exit 1; }
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//' >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --identity) [ $# -ge 2 ] || die "--identity에 파일이 필요합니다."; identity=$2; shift 2 ;;
    --files) [ $# -ge 2 ] || die "--files에 파일이 필요합니다."; files_backup=$2; shift 2 ;;
    --clean) clean=1; shift ;;
    --yes) assume_yes=1; shift ;;
    -h | --help) usage; exit 0 ;;
    -*) usage; die "알 수 없는 옵션: $1" ;;
    *)
      [ -z "$db_backup" ] || die "DB 백업 파일은 하나만 지정합니다."
      db_backup=$1; shift ;;
  esac
done

command -v age > /dev/null 2>&1 || die "age가 설치되어 있지 않습니다. 설치하세요 (Ubuntu: apt install age, macOS: brew install age)."
[ -n "$db_backup" ] || { usage; die "DB 백업 파일(db-*.dump.age)을 지정하세요."; }
[ -f "$db_backup" ] || die "파일이 없습니다: $db_backup"
if [ -n "$files_backup" ]; then [ -f "$files_backup" ] || die "파일이 없습니다: $files_backup"; fi
[ -n "$identity" ] || die "age 비밀키가 필요합니다 (--identity 또는 BACKUP_AGE_IDENTITY)."
[ -f "$identity" ] || die "비밀키 파일이 없습니다: $identity"

pgflags=(--no-owner --no-privileges --single-transaction --exit-on-error)
if [ "$clean" = 1 ]; then pgflags+=(--clean --if-exists); fi

case "$BACKUP_MODE" in
  docker)
    # 실행 중인 app·worker가 DB를 쓰는 동안 복원하면 안 된다. 먼저 멈추게 한다.
    # restart 정책(unless-stopped)으로 재시작을 반복하는 restarting 상태도 곧 DB에 접속하므로 실행 중으로 본다.
    running=$(docker compose ps --status running --status restarting -q app worker < /dev/null) || die "docker compose ps 실패."
    [ -z "$running" ] || die "app 또는 worker가 실행 중(또는 재시작 중)입니다. 먼저 멈추세요: docker compose stop app worker"
    db_name=$(docker compose exec -T db sh -c 'printf %s "$POSTGRES_DB"' < /dev/null) || die "db 컨테이너에 접속할 수 없습니다."
    # 이름은 compose에 묻는다. .env의 COMPOSE_PROJECT_NAME은 이 셸에 없어 폴더 이름으로 짐작하면 확인 화면이 다른 프로젝트를 가리킨다.
    project=$(docker compose ps db --format '{{.Project}}' < /dev/null) || die "docker compose ps 실패."
    target="docker compose 프로젝트 '$project'의 db 컨테이너"
    files_target="docker compose 프로젝트 '$project'의 app 볼륨 /data/files"
    restore_db() { docker compose exec -T db sh -c 'exec pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' sh "${pgflags[@]}"; }
    restore_files() { docker compose run --rm -T --no-deps app tar -C /data/files -xf -; }
    query_db() { docker compose exec -T db sh -c 'exec psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' sh "$1" < /dev/null; }
    dump_migrations_sql() { docker compose exec -T db sh -c 'exec pg_restore -a -t _prisma_migrations -f -'; }
    # 같은 컴퓨터의 두 프로젝트는 hostname으로 구분되지 않아 프로젝트 이름까지 받는다.
    clean_confirm="$(hostname) $project"
    ;;
  local)
    [ -n "${RESTORE_DATABASE_URL:-}" ] || die "local 모드에는 RESTORE_DATABASE_URL이 필요합니다."
    db_name=${RESTORE_DATABASE_URL##*/}
    db_name=${db_name%%\?*}
    target="RESTORE_DATABASE_URL 호스트 ${RESTORE_DATABASE_URL#*@}"
    target=${target%%/*}
    files_target="${RESTORE_FILES_DIR:-}"
    if [ -n "$files_backup" ]; then [ -n "$files_target" ] || die "local 모드에서 --files에는 RESTORE_FILES_DIR이 필요합니다."; fi
    restore_db() { pg_restore --dbname "$RESTORE_DATABASE_URL" "${pgflags[@]}"; }
    restore_files() { mkdir -p "$RESTORE_FILES_DIR" && tar -C "$RESTORE_FILES_DIR" -xf -; }
    query_db() { psql -tA --dbname "$RESTORE_DATABASE_URL" -c "$1" < /dev/null; }
    dump_migrations_sql() { pg_restore -a -t _prisma_migrations -f -; }
    clean_confirm=$(hostname)
    ;;
  *) die "BACKUP_MODE는 docker 또는 local이어야 합니다: $BACKUP_MODE" ;;
esac
[ -n "$db_name" ] || die "대상 DB 이름을 알 수 없습니다."

log "이 컴퓨터: $(hostname)"
log "복원 대상: $target"
log "대상 DB 이름: $db_name"
log "DB 백업: $db_backup ($([ "$clean" = 1 ] && echo '--clean: 백업에 있는 객체를 먼저 삭제' || echo '--clean 없음: 객체가 이미 있으면 실패'))"
if [ -n "$files_backup" ]; then log "파일 백업: $files_backup -> $files_target (덮어쓰기만, 삭제 없음)"; fi

if [ "$assume_yes" != 1 ]; then
  [ -t 0 ] || die "대화형 터미널이 아닙니다. 확인을 생략하려면 --yes를 지정하세요."
  # --clean은 기존 객체를 지우므로 'restore' 대신 이 컴퓨터 이름(과 프로젝트 이름)을 직접 입력하게 해, 잘못된 곳에 붙여 넣은 경우를 막는다.
  # DB 이름은 운영과 리허설이 같을 수 있어(.env 사본) 구분이 되지 않는다.
  expected=restore
  if [ "$clean" = 1 ]; then expected=$clean_confirm; fi
  read -r -p "[restore] 계속하려면 '$expected' 를 입력: " answer
  [ "$answer" = "$expected" ] || die "취소했습니다."
fi

# 잘린 파일·틀린 비밀키는 DB를 건드리기 전에 여기서 멈춘다. 평문은 /dev/null로 버린다.
age -d -i "$identity" "$db_backup" > /dev/null || die "DB 백업을 복호화할 수 없습니다 (비밀키 또는 파일 확인). DB는 바뀌지 않았습니다."
if [ -n "$files_backup" ]; then
  age -d -i "$identity" "$files_backup" > /dev/null || die "파일 백업을 복호화할 수 없습니다. DB는 바뀌지 않았습니다."
fi

# --clean은 백업에 있는 객체만 지운다. DB가 백업보다 새 스키마면 새 표가 남아 복원이 중간에 실패하거나, 성공한 듯 끝난 뒤
# db:deploy가 "relation already exists"로 막힌다. 그래서 적용된 마이그레이션 목록을 비교해 DB에만 있는 것이 있으면 여기서 멈춘다.
# 마이그레이션 표가 없는 DB는 비교할 수 없으므로 public에 다른 표가 있으면 마찬가지로 멈춘다.
refuse_clean() {
  log "$1 --clean을 쓸 수 없습니다. 다음 순서로 하세요 (docs/deploy-checklist.md 5절):"
  log "  1) docker compose ls 로 프로젝트와 서버를 확인하고: docker compose stop app worker"
  log "  2) 지금 상태를 다른 폴더에 백업: BACKUP_DIR=\"\$PWD/backups/before-restore\" ./scripts/backup.sh"
  log "     그 폴더에 db-*와 files-* 두 파일이 생기고 '완료'가 나온 것을 확인한 뒤에만 다음으로 갑니다."
  log "  3) docker compose exec -T db sh -c 'dropdb --force -U \"\$POSTGRES_USER\" --maintenance-db=postgres \"\$POSTGRES_DB\" && createdb -U \"\$POSTGRES_USER\" --maintenance-db=postgres \"\$POSTGRES_DB\"'"
  log "  4) 같은 복원 명령을 --clean 없이 실행"
  log "  5) 앱을 올리기 전에 복원 끝의 마이그레이션(pnpm db:deploy)이 성공했는지 확인, 이어서 삭제 목록 재적용 (14절)"
  die "거부했습니다. 아무것도 바꾸지 않았습니다."
}
require_same_schema() {
  local has tables db_names sql dump_names extra
  has=$(query_db "SELECT to_regclass('public._prisma_migrations') IS NOT NULL") || die "대상 DB를 조회할 수 없습니다. DB는 바뀌지 않았습니다."
  if [ "$has" != t ]; then
    tables=$(query_db "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'") || die "대상 DB를 조회할 수 없습니다. DB는 바뀌지 않았습니다."
    [ "$tables" = 0 ] && return 0
    refuse_clean "대상 DB에 _prisma_migrations 표 없이 다른 표가 있어"
  fi
  db_names=$(query_db "SELECT migration_name FROM _prisma_migrations WHERE rolled_back_at IS NULL") || die "대상 DB를 조회할 수 없습니다. DB는 바뀌지 않았습니다."
  # pg_restore가 필요한 표만 읽고 먼저 끝나면 age가 SIGPIPE를 받는다. 복호화는 위에서 확인했으므로 pg_restore의 결과만 본다.
  sql=$({ age -d -i "$identity" "$db_backup" 2> /dev/null || true; } | dump_migrations_sql) || die "백업의 마이그레이션 목록을 읽지 못했습니다. DB는 바뀌지 않았습니다."
  dump_names=$(printf '%s\n' "$sql" | awk -F '\t' '
    /^COPY public\._prisma_migrations \(/ {
      line = $0; sub(/^[^(]*\(/, "", line); sub(/\).*/, "", line); n = split(line, col, ", ")
      for (i = 1; i <= n; i++) at[col[i]] = i
      copying = 1; found = 1; next
    }
    copying && $0 == "\\." { copying = 0 }
    copying && $at["finished_at"] != "\\N" && $at["rolled_back_at"] == "\\N" { print $at["migration_name"] }
    END { exit !found }') || die "백업의 마이그레이션 목록을 읽지 못했습니다. DB는 바뀌지 않았습니다."
  extra=$(comm -23 <(printf '%s\n' "$db_names" | sort) <(printf '%s\n' "$dump_names" | sort))
  [ -z "$extra" ] && return 0
  log "대상 DB에만 있는 마이그레이션: $(printf '%s' "$extra" | tr '\n' ' ')"
  refuse_clean "DB가 백업보다 새 스키마라"
}
if [ "$clean" = 1 ]; then require_same_schema; fi

age -d -i "$identity" "$db_backup" | restore_db || die "DB 복원 실패 (한 트랜잭션이라 DB는 복원 전 상태입니다)."
log "DB 복원 완료"
if [ -n "$files_backup" ]; then
  age -d -i "$identity" "$files_backup" | restore_files || die "파일 복원 실패. DB는 이미 백업 시점으로 바뀌었고 파일은 일부만 풀렸을 수 있습니다. app·worker를 켜지 말고 원인을 고친 뒤 같은 명령을 --clean으로 다시 실행하세요."
  log "파일 복원 완료"
fi
if [ "$BACKUP_MODE" = docker ]; then
  log "마이그레이션과 DB 권한을 맞춥니다: docker compose run --rm --build migrate"
  docker compose run --rm --build migrate < /dev/null || die "마이그레이션·권한 맞추기에 실패했습니다. app·worker를 켜지 말고 원인을 고친 뒤 docker compose run --rm --build migrate 를 다시 실행하세요."
else
  log "local 모드: 앱을 켜기 전에 대상 DB에 pnpm db:deploy를 실행해 마이그레이션과 권한을 맞추세요."
fi
log "앱을 열기 전에: 마이그레이션 뒤 운영 노트의 삭제 목록을 다시 적용하세요 (docs/deploy-checklist.md 14절)."
