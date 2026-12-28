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
#   --yes            확인 프롬프트 생략 (비대화 실행용). 없으면 이 컴퓨터 이름·복원 대상·DB 이름을 보여 주고 터미널에서
#                    'restore'를 입력하게 한다. --clean이면 'restore' 대신 보여 준 이 컴퓨터 이름(hostname)을 입력해야 한다.
#
# DB 복원은 한 트랜잭션이라 도중에 실패하면 DB가 바뀌지 않는다. 복원 전에 파일 전체를 한 번 복호화해 무결성을 확인한다.
# docker 모드에서 app 또는 worker가 실행 중이면 거부한다(먼저 docker compose stop app worker).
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
  # --clean은 기존 객체를 지우므로 'restore' 대신 이 컴퓨터 이름을 직접 입력하게 해, 잘못된 서버에 붙여 넣은 경우를 막는다.
  # DB 이름은 운영과 리허설이 같을 수 있어(.env 사본) 구분이 되지 않으므로 hostname을 쓴다.
  expected=restore
  if [ "$clean" = 1 ]; then expected=$(hostname); fi
  read -r -p "[restore] 계속하려면 '$expected' 를 입력: " answer
  [ "$answer" = "$expected" ] || die "취소했습니다."
fi

# 잘린 파일·틀린 비밀키는 DB를 건드리기 전에 여기서 멈춘다. 평문은 /dev/null로 버린다.
age -d -i "$identity" "$db_backup" > /dev/null || die "DB 백업을 복호화할 수 없습니다 (비밀키 또는 파일 확인). DB는 바뀌지 않았습니다."
if [ -n "$files_backup" ]; then
  age -d -i "$identity" "$files_backup" > /dev/null || die "파일 백업을 복호화할 수 없습니다. DB는 바뀌지 않았습니다."
fi

age -d -i "$identity" "$db_backup" | restore_db || die "DB 복원 실패 (한 트랜잭션이라 DB는 복원 전 상태입니다)."
log "DB 복원 완료"
if [ -n "$files_backup" ]; then
  age -d -i "$identity" "$files_backup" | restore_files || die "파일 복원 실패."
  log "파일 복원 완료"
fi
